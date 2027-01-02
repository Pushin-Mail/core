import { emailToEnvelope } from "../../core/envelope.js";
import { stripHtml } from "../../core/parse-email.js";
import { decodeBase64UrlUtf8 } from "../crypto-utils.js";

const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1";
const MAX_MESSAGES_PER_SYNC = 40;

function findHeader(headers, name) {
  const target = name.toLowerCase();
  const match = (headers || []).find((h) => String(h.name || "").toLowerCase() === target);
  return match ? String(match.value || "") : "";
}

function extractGmailBody(payload) {
  if (!payload) return { text: "", html: "" };
  if (payload.body?.data && (!payload.parts || payload.parts.length === 0)) {
    const decoded = decodeBase64UrlUtf8(payload.body.data);
    return String(payload.mimeType || "").includes("html") ? { text: "", html: decoded } : { text: decoded, html: "" };
  }
  let text = "";
  let html = "";
  for (const part of payload.parts || []) {
    const sub = extractGmailBody(part);
    if (!text && sub.text) text = sub.text;
    if (!html && sub.html) html = sub.html;
  }
  return { text, html };
}

export function normalizeGmailMessage(msg, options = {}) {
  if (!msg || typeof msg !== "object") return null;
  const headers = msg.payload?.headers || [];
  const { text, html } = extractGmailBody(msg.payload);
  const body = text || (html ? stripHtml(html) : (msg.snippet || ""));
  return emailToEnvelope({
    messageId: findHeader(headers, "Message-ID") || msg.id || "",
    threadId: msg.threadId || "",
    from: findHeader(headers, "From"),
    to: findHeader(headers, "To"),
    subject: findHeader(headers, "Subject") || "(No Subject)",
    body,
    bodyHtml: html,
    date: findHeader(headers, "Date") || (msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : "")
  }, { provider: "gmail", accountId: options.accountId || "default", maxBodyLength: options.maxBodyLength });
}

function buildGmailError(prefix, status, message) {
  const err = new Error(`${prefix} (${status}): ${message || "error"}`);
  if (status === 401 || /invalid_grant|invalid credentials|unauthorized/i.test(String(message || ""))) {
    return Object.assign(err, { statusCode: 401, code: "auth_expired" });
  }
  if (status === 429) {
    return Object.assign(err, { statusCode: 429, code: "rate_limited" });
  }
  return Object.assign(err, { statusCode: status || 502 });
}

export function createGmailConnector(options = {}) {
  const {
    tokenManager,
    cursorStore = null,
    tenant,
    accountId = "default",
    labelIds = ["INBOX"],
    fetch: fetchImpl = globalThis.fetch,
    baseUrl = GMAIL_BASE,
    maxBodyLength = 2000
  } = options;
  if (!tokenManager) throw new Error("createGmailConnector: tokenManager is required");

  const activeLabels = Array.isArray(labelIds) ? labelIds.map((l) => String(l || "").trim()).filter(Boolean) : [];
  const scope = { tenant, provider: "gmail", accountId };
  const authHeaders = async () => ({
    Authorization: `Bearer ${await tokenManager.getAccessToken()}`,
    "Content-Type": "application/json"
  });

  const matchesLabels = (msgData) => {
    if (activeLabels.length === 0) return true;
    if (!Array.isArray(msgData?.labelIds)) return true;
    return msgData.labelIds.some((label) => activeLabels.includes(String(label)));
  };

  return {
    id: "gmail",
    kind: "email",
    readOnly: true,
    async bootstrapCursor() {
      const res = await fetchImpl(`${baseUrl}/users/me/profile`, { headers: await authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw buildGmailError("Gmail profile failed", res.status, data?.error?.message);
      const cursor = { historyId: String(data.historyId || "") };
      if (cursorStore && cursor.historyId) await cursorStore.setCursor(scope, cursor);
      return cursor;
    },
    async syncHistory(startHistoryId) {
      const saved = cursorStore ? await cursorStore.getCursor(scope) : null;
      const since = startHistoryId || saved?.historyId;
      if (!since) {
        const cursor = await this.bootstrapCursor();
        return { envelopes: [], historyId: cursor.historyId };
      }
      const query = new URLSearchParams({ startHistoryId: String(since), historyTypes: "messageAdded" });
      if (activeLabels.length === 1 && activeLabels[0]) query.set("labelId", activeLabels[0]);
      const res = await fetchImpl(`${baseUrl}/users/me/history?${query.toString()}`, {
        headers: await authHeaders()
      });
      if (res.status === 404) {
        const cursor = await this.bootstrapCursor();
        return { envelopes: [], historyId: cursor.historyId, rebootstrapped: true };
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw buildGmailError("Gmail history failed", res.status, data?.error?.message);
      const ids = new Set();
      const records = data.history || [];
      let consumed = 0;
      while (consumed < records.length && ids.size < MAX_MESSAGES_PER_SYNC) {
        for (const added of records[consumed].messagesAdded || []) {
          if (added.message?.id) ids.add(added.message.id);
        }
        consumed++;
      }
      const partial = consumed < records.length || Boolean(data.nextPageToken);
      const envelopes = [];
      for (const id of ids) {
        const msgRes = await fetchImpl(`${baseUrl}/users/me/messages/${encodeURIComponent(id)}?format=full`, { headers: await authHeaders() });
        const msgData = await msgRes.json().catch(() => ({}));
        if (msgRes.status === 404) continue;
        if (!msgRes.ok) throw buildGmailError("Gmail message fetch failed", msgRes.status, msgData?.error?.message);
        if (!msgData?.id) throw buildGmailError("Gmail message fetch failed", 502, "unreadable message");
        if (matchesLabels(msgData)) {
          const env = normalizeGmailMessage(msgData, { accountId, maxBodyLength });
          if (env) envelopes.push(env);
        }
      }
      const nextHistoryId = String((partial ? records[consumed - 1]?.id : data.historyId) || since);
      if (cursorStore && (!saved?.historyId || envelopes.length > 0 || partial)) {
        await cursorStore.setCursor(scope, { historyId: nextHistoryId });
      }
      return { envelopes, historyId: nextHistoryId };
    },
    async fetchRecent(limit = 3) {
      const query = new URLSearchParams({ maxResults: String(Math.max(1, Math.min(10, Number(limit) || 3))) });
      for (const label of activeLabels) query.append("labelIds", label);
      const res = await fetchImpl(`${baseUrl}/users/me/messages?${query.toString()}`, { headers: await authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw buildGmailError("Gmail list failed", res.status, data?.error?.message);
      const list = Array.isArray(data.messages) ? data.messages : [];
      const envelopes = [];
      for (const item of list) {
        if (!item?.id) continue;
        const msgRes = await fetchImpl(`${baseUrl}/users/me/messages/${encodeURIComponent(item.id)}?format=full`, { headers: await authHeaders() });
        const msgData = await msgRes.json().catch(() => ({}));
        if (msgRes.ok) {
          const env = normalizeGmailMessage(msgData, { accountId, maxBodyLength });
          if (env) envelopes.push(env);
        }
      }
      return envelopes;
    },
    async watch(topicName, watchLabels = ["INBOX"]) {
      const res = await fetchImpl(`${baseUrl}/users/me/watch`, {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({ topicName, labelIds: watchLabels })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw buildGmailError("Gmail watch failed", res.status, data?.error?.message);
      return data;
    },
    async handleWebhook(request) {
      const body = await request.json().catch(() => null);
      const rawData = body?.message?.data;
      if (!rawData) return { historyId: null, emailAddress: null, valid: false };
      const decoded = JSON.parse(decodeBase64UrlUtf8(rawData));
      return {
        valid: true,
        emailAddress: decoded.emailAddress || null,
        historyId: decoded.historyId ? String(decoded.historyId) : null
      };
    }
  };
}

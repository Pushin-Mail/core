import { emailToEnvelope } from "../../core/envelope.js";
import { stripHtml } from "../../core/parse-email.js";
import { resolveZohoRegion, ZOHO_REGIONS } from "./provider-catalog.js";

export { ZOHO_REGIONS };

function buildAuthError(status, detail) {
  const message = `Zoho Mail API failed (${status}): ${detail || "unauthorized"}`;
  const err = new Error(message);
  if (status === 401 || /invalid_oauth|invalid_token|unauthorized/i.test(String(detail || ""))) {
    return Object.assign(err, { statusCode: 401, code: "auth_expired" });
  }
  if (status === 429) {
    return Object.assign(err, { statusCode: 429, code: "rate_limited" });
  }
  return Object.assign(err, { statusCode: status || 502 });
}

export function normalizeZohoMessage(msg, options = {}) {
  if (!msg || typeof msg !== "object") return null;
  const sender = msg.fromAddress || msg.sender || "";
  const to = msg.toAddress || "";
  const html = typeof msg.content === "string" && /<[a-z][\s\S]*>/i.test(msg.content) ? msg.content : "";
  const plain = typeof msg.content === "string" && !html ? msg.content : (msg.summary || "");
  const body = plain || (html ? stripHtml(html) : "");
  const receivedMs = Number(msg.receivedTime || msg.sentDateInGMT || 0);
  const date = receivedMs > 0 ? new Date(receivedMs).toISOString() : "";
  return emailToEnvelope({
    messageId: String(msg.messageId || msg.internetMessageId || msg.id || ""),
    threadId: String(msg.threadId || ""),
    from: String(sender),
    to: String(to),
    subject: String(msg.subject || "(No Subject)"),
    body,
    bodyHtml: html,
    date
  }, { provider: "zoho", accountId: options.accountId || "default", maxBodyLength: options.maxBodyLength });
}

export function createZohoConnector(options = {}) {
  const {
    tokenManager,
    region = "com",
    cursorStore = null,
    tenant,
    accountId = "default",
    folders = ["INBOX"],
    fetch: fetchImpl = globalThis.fetch,
    maxBodyLength = 2000
  } = options;
  if (!tokenManager) throw new Error("createZohoConnector: tokenManager is required");

  const regionConfig = resolveZohoRegion(region);
  const apiBase = String(options.baseUrl || regionConfig.apiBase).replace(/\/+$/, "");
  const scope = { tenant, provider: "zoho", accountId };
  let zohoAccountIdCache = "";
  let folderIdsCache = null;

  const authHeaders = async () => ({
    Authorization: `Zoho-oauthtoken ${await tokenManager.getAccessToken()}`,
    "Content-Type": "application/json"
  });

  const apiGet = async (path) => {
    const res = await fetchImpl(`${apiBase}${path}`, { headers: await authHeaders() });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = data?.data?.errorCode || data?.status?.description || data?.error || `HTTP ${res.status}`;
      throw buildAuthError(res.status, detail);
    }
    return data;
  };

  const resolveZohoAccountId = async () => {
    if (zohoAccountIdCache) return zohoAccountIdCache;
    if (options.zohoAccountId) {
      zohoAccountIdCache = String(options.zohoAccountId);
      return zohoAccountIdCache;
    }
    const payload = await apiGet("/accounts");
    const first = Array.isArray(payload?.data) ? payload.data[0] : null;
    if (!first?.accountId) throw new Error("Zoho Mail account ID could not be resolved");
    zohoAccountIdCache = String(first.accountId);
    return zohoAccountIdCache;
  };

  const resolveFolderIds = async (zAccountId) => {
    if (folderIdsCache) return folderIdsCache;
    const requested = Array.isArray(folders) && folders.length > 0 ? folders : ["INBOX"];
    const payload = await apiGet(`/accounts/${encodeURIComponent(zAccountId)}/folders`);
    const list = Array.isArray(payload?.data) ? payload.data : [];
    const wanted = new Set(requested.map((f) => String(f).trim().toLowerCase()).filter(Boolean));
    const matched = list
      .filter((folder) => {
        const id = String(folder?.folderId || "");
        const name = String(folder?.folderName || "").toLowerCase();
        const type = String(folder?.folderType || "").toLowerCase();
        return wanted.has(id.toLowerCase()) || wanted.has(name) || (wanted.has("inbox") && type === "inbox");
      })
      .map((folder) => String(folder.folderId));
    folderIdsCache = matched;
    return matched;
  };

  const fetchMessageContent = async (zAccountId, folderId, message) => {
    const id = String(message?.messageId || "");
    if (!id || !folderId) return message;
    try {
      const payload = await apiGet(
        `/accounts/${encodeURIComponent(zAccountId)}/folders/${encodeURIComponent(folderId)}/messages/${encodeURIComponent(id)}/content`
      );
      const content = typeof payload?.data?.content === "string" ? payload.data.content : "";
      return content ? { ...message, content } : message;
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "auth_expired") throw err;
      return message;
    }
  };

  const listFolderMessages = async (zAccountId, folderId, limit) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (folderId) query.set("folderId", folderId);
    const payload = await apiGet(`/accounts/${encodeURIComponent(zAccountId)}/messages/view?${query.toString()}`);
    return Array.isArray(payload?.data) ? payload.data : [];
  };

  return {
    id: "zoho",
    kind: "email",
    readOnly: true,
    async bootstrapCursor() {
      const zAccountId = await resolveZohoAccountId();
      const folderIds = await resolveFolderIds(zAccountId);
      const primaryFolderId = folderIds[0] || "";
      const list = await listFolderMessages(zAccountId, primaryFolderId, 1);
      const newest = list[0];
      const cursor = {
        receivedTime: Number(newest?.receivedTime || Date.now()),
        messageId: String(newest?.messageId || "")
      };
      if (cursorStore) await cursorStore.setCursor(scope, cursor);
      return cursor;
    },
    async syncNew() {
      const saved = cursorStore ? await cursorStore.getCursor(scope) : null;
      if (!saved) {
        const cursor = await this.bootstrapCursor();
        return { envelopes: [], cursor };
      }
      const zAccountId = await resolveZohoAccountId();
      const folderIds = await resolveFolderIds(zAccountId);
      const targets = folderIds.length > 0 ? folderIds : [""];
      const lastTime = Number(saved.receivedTime || 0);
      const lastId = String(saved.messageId || "");
      const envelopes = [];
      let newestTime = lastTime;
      let newestId = lastId;

      for (const folderId of targets) {
        const messages = await listFolderMessages(zAccountId, folderId, 25);
        for (const msg of messages) {
          const msgTime = Number(msg?.receivedTime || 0);
          const msgId = String(msg?.messageId || "");
          if (!msgId) continue;
          if (msgTime < lastTime) continue;
          if (msgTime === lastTime && msgId === lastId) continue;
          const full = await fetchMessageContent(zAccountId, String(msg.folderId || folderId), msg);
          const env = normalizeZohoMessage(full, { accountId, maxBodyLength });
          if (env) envelopes.push(env);
          if (msgTime > newestTime || (msgTime === newestTime && msgId > newestId)) {
            newestTime = msgTime;
            newestId = msgId;
          }
        }
      }

      const nextCursor = { receivedTime: newestTime, messageId: newestId };
      const cursorChanged = newestTime !== lastTime || newestId !== lastId;
      if (cursorStore && cursorChanged) {
        await cursorStore.setCursor(scope, nextCursor);
      }
      return { envelopes, cursor: nextCursor };
    },
    async fetchRecent(limit = 3) {
      const zAccountId = await resolveZohoAccountId();
      const folderIds = await resolveFolderIds(zAccountId);
      const primaryFolderId = folderIds[0] || "";
      const messages = await listFolderMessages(zAccountId, primaryFolderId, Math.max(1, Math.min(10, Number(limit) || 3)));
      const envelopes = [];
      for (const msg of messages) {
        const full = await fetchMessageContent(zAccountId, String(msg.folderId || primaryFolderId), msg);
        const env = normalizeZohoMessage(full, { accountId, maxBodyLength });
        if (env) envelopes.push(env);
      }
      return envelopes;
    }
  };
}

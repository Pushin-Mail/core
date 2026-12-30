import { emailToEnvelope } from "../../core/envelope.js";
import { stripHtml } from "../../core/parse-email.js";
import { timingSafeEqualStr } from "../crypto-utils.js";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

export function normalizeGraphMessage(msg, options = {}) {
  if (!msg || typeof msg !== "object") return null;
  const fromAddr = msg.from?.emailAddress || msg.sender?.emailAddress || {};
  const from = fromAddr.name && fromAddr.address ? `${fromAddr.name} <${fromAddr.address}>` : (fromAddr.address || fromAddr.name || "");
  const toList = Array.isArray(msg.toRecipients)
    ? msg.toRecipients.map((r) => r?.emailAddress?.address).filter(Boolean).join(", ")
    : "";
  const rawBody = msg.body?.content || msg.bodyPreview || "";
  const isHtml = String(msg.body?.contentType || "").toLowerCase() === "html";
  return emailToEnvelope({
    messageId: msg.internetMessageId || msg.id || "",
    threadId: msg.conversationId || "",
    from,
    to: toList,
    subject: msg.subject || "(No Subject)",
    body: isHtml ? stripHtml(rawBody) : rawBody,
    bodyHtml: isHtml ? rawBody : "",
    date: msg.receivedDateTime || msg.sentDateTime || ""
  }, { provider: "ms_graph", accountId: options.accountId || "default", maxBodyLength: options.maxBodyLength });
}

function buildGraphError(prefix, status, data) {
  const detail = data?.error?.message || "error";
  const err = new Error(`${prefix} (${status}): ${detail}`);
  if (status === 401 || /InvalidAuthenticationToken|invalid_grant/i.test(String(data?.error?.code || detail))) {
    return Object.assign(err, { statusCode: 401, code: "auth_expired" });
  }
  if (status === 429) {
    return Object.assign(err, { statusCode: 429, code: "rate_limited" });
  }
  return Object.assign(err, { statusCode: status || 502 });
}

const SELECT_FIELDS = "id,internetMessageId,conversationId,from,toRecipients,subject,body,bodyPreview,receivedDateTime";

export function createMsGraphConnector(options = {}) {
  const {
    tokenManager,
    cursorStore = null,
    tenant,
    accountId = "default",
    folders = ["inbox"],
    clientState = "",
    allowUnsigned = false,
    fetch: fetchImpl = globalThis.fetch,
    baseUrl = GRAPH_BASE,
    maxBodyLength = 2000
  } = options;
  if (!tokenManager) throw new Error("createMsGraphConnector: tokenManager is required");

  const folderName = String((Array.isArray(folders) && folders[0]) || "inbox").trim().toLowerCase() || "inbox";
  const scope = { tenant, provider: "ms_graph", accountId };
  const authHeaders = async () => ({
    Authorization: `Bearer ${await tokenManager.getAccessToken()}`,
    "Content-Type": "application/json"
  });

  const walkDelta = async (initialUrl, since) => {
    let nextUrl = initialUrl;
    const envelopes = [];
    let deltaLink = "";
    let changed = false;
    while (nextUrl) {
      const res = await fetchImpl(nextUrl, { headers: await authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw buildGraphError("MS Graph delta failed", res.status, data);
      if (since) {
        for (const msg of data.value || []) {
          changed = true;
          if (msg?.["@removed"] || !(Date.parse(msg?.receivedDateTime) >= Date.parse(since))) continue;
          const env = normalizeGraphMessage(msg, { accountId, maxBodyLength });
          if (env) envelopes.push(env);
        }
      }
      if (data["@odata.deltaLink"]) {
        deltaLink = String(data["@odata.deltaLink"]);
        nextUrl = "";
      } else {
        nextUrl = data["@odata.nextLink"] ? String(data["@odata.nextLink"]) : "";
      }
    }
    return { envelopes, changed, deltaLink: deltaLink || null };
  };

  return {
    id: "ms_graph",
    kind: "email",
    readOnly: true,
    async bootstrapCursor() {
      const since = `${new Date().toISOString().slice(0, 19)}Z`;
      const newMailOnly = `changeType=created&$filter=receivedDateTime%20ge%20${encodeURIComponent(since)}`;
      const url = `${baseUrl}/me/mailFolders/${encodeURIComponent(folderName)}/messages/delta?$select=${SELECT_FIELDS}&${newMailOnly}`;
      const { deltaLink } = await walkDelta(url, "");
      if (cursorStore && deltaLink) await cursorStore.setCursor(scope, { deltaLink, fields: SELECT_FIELDS, since });
      return { deltaLink };
    },
    async syncDelta() {
      const saved = cursorStore ? await cursorStore.getCursor(scope) : null;
      if (!saved?.deltaLink || saved.fields !== SELECT_FIELDS || !saved.since) {
        const cursor = await this.bootstrapCursor();
        return { envelopes: [], deltaLink: cursor.deltaLink };
      }
      let walked;
      try {
        walked = await walkDelta(saved.deltaLink, saved.since);
      } catch (err) {
        if (Object(err).statusCode !== 410) throw err;
        const cursor = await this.bootstrapCursor();
        return { envelopes: [], deltaLink: cursor.deltaLink, rebootstrapped: true };
      }
      const { envelopes, changed, deltaLink } = walked;
      if (deltaLink && changed) await cursorStore.setCursor(scope, { deltaLink, fields: SELECT_FIELDS, since: saved.since });
      return { envelopes, deltaLink: deltaLink || saved.deltaLink };
    },
    async fetchRecent(limit = 3) {
      const top = Math.max(1, Math.min(10, Number(limit) || 3));
      const url = `${baseUrl}/me/mailFolders/${encodeURIComponent(folderName)}/messages?$top=${top}&$orderby=receivedDateTime%20desc&$select=${SELECT_FIELDS}`;
      const res = await fetchImpl(url, { headers: await authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw buildGraphError("MS Graph list failed", res.status, data);
      return (data.value || []).map((msg) => normalizeGraphMessage(msg, { accountId, maxBodyLength })).filter(Boolean);
    },
    async ensureSubscription({ notificationUrl, expirationMinutes = 4200 }) {
      const expirationDateTime = new Date(Date.now() + expirationMinutes * 60 * 1000).toISOString();
      const res = await fetchImpl(`${baseUrl}/subscriptions`, {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({
          changeType: "created",
          notificationUrl,
          resource: `me/mailFolders('${folderName}')/messages`,
          expirationDateTime,
          clientState
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw buildGraphError("MS Graph subscription failed", res.status, data);
      return data;
    },
    async renewSubscription(subscriptionId, expirationMinutes = 4200) {
      const expirationDateTime = new Date(Date.now() + expirationMinutes * 60 * 1000).toISOString();
      const res = await fetchImpl(`${baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({ expirationDateTime })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw buildGraphError("MS Graph renew failed", res.status, data);
      return data;
    },
    async handleWebhook(request) {
      const url = new URL(request.url);
      const validationToken = url.searchParams.get("validationToken");
      if (validationToken) {
        if (validationToken.length > 512) {
          return { response: new Response("Bad Request", { status: 400 }), notifications: [] };
        }
        return { response: new Response(validationToken, { status: 200, headers: { "Content-Type": "text/plain", "X-Content-Type-Options": "nosniff" } }), notifications: [] };
      }
      if (!clientState && !allowUnsigned) {
        return { response: new Response("Unauthorized", { status: 401 }), notifications: [] };
      }
      const body = await request.json().catch(() => null);
      if (!Array.isArray(body?.value) || body.value.length === 0) {
        return { response: new Response("Bad Request", { status: 400 }), notifications: [] };
      }
      const items = body.value;
      if (clientState) {
        const valid = items.every((item) => timingSafeEqualStr(item?.clientState, clientState));
        if (!valid) return { response: new Response("Unauthorized", { status: 401 }), notifications: [] };
      }
      return { response: new Response(JSON.stringify({ accepted: items.length }), { status: 202, headers: { "Content-Type": "application/json" } }), notifications: items };
    }
  };
}

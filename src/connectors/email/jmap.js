import { emailToEnvelope } from "../../core/envelope.js";
import { stripHtml } from "../../core/parse-email.js";

function formatAddressList(list) {
  if (!Array.isArray(list)) return "";
  return list.map((entry) => entry?.name && entry?.email ? `${entry.name} <${entry.email}>` : (entry?.email || entry?.name || "")).filter(Boolean).join(", ");
}

export function normalizeJmapEmail(email, options = {}) {
  if (!email || typeof email !== "object") return null;
  const textId = email.textBody?.[0]?.partId;
  const htmlId = email.htmlBody?.[0]?.partId;
  const textVal = (textId && email.bodyValues?.[textId]?.value) || "";
  const htmlVal = (htmlId && email.bodyValues?.[htmlId]?.value) || "";
  const body = textVal || (htmlVal ? stripHtml(htmlVal) : (email.preview || ""));
  return emailToEnvelope({
    messageId: (Array.isArray(email.messageId) ? email.messageId[0] : email.messageId) || email.id || "",
    threadId: email.threadId || "",
    from: formatAddressList(email.from),
    to: formatAddressList(email.to),
    subject: email.subject || "(No Subject)",
    body,
    bodyHtml: htmlVal,
    date: email.receivedAt || email.sentAt || ""
  }, { provider: "jmap", accountId: options.accountId || "default", maxBodyLength: options.maxBodyLength });
}

function buildJmapError(prefix, status) {
  const err = new Error(`${prefix} (${status})`);
  if (status === 401) return Object.assign(err, { statusCode: 401, code: "auth_expired" });
  if (status === 429) return Object.assign(err, { statusCode: 429, code: "rate_limited" });
  return Object.assign(err, { statusCode: status || 502 });
}

function readJmapResult(responses, method) {
  const result = responses.find((r) => r[0] === method)?.[1];
  if (result) return result;
  const type = String(responses.find((r) => r[0] === "error")?.[1]?.type || "no response");
  throw Object.assign(new Error(`JMAP ${method} failed: ${type}`), { statusCode: 502 });
}

export function createJmapConnector(options = {}) {
  const {
    origin,
    token = "",
    tokenManager = null,
    cursorStore = null,
    tenant,
    accountId = "default",
    folders = ["INBOX"],
    fetch: fetchImpl = globalThis.fetch,
    maxBodyLength = 2000
  } = options;
  if (!origin) throw new Error("createJmapConnector: origin is required");
  if (!token && !tokenManager) throw new Error("createJmapConnector: token or tokenManager is required");

  const scope = { tenant, provider: "jmap", accountId };
  let sessionCache = null;
  let inboxIdCache = null;

  const resolveToken = async () => (tokenManager ? tokenManager.getAccessToken() : token);

  const getSession = async () => {
    if (sessionCache) return sessionCache;
    const res = await fetchImpl(`${origin.replace(/\/+$/, "")}/.well-known/jmap`, {
      headers: { Authorization: `Bearer ${await resolveToken()}` }
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.apiUrl) throw buildJmapError("JMAP session discovery failed", res.status);
    sessionCache = data;
    return data;
  };

  const rpc = async (session, methodCalls) => {
    const res = await fetchImpl(session.apiUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${await resolveToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw buildJmapError("JMAP request failed", res.status);
    return data.methodResponses || [];
  };

  const getMailAccountId = (session) => (
    session.primaryAccounts?.["urn:ietf:params:jmap:mail"] || Object.keys(session.accounts || {})[0]
  );

  const resolveInboxId = async (session, mailAccountId) => {
    const wantsInboxOnly = Array.isArray(folders) && folders.length === 1 && String(folders[0]).toLowerCase() === "inbox";
    if (!wantsInboxOnly) return null;
    if (inboxIdCache !== null) return inboxIdCache || null;
    const responses = await rpc(session, [["Mailbox/query", { accountId: mailAccountId, filter: { role: "inbox" } }, "m1"]]);
    const { ids } = readJmapResult(responses, "Mailbox/query");
    if (!Array.isArray(ids)) throw buildJmapError("JMAP inbox lookup returned no mailbox list", 502);
    inboxIdCache = ids[0] ? String(ids[0]) : "";
    return inboxIdCache || null;
  };

  return {
    id: "jmap",
    kind: "email",
    readOnly: true,
    async discover() { return getSession(); },
    async bootstrapCursor() {
      const session = await getSession();
      const mailAccountId = getMailAccountId(session);
      const responses = await rpc(session, [["Email/query", { accountId: mailAccountId, limit: 1 }, "q1"]]);
      const queryResp = responses.find((r) => r[0] === "Email/query")?.[1];
      const state = String(queryResp?.queryState || queryResp?.state || "");
      const emailResp = await rpc(session, [["Email/get", { accountId: mailAccountId, ids: [] }, "g0"]]).catch(() => []);
      const getResp = emailResp.find((r) => r[0] === "Email/get")?.[1];
      const cursorState = String(getResp?.state || state || "");
      if (cursorStore && cursorState) await cursorStore.setCursor(scope, { state: cursorState });
      return { state: cursorState || null };
    },
    async syncChanges() {
      const session = await getSession();
      const mailAccountId = getMailAccountId(session);
      const saved = cursorStore ? await cursorStore.getCursor(scope) : null;
      const sinceState = saved?.state || null;
      const inboxId = await resolveInboxId(session, mailAccountId);
      const queryParams = {
        accountId: mailAccountId,
        sort: [{ property: "receivedAt", isAscending: false }],
        limit: 20,
        ...(inboxId ? { filter: { inMailbox: inboxId } } : {})
      };
      const methodCalls = sinceState
        ? [
          ["Email/changes", { accountId: mailAccountId, sinceState }, "c1"],
          ["Email/get", { accountId: mailAccountId, "#ids": { resultOf: "c1", name: "Email/changes", path: "/created" }, fetchTextBodyValues: true, fetchHTMLBodyValues: true }, "g1"]
        ]
        : [
          ["Email/query", queryParams, "q1"],
          ["Email/get", { accountId: mailAccountId, "#ids": { resultOf: "q1", name: "Email/query", path: "/ids" }, fetchTextBodyValues: true, fetchHTMLBodyValues: true }, "g1"]
        ];
      const responses = await rpc(session, methodCalls);
      if (sinceState && responses.some((r) => r[0] === "error" && r[1]?.type === "cannotCalculateChanges")) {
        const cursor = await this.bootstrapCursor();
        return { envelopes: [], state: cursor.state, rebootstrapped: true };
      }
      const changesResp = sinceState ? readJmapResult(responses, "Email/changes") : null;
      const getResp = readJmapResult(responses, "Email/get");
      const nextState = changesResp?.newState || getResp?.state || sinceState;
      let items = Array.isArray(getResp?.list) ? getResp.list : [];
      if (inboxId) {
        items = items.filter((email) => !email?.mailboxIds || Boolean(email.mailboxIds[inboxId]));
      }
      const envelopes = items.map((email) => normalizeJmapEmail(email, { accountId, maxBodyLength })).filter(Boolean);
      if (cursorStore && nextState && (!saved?.state || envelopes.length > 0)) {
        await cursorStore.setCursor(scope, { state: nextState });
      }
      return { envelopes, state: nextState };
    },
    async fetchRecent(limit = 3) {
      const session = await getSession();
      const mailAccountId = getMailAccountId(session);
      const inboxId = await resolveInboxId(session, mailAccountId);
      const max = Math.max(1, Math.min(10, Number(limit) || 3));
      const responses = await rpc(session, [
        ["Email/query", { accountId: mailAccountId, sort: [{ property: "receivedAt", isAscending: false }], limit: max, ...(inboxId ? { filter: { inMailbox: inboxId } } : {}) }, "q1"],
        ["Email/get", { accountId: mailAccountId, "#ids": { resultOf: "q1", name: "Email/query", path: "/ids" }, fetchTextBodyValues: true, fetchHTMLBodyValues: true }, "g1"]
      ]);
      const getResp = responses.find((r) => r[0] === "Email/get")?.[1];
      return (getResp?.list || []).map((email) => normalizeJmapEmail(email, { accountId, maxBodyLength })).filter(Boolean);
    },
    async handlePush(request) {
      const body = await request.json().catch(() => null);
      if (body?.["@type"] !== "StateChange") return { changed: false, state: null };
      const mailState = Object.values(body.changed || {})[0]?.["Email"] || null;
      return { changed: Boolean(mailState), state: mailState };
    },
    async streamEvents(onChange, streamOptions = {}) {
      const session = await getSession();
      if (!session.eventSourceUrl) return false;
      const sseUrl = session.eventSourceUrl
        .replace("{types}", "Email")
        .replace("{closeafter}", "no")
        .replace("{ping}", "60");
      const res = await fetchImpl(sseUrl, {
        headers: { Authorization: `Bearer ${await resolveToken()}`, Accept: "text/event-stream" },
        signal: streamOptions.signal
      });
      if (!res.ok || !res.body) throw buildJmapError("JMAP EventSource failed", res.status);
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() || "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((line) => line.startsWith("data:"));
            if (!dataLine) continue;
            try {
              const payload = JSON.parse(dataLine.slice(5).trim());
              if (payload?.["@type"] === "StateChange") await onChange(payload);
            } catch {
              void 0;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      return true;
    }
  };
}

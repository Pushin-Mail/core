import { emailToEnvelope } from "../../core/envelope.js";
import { stripHtml } from "../../core/parse-email.js";
import { resolveZohoRegion, ZOHO_REGIONS } from "./provider-catalog.js";

export { ZOHO_REGIONS };

const FIRST_PAGE_LIMIT = 50;
const PAGE_SIZE = 200;
const PAGE_OVERLAP = 5;
const MAX_MESSAGES_PER_SYNC = 40;
const MAX_LIST_PAGES = 25;

function compareMessageId(a, b) {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const aDigits = /^\d+$/.test(a);
  const bDigits = /^\d+$/.test(b);
  if (aDigits && bDigits) {
    const aNorm = a.replace(/^0+/, "");
    const bNorm = b.replace(/^0+/, "");
    if (aNorm.length !== bNorm.length) return aNorm.length < bNorm.length ? -1 : 1;
    if (aNorm !== bNorm) return aNorm < bNorm ? -1 : 1;
  } else if (aDigits !== bDigits) {
    return aDigits ? -1 : 1;
  }
  return a < b ? -1 : 1;
}

function compareCursor(aTime, aId, bTime, bId) {
  if (aTime !== bTime) return aTime < bTime ? -1 : 1;
  return compareMessageId(aId, bId);
}

function buildZohoCursor(folderCursors, fallbackTime = 0) {
  let receivedTime = 0;
  let messageId = "";
  for (const entry of folderCursors.values()) {
    if (compareCursor(entry.receivedTime, entry.messageId, receivedTime, messageId) > 0) { receivedTime = entry.receivedTime; messageId = entry.messageId; }
  }
  const base = { receivedTime: receivedTime || fallbackTime, messageId };
  return folderCursors.size > 1 ? { ...base, folders: Object.fromEntries(folderCursors) } : base;
}

function buildAuthError(status, detail) {
  const err = new Error(`Zoho Mail API failed (${status}): ${detail || "unauthorized"}`);
  if (status === 401 || /invalid_oauth|invalid_token|unauthorized/i.test(String(detail || ""))) return Object.assign(err, { statusCode: 401, code: "auth_expired" });
  if (status === 429) return Object.assign(err, { statusCode: 429, code: "rate_limited" });
  return Object.assign(err, { statusCode: status || 502 });
}

function expectDataArray(payload, label) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.data)) {
    const code = Number(payload?.status?.code) || 0;
    const detail = payload?.data?.errorCode || payload?.status?.description || `invalid Zoho ${label} response`;
    throw buildAuthError(code >= 400 ? code : 502, detail);
  }
  return payload.data;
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
    const list = expectDataArray(payload, "folder list");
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

  const listFolderMessages = async (zAccountId, folderId, limit, start = 1) => {
    const query = new URLSearchParams({ start: String(start), limit: String(limit) });
    if (folderId) query.set("folderId", folderId);
    const payload = await apiGet(`/accounts/${encodeURIComponent(zAccountId)}/messages/view?${query.toString()}`);
    return expectDataArray(payload, "message list");
  };

  const collectFolderNewMessages = async (zAccountId, folderId, lastTime, lastId, pendingById) => {
    let start = 1;
    const seenInFolder = new Set();
    let prevPageIds = new Set();
    for (let pageIndex = 0; ; pageIndex++) {
      const pageLimit = pageIndex === 0 ? FIRST_PAGE_LIMIT : PAGE_SIZE;
      const page = await listFolderMessages(zAccountId, folderId, pageLimit, start);
      let addedOnPage = 0;
      let overlappedPrevPage = false;
      let reachedCursor = false;
      const currentPageIds = new Set();
      for (const msg of page) {
        const msgId = String(msg?.messageId || "");
        if (!msgId) continue;
        currentPageIds.add(msgId);
        if (prevPageIds.has(msgId)) overlappedPrevPage = true;
        if (!seenInFolder.has(msgId)) { seenInFolder.add(msgId); addedOnPage++; }
        const msgTime = Number(msg?.receivedTime) || 0;
        if (msgTime <= 0) continue;
        if (msgTime < lastTime) { reachedCursor = true; continue; }
        if (compareCursor(msgTime, msgId, lastTime, lastId) <= 0) continue;
        if (!pendingById.has(msgId)) pendingById.set(msgId, { msg, msgId, msgTime, targetFolderId: folderId, contentFolderId: String(msg.folderId || folderId) });
      }
      if (pageIndex > 0 && !overlappedPrevPage) throw new Error("Zoho Mail folder shifted during pagination");
      if (reachedCursor || page.length < pageLimit) break;
      if (addedOnPage === 0) throw new Error("Zoho Mail folder listing stalled without advancing pagination");
      if (pageIndex + 1 >= MAX_LIST_PAGES) throw new Error("Zoho Mail folder backlog exceeded the 25-page sync limit before reaching the saved cursor; remove this mailbox and connect it again to start from the newest mail (unsynced mail is skipped)");
      prevPageIds = currentPageIds;
      start += Math.max(1, page.length - PAGE_OVERLAP);
    }
  };

  return {
    id: "zoho",
    kind: "email",
    readOnly: true,
    async bootstrapCursor() {
      const zAccountId = await resolveZohoAccountId();
      const folderIds = await resolveFolderIds(zAccountId);
      const targets = folderIds.length > 0 ? folderIds : [""];
      const now = Date.now();
      const folderCursors = new Map();
      for (const folderId of targets) {
        const [newest] = await listFolderMessages(zAccountId, folderId, 1);
        folderCursors.set(folderId, { receivedTime: Number(newest?.receivedTime) || now, messageId: String(newest?.messageId || "") });
      }
      const cursor = buildZohoCursor(folderCursors, now);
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
      const lastTime = Number(saved.receivedTime) || 0;
      const lastId = String(saved.messageId || "");
      const savedFolders = saved.folders && typeof saved.folders === "object" && !Array.isArray(saved.folders) ? saved.folders : null;
      const folderCursors = new Map();
      const pendingById = new Map();
      for (const folderId of targets) {
        const raw = savedFolders && Object.prototype.hasOwnProperty.call(savedFolders, folderId) ? savedFolders[folderId] : null;
        const entry = raw && typeof raw === "object" ? raw : null;
        const fTime = entry ? (Number(entry.receivedTime) || 0) : lastTime;
        const fId = entry ? String(entry.messageId || "") : lastId;
        folderCursors.set(folderId, { receivedTime: fTime, messageId: fId });
        await collectFolderNewMessages(zAccountId, folderId, fTime, fId, pendingById);
      }

      const batch = Array.from(pendingById.values()).sort((a, b) => compareCursor(a.msgTime, a.msgId, b.msgTime, b.msgId)).slice(0, MAX_MESSAGES_PER_SYNC);
      const envelopes = [];
      for (const item of batch) {
        const full = await fetchMessageContent(zAccountId, item.contentFolderId, item.msg);
        const env = normalizeZohoMessage(full, { accountId, maxBodyLength });
        if (env) envelopes.push(env);
        folderCursors.set(item.targetFolderId, { receivedTime: item.msgTime, messageId: item.msgId });
      }

      const nextCursor = buildZohoCursor(folderCursors, lastTime);
      if (cursorStore && batch.length > 0) await cursorStore.setCursor(scope, nextCursor);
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

import { parseEmail } from "../../core/parse-email.js";
import { emailToEnvelope } from "../../core/envelope.js";
import { createConnectorHealth } from "../base.js";

function escapeImapQuoted(value) {
  return String(value || "")
    .replace(/[\r\n]+/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\\"");
}

function encodeXoauth2(user, accessToken) {
  const safeUser = String(user || "").replace(/[\r\n]+/g, "");
  const safeToken = String(accessToken || "").replace(/[\r\n]+/g, "");
  return btoa(`user=${safeUser}\x01auth=Bearer ${safeToken}\x01\x01`);
}

export function extractImapLiteral(rawFetchResponse) {
  const bytes = rawFetchResponse instanceof Uint8Array
    ? rawFetchResponse
    : new TextEncoder().encode(String(rawFetchResponse || ""));
  const headerText = new TextDecoder("utf-8").decode(bytes);
  const match = headerText.match(/\{(\d+)\}\r?\n/);
  if (!match || match.index === undefined) return headerText;
  const prefixBytes = new TextEncoder().encode(headerText.slice(0, match.index + match[0].length)).byteLength;
  const size = Number(match[1]);
  if (!Number.isFinite(size) || size <= 0) return new TextDecoder("utf-8").decode(bytes.subarray(prefixBytes));
  return new TextDecoder("utf-8").decode(bytes.subarray(prefixBytes, prefixBytes + size));
}

function parseUidList(responseText) {
  const match = String(responseText || "").match(/\* SEARCH([ \d]*)/i);
  const rawList = match?.[1]?.trim();
  if (!rawList) return [];
  return rawList.split(/\s+/).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0);
}

function parseUidValidity(responseText) {
  const match = String(responseText || "").match(/UIDVALIDITY\s+(\d+)/i);
  return match ? Number(match[1]) : null;
}

function tagImapAuthError(err) {
  const msg = err instanceof Error ? err.message : String(err || "");
  if (/AUTHENTICATIONFAILED|invalid credentials|login failed|NO\s+\[AUTH|auth failed/i.test(msg)) {
    return Object.assign(err instanceof Error ? err : new Error(msg), { statusCode: 401, code: "auth_expired" });
  }
  return err;
}

export function createImapConnector(options = {}) {
  const {
    host,
    port = 993,
    tls = true,
    user,
    password = "",
    accessToken = "",
    vault = null,
    vaultScope = null,
    tokenManager = null,
    mailbox = "INBOX",
    folders = [],
    transportFactory,
    cursorStore = null,
    tenant,
    accountId = "default",
    maxBodyLength = 2000
  } = options;
  if (!host) throw new Error("createImapConnector: host is required");
  if (!user) throw new Error("createImapConnector: user is required");
  if (typeof transportFactory !== "function") throw new Error("createImapConnector: transportFactory is required");

  const activeMailboxes = Array.isArray(folders) && folders.length > 0
    ? folders.map((f) => String(f || "").trim()).filter(Boolean)
    : [mailbox || "INBOX"];
  const primaryMailbox = activeMailboxes[0] || "INBOX";
  const scope = { tenant, provider: "imap", accountId };
  const health = createConnectorHealth();
  let transport = null;
  let tagSeq = 0;

  const sendCmd = async (command) => {
    const tag = `A${++tagSeq}`;
    return transport.sendCommand(tag, command);
  };

  return {
    id: "imap",
    kind: "email",
    readOnly: true,
    health,
    async connect() {
      transport = await transportFactory({ host, port, tls });
      let effectiveAccessToken = accessToken;
      let effectivePassword = password;
      if (tokenManager) {
        effectiveAccessToken = await tokenManager.getAccessToken();
      } else if (vault && vaultScope && !effectiveAccessToken && !effectivePassword) {
        const stored = await vault.getSecret(vaultScope);
        effectiveAccessToken = stored?.accessToken || "";
        effectivePassword = stored?.password || "";
      }
      try {
        if (effectiveAccessToken) {
          await sendCmd(`AUTHENTICATE XOAUTH2 ${encodeXoauth2(user, effectiveAccessToken)}`);
        } else {
          await sendCmd(`LOGIN "${escapeImapQuoted(user)}" "${escapeImapQuoted(effectivePassword)}"`);
        }
      } catch (err) {
        throw tagImapAuthError(err);
      }
      const examineRes = await sendCmd(`EXAMINE "${escapeImapQuoted(primaryMailbox)}"`);
      health.setConnected(true);
      return { uidValidity: parseUidValidity(examineRes) };
    },
    async bootstrapCursor() {
      if (!transport) await this.connect();
      const examineRes = await sendCmd(`EXAMINE "${escapeImapQuoted(primaryMailbox)}"`);
      const uidValidity = parseUidValidity(examineRes);
      const searchRes = await sendCmd("UID SEARCH ALL");
      const uids = parseUidList(searchRes);
      const highestUid = uids.length > 0 ? Math.max(...uids) : 0;
      const cursor = { uidValidity, lastUid: highestUid };
      if (cursorStore) await cursorStore.setCursor(scope, cursor);
      return cursor;
    },
    async fetchRecent(limit = 3) {
      if (!transport) await this.connect();
      const examineRes = await sendCmd(`EXAMINE "${escapeImapQuoted(primaryMailbox)}"`);
      const uidValidity = parseUidValidity(examineRes);
      const searchRes = await sendCmd("UID SEARCH ALL");
      const max = Math.max(1, Math.min(10, Number(limit) || 3));
      const uids = parseUidList(searchRes).slice(-max).reverse();
      const envelopes = [];
      for (const uid of uids) {
        const rawResponse = await sendCmd(`UID FETCH ${uid} (BODY.PEEK[])`);
        const rawMime = extractImapLiteral(rawResponse);
        const parsed = await parseEmail(rawMime, { maxBodyLength });
        envelopes.push(emailToEnvelope({ ...parsed, messageId: parsed.messageId || `imap:${uidValidity || 0}:${uid}` }, { provider: "imap", accountId, maxBodyLength }));
      }
      return envelopes;
    },
    async syncNew() {
      if (!transport) await this.connect();
      const examineRes = await sendCmd(`EXAMINE "${escapeImapQuoted(primaryMailbox)}"`);
      const uidValidity = parseUidValidity(examineRes);
      const saved = cursorStore ? await cursorStore.getCursor(scope) : null;
      const lastUid = saved && (!uidValidity || saved.uidValidity === uidValidity) ? Number(saved.lastUid || 0) : 0;
      const searchRes = await sendCmd(`UID SEARCH UID ${lastUid + 1}:*`);
      const uids = parseUidList(searchRes).filter((u) => u > lastUid);
      const envelopes = [];
      let newestUid = lastUid;
      for (const uid of uids) {
        const rawResponse = await sendCmd(`UID FETCH ${uid} (BODY.PEEK[])`);
        const rawMime = extractImapLiteral(rawResponse);
        const parsed = await parseEmail(rawMime, { maxBodyLength });
        envelopes.push(emailToEnvelope({ ...parsed, messageId: parsed.messageId || `imap:${uidValidity || 0}:${uid}` }, { provider: "imap", accountId, maxBodyLength }));
        if (uid > newestUid) newestUid = uid;
      }
      const validityChanged = Boolean(saved && uidValidity && saved.uidValidity !== uidValidity);
      if (cursorStore && (uids.length > 0 || !saved || validityChanged)) {
        await cursorStore.setCursor(scope, { uidValidity, lastUid: newestUid });
      }
      health.recordEvent();
      return { envelopes, cursor: { uidValidity, lastUid: newestUid } };
    },
    async idleOnce(timeoutMs = 29 * 60 * 1000, idleOptions = {}) {
      if (!transport) await this.connect();
      return transport.idle ? transport.idle(timeoutMs, idleOptions) : false;
    },
    async disconnect() {
      if (transport) {
        try { await sendCmd("LOGOUT"); } catch { void 0; }
        if (typeof transport.close === "function") await transport.close();
        transport = null;
      }
      health.setConnected(false);
    }
  };
}

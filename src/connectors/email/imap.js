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

function hasMessageBody(fetchResponse) {
  return /\bBODY\[\]/i.test(String(fetchResponse || ""));
}

function resolveImapMailboxes(folders, mailbox) {
  if (typeof folders === "string") {
    const parsed = folders.split(",").map((f) => f.trim()).filter(Boolean);
    if (parsed.length > 0) return parsed;
  } else if (Array.isArray(folders)) {
    const parsed = folders.map((f) => String(f || "").trim()).filter(Boolean);
    if (parsed.length > 0) return parsed;
  }
  const fallback = String(mailbox || "INBOX").trim();
  return [fallback || "INBOX"];
}

function parseUidNext(responseText) {
  const match = String(responseText || "").match(/UIDNEXT\s+(\d+)/i);
  if (!match || !match[1]) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) && val >= 1 ? val : null;
}

function parseExistsCount(responseText) {
  const match = String(responseText || "").match(/^\*\s+(\d+)\s+EXISTS\b/im);
  if (!match || !match[1]) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) && val >= 0 ? val : null;
}

function maxUid(uids) {
  let highest = 0;
  for (const uid of uids) {
    if (uid > highest) highest = uid;
  }
  return highest;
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

  const activeMailboxes = resolveImapMailboxes(folders, mailbox);
  const primaryMailbox = activeMailboxes[0] || "INBOX";
  const scope = { tenant, provider: "imap", accountId };
  const health = createConnectorHealth();
  let transport = null;
  let tagSeq = 0;

  const sendCmd = async (command) => {
    const tag = `A${++tagSeq}`;
    return transport.sendCommand(tag, command);
  };

  const saveNewestCursor = async (examineRes) => {
    const uidValidity = parseUidValidity(examineRes);
    const uidNext = parseUidNext(examineRes);
    let lastUid = 0;
    if (uidNext !== null) {
      lastUid = uidNext - 1;
    } else if (parseExistsCount(examineRes) !== 0) {
      const searchRes = await sendCmd("UID SEARCH ALL");
      if (!/^\* SEARCH\b/im.test(String(searchRes))) throw new Error("IMAP server did not report its newest message");
      lastUid = maxUid(parseUidList(searchRes));
    }
    const cursor = { uidValidity, lastUid };
    if (cursorStore) await cursorStore.setCursor(scope, cursor);
    return cursor;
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
      return saveNewestCursor(await sendCmd(`EXAMINE "${escapeImapQuoted(primaryMailbox)}"`));
    },
    async fetchRecent(limit = 3) {
      if (!transport) await this.connect();
      const examineRes = await sendCmd(`EXAMINE "${escapeImapQuoted(primaryMailbox)}"`);
      const uidValidity = parseUidValidity(examineRes);
      const existsCount = parseExistsCount(examineRes);
      if (existsCount === 0) return [];
      const max = Math.max(1, Math.min(10, Number(limit) || 3));
      const searchCmd = existsCount !== null
        ? `UID SEARCH ${Math.max(1, existsCount - max + 1)}:${existsCount}`
        : "UID SEARCH ALL";
      const searchRes = await sendCmd(searchCmd);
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
      const saved = cursorStore ? await cursorStore.getCursor(scope) : null;
      const uidValidity = parseUidValidity(examineRes) || saved?.uidValidity || null;
      if (saved?.uidValidity && saved.uidValidity !== uidValidity) {
        return { envelopes: [], cursor: await saveNewestCursor(examineRes), rebootstrapped: true };
      }
      const lastUid = Number(saved?.lastUid || 0);
      const searchRes = await sendCmd(`UID SEARCH UID ${lastUid + 1}:*`);
      const uids = parseUidList(searchRes).filter((u) => u > lastUid);
      const envelopes = [];
      let newestUid = lastUid;
      for (const uid of uids) {
        const rawResponse = await sendCmd(`UID FETCH ${uid} (BODY.PEEK[])`);
        if (uid > newestUid) newestUid = uid;
        if (!hasMessageBody(rawResponse)) continue;
        const rawMime = extractImapLiteral(rawResponse);
        const parsed = await parseEmail(rawMime, { maxBodyLength });
        envelopes.push(emailToEnvelope({ ...parsed, messageId: parsed.messageId || `imap:${uidValidity || 0}:${uid}` }, { provider: "imap", accountId, maxBodyLength }));
      }
      if (cursorStore && (uids.length > 0 || !saved)) {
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

import { test } from "node:test";
import assert from "node:assert/strict";
import { createGmailConnector } from "../src/connectors/email/gmail.js";
import { createImapConnector } from "../src/connectors/email/imap.js";
import { createJmapConnector } from "../src/connectors/email/jmap.js";
import { createMsGraphConnector } from "../src/connectors/email/ms-graph.js";
import { createZohoConnector } from "../src/connectors/email/zoho.js";
import { classifySourceError } from "../src/core/email-sync.js";
import { createMemorySyncCursorStore } from "../src/core/sync-stores.js";

const tokenManager = { getAccessToken: async () => "token-synthetic" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const START = Date.now() - 60_000;

const HTTP_FAULTS = {
  "503": () => json({ error: { message: "backend unavailable" } }, 503),
  "429": () => json({ error: { message: "slow down" } }, 429),
  "403": () => json({ error: { message: "rate limit exceeded" } }, 403),
  "empty 200": () => json({}),
  "null 200": () => json(null),
  "HTML 200": () => new Response("<html>gateway</html>", { status: 200 }),
  "truncated 200": () => new Response("{\"value\":[{\"id\":", { status: 200 }),
  "network error": () => { throw new Error("socket closed"); }
};

const JMAP_FAULTS = {
  ...HTTP_FAULTS,
  "hollow method results": async (real) => {
    const body = await real.json();
    return json(body.methodResponses ? { methodResponses: body.methodResponses.map(([name, , id]) => [name, {}, id]) } : body);
  }
};

const IMAP_FAULTS = {
  "connection reset": () => { throw new Error("connection reset"); },
  "bare completion": (real) => (real.includes("BODY[]") ? real : "A OK completed")
};

function createMailbox() {
  const mail = [];
  const add = (subject, extra = {}) => mail.push({ seq: mail.length + 1, subject, at: START + mail.length * 1000, inbox: true, ...extra });
  const box = { mail, add, generation: 1, cursorAt: (seq) => box.generation * 1000 + seq, seqOf: (cursor) => Number(cursor) % 1000, rejects: (cursor) => Math.floor(Number(cursor) / 1000) !== box.generation };
  return box;
}

const messageId = (m) => `<${m.seq}@mail.example>`;
const bySeq = (box, id) => box.mail.find((m) => `m${m.seq}` === id);

function gmailServer(box) {
  return (url) => {
    if (url.pathname.endsWith("/profile")) return json({ historyId: String(box.cursorAt(box.mail.length)) });
    if (url.pathname.endsWith("/history")) {
      const startHistoryId = url.searchParams.get("startHistoryId");
      if (box.rejects(startHistoryId)) return json({ error: { message: "notFound" } }, 404);
      const since = box.seqOf(startHistoryId);
      const history = box.mail.filter((m) => m.seq > since).map((m) => ({ id: String(box.cursorAt(m.seq)), messagesAdded: [{ message: { id: `m${m.seq}` } }] }));
      return json({ historyId: String(box.cursorAt(box.mail.length)), ...(history.length ? { history } : {}) });
    }
    const m = bySeq(box, url.pathname.split("/").at(-1));
    if (!m || m.deleted) return json({ error: { message: "Requested entity was not found." } }, 404);
    const headers = [["Message-ID", messageId(m)], ["Subject", m.subject], ["From", "a@example.com"]].map(([name, value]) => ({ name, value }));
    return json({ id: `m${m.seq}`, labelIds: [m.inbox ? "INBOX" : "SPAM"], payload: { mimeType: "text/plain", headers, body: { data: btoa("body") } } });
  };
}

function graphServer(box) {
  return (url) => {
    const token = url.searchParams.get("token");
    if (token && box.rejects(token)) return json({ error: { code: "syncStateNotFound" } }, 410);
    const from = token ? box.seqOf(token) : box.mail.length;
    const page = box.mail.slice(from, from + 2);
    const next = from + page.length;
    const link = `https://graph.example/delta?token=${box.cursorAt(next)}`;
    const value = page.filter((m) => m.inbox).map((m) => (m.deleted
      ? { id: `m${m.seq}`, "@removed": { reason: "deleted" } }
      : { id: `m${m.seq}`, internetMessageId: messageId(m), subject: m.subject, from: { emailAddress: { address: "a@example.com" } }, body: { contentType: "text", content: "body" }, receivedDateTime: new Date(Date.now() + 1000).toISOString() }));
    return json({ value, [next < box.mail.length ? "@odata.nextLink" : "@odata.deltaLink"]: link });
  };
}

function jmapServer(box) {
  return (url, init) => {
    if (url.pathname.includes("well-known")) return json({ apiUrl: "https://jmap.example/api", primaryAccounts: { "urn:ietf:params:jmap:mail": "acc" } });
    const state = String(box.cursorAt(box.mail.length));
    let created = null;
    const methodResponses = JSON.parse(init.body).methodCalls.map(([name, args, id]) => {
      if (name === "Mailbox/query") return [name, { ids: ["inbox-id"] }, id];
      if (name === "Email/query") return [name, { ids: [], queryState: state }, id];
      if (name === "Email/changes") {
        if (box.rejects(args.sinceState)) return ["error", { type: "cannotCalculateChanges" }, id];
        created = box.mail.filter((m) => m.seq > box.seqOf(args.sinceState));
        return [name, { newState: state, created: created.map((m) => `m${m.seq}`) }, id];
      }
      if (args["#ids"] && !created) return ["error", { type: "invalidResultReference" }, id];
      const list = (created || []).filter((m) => !m.deleted).map((m) => ({
        id: `m${m.seq}`, messageId: [messageId(m)], subject: m.subject, from: [{ email: "a@example.com" }], mailboxIds: { [m.inbox ? "inbox-id" : "junk-id"]: true },
        textBody: [{ partId: "1" }], bodyValues: { 1: { value: "body" } }, receivedAt: new Date(m.at).toISOString()
      }));
      return [name, { state, list }, id];
    });
    return json({ methodResponses });
  };
}

function zohoServer(box) {
  return (url) => {
    if (url.pathname.endsWith("/accounts")) return json({ status: { code: 200 }, data: [{ accountId: "acc" }] });
    if (url.pathname.endsWith("/folders")) return json({ status: { code: 200 }, data: [{ folderId: "1", folderName: "Inbox", folderType: "Inbox" }] });
    if (url.pathname.endsWith("/content")) return json({ status: { code: 200 }, data: { content: "body" } });
    const start = Number(url.searchParams.get("start")) - 1;
    const rows = box.mail.filter((m) => m.inbox && !m.deleted).reverse().slice(start, start + Number(url.searchParams.get("limit")));
    return json({ status: { code: 200 }, data: rows.map((m) => ({ messageId: String(m.seq), folderId: "1", receivedTime: String(m.at), subject: m.subject, fromAddress: "a@example.com", summary: "body" })) });
  };
}

function imapServer(box, { reportsUidNext }) {
  return (command) => {
    if (command.startsWith("EXAMINE")) return `* ${box.mail.length} EXISTS\r\n* OK [UIDVALIDITY ${box.generation}]${reportsUidNext ? `\r\n* OK [UIDNEXT ${box.mail.length + 1}]` : ""}\r\nA OK EXAMINE completed`;
    if (command === "UID SEARCH ALL") return `* SEARCH ${box.mail.map((m) => m.seq).join(" ")}\r\nA OK SEARCH completed`;
    if (command.startsWith("UID SEARCH")) {
      const from = Number(command.match(/UID SEARCH UID (\d+)/)?.[1]);
      const uids = box.mail.filter((m) => m.seq >= from).map((m) => m.seq);
      return `* SEARCH ${(uids.length ? uids : [box.mail.length]).join(" ")}\r\nA OK SEARCH completed`;
    }
    if (command.startsWith("UID FETCH")) {
      const m = box.mail[Number(command.split(" ")[2]) - 1];
      if (m.deleted) return "A OK FETCH completed";
      const raw = `Message-ID: ${messageId(m)}\r\nSubject: ${m.subject}\r\nFrom: a@example.com\r\n\r\nbody`;
      return `* ${m.seq} FETCH (UID ${m.seq} BODY[] {${raw.length}}\r\n${raw})\r\nA OK FETCH completed`;
    }
    return "A OK done";
  };
}

const httpConnector = (create, server, method, faults = HTTP_FAULTS) => ({
  faults,
  open(box, cursorStore, intercept) {
    const respond = server(box);
    const connector = create({ tokenManager, cursorStore, accountId: "acc", fetch: async (url, init) => intercept(() => respond(new URL(url), init)) });
    return { bootstrap: () => connector.bootstrapCursor(), sync: () => connector[method]() };
  }
});

const imapConnector = (serverOptions) => ({
  faults: IMAP_FAULTS,
  open(box, cursorStore, intercept) {
    const respond = imapServer(box, serverOptions);
    const transportFactory = async () => ({ sendCommand: async (_tag, command) => intercept(() => respond(command)) });
    const connector = createImapConnector({ host: "imap.example", user: "a@example.com", password: "synthetic", accountId: "acc", cursorStore, transportFactory });
    return { bootstrap: () => connector.bootstrapCursor(), sync: () => connector.syncNew() };
  }
});

const CONNECTORS = {
  gmail: httpConnector(createGmailConnector, gmailServer, "syncHistory"),
  ms_graph: httpConnector(createMsGraphConnector, graphServer, "syncDelta"),
  jmap: httpConnector((options) => createJmapConnector({ ...options, origin: "https://jmap.example" }), jmapServer, "syncChanges", JMAP_FAULTS),
  zoho: httpConnector(createZohoConnector, zohoServer, "syncNew"),
  imap: imapConnector({ reportsUidNext: true }),
  "imap without UIDNEXT": imapConnector({ reportsUidNext: false })
};

async function startSession(name) {
  const box = createMailbox();
  const cursorStore = createMemorySyncCursorStore();
  const delivered = new Map();
  const hook = { count: 0, failAt: -1, faultCount: 1, fault: null };
  const intercept = async (real) => {
    const index = hook.count++;
    const response = await real();
    return hook.failAt >= 0 && index >= hook.failAt && index < hook.failAt + hook.faultCount ? hook.fault(response) : response;
  };
  const open = () => CONNECTORS[name].open(box, cursorStore, intercept);
  const collect = async (connection) => {
    const { envelopes } = await connection.sync();
    for (const envelope of envelopes) {
      const ids = delivered.get(envelope.subject) || new Set();
      delivered.set(envelope.subject, ids.add(envelope.messageId));
    }
  };
  box.add("old");
  await open().bootstrap();
  return { box, hook, open, collect, delivered };
}

const NEW_MAIL = ["one", "two", "three"];

for (const [name, { faults }] of Object.entries(CONNECTORS)) {
  for (const restart of [true, false]) {
    test(`${name} loses, blanks and floods no mail when any one reply in a sync fails (${restart ? "after a restart" : "same connection"})`, async () => {
      const healthy = await startSession(name);
      for (const subject of NEW_MAIL) healthy.box.add(subject);
      healthy.hook.count = 0;
      await healthy.collect(healthy.open());
      const requests = healthy.hook.count;
      assert.ok(requests > 0);
      assert.deepEqual([...healthy.delivered.keys()], NEW_MAIL);

      for (const [label, fault] of Object.entries(faults)) {
        for (let failAt = 0; failAt < requests; failAt++) {
          const session = await startSession(name);
          for (const subject of NEW_MAIL) session.box.add(subject);
          if (!name.startsWith("imap")) session.box.add("junk", { inbox: false });
          Object.assign(session.hook, { count: 0, failAt, fault });
          let connection = session.open();
          await session.collect(connection).catch(() => void 0);
          session.hook.failAt = -1;
          if (restart) connection = session.open();
          await session.collect(connection);
          await session.collect(connection);
          const where = `${label} at request ${failAt + 1}/${requests}`;
          assert.deepEqual([...session.delivered.keys()].sort(), [...NEW_MAIL].sort(), where);
          for (const [subject, ids] of session.delivered) assert.equal(ids.size, 1, `${where}: ${subject} changed identity`);
        }
      }
    });
  }

  test(`${name} starts from the newest mail when the server forgets its cursor`, async () => {
    const session = await startSession(name);
    session.box.generation++;
    await session.collect(session.open());
    assert.deepEqual([...session.delivered.keys()], []);
    session.box.add("after");
    await session.collect(session.open());
    assert.deepEqual([...session.delivered.keys()], ["after"]);
  });

  test(`${name} never replays old mail when recovering a forgotten cursor is interrupted`, async () => {
    const expire = async () => {
      const session = await startSession(name);
      session.box.generation++;
      session.hook.count = 0;
      return session;
    };
    const healthy = await expire();
    await healthy.collect(healthy.open());
    for (const [label, fault] of Object.entries(faults)) {
      for (let failAt = 0; failAt < healthy.hook.count; failAt++) {
        for (const faultCount of [1, 2]) {
          const session = await expire();
          Object.assign(session.hook, { failAt, faultCount, fault });
          await session.collect(session.open()).catch(() => void 0);
          session.hook.failAt = -1;
          await session.collect(session.open());
          session.box.add("after");
          await session.collect(session.open());
          assert.deepEqual([...session.delivered.keys()], ["after"], `${label} x${faultCount} at request ${failAt + 1}`);
        }
      }
    }
  });

  test(`${name} skips a message deleted before it is read and keeps the ones behind it`, async () => {
    const session = await startSession(name);
    session.box.add("gone", { deleted: true });
    session.box.add("kept");
    await session.collect(session.open());
    assert.deepEqual([...session.delivered.keys()], ["kept"]);
    await session.collect(session.open());
    assert.deepEqual([...session.delivered.keys()], ["kept"]);
  });

  if (!name.startsWith("imap")) {
    test(`${name} asks for a reconnect only when its own credentials are rejected`, async () => {
      for (const [status, expected] of [[401, "auth_expired"], [429, "rate_limited"], [503, "error"]]) {
        const session = await startSession(name);
        session.box.add("one");
        Object.assign(session.hook, { count: 0, failAt: 0, fault: () => json({ error: { message: "synthetic" } }, status) });
        const error = await session.collect(session.open()).then(() => null, (err) => err);
        assert.equal(classifySourceError(error).status, expected, String(status));
      }
    });
  }
}

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { syncEmailSource, runScheduledEmailSync } from "../src/core/email-sync.js";
import { getAiOutageState, recordAiFailure } from "../src/core/ai-outage.js";
import { listEmailSources, saveSourceCredentials, upsertEmailSource, updateEmailSourceMetadata } from "../src/core/email-sources.js";
import { createDeferrableCursorStore, createStoreBackedSyncCursorStore } from "../src/core/sync-stores.js";
import { createMemoryStore } from "../src/core/store.js";
import { createGmailConnector } from "../src/connectors/email/gmail.js";
import { createZohoConnector } from "../src/connectors/email/zoho.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const tenant = { orgId: "default", userId: "default", accountId: "default" };
const settings = { aiProvider: "openai", aiModels: "m", aiApiKey: "k", summarize: false, notifyOnError: true };
const answer = (content) => new Response(JSON.stringify({ choices: [{ message: { content } }] }));
const good = '{"is_urgent":false,"account_type":"OTHER","reason":"r"}';
const DAY = 24 * 60 * 60 * 1000;

async function setup() {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  await upsertEmailSource(env, { id: "s1", connectorType: "imap", label: "Test", email: "a@example.com" }, tenant);
  const persisted = createStoreBackedSyncCursorStore(store);
  const cursorWrites = [];
  const cursors = createDeferrableCursorStore({ ...persisted, setCursor: async (key, value) => { cursorWrites.push(value); return persisted.setCursor(key, value); } });
  const scope = { tenant, provider: "imap", accountId: "s1" };
  await persisted.setCursor(scope, { lastUid: 0 });
  const mail = [{ kind: "email", messageId: "<1@x>", subject: "one", bodyText: "b", sender: { address: "x@example.com" }, source: { kind: "email", provider: "imap" } }];
  const connector = {
    cursorStage: cursors,
    async syncNew() {
      const { lastUid } = await cursors.getCursor(scope);
      const envelopes = mail.slice(lastUid);
      await cursors.setCursor(scope, { lastUid: mail.length });
      return { envelopes };
    }
  };
  const alerts = [];
  const sync = async (now = Date.now()) => {
    const [source] = await listEmailSources(env, tenant);
    return syncEmailSource(source, env, { connector, settings, now, dispatchNotifications: async (_e, payload) => { alerts.push(payload); } });
  };
  const current = async () => (await listEmailSources(env, tenant))[0];
  const addMail = (...subjects) => {
    for (const subject of subjects) mail.push({ ...mail[0], messageId: `<${subject}@x>`, subject });
  };
  return { env, mail, addMail, sync, alerts, current, cursorWrites, cursor: () => persisted.getCursor(scope) };
}

for (const [status, message] of [[401, "Unauthorized"], [429, "Too Many Requests"]]) {
  test(`AI ${status} during sync leaves the mailbox connected and retries the message`, async () => {
    const { sync, alerts, current, cursor } = await setup();
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message } }), { status });
    await sync();
    await sync();
    const paused = await current();
    assert.equal(paused.status, "connected");
    assert.equal(paused.paused, false);
    assert.equal((await cursor()).lastUid, 0);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /AI provider.*OpenAI/i);
    assert.doesNotMatch(alerts[0].message, /Sign In to Email/);
    globalThis.fetch = async () => answer(good);
    const recovered = await sync();
    assert.equal(recovered.newCount, 1);
    assert.equal((await cursor()).lastUid, 1);
    assert.equal((await current()).lastError, null);
  });
}

test("unusable model output alerts without blocking the mailbox cursor", async () => {
  const { sync, alerts, current, cursor } = await setup();
  globalThis.fetch = async () => answer("not json, unauthorized");
  await sync();
  assert.equal((await current()).status, "connected");
  assert.equal((await cursor()).lastUid, 1);
  assert.equal(alerts.length, 1);
});

test("the cursor is released after a week of AI failures", async () => {
  const { sync, cursor } = await setup();
  globalThis.fetch = async () => new Response("down", { status: 503 });
  const start = Date.now();
  await sync(start);
  assert.equal((await cursor()).lastUid, 0);
  for (let elapsed = 0.8; elapsed < 8; elapsed += 0.8) await sync(start + elapsed * DAY);
  assert.equal((await cursor()).lastUid, 1);
});

test("a mailbox paused by the old AI misclassification resumes on its own", async () => {
  const { env, current, sync } = await setup();
  await updateEmailSourceMetadata(env, "s1", { status: "auth_expired", paused: true, lastError: "All models failed. Details: m: OpenAI-compatible error (401)" }, tenant);
  globalThis.fetch = async () => answer(good);
  await sync();
  const healed = await current();
  assert.equal(healed.status, "connected");
  assert.equal(healed.paused, false);
  assert.equal((await runScheduledEmailSync(env, { tenantFilter: tenant, connector: { syncNew: async () => ({ envelopes: [] }) }, settings, force: true })).skipped, 0);
});

const failWith = (status) => async () => new Response("down", { status });

test("repeated failing polls write neither the cursor nor the mailbox record again", async () => {
  const { env, sync, cursorWrites } = await setup();
  globalThis.fetch = failWith(503);
  const start = Date.now();
  await sync(start);
  const store = env.SETTINGS_STORE;
  const writes = [];
  env.SETTINGS_STORE = { ...store, putJson: async (key, value, options) => { writes.push(key); return store.putJson(key, value, options); } };
  await sync(start + 120000);
  assert.deepEqual(writes, []);
  assert.deepEqual(cursorWrites, []);
});

test("messages the model cannot classify do not block the ones behind them", async () => {
  const { addMail, sync, cursor } = await setup();
  addMail("two", "three", "four");
  globalThis.fetch = async (_url, init) => answer(init.body.includes("four") ? good : "garbage");
  const result = await sync();
  assert.equal(result.newCount, 1);
  assert.equal((await cursor()).lastUid, 4);
});

test("a partial failure retries only the failed message", async () => {
  const { addMail, sync, cursor } = await setup();
  addMail("two");
  globalThis.fetch = async (_url, init) => (init.body.includes("two") ? new Response("busy", { status: 429 }) : answer(good));
  assert.equal((await sync()).newCount, 1);
  assert.equal((await cursor()).lastUid, 0);
  globalThis.fetch = async () => answer(good);
  assert.equal((await sync()).newCount, 1);
  assert.equal((await cursor()).lastUid, 2);
});

test("an old finished outage does not cancel the retry of a new one", async () => {
  const { addMail, sync, cursor } = await setup();
  globalThis.fetch = failWith(503);
  const start = Date.now();
  for (let elapsed = 0; elapsed < 8; elapsed += 0.8) await sync(start + elapsed * DAY);
  assert.equal((await cursor()).lastUid, 1);
  addMail("two");
  await sync(start + 30 * DAY);
  assert.equal((await cursor()).lastUid, 1);
});

test("a healed mailbox stays unpaused when its first sync hits a network error", async () => {
  const { env, current } = await setup();
  await updateEmailSourceMetadata(env, "s1", { status: "auth_expired", paused: true, lastError: "All models failed. Details: m: 401" }, tenant);
  await syncEmailSource(await current(), env, { connector: { syncNew: async () => { throw new Error("socket closed"); } }, settings });
  assert.equal((await current()).paused, false);
});

test("a long-lived worker holding a stale source record alerts once", async () => {
  const { env, current, alerts } = await setup();
  const stale = await current();
  globalThis.fetch = failWith(503);
  const connector = { syncNew: async () => ({ envelopes: [{ messageId: "<9@x>", subject: "s", bodyText: "b", source: { kind: "email", provider: "imap" } }] }) };
  const options = { connector, settings, keepConnected: true, dispatchNotifications: async (_e, payload) => { alerts.push(payload); } };
  await syncEmailSource(stale, env, options);
  await syncEmailSource(stale, env, options);
  assert.equal(alerts.length, 1);
});

test("overlapping syncs during recovery alert once per message", async () => {
  const { env, current } = await setup();
  await updateEmailSourceMetadata(env, "s1", { aiFailingSince: new Date().toISOString(), aiLastFailureAt: new Date().toISOString() }, tenant);
  const pushes = [];
  globalThis.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return answer('{"is_urgent":true,"account_type":"WORK","reason":"r"}');
  };
  const envelope = { messageId: "<7@x>", subject: "s", bodyText: "b", source: { kind: "email", provider: "imap" } };
  const source = await current();
  const run = () => syncEmailSource(source, env, { connector: { syncNew: async () => ({ envelopes: [envelope] }) }, settings, dispatchNotifications: async (_e, payload) => { pushes.push(payload); } });
  await Promise.all([run(), run()]);
  await run();
  assert.equal(pushes.length, 1);
});

test("messages the provider always rejects do not stall newer mail", async () => {
  const { addMail, sync, cursor } = await setup();
  addMail("two", "three", "four");
  globalThis.fetch = async (_url, init) => (init.body.includes("four") ? answer(good) : new Response("blocked", { status: 400 }));
  assert.equal((await sync()).newCount, 1);
  assert.equal((await cursor()).lastUid, 0);
});

test("a built-in connector keeps its cursor when the AI provider fails", async () => {
  const store = createMemoryStore();
  const transport = {
    async sendCommand(_tag, command) {
      if (command.startsWith("EXAMINE")) return "* OK [UIDVALIDITY 1]\r\nA OK";
      if (command.startsWith("UID SEARCH")) return "* SEARCH 5\r\nA OK";
      if (command.startsWith("UID FETCH")) {
        const mime = "Subject: hi\r\nMessage-ID: <5@x>\r\n\r\nbody";
        return `* 5 FETCH (BODY[] {${mime.length}}\r\n${mime})\r\nA OK`;
      }
      return "A OK";
    },
    close() {}
  };
  const env = { SETTINGS_STORE: store, SECRET_VAULT_KEY: "synthetic", IMAP_TRANSPORT_FACTORY: async () => transport };
  await upsertEmailSource(env, { id: "s1", connectorType: "imap", label: "Test", email: "a@example.com", host: "imap.example.com" }, tenant);
  await saveSourceCredentials(env, "s1", { password: "synthetic" }, tenant);
  const cursors = createStoreBackedSyncCursorStore(store);
  const scope = { tenant, provider: "imap", accountId: "s1" };
  await cursors.setCursor(scope, { uidValidity: 1, lastUid: 4 });
  globalThis.fetch = failWith(401);
  const [source] = await listEmailSources(env, tenant);
  await syncEmailSource(source, env, { settings, dispatchNotifications: async () => {} });
  assert.equal((await cursors.getCursor(scope)).lastUid, 4);
  globalThis.fetch = async () => answer(good);
  const [again] = await listEmailSources(env, tenant);
  assert.equal((await syncEmailSource(again, env, { settings, dispatchNotifications: async () => {} })).newCount, 1);
  assert.equal((await cursors.getCursor(scope)).lastUid, 5);
});

test("gmail never moves its cursor past history it has not read", async () => {
  const cursors = createStoreBackedSyncCursorStore(createMemoryStore());
  const scope = { tenant, provider: "gmail", accountId: "g" };
  const history = Array.from({ length: 60 }, (_, i) => ({ id: String(101 + i), messagesAdded: [{ message: { id: `m${i}` } }] }));
  const fetched = async (records, more) => {
    const reply = async (url) => new Response(JSON.stringify(String(url).includes("/history?")
      ? { history: records, historyId: "999", ...(more ? { nextPageToken: "p2" } : {}) }
      : { id: "x", payload: { headers: [] } }));
    await cursors.setCursor(scope, { historyId: "100" });
    const scoped = createGmailConnector({ tokenManager: { getAccessToken: async () => "t" }, cursorStore: cursors, tenant, accountId: "g", fetch: reply });
    const result = await scoped.syncHistory();
    return { count: result.envelopes.length, cursor: (await cursors.getCursor(scope)).historyId };
  };
  assert.deepEqual(await fetched(history, false), { count: 40, cursor: "140" });
  assert.deepEqual(await fetched(history.slice(0, 2), true), { count: 2, cursor: "102" });
  assert.deepEqual(await fetched(history.slice(0, 2), false), { count: 2, cursor: "999" });
});

test("zoho holds its cursor during an AI outage and drains >25 messages without skipping", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  await upsertEmailSource(env, { id: "z1", connectorType: "zoho", label: "Zoho", email: "a@example.com" }, tenant);
  const persisted = createStoreBackedSyncCursorStore(store);
  const cursors = createDeferrableCursorStore(persisted);
  const scope = { tenant, provider: "zoho", accountId: "z1" };
  await persisted.setCursor(scope, { receivedTime: 1000, messageId: "100" });

  const newMsgs = Array.from({ length: 60 }, (_, i) => ({
    messageId: String(101 + i),
    folderId: "f1",
    receivedTime: 2001 + i,
    fromAddress: "sender@example.com",
    subject: `zmsg-${101 + i}`,
    summary: "b"
  }));
  const allMsgs = [
    ...newMsgs.slice().reverse(),
    { messageId: "100", folderId: "f1", receivedTime: 1000, fromAddress: "sender@example.com", subject: "old", summary: "b" }
  ];
  const zohoFetch = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith("/accounts")) return new Response(JSON.stringify({ data: [{ accountId: "za1" }] }));
    if (parsed.pathname.endsWith("/folders")) return new Response(JSON.stringify({ data: [{ folderId: "f1", folderName: "INBOX", folderType: "Inbox" }] }));
    if (parsed.pathname.endsWith("/content")) return new Response(JSON.stringify({ data: { content: "body" } }));
    if (parsed.pathname.endsWith("/messages/view")) {
      const start = Number(parsed.searchParams.get("start") || 1);
      const limit = Number(parsed.searchParams.get("limit") || 10);
      const offset = Math.max(0, start - 1);
      return new Response(JSON.stringify({ data: allMsgs.slice(offset, offset + limit) }));
    }
    return new Response(JSON.stringify({ data: [] }));
  };
  const connector = Object.assign(
    createZohoConnector({ tokenManager: { getAccessToken: async () => "t" }, cursorStore: cursors, tenant, accountId: "z1", fetch: zohoFetch }),
    { cursorStage: cursors }
  );
  const runSync = async () => {
    const [source] = await listEmailSources(env, tenant);
    return syncEmailSource(source, env, { connector, settings, dispatchNotifications: async () => {} });
  };

  globalThis.fetch = failWith(503);
  await runSync();
  const held = await persisted.getCursor(scope);
  assert.equal(held.receivedTime, 1000);
  assert.equal(held.messageId, "100");

  const triagedIds = [];
  globalThis.fetch = async (_url, init) => {
    const match = String(init?.body || "").match(/zmsg-(\d+)/);
    if (match?.[1]) triagedIds.push(match[1]);
    return answer(good);
  };
  const recovered1 = await runSync();
  assert.equal(recovered1.newCount, 40);
  const cursor1 = await persisted.getCursor(scope);
  assert.equal(cursor1.receivedTime, 2040);
  assert.equal(cursor1.messageId, "140");

  const recovered2 = await runSync();
  assert.equal(recovered2.newCount, 20);
  const cursor2 = await persisted.getCursor(scope);
  assert.equal(cursor2.receivedTime, 2060);
  assert.equal(cursor2.messageId, "160");

  assert.equal(triagedIds.length, 60);
  assert.equal(new Set(triagedIds).size, 60);
  assert.deepEqual(triagedIds, newMsgs.map((m) => m.messageId));
});

test("a rejected dedupe write does not abort the batch or drop the alert", async () => {
  const { env, current } = await setup();
  const pushes = [];
  globalThis.fetch = async () => answer('{"is_urgent":true,"account_type":"WORK","reason":"r"}');
  const reject = async () => { throw new Error("429 Too Many Requests"); };
  const envelopes = ["<a@x>", "<b@x>"].map((messageId) => ({ messageId, subject: "s", bodyText: "b", source: { kind: "email", provider: "imap" } }));
  const result = await syncEmailSource(await current(), env, {
    connector: { syncNew: async () => ({ envelopes }) },
    settings,
    dedupeStore: { has: async () => false, mark: reject, checkAndMark: reject, delete: reject },
    dispatchNotifications: async (_e, payload) => { pushes.push(payload); }
  });
  assert.equal(result.newCount, 2);
  assert.equal(pushes.length, 2);
});

test("Stage 1 decision during mailbox sync does not clear an active LLM outage", async () => {
  const { env, current } = await setup();
  const alerts = [];
  const dispatch = async (_e, payload) => { alerts.push(payload); };
  const err = Object.assign(new Error("503 down"), { code: "ai_unavailable", provider: "openai" });
  await recordAiFailure(env, err, settings, { tenant, dispatchNotifications: dispatch });
  assert.equal(alerts.length, 1);
  assert.ok(await getAiOutageState(env, tenant));

  const decisionOnlySettings = {
    ...settings,
    cascade: { enabled: true, decisionProvider: "local-decision", decisionModel: "heuristic-v1", lowThreshold: 0.3, highThreshold: 0.75 }
  };
  const newsletterEnvelope = {
    kind: "email",
    messageId: "<promo-stage1@x>",
    subject: "Weekly newsletter sale discount",
    bodyText: "Unsubscribe from this promo newsletter anytime.",
    sender: { address: "news@example.com" },
    source: { kind: "email", provider: "imap" }
  };
  const syncRes = await syncEmailSource(await current(), env, {
    connector: { syncNew: async () => ({ envelopes: [newsletterEnvelope] }) },
    settings: decisionOnlySettings,
    dispatchNotifications: dispatch
  });
  assert.equal(syncRes.newCount, 1);
  assert.ok(await getAiOutageState(env, tenant));
  assert.equal(alerts.length, 1);
});

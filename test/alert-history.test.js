import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/app.js";
import { ALERT_HISTORY_LIMIT, clearAlertHistory, createAlertId, getAlert, listAlerts, recordAlert } from "../src/core/alert-history.js";
import { createRbacAuthProvider } from "../src/core/auth-provider.js";
import { syncEmailSource } from "../src/core/email-sync.js";
import { dispatchNotifications, getSettings, saveSettings } from "../src/core/settings.js";
import { createKvStore, createMemoryStore } from "../src/core/store.js";
import { createSqlStore } from "../src/core/stores/sql.js";
import { triageEnvelope } from "../src/core/triage.js";
import { createDenoHandler, createDenoKvStore } from "../src/runtimes/deno.js";
import { createNodeSqliteStore } from "../src/runtimes/sqlite-store.js";
import { createVercelHandler } from "../src/runtimes/vercel.js";
import { createFileStore } from "../src/server.js";
import worker from "../src/worker.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TENANT = { orgId: "default", userId: "default", accountId: "default" };
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function createKvNamespace() {
  const values = new Map();
  const puts = [];
  return {
    values,
    puts,
    get: async (key, type) => (values.has(key) ? (type === "json" ? JSON.parse(values.get(key)) : values.get(key)) : null),
    put: async (key, value) => { puts.push(key); values.set(key, value); },
    delete: async (key) => { values.delete(key); },
    list: async ({ prefix, cursor }) => {
      const names = [...values.keys()].filter((key) => key.startsWith(prefix)).sort(compare);
      const start = Number(cursor || 0);
      const complete = start + 100 >= names.length;
      return { keys: names.slice(start, start + 100).map((name) => ({ name })), list_complete: complete, ...(complete ? {} : { cursor: String(start + 100) }) };
    }
  };
}

function createDenoKv() {
  const values = new Map();
  return {
    get: async (key) => ({ key, value: values.get(key.join("/")) ?? null }),
    set: async (key, value) => {
      values.set(key.join("/"), structuredClone(value));
    },
    delete: async (key) => { values.delete(key.join("/")); },
    async *list({ start, end }) {
      const names = [...values.keys()].filter((key) => key >= start.join("/") && key < end.join("/")).sort(compare);
      for (const name of names) yield { key: name.split("/"), value: values.get(name) };
    }
  };
}

function createUpstashFetch() {
  const sorted = new Map();
  const strings = new Map();
  const commands = [];
  const inRange = (member, min, max) => (min === "-" || member >= min.slice(1)) && (max === "+" || member <= max.slice(1));
  const run = ([name, key, ...args]) => {
    const members = sorted.get(key) || [];
    if (name === "ZADD") { sorted.set(key, [...new Set([...members, args[1]])].sort(compare)); return 1; }
    if (name === "ZREMRANGEBYRANK") { sorted.set(key, members.slice(0, Number(args[0]))); return 0; }
    if (name === "ZRANGEBYLEX") return members.filter((m) => inRange(m, args[0], args[1])).slice(0, Number(args[4]));
    if (name === "DEL") return Number(sorted.delete(key));
    if (name === "GET") return strings.get(key) ?? null;
    if (name === "SET") { strings.set(key, args[0]); return "OK"; }
    throw new Error(`unexpected synthetic command ${name}`);
  };
  return {
    commands,
    fetch: async (_url, init) => {
      const command = JSON.parse(init.body);
      commands.push(command);
      return new Response(JSON.stringify({ result: run(command) }));
    }
  };
}

const UPSTASH = { UPSTASH_REDIS_REST_URL: "https://redis.example.com", UPSTASH_REDIS_REST_TOKEN: "synthetic" };

async function withFetch(mock, fn) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock;
  try { return await fn(); } finally { globalThis.fetch = realFetch; }
}

const STORAGE = {
  memory: async (fn) => fn({ SETTINGS_STORE: createMemoryStore() }),
  file: async (fn) => {
    const dir = mkdtempSync(path.join(tmpdir(), "alert-history-"));
    try { await fn({ SETTINGS_STORE: createFileStore(path.join(dir, "data.json")) }); } finally { rmSync(dir, { recursive: true, force: true }); }
  },
  "Cloudflare KV": async (fn) => fn({ SETTINGS_KV: createKvNamespace() }),
  "Deno KV": async (fn) => fn({ SETTINGS_STORE: createDenoKvStore(createDenoKv()) }),
  SQLite: async (fn) => {
    const store = await createNodeSqliteStore(":memory:");
    try { await fn({ SETTINGS_STORE: store }); } finally { store.close(); }
  },
  "SQLite store created by an older release": async (fn) => {
    const { alertHistory: _unknown, ...olderStore } = await createNodeSqliteStore(":memory:");
    try { await fn({ SETTINGS_STORE: olderStore }); } finally { olderStore.close(); }
  },
  D1: async (fn) => {
    const { db, close } = await createNodeSqliteStore(":memory:");
    const prepare = (sql) => ({
      bind: (...params) => ({
        run: async () => db.prepare(sql).run(...params),
        first: async () => db.prepare(sql).get(...params) ?? null,
        all: async () => ({ results: db.prepare(sql).all(...params) })
      })
    });
    try { await fn({ SETTINGS_DB: { prepare } }); } finally { close(); }
  },
  Postgres: async (fn) => {
    const { db, close } = await createNodeSqliteStore(":memory:");
    const query = async (sql, params) => {
      assert.ok(!sql.includes("?"));
      return { rows: db.prepare(sql.replace(/\$\d+/g, "?")).all(...params) };
    };
    try { await fn({ SETTINGS_STORE: createSqlStore({ query }, { dialect: "postgres" }) }); } finally { close(); }
  },
  Upstash: async (fn) => withFetch(createUpstashFetch().fetch, () => fn(UPSTASH))
};

const payloadAt = (index) => ({
  alertId: createAlertId(1700000000000 + index), sentAt: new Date(1700000000000 + index).toISOString(), title: `Alert ${index}`,
  message: "m", body: `body ${index}`, sourceKind: "email", triagePriority: 2, isUrgent: true
});

for (const [name, withStorage] of Object.entries(STORAGE)) {
  test(`${name} keeps the newest 200 alerts and pages through each once while new ones arrive`, () => withStorage(async (env) => {
    const payloads = Array.from({ length: ALERT_HISTORY_LIMIT + 1 }, (_, i) => payloadAt(i));
    for (const payload of payloads) assert.equal(await recordAlert(env, TENANT, { alertHistory: "all" }, payload), true);
    assert.equal(await getAlert(env, TENANT, payloads[0].alertId), null);
    assert.equal((await getAlert(env, TENANT, payloads[1].alertId)).body, "body 1");

    const first = await listAlerts(env, TENANT, { limit: 30 });
    assert.equal(first.alerts[0].title, "Alert 200");
    const second = await listAlerts(env, TENANT, { limit: 30, cursor: first.nextCursor });
    await recordAlert(env, TENANT, { alertHistory: "all" }, payloadAt(500));
    const titles = [...first.alerts, ...second.alerts].map((a) => a.title);
    let cursor = second.nextCursor;
    while (cursor) {
      const page = await listAlerts(env, TENANT, { limit: 30, cursor });
      titles.push(...page.alerts.map((a) => a.title));
      cursor = page.nextCursor;
    }
    assert.deepEqual(titles, Array.from({ length: 199 }, (_, i) => `Alert ${200 - i}`));
    assert.equal(await getAlert(env, { orgId: "other" }, payloads[200].alertId), null);
    assert.deepEqual((await listAlerts(env, { orgId: "other" })).alerts, []);
  }));

  test(`${name} deletes every saved alert for one tenant only, and keeps working afterwards`, () => withStorage(async (env) => {
    const neighbours = [{ orgId: "default", userId: "someone-else" }, { orgId: "other", userId: "default" }];
    await clearAlertHistory(env, TENANT);
    for (const tenant of neighbours) await recordAlert(env, tenant, {}, payloadAt(1));
    const ids = [];
    for (let i = 0; i < 130; i++) {
      const payload = payloadAt(i);
      ids.push(payload.alertId);
      await recordAlert(env, TENANT, {}, payload);
    }
    await clearAlertHistory(env, TENANT);
    await clearAlertHistory(env, TENANT);
    assert.deepEqual(await listAlerts(env, TENANT), { alerts: [], nextCursor: null });
    for (const id of ids) assert.equal(await getAlert(env, TENANT, id), null);
    for (const tenant of neighbours) assert.equal((await listAlerts(env, tenant)).alerts.length, 1);
    await recordAlert(env, TENANT, {}, payloadAt(500));
    assert.deepEqual((await listAlerts(env, TENANT)).alerts.map((a) => a.title), ["Alert 500"]);
  }));

  test(`${name} never mixes alerts of users whose IDs overlap in storage keys`, () => withStorage(async (env) => {
    const nested = { orgId: "default", userId: "default:alert" };
    for (let i = 0; i < 3; i++) await recordAlert(env, nested, {}, payloadAt(i));
    for (let i = 0; i < ALERT_HISTORY_LIMIT; i++) await recordAlert(env, TENANT, {}, payloadAt(1000 + i));
    let cursor = "";
    do {
      const page = await listAlerts(env, TENANT, { cursor });
      assert.ok(page.alerts.every((a) => Number(a.title.slice(6)) >= 1000));
      cursor = page.nextCursor;
    } while (cursor);
    await clearAlertHistory(env, TENANT);
    assert.equal((await listAlerts(env, TENANT)).alerts.length, 0);
    assert.equal((await listAlerts(env, nested)).alerts.length, 3);
  }));

  test(`${name} stays consistent when an alert is saved during a delete`, () => withStorage(async (env) => {
    for (let i = 0; i < 5; i++) await recordAlert(env, TENANT, {}, payloadAt(i));
    const late = payloadAt(500);
    await Promise.all([clearAlertHistory(env, TENANT), recordAlert(env, TENANT, {}, late)]);
    const listed = (await listAlerts(env, TENANT)).alerts.map((a) => a.alertId);
    assert.deepEqual(listed, await getAlert(env, TENANT, late.alertId) ? [late.alertId] : []);
  }));

  test(`${name} keeps alerts that arrive together`, () => withStorage(async (env) => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => recordAlert(env, TENANT, {}, payloadAt(i))));
    assert.equal((await listAlerts(env, TENANT)).alerts.length, 12);
  }));
}

const settingsWith = (rules, extra = {}) => ({ maxBodyLength: 2000, rules, ...extra });
const message = (subject, id) => ({ source: { kind: "email", provider: "email" }, from: "Alice <alice@example.com>", subject, body: "b".repeat(900), messageId: id });
const URGENT = { urgentKeywords: ["outage"], ignoreKeywords: ["newsletter"] };

test("on KV alone 100 skipped messages write nothing and one sent alert writes once", async () => {
  const kv = createKvNamespace();
  const env = { SETTINGS_KV: kv };
  for (let i = 0; i < 100; i++) await triageEnvelope(message("newsletter", `n${i}`), env, { settings: settingsWith(URGENT), dispatchNotifications });
  assert.equal(kv.puts.length, 0);
  await triageEnvelope(message("outage", "u1"), env, { settings: settingsWith(URGENT), dispatchNotifications });
  assert.equal(kv.puts.length, 1);
  await triageEnvelope(message("newsletter", "n101"), env, { settings: settingsWith(URGENT, { alertHistory: "all" }), dispatchNotifications });
  assert.equal(kv.puts.length, 2);
});

test("skipped messages keep the reason and a short preview, and sent alerts keep the full text", async () => {
  const quietHours = { enabled: true, start: "00:00", end: "23:59", timezoneOffsetMinutes: 0, allowPriorityRules: false };
  const cases = [
    [message("newsletter"), {}, settingsWith(URGENT), "not_urgent"],
    [message("outage"), { now: new Date("2026-01-15T12:00:00Z") }, settingsWith({ ...URGENT, quietHours }), "quiet_hours"],
    [message("outage"), { cooldownTracker: { shouldSuppressAlert: () => ({ suppressed: true }), recordAlert() {} } }, settingsWith(URGENT), "cooldown"],
    [message("outage"), { hooks: { beforeNotify: () => false } }, settingsWith(URGENT), "hook"],
    [message("outage"), {}, settingsWith(URGENT), null]
  ];
  for (const [input, options, settings, reason] of cases) {
    const env = { SETTINGS_STORE: createMemoryStore() };
    await triageEnvelope(input, env, { settings, dispatchNotifications, ...options });
    const { alerts } = await listAlerts(env, TENANT);
    assert.equal(alerts.length, 1, String(reason));
    const record = await getAlert(env, TENANT, alerts[0].alertId);
    assert.equal(record.suppressedReason, reason);
    assert.equal(record.suppressed, reason !== null);
    assert.equal(record.body.length, reason ? 200 : 900);
    assert.equal(alerts[0].body.length, 200);
    assert.equal(record.subtitle, "Alice <alice@example.com>");
  }
});

test("dry runs, duplicates, triage without delivery, and history turned off leave no record", async () => {
  const env = { SETTINGS_STORE: createMemoryStore() };
  const settings = settingsWith(URGENT);
  const dedupeStore = { has: async () => true, checkAndMark: async () => true, mark: async () => {}, delete: async () => {} };
  await triageEnvelope(message("outage", "a"), env, { settings, dryRun: true, dispatchNotifications });
  await triageEnvelope(message("outage", "a"), env, { settings, dedupeStore, dispatchNotifications });
  await triageEnvelope(message("outage", "a"), env, { settings });
  await triageEnvelope(message("outage", "a"), env, { settings: { ...settings, alertHistory: "off" }, dispatchNotifications });
  assert.deepEqual((await listAlerts(env, TENANT)).alerts, []);
});

test("the record is saved before sending, and a storage failure still sends the alert", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = { SETTINGS_STORE: createMemoryStore() };
  const targets = [{ id: "w", type: "webhook", url: "https://hook.example.com" }];
  let storedAtSend = null;
  await withFetch(async () => { storedAtSend = (await listAlerts(env, TENANT)).alerts.length; return new Response("ok"); }, () =>
    triageEnvelope(message("outage"), env, { settings: settingsWith(URGENT), dispatchNotifications, hooks: { beforeNotify: () => targets } }));
  assert.equal(storedAtSend, 1);

  const broken = { ...createMemoryStore(), putJson: async () => { throw new Error("synthetic outage"); } };
  const result = await withFetch(async () => new Response("ok"), () =>
    triageEnvelope(message("outage"), { SETTINGS_STORE: broken }, { settings: settingsWith(URGENT), dispatchNotifications, hooks: { beforeNotify: () => targets } }));
  assert.equal(result._meta.dispatch.sent, 1);
});

test("a custom dispatcher that ignores beforeSend still gets one record", async () => {
  const env = { SETTINGS_STORE: createMemoryStore() };
  await triageEnvelope(message("outage"), env, { settings: settingsWith(URGENT), dispatchNotifications: async () => ({ total: 1, sent: 1, failed: 0, skipped: 0, results: [] }) });
  assert.equal((await listAlerts(env, TENANT)).alerts.length, 1);
});

test("a mailbox sync that loses the race to send leaves no second record", async () => {
  const env = { SETTINGS_STORE: createMemoryStore() };
  const connector = { syncNew: async () => ({ envelopes: [message("outage", "same")] }) };
  const source = { id: "s1", connectorType: "imap", label: "Synthetic" };
  const claims = [false, true];
  const dedupeStore = { has: async () => false, checkAndMark: async () => claims.shift(), mark: async () => {}, delete: async () => {} };
  for (let i = 0; i < 2; i++) await syncEmailSource(source, env, { connector, dedupeStore, settings: settingsWith(URGENT) });
  assert.equal(claims.length, 0);
  assert.equal((await listAlerts(env, TENANT)).alerts.length, 1);
});

const get = (send, url, token) => send(new Request(`https://mail.example.com${url}`, { headers: { Authorization: `Bearer ${token}` } }));

test("alert routes page, validate input, and reject ingest tokens on every runtime", async () => {
  const kv = createKvNamespace();
  const auth = { ADMIN_TOKEN: "adm", INGEST_TOKEN: "ing" };
  const storeEnv = { ...auth, SETTINGS_STORE: createMemoryStore() };
  const vercel = createVercelHandler(storeEnv);
  const runtimes = [
    [{ ...auth, SETTINGS_KV: kv }, (request) => worker.fetch(request, { ...auth, SETTINGS_KV: kv }, {})],
    [storeEnv, (request) => handleRequest(request, storeEnv)],
    [storeEnv, (request) => vercel.fetch(request)],
    [storeEnv, createDenoHandler({ env: storeEnv })]
  ];
  for (const [env, send] of runtimes) {
    const payloads = [payloadAt(1), payloadAt(2)].map((p) => ({ ...p, alertId: createAlertId() }));
    for (const payload of payloads) await recordAlert(env, TENANT, {}, payload);
    const page = await get(send, "/alerts?limit=1", "adm");
    assert.equal(page.headers.get("Cache-Control"), "no-store");
    const { alerts, nextCursor } = await page.json();
    assert.equal(alerts.length, 1);
    assert.equal((await get(send, `/alerts?cursor=${encodeURIComponent(nextCursor)}`, "adm")).status, 200);
    assert.equal((await (await get(send, `/alerts/${payloads[0].alertId}`, "adm")).json()).body, "body 1");
    for (const [url, token, status] of [
      ["/alerts?cursor=nope", "adm", 400], [`/alerts?cursor=${btoa("al_1")}`, "adm", 400], ["/alerts?limit=0", "adm", 400], ["/alerts?limit=x", "adm", 400],
      ["/alerts/unknown", "adm", 404], [`/alerts/${createAlertId()}`, "adm", 404], ["/alerts", "ing", 401], [`/alerts/${payloads[0].alertId}`, "ing", 401]
    ]) assert.equal((await get(send, url, token)).status, status, `${url} ${token}`);
  }
});

test("a claimed phone reads only its own tenant's alerts, and an unclaimed pairing reads none", async () => {
  const verify = async (request) => ({ authenticated: true, tenant: { orgId: request.headers.get("Authorization").slice(7), userId: "u" }, roles: ["org_admin"] });
  const env = { SECRET_VAULT_KEY: "synthetic", SETTINGS_STORE: createMemoryStore(), AUTH_PROVIDER: createRbacAuthProvider({ verify }) };
  const pair = async (token, body) => (await handleRequest(new Request("https://mail.example.com/mobile/pair", {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body)
  }), env)).json();
  const mine = payloadAt(1);
  const theirs = payloadAt(2);
  await recordAlert(env, { orgId: "org-a", userId: "u" }, {}, mine);
  await recordAlert(env, { orgId: "org-b", userId: "u" }, {}, theirs);
  const send = (request) => handleRequest(request, env);

  const pairing = await pair("org-a", {});
  assert.equal((await get(send, "/alerts", pairing.apiToken)).status, 401);
  const { apiToken } = await pair(pairing.apiToken, { pushEndpoint: "https://push.example.com/up" });
  assert.deepEqual((await (await get(send, "/alerts", apiToken)).json()).alerts.map((a) => a.alertId), [mine.alertId]);
  assert.equal((await get(send, `/alerts/${theirs.alertId}`, apiToken)).status, 404);
  await send(new Request(`https://mail.example.com/mobile/devices/${pairing.deviceId}`, { method: "DELETE", headers: { Authorization: "Bearer org-a" } }));
  assert.equal((await get(send, "/alerts", apiToken)).status, 401);
});

test("only an admin can delete saved alerts, and only their own tenant's", async () => {
  const roles = { adm: "org_admin", mem: "member" };
  const verify = async (request) => {
    const [org, role] = request.headers.get("Authorization").slice(7).split("/");
    return { authenticated: Boolean(roles[role]), tenant: { orgId: org, userId: "u" }, roles: [roles[role]] };
  };
  const env = { SECRET_VAULT_KEY: "synthetic", SETTINGS_STORE: createMemoryStore(), AUTH_PROVIDER: createRbacAuthProvider({ verify }) };
  const call = (method, url, token, body) => handleRequest(new Request(`https://mail.example.com${url}`, {
    method, headers: { Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {})
  }), env);
  const count = async (org) => (await (await call("GET", "/alerts", `${org}/mem`)).json()).alerts.length;
  const mine = payloadAt(1);
  await recordAlert(env, { orgId: "a", userId: "u" }, {}, mine);
  await recordAlert(env, { orgId: "b", userId: "u" }, {}, payloadAt(2));
  const pairing = await (await call("POST", "/mobile/pair", "a/adm", {})).json();
  assert.equal((await call("DELETE", "/alerts", pairing.apiToken)).status, 401);
  const phone = await (await call("POST", "/mobile/pair", pairing.apiToken, { pushEndpoint: "https://push.example.com/up" })).json();

  assert.equal((await call("DELETE", "/alerts", "a/mem")).status, 403);
  assert.equal((await call("DELETE", "/alerts", "a/none")).status, 401);
  assert.equal((await call("DELETE", "/alerts", phone.apiToken)).status, 401);
  assert.equal((await call("DELETE", `/alerts/${mine.alertId}`, "a/adm")).status, 405);
  assert.equal(await count("a"), 1);
  assert.equal((await call("DELETE", "/alerts?tenant=b", "a/adm")).status, 200);
  assert.deepEqual([await count("a"), await count("b")], [0, 1]);
});

test("deleting saved alerts rejects other sites and ingest tokens, and works while history is off", async () => {
  const env = { ADMIN_TOKEN: "adm", INGEST_TOKEN: "ing", SETTINGS_STORE: createMemoryStore() };
  await recordAlert(env, TENANT, {}, payloadAt(1));
  await saveSettings(env, { alertHistory: "off" });
  assert.equal((await listAlerts(env, TENANT)).alerts.length, 1);
  const remove = (headers) => handleRequest(new Request("https://mail.example.com/alerts", { method: "DELETE", headers }), env);
  assert.equal((await remove({ Cookie: "et_admin_token=adm", Origin: "https://evil.example.com" })).status, 403);
  assert.equal((await remove({ Cookie: "et_admin_token=adm" })).status, 403);
  assert.equal((await remove({ Authorization: "Bearer ing" })).status, 401);
  assert.equal((await listAlerts(env, TENANT)).alerts.length, 1);
  assert.equal((await remove({ Cookie: "et_admin_token=adm", Origin: "https://mail.example.com" })).status, 200);
  assert.equal((await listAlerts(env, TENANT)).alerts.length, 0);
  assert.equal((await getSettings(env)).alertHistory, "off");
  const AUTH_PROVIDER = { authenticate: async () => ({ authenticated: true, tenant: TENANT, tokenSource: "cookie" }) };
  assert.equal((await handleRequest(new Request("https://mail.example.com/alerts", { method: "DELETE" }), { ...env, AUTH_PROVIDER })).status, 403);
});

test("a delete that fails partway reports the failure and can be repeated", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const env of [{ ADMIN_TOKEN: "adm", SETTINGS_STORE: createMemoryStore() }, { ADMIN_TOKEN: "adm", SETTINGS_KV: createKvNamespace() }]) {
    const store = env.SETTINGS_STORE || env.SETTINGS_KV;
    for (let i = 0; i < 5; i++) await recordAlert(env, TENANT, {}, payloadAt(i));
    const realDelete = store.delete;
    let calls = 0;
    store.delete = async (key) => {
      if (++calls === 3) throw new Error("synthetic outage");
      return realDelete(key);
    };
    const remove = () => handleRequest(new Request("https://mail.example.com/alerts", { method: "DELETE", headers: { Authorization: "Bearer adm" } }), env);
    assert.equal((await remove()).status, 500);
    assert.equal((await listAlerts(env, TENANT)).alerts.length, 1);
    store.delete = realDelete;
    assert.equal((await remove()).status, 200);
    assert.equal((await listAlerts(env, TENANT)).alerts.length, 0);
  }
});

test("the alert history setting is saved, normalized, and kept when other settings change", async () => {
  const env = { SETTINGS_STORE: createMemoryStore() };
  assert.equal((await getSettings(env)).alertHistory, "auto");
  await saveSettings(env, { alertHistory: "off" });
  await saveSettings(env, { summarize: false });
  assert.equal((await getSettings(env)).alertHistory, "off");
  assert.equal((await saveSettings(env, { alertHistory: "surprise" })).alertHistory, "auto");
});

test("KV stores opt out of skipped messages by default wherever they are injected", async () => {
  const kv = createKvNamespace();
  assert.equal(await recordAlert({ SETTINGS_STORE: createKvStore(kv) }, TENANT, {}, payloadAt(1), "not_urgent"), false);
  assert.equal(kv.puts.length, 0);
});

test("very long records stay inside Deno KV's 64 KiB value limit", async () => {
  const env = { SETTINGS_STORE: createDenoKvStore(createDenoKv()) };
  const long = "警".repeat(100000);
  const payload = { ...payloadAt(1), title: long, subtitle: long, body: long, summary: long, reason: long, groupKey: long, conversationId: long };
  await recordAlert(env, TENANT, {}, payload);
  const record = await getAlert(env, TENANT, payload.alertId);
  const { serialize } = await import("node:v8");
  assert.ok(serialize(record).length < 65536);
});

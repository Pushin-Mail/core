import { test } from "node:test";
import assert from "node:assert/strict";
import { createUpstashStore } from "../src/core/stores/upstash.js";
import { createSqlStore } from "../src/core/stores/sql.js";
import { createPersistentConversationBuffer } from "../src/core/stores/persistent-buffer.js";
import { createMemoryStore, resolveStore } from "../src/core/store.js";
import { createNodeSqliteStore } from "../src/runtimes/sqlite-store.js";

test("createUpstashStore executes REST Redis commands with prefix and TTL", async () => {
  const backing = new Map();
  const commands = [];
  const mockFetch = async (url, init) => {
    assert.equal(url, "https://redis.example.com");
    assert.equal(init.headers.Authorization, "Bearer secret-tok");
    const cmd = JSON.parse(init.body);
    commands.push(cmd);
    const [op, key, val] = cmd;
    if (op === "GET") return new Response(JSON.stringify({ result: backing.get(key) ?? null }));
    if (op === "SET") { backing.set(key, val); return new Response(JSON.stringify({ result: "OK" })); }
    if (op === "DEL") { backing.delete(key); return new Response(JSON.stringify({ result: 1 })); }
    return new Response(JSON.stringify({ error: "unsupported" }), { status: 400 });
  };

  const store = createUpstashStore({ url: "https://redis.example.com/", token: "secret-tok", prefix: "app:", fetch: mockFetch });
  await store.putJson("settings", { sensitivity: "high" }, { expirationTtl: 120 });
  assert.deepEqual(commands[0].slice(0, 2), ["SET", "app:settings"]);
  assert.deepEqual(commands[0].slice(3), ["EX", "120"]);
  assert.deepEqual(await store.getJson("settings"), { sensitivity: "high" });
  await store.putText("tok", "abc");
  assert.equal(await store.getText("tok"), "abc");
  await store.delete("tok");
  assert.equal(await store.getText("tok"), null);
});

test("createSqlStore supports D1-like and Postgres query interfaces with TTL expiry", async () => {
  let clock = 1000;
  const rows = new Map();
  const d1 = {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async run() {
              if (sql.startsWith("INSERT")) rows.set(params[0], { value: params[1], expires_at: params[2] });
              else if (sql.startsWith("DELETE")) rows.delete(params[0]);
              return { success: true };
            },
            async first() {
              return rows.get(params[0]) || null;
            }
          };
        }
      };
    }
  };
  const d1Store = createSqlStore(d1, { tableName: "state_kv", now: () => clock });
  await d1Store.putJson("k1", { ok: true }, { expirationTtl: 10 });
  assert.deepEqual(await d1Store.getJson("k1"), { ok: true });
  clock += 11000;
  assert.equal(await d1Store.getJson("k1"), null);

  const pgCalls = [];
  const pgDb = {
    async query(sql, params) {
      pgCalls.push({ sql, params });
      if (sql.startsWith("SELECT")) return { rows: [{ value: "\"hello\"", expires_at: null }] };
      return { rows: [] };
    }
  };
  const pgStore = createSqlStore(pgDb, { dialect: "postgres", tableName: "pg_kv" });
  await pgStore.putJson("k2", "hello", { expirationTtl: 60 });
  const createCall = pgCalls.find((c) => c.sql.startsWith("CREATE TABLE"));
  assert.ok(createCall.sql.includes("expires_at BIGINT"));
  assert.equal(await pgStore.getJson("k2"), "hello");
  assert.ok(pgCalls.some((c) => c.sql.includes("$1")));
});

test("createSqlStore rejects unsafe table names", () => {
  assert.throws(() => createSqlStore({}, { tableName: "bad; DROP TABLE x;" }), /invalid tableName/);
});

test("createNodeSqliteStore persists settings across handle recreation", async () => {
  const store = await createNodeSqliteStore(":memory:");
  await store.putJson("settings", { aiProvider: "openai" });
  assert.deepEqual(await store.getJson("settings"), { aiProvider: "openai" });
  await store.putText("ADMIN_TOKEN", "tok-1");
  assert.equal(await store.getText("ADMIN_TOKEN"), "tok-1");
  await store.delete("ADMIN_TOKEN");
  assert.equal(await store.getText("ADMIN_TOKEN"), null);
  store.close();
});

test("resolveStore falls back from SETTINGS_STORE -> KV -> D1 -> Upstash", () => {
  const mem = createMemoryStore();
  assert.equal(resolveStore({ SETTINGS_STORE: mem }), mem);
  assert.ok(resolveStore({ SETTINGS_KV: { get: async () => null, put: async () => {} } }));
  assert.ok(resolveStore({ SETTINGS_DB: { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => {} }) }) } }));
  assert.ok(resolveStore({ UPSTASH_REDIS_REST_URL: "https://r.example.com", UPSTASH_REDIS_REST_TOKEN: "t" }));
  assert.equal(resolveStore({}), null);
});

test("createPersistentConversationBuffer survives restart preserving pending burst and context", async () => {
  const sharedStore = createMemoryStore();
  let clock = 1000;
  const flushed = [];
  const makeBuffer = () => createPersistentConversationBuffer(sharedStore, {
    debounceMs: 5000,
    maxWaitMs: 20000,
    autoSchedule: false,
    alertCooldownMs: 60000,
    now: () => clock,
    onFlush: async (batch) => {
      flushed.push(batch);
      return { ok: true };
    }
  });

  const buf1 = makeBuffer();
  const r1 = await buf1.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "c1", type: "dm", name: "Alice" }, sender: "@alice", bodyText: "hey" });
  assert.equal(r1.action, "buffered");
  buf1.dispose();

  clock += 2000;
  const buf2 = makeBuffer();
  await buf2.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "c1", type: "dm", name: "Alice" }, sender: "@alice", bodyText: "prod db down" });
  clock += 6000;
  const due = await buf2.flushDue(clock);
  assert.equal(due.length, 1);
  assert.equal(flushed[0].messages.length, 2);
  buf2.recordAlert(r1.key, 2, clock);
  assert.equal(buf2.shouldSuppressAlert(r1.key, 2, clock + 1000).suppressed, true);
  assert.equal(buf2.shouldSuppressAlert(r1.key, 3, clock + 1000).suppressed, false);

  const state = await buf2.getState(r1.key);
  assert.equal(state.context.length, 2);
  buf2.dispose();
});

test("createPersistentConversationBuffer preserves concurrent ingests and alert cooldowns during async flush", async () => {
  const sharedStore = createMemoryStore();
  let clock = 1000;
  let releaseFlush;
  const flushGate = new Promise((resolve) => { releaseFlush = resolve; });
  let bufferRef;
  const buf = createPersistentConversationBuffer(sharedStore, {
    debounceMs: 5000,
    maxWaitMs: 20000,
    autoSchedule: false,
    alertCooldownMs: 60000,
    now: () => clock,
    onFlush: async (batch) => {
      await flushGate;
      bufferRef.recordAlert(batch.key, 2, clock);
      return { ok: true };
    }
  });
  bufferRef = buf;

  const first = await buf.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "race", type: "dm" }, sender: "@alice", bodyText: "m1" });
  const flushPromise = buf.flush(first.key, { reason: "manual" });
  await Promise.resolve();
  await buf.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "race", type: "dm" }, sender: "@alice", bodyText: "m2" });
  releaseFlush();
  await flushPromise;

  const after = await buf.getState(first.key);
  assert.equal(after.context.length, 1);
  assert.equal(after.pending.length, 1);
  assert.equal(after.pending[0].bodyText, "m2");
  assert.equal(after.lastAlertedAt, clock);
  assert.equal(after.lastAlertPriority, 2);
  buf.dispose();
});

test("createPersistentConversationBuffer schedules retry after failed flush and restores pending batches on startup", async () => {
  const sharedStore = createMemoryStore();
  let clock = 1000;
  let shouldFail = true;
  const flushed = [];
  const scheduled = [];
  const makeBuffer = (autoSchedule = true) => createPersistentConversationBuffer(sharedStore, {
    debounceMs: 4000,
    maxWaitMs: 20000,
    autoSchedule,
    now: () => clock,
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms });
      return scheduled.length;
    },
    cancel: () => {},
    onFlushError: () => {},
    onFlush: async (batch) => {
      if (shouldFail) throw new Error("ai down");
      flushed.push(batch);
      return { ok: true };
    }
  });

  const buf1 = makeBuffer(false);
  const first = await buf1.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "due-conv", type: "dm" }, sender: "@a", bodyText: "m1" });
  const second = await buf1.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "future-conv", type: "dm" }, sender: "@b", bodyText: "m2" });
  clock = 5000;
  await assert.rejects(() => buf1.flush(first.key, { reason: "due" }), /ai down/);
  const afterFail = await buf1.getState(first.key);
  assert.equal(afterFail.nextFlushAt, 9000);
  buf1.dispose();

  shouldFail = false;
  clock = 9000;
  const buf2 = makeBuffer(true);
  await buf2.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "future-conv", type: "dm" }, sender: "@b", bodyText: "m3" });
  const stateBeforeRestore = await buf2.getState(second.key);
  assert.equal(stateBeforeRestore.nextFlushAt, 13000);
  scheduled.length = 0;
  buf2.dispose();

  const buf3 = makeBuffer(true);
  const restored = await buf3.restorePending(clock);
  assert.equal(restored.flushed.length, 1);
  assert.equal(restored.flushed[0].batch.key, first.key);
  assert.equal(restored.scheduled, 1);
  assert.equal(restored.failed.length, 0);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 4000);
  assert.equal(flushed.length, 1);
  buf3.dispose();
});

test("createPersistentConversationBuffer.restorePending isolates failing keys so later conversations still flush and schedule", async () => {
  const sharedStore = createMemoryStore();
  let clock = 1000;
  const scheduled = [];
  const flushedKeys = [];
  const makeBuffer = (autoSchedule, failBad) => createPersistentConversationBuffer(sharedStore, {
    debounceMs: 4000,
    maxWaitMs: 20000,
    autoSchedule,
    now: () => clock,
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms });
      return scheduled.length;
    },
    cancel: () => {},
    onFlushError: () => {},
    onFlush: async (batch) => {
      if (failBad && batch.conversation?.id === "bad-conv") throw new Error("bad conv failed");
      flushedKeys.push(batch.conversation?.id);
      return { ok: true };
    }
  });

  const seed = makeBuffer(false, false);
  await seed.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "bad-conv", type: "dm" }, sender: "@a", bodyText: "m1" });
  await seed.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "good-conv", type: "dm" }, sender: "@b", bodyText: "m2" });
  clock = 4000;
  await seed.ingest({ source: { kind: "chat", provider: "telegram" }, conversation: { id: "future-conv", type: "dm" }, sender: "@c", bodyText: "m3" });
  seed.dispose();

  clock = 5500;
  const restarted = makeBuffer(true, true);
  const res = await restarted.restorePending(clock);
  assert.equal(res.failed.length, 1);
  assert.match(res.failed[0].key, /bad-conv/);
  assert.equal(res.flushed.length, 1);
  assert.deepEqual(flushedKeys, ["good-conv"]);
  assert.equal(res.scheduled, 1);
  assert.equal(scheduled.length, 2);
  restarted.dispose();
});

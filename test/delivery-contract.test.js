import { test } from "node:test";
import assert from "node:assert/strict";
import { getAiOutageState, recordAiFailure, recordAiRecovery } from "../src/core/ai-outage.js";
import { createConversationBuffer } from "../src/core/conversation-buffer.js";
import { createMemoryStore } from "../src/core/store.js";
import { createPersistentConversationBuffer } from "../src/core/stores/persistent-buffer.js";
import { createDurableObjectBufferClass } from "../src/runtimes/cloudflare-do-buffer.js";

const message = (id, conversation = "c1") => ({
  messageId: id,
  accountId: "a1",
  source: { kind: "chat", provider: "slack" },
  sender: { name: "Ana", address: "ana" },
  conversation: { id: conversation, type: "dm", name: conversation },
  bodyText: `text ${id}`
});
const keyOf = (conversation = "c1") => `default:default:conv:a1:${conversation}`;
const settings = { rules: {}, notifyOnError: false };

function createSharedStoreBuffer(create) {
  return (onFlush, clock) => create({ debounceMs: 1000, autoSchedule: false, now: () => clock.ms, settings, onFlush });
}

function createDurableObjectBuffer(onFlush, clock) {
  const objects = new Map();
  const BufferClass = createDurableObjectBufferClass({ bufferConfig: { debounceMs: 1000 }, now: () => clock.ms, triageFn: onFlush });
  const objectFor = (key) => {
    if (!objects.has(key)) {
      const data = new Map();
      const storage = {
        get: async (name) => structuredClone(data.get(name)),
        put: async (name, value) => { data.set(name, structuredClone(value)); },
        delete: async (name) => { data.delete(name); },
        setAlarm: async () => {},
        deleteAlarm: async () => {}
      };
      objects.set(key, new BufferClass({ storage }, { SETTINGS_STORE: createMemoryStore() }));
    }
    return objects.get(key);
  };
  return {
    ingest: async (envelope) => {
      const response = await objectFor(keyOf(envelope.conversation.id)).fetch(new Request("https://do.internal/ingest", { method: "POST", body: JSON.stringify({ envelope, settings }) }));
      return response.json();
    },
    flush: (key) => objectFor(key).flushPending("alarm", settings),
    getState: (key) => objectFor(key).loadConv()
  };
}

const memoryBuffer = createSharedStoreBuffer((options) => createConversationBuffer(options));
const persistentBuffer = createSharedStoreBuffer((options) => createPersistentConversationBuffer(createMemoryStore(), options));
const BUFFERS = { memory: memoryBuffer, persistent: persistentBuffer, "durable object": createDurableObjectBuffer };

for (const [name, create] of Object.entries(BUFFERS)) {
  test(`${name} chat buffer delivers every message once, in order, across failures and overlap`, async () => {
    const clock = { ms: 1_000_000 };
    const delivered = [];
    let duringFlush = async () => {};
    const buffer = create(async (batch) => {
      delivered.push(...batch.messages.map((m) => m.messageId));
      await duringFlush();
      return { is_urgent: false, priority: 0 };
    }, clock);

    await buffer.ingest(message("m1"));
    await buffer.ingest(message("m2"));
    duringFlush = async () => {
      await buffer.ingest(message("m3"));
      throw new Error("provider down");
    };
    await assert.rejects(() => buffer.flush(keyOf()), /provider down/);
    const waiting = await buffer.getState(keyOf());
    assert.deepEqual(waiting.pending.map((m) => m.messageId), ["m1", "m2", "m3"]);
    assert.ok(waiting.nextFlushAt > clock.ms);
    delivered.length = 0;

    clock.ms = waiting.nextFlushAt;
    duringFlush = async () => {
      duringFlush = async () => {};
      await buffer.ingest(message("m4"));
      await buffer.flush(keyOf());
    };
    await buffer.flush(keyOf());
    await buffer.flush(keyOf());
    assert.deepEqual(delivered, ["m1", "m2", "m3", "m4"]);
    assert.deepEqual((await buffer.getState(keyOf())).pending, []);
  });
}

for (const [name, create] of Object.entries({ memory: memoryBuffer, persistent: persistentBuffer })) {
  for (const method of ["flushDue", "flushAll"]) {
    test(`${name} chat buffer ${method} reaches every conversation when one keeps failing, then reports the failure`, async () => {
      const clock = { ms: 1_000_000 };
      const delivered = [];
      const buffer = create(async (batch) => {
        if (batch.conversation.id.startsWith("bad")) throw new Error(`${batch.conversation.id} conversation`);
        delivered.push(...batch.messages.map((m) => m.messageId));
      }, clock);
      for (const conversation of ["first", "bad", "last"]) await buffer.ingest(message(conversation, conversation));
      clock.ms += 60_000;
      await assert.rejects(() => buffer[method](method === "flushDue" ? clock.ms : "shutdown"), /^Error: bad conversation/);
      assert.deepEqual(delivered, ["first", "last"]);
      assert.equal((await buffer.getState(keyOf("bad"))).pending.length, 1);
      assert.equal((await buffer.getState(keyOf("bad"))).nextFlushAt > clock.ms, true);
      await buffer.ingest(message("bad2", "bad2"));
      clock.ms += 60_000;
      await assert.rejects(() => buffer[method](method === "flushDue" ? clock.ms : "shutdown"), (err) => err instanceof AggregateError && err.errors.length === 2);
    });
  }
}

function createRateLimitedKv(now) {
  const data = new Map();
  const lastWrite = new Map();
  const claimWrite = (key) => {
    if (now() - (lastWrite.get(key) ?? 0) < 1000) throw new Error("KV write failed: 429 Too Many Requests");
    lastWrite.set(key, now());
  };
  return {
    get: async (key, options) => {
      const value = data.get(key) ?? null;
      return value !== null && (options === "json" || options?.type === "json") ? JSON.parse(value) : value;
    },
    put: async (key, value) => { claimWrite(key); data.set(key, value); },
    delete: async (key) => { claimWrite(key); data.delete(key); }
  };
}

const ALERT_STORES = {
  "memory store": () => ({ SETTINGS_STORE: createMemoryStore() }),
  "rate-limited KV": (now) => ({ SETTINGS_KV: createRateLimitedKv(now) })
};

for (const [name, createEnv] of Object.entries(ALERT_STORES)) {
  test(`an AI outage sends one alert and one recovery on a ${name}`, async () => {
    const clock = { aheadMs: 0 };
    const now = () => Date.now() + clock.aheadMs;
    const env = createEnv(now);
    const outage = Object.assign(new Error("503 down"), { code: "ai_unavailable", provider: "openai" });
    const aiSettings = { aiProvider: "openai", notifyOnError: true };
    const titles = [];
    let reachable = false;
    const dispatchNotifications = async (_env, payload) => {
      if (!reachable) return { sent: 0 };
      titles.push(payload.title.split(":")[0]);
      return { sent: 1 };
    };
    const fail = (minutes) => {
      clock.aheadMs = minutes * 60_000;
      return recordAiFailure(env, outage, aiSettings, { now: now(), dispatchNotifications });
    };
    const recover = () => recordAiRecovery(env, "openai", aiSettings, { dispatchNotifications });

    await fail(0);
    assert.deepEqual(titles, []);
    reachable = true;
    await Promise.all([fail(61), fail(61), fail(61)]);
    for (const minutes of [65, 130, 600]) await fail(minutes);
    assert.deepEqual(titles, ["AI Provider Error"]);

    await Promise.all([recover(), recover(), recover()]);
    await recover();
    assert.deepEqual(titles, ["AI Provider Error", "AI Provider Recovered"]);

    await fail(1000);
    await Promise.all([recover(), recover(), recover()]);
    await recover();
    assert.deepEqual(titles.slice(2), ["AI Provider Error", "AI Provider Recovered"]);
    assert.equal(await getAiOutageState(env), null);
  });
}

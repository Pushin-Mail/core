import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import { invokeOpenAI, invokeAnthropic, invokeGemini } from "../src/providers/index.js";
import { isSyncInFlight, runScheduledEmailSync, syncEmailSource } from "../src/core/email-sync.js";
import { listEmailSources, updateEmailSourceMetadata, upsertEmailSource } from "../src/core/email-sources.js";
import { createMemoryStore } from "../src/core/store.js";
import { createNodeConnectorSupervisor } from "../src/runtimes/node-connector-supervisor.js";

const CLOUD_LIMIT_MS = 60_000;
const LOCAL_LIMIT_MS = 300_000;
const IN_FLIGHT_LIMIT_MS = 900_000;
const verdict = '{"is_urgent":false,"account_type":"OTHER","reason":"r","summary":"s"}';
const tenant = { orgId: "default", userId: "default", accountId: "default" };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

function track(promise) {
  const state = { settled: false, value: undefined, error: undefined };
  promise.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error) => Object.assign(state, { settled: true, error })
  );
  return state;
}

function holdFetch() {
  const calls = [];
  globalThis.fetch = (_url, init) => new Promise((resolve) => {
    calls.push({
      signal: init.signal,
      reply: () => resolve(new Response(JSON.stringify({
        content: [{ type: "text", text: verdict }],
        choices: [{ message: { content: verdict } }],
        candidates: [{ content: { parts: [{ text: verdict }] } }]
      })))
    });
  });
  return calls;
}

const invokers = { openai: invokeOpenAI, anthropic: invokeAnthropic, gemini: invokeGemini };
const localUrls = ["http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://192.168.1.5:11434/v1", "http://[fd12::5]:11434/v1", "http://ollama:11434/v1"];
const publicUrls = ["", "https://api.groq.com/openai/v1", "https://ollama.com/v1", "https://localhost.example.com/v1", "https://api.example.com/ollama"];

for (const [name, invoke] of Object.entries(invokers)) {
  test(`${name}: a local host may answer after 60 seconds`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const baseUrl of localUrls) {
      const calls = holdFetch();
      const state = track(invoke({}, "m", "p", { apiKey: "k", baseUrl }));
      await settle();
      t.mock.timers.tick(LOCAL_LIMIT_MS - 1);
      await settle();
      assert.equal(state.settled, false, baseUrl);
      calls[0].reply();
      await settle();
      await settle();
      assert.equal(state.value?.account_type, "OTHER", baseUrl);
    }
  });

  test(`${name}: a stalled local host still ends at five minutes`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls = holdFetch();
    const state = track(invoke({}, "m", "p", { apiKey: "k", baseUrl: localUrls[0] }));
    await settle();
    t.mock.timers.tick(LOCAL_LIMIT_MS - 1);
    await settle();
    assert.equal(state.settled, false);
    t.mock.timers.tick(1);
    await settle();
    assert.match(state.error?.message || "", /timed out after 300000ms/);
    assert.equal(calls[0].signal.aborted, true);
  });

  test(`${name}: a public host still ends at 60 seconds`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const baseUrl of publicUrls) {
      holdFetch();
      const state = track(invoke({}, "m", "p", { apiKey: "k", baseUrl }));
      await settle();
      t.mock.timers.tick(CLOUD_LIMIT_MS - 1);
      await settle();
      assert.equal(state.settled, false, baseUrl);
      t.mock.timers.tick(1);
      await settle();
      assert.match(state.error?.message || "", /timed out after 60000ms/, baseUrl);
    }
  });
}

test("a local OPENAI_BASE_URL gets the local limit and an explicit timeout still wins", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  holdFetch();
  const env = { OPENAI_BASE_URL: localUrls[0] };
  const fromEnv = track(invokeOpenAI(env, "m", "p", {}));
  const explicit = track(invokeOpenAI(env, "m", "p", { timeoutMs: 5000 }));
  await settle();
  t.mock.timers.tick(5000);
  await settle();
  assert.match(explicit.error?.message || "", /timed out after 5000ms/);
  t.mock.timers.tick(CLOUD_LIMIT_MS);
  await settle();
  assert.equal(fromEnv.settled, false);
  t.mock.timers.tick(LOCAL_LIMIT_MS - CLOUD_LIMIT_MS - 5000);
  await settle();
  assert.match(fromEnv.error?.message || "", /timed out after 300000ms/);
});

async function mailboxEnv() {
  const env = { SETTINGS_STORE: createMemoryStore(), UPDATE_RUNTIME: "node" };
  await upsertEmailSource(env, { id: "box", connectorType: "imap", label: "Box", email: "a@example.com" }, tenant);
  return env;
}

function slowConnector() {
  const pending = [];
  return {
    pending,
    connector: {
      syncNew: () => new Promise((resolve) => { pending.push(() => resolve({ envelopes: [] })); }),
      idleOnce: (_ms, { signal }) => new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(false), { once: true });
      }),
      disconnect: async () => {}
    }
  };
}

test("the supervisor waits for a running sync before restarting a changed mailbox", async () => {
  const env = await mailboxEnv();
  const { connector, pending } = slowConnector();
  const supervisor = createNodeConnectorSupervisor(env, { listTenants: async () => [tenant], createConnector: async () => connector });
  const touch = () => updateEmailSourceMetadata(env, "box", { label: `Box ${Math.random()}` }, tenant)
    .then(() => new Promise((resolve) => { setTimeout(resolve, 5); }));
  await supervisor.reload();
  await settle();
  assert.equal(pending.length, 1);

  await touch();
  await supervisor.reload();
  await settle();
  assert.equal(pending.length, 1);

  pending[0]();
  await settle();
  await settle();
  await supervisor.reload();
  await settle();
  await settle();
  assert.equal(pending.length, 2);
  pending[1]();
  await supervisor.stop();
});

test("a stuck sync stops blocking a mailbox restart after 15 minutes", async (t) => {
  const env = await mailboxEnv();
  const { connector, pending } = slowConnector();
  const supervisor = createNodeConnectorSupervisor(env, { listTenants: async () => [tenant], createConnector: async () => connector });
  await supervisor.reload();
  await settle();
  const later = Date.now() + IN_FLIGHT_LIMIT_MS;
  t.mock.method(Date, "now", () => later);
  await updateEmailSourceMetadata(env, "box", { label: "Renamed" }, tenant);
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  await updateEmailSourceMetadata(env, "box", { label: "Renamed again" }, tenant);
  await supervisor.reload();
  await settle();
  assert.equal(pending.length, 2);
  for (const finish of pending) finish();
  await supervisor.stop();
});

test("scheduled polls on Node skip a mailbox that is already syncing, and a manual sync does not", async () => {
  const env = await mailboxEnv();
  const { connector, pending } = slowConnector();
  const [source] = await listEmailSources(env, tenant);
  const running = syncEmailSource(source, env, { tenant, connector });
  await settle();
  assert.equal(pending.length, 1);

  const polled = track(runScheduledEmailSync(env, { connector }));
  await settle();
  assert.equal(pending.length, 1);
  assert.equal(polled.value?.skipped, 1);

  const forced = runScheduledEmailSync(env, { connector, force: true });
  await settle();
  assert.equal(pending.length, 2);
  pending[1]();
  await forced;
  assert.equal((await runScheduledEmailSync(env, { connector })).skipped, 1);
  pending[0]();
  await running;

  const after = runScheduledEmailSync(env, { connector });
  await settle();
  assert.equal(pending.length, 3);
  pending[2]();
  assert.equal((await after).synced, 1);
});

test("a slow sync that keeps making progress stays in flight past 15 minutes", async (t) => {
  const env = await mailboxEnv();
  const [source] = await listEmailSources(env, tenant);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const waiting = [];
  const connector = {
    syncNew: async () => ({ envelopes: [1, 2, 3].map((n) => ({ messageId: `<${n}@x>` })) }),
    disconnect: async () => {}
  };
  const running = syncEmailSource(source, env, {
    tenant, connector, triageFn: () => new Promise((resolve) => { waiting.push(() => resolve({ _meta: { source: "ai" } })); })
  });
  const finishNext = async () => {
    await settle();
    now += IN_FLIGHT_LIMIT_MS - 60_000;
    assert.equal(isSyncInFlight(tenant, "box"), true);
    waiting.shift()();
    await settle();
  };
  await finishNext();
  await finishNext();
  await finishNext();
  assert.equal((await running).newCount, 3);
  assert.equal(isSyncInFlight(tenant, "box"), false);
});

test("serverless polls do not hold off for a running sync", async () => {
  const env = { ...(await mailboxEnv()), UPDATE_RUNTIME: "cloudflare" };
  const { connector, pending } = slowConnector();
  const first = runScheduledEmailSync(env, { connector });
  await settle();
  const second = runScheduledEmailSync(env, { connector });
  await settle();
  assert.equal(pending.length, 2);
  for (const finish of pending) finish();
  assert.deepEqual((await Promise.all([first, second])).map((r) => r.synced), [1, 1]);
});

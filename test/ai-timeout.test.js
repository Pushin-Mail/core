import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { invokeModel as invokeCloudflare } from "../src/providers/cloudflare.js";
import { invokeOpenAI } from "../src/providers/openai.js";
import { invokeAnthropic } from "../src/providers/anthropic.js";
import { invokeGemini } from "../src/providers/gemini.js";
import { triageEnvelope } from "../src/core/triage.js";
import { syncEmailSource } from "../src/core/email-sync.js";
import { listEmailSources, upsertEmailSource } from "../src/core/email-sources.js";
import { createDeferrableCursorStore, createStoreBackedSyncCursorStore } from "../src/core/sync-stores.js";
import { createMemoryStore } from "../src/core/store.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const verdict = '{"is_urgent":false,"account_type":"OTHER","reason":"r","summary":"s"}';

async function flushMicrotasks(count = 60) {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

function track(promise) {
  const state = { settled: false, value: undefined, error: undefined };
  promise.then(
    (value) => {
      state.settled = true;
      state.value = value;
    },
    (error) => {
      state.settled = true;
      state.error = error;
    }
  );
  return state;
}

function neverSettlingResponse() {
  const stream = new ReadableStream({
    start() {}
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

function neverSettlingErrorResponse(status) {
  const stream = new ReadableStream({
    start() {}
  });
  return new Response(stream, { status });
}

function jsonResponse(body, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

const providerCases = [
  {
    name: "openai",
    apiKey: "sk-openai-timeout-secret",
    invoke: (env, model, prompt, options) => invokeOpenAI(env, model, prompt, { apiKey: "sk-openai-timeout-secret", ...options })
  },
  {
    name: "anthropic",
    apiKey: "sk-ant-timeout-secret",
    invoke: (env, model, prompt, options) => invokeAnthropic(env, model, prompt, { apiKey: "sk-ant-timeout-secret", ...options })
  },
  {
    name: "gemini",
    apiKey: "gem-timeout-secret",
    invoke: (env, model, prompt, options) => invokeGemini(env, model, prompt, { apiKey: "gem-timeout-secret", ...options })
  }
];

for (const { name, apiKey, invoke } of providerCases) {
  test(`${name} times out stalled fetch at the default limit and aborts without leaking the key`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let capturedSignal;
    let rejectLate;
    globalThis.fetch = (_url, init) => {
      capturedSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        rejectLate = reject;
      });
    };

    const state = track(invoke({}, "test-model", "prompt"));
    await flushMicrotasks();

    t.mock.timers.tick(DEFAULT_TIMEOUT_MS - 1);
    await flushMicrotasks();
    assert.equal(state.settled, false);

    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(state.settled, true);
    assert.ok(capturedSignal instanceof AbortSignal);
    assert.equal(capturedSignal.aborted, true);
    assert.match(state.error?.message || "", /timed out/i);
    assert.equal(state.error.message.includes(apiKey), false);

    rejectLate(new Error(`late failure containing ${apiKey}`));
    await flushMicrotasks();
  });

  test(`${name} times out while reading a stalled response body without leaking the key`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let capturedSignal;
    globalThis.fetch = async (_url, init) => {
      capturedSignal = init?.signal;
      return neverSettlingResponse();
    };

    const state = track(invoke({}, "test-model", "prompt"));
    await flushMicrotasks();

    t.mock.timers.tick(DEFAULT_TIMEOUT_MS - 1);
    await flushMicrotasks();
    assert.equal(state.settled, false);

    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(state.settled, true);
    assert.ok(capturedSignal instanceof AbortSignal);
    assert.equal(capturedSignal.aborted, true);
    assert.match(state.error?.message || "", /timed out/i);
    assert.equal(state.error.message.includes(apiKey), false);
  });

  test(`${name} times out while reading a stalled error body without leaking the key`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    globalThis.fetch = async () => neverSettlingErrorResponse(502);

    const state = track(invoke({}, "test-model", "prompt"));
    await flushMicrotasks();

    t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
    await flushMicrotasks();
    assert.equal(state.settled, true);
    assert.match(state.error?.message || "", /timed out/i);
    assert.equal(state.error.message.includes(apiKey), false);
  });
}

test("openai shares one timeout budget across response_format fallback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  let attempt = 0;
  globalThis.fetch = (_url, init) => {
    attempt++;
    signals.push(init?.signal);
    if (attempt === 1) {
      return new Promise((resolve) => {
        setTimeout(() => resolve(jsonResponse("response_format not supported", 400)), 40_000);
      });
    }
    return new Promise(() => {});
  };

  const state = track(invokeOpenAI({}, "llama3", "prompt", { apiKey: "sk-openai-retry" }));
  await flushMicrotasks();

  t.mock.timers.tick(40_000);
  await flushMicrotasks();
  assert.equal(attempt, 2);
  assert.equal(state.settled, false);

  t.mock.timers.tick(19_999);
  await flushMicrotasks();
  assert.equal(state.settled, false);

  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(state.settled, true);
  assert.strictEqual(signals[0], signals[1]);
  assert.equal(signals[0]?.aborted, true);
  assert.match(state.error?.message || "", /timed out/i);
  assert.equal(state.error.message.includes("sk-openai-retry"), false);
});

test("openai does not start a fallback fetch after timing out on the 400 body", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolveBody;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    const res = new Response("", { status: 400 });
    Object.defineProperty(res, "text", {
      value: () => new Promise((resolve) => { resolveBody = resolve; })
    });
    return res;
  };

  const state = track(invokeOpenAI({}, "llama3", "prompt", { apiKey: "sk-openai-400" }));
  await flushMicrotasks();

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await flushMicrotasks();
  assert.equal(state.settled, true);
  assert.match(state.error?.message || "", /timed out/i);

  resolveBody("response_format unsupported");
  await flushMicrotasks();
  assert.equal(attempts, 1);
});

test("cloudflare times out stalled env.AI.run(), passes and aborts signal with gateway, and swallows late rejections", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let capturedOptions;
  let rejectLate;
  const mockAi = {
    run: (_model, _payload, runOptions) => {
      capturedOptions = runOptions;
      return new Promise((_resolve, reject) => {
        rejectLate = reject;
      });
    }
  };

  const state = track(invokeCloudflare(
    { AI: mockAi },
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "prompt",
    { aiGatewayId: "my-gw" }
  ));
  await flushMicrotasks();

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS - 1);
  await flushMicrotasks();
  assert.equal(state.settled, false);

  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(state.settled, true);
  assert.deepEqual(capturedOptions?.gateway, { id: "my-gw" });
  assert.ok(capturedOptions?.signal instanceof AbortSignal);
  assert.equal(capturedOptions.signal.aborted, true);
  assert.match(state.error?.message || "", /timed out/i);

  rejectLate(new Error("late worker error"));
  await flushMicrotasks();
});

test("cloudflare times out stalled clef calls, aborts signal, and skips fallback on late unmappable output", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let capturedOptions;
  let resolveLate;
  let attempts = 0;
  const mockAi = {
    run: (_model, _payload, runOptions) => {
      attempts++;
      capturedOptions = runOptions;
      return new Promise((resolve) => {
        resolveLate = resolve;
      });
    }
  };

  const state = track(invokeCloudflare({ AI: mockAi }, "@cf/cloudflare/clef", "prompt"));
  await flushMicrotasks();

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await flushMicrotasks();
  assert.equal(state.settled, true);
  assert.ok(capturedOptions?.signal instanceof AbortSignal);
  assert.equal(capturedOptions.signal.aborted, true);
  assert.match(state.error?.message || "", /timed out/i);

  resolveLate({});
  await flushMicrotasks();
  assert.equal(attempts, 1);
});

test("cloudflare shares one timeout budget and AbortSignal across json_schema fallback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  let attempt = 0;
  const mockAi = {
    run: (_model, _payload, runOptions) => {
      attempt++;
      signals.push(runOptions?.signal);
      if (attempt === 1) {
        return new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("response_format json_schema not supported")), 40_000);
        });
      }
      return new Promise(() => {});
    }
  };

  const state = track(invokeCloudflare({ AI: mockAi }, "custom/model", "prompt"));
  await flushMicrotasks();

  t.mock.timers.tick(40_000);
  await flushMicrotasks();
  assert.equal(attempt, 2);
  assert.equal(state.settled, false);

  t.mock.timers.tick(20_000);
  await flushMicrotasks();
  assert.equal(state.settled, true);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.strictEqual(signals[0], signals[1]);
  assert.equal(signals[0].aborted, true);
  assert.match(state.error?.message || "", /timed out/i);
});

test("cloudflare does not start a fallback run after timing out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let capturedOptions;
  let rejectLate;
  let attempts = 0;
  const mockAi = {
    run: (_model, _payload, runOptions) => {
      attempts++;
      capturedOptions = runOptions;
      return new Promise((_resolve, reject) => {
        rejectLate = reject;
      });
    }
  };

  const state = track(invokeCloudflare({ AI: mockAi }, "custom/model", "prompt"));
  await flushMicrotasks();

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await flushMicrotasks();
  assert.equal(state.settled, true);
  assert.ok(capturedOptions?.signal instanceof AbortSignal);
  assert.equal(capturedOptions.signal.aborted, true);
  assert.match(state.error?.message || "", /timed out/i);

  rejectLate(new Error("response_format json_schema not supported"));
  await flushMicrotasks();
  assert.equal(attempts, 1);
});

test("cloudflare passes signal on cloudflare/auto", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let capturedOptions;
  const mockAi = {
    run: (_model, _payload, runOptions) => {
      capturedOptions = runOptions;
      return new Promise(() => {});
    }
  };

  const state = track(invokeCloudflare({ AI: mockAi }, "cloudflare/auto", "prompt", { aiGatewayId: "gw-auto" }));
  await flushMicrotasks();

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await flushMicrotasks();
  assert.equal(state.settled, true);
  assert.deepEqual(capturedOptions?.gateway, { id: "gw-auto" });
  assert.ok(capturedOptions?.signal instanceof AbortSignal);
  assert.equal(capturedOptions.signal.aborted, true);
  assert.match(state.error?.message || "", /timed out/i);
});

test("triageEnvelope tries the next configured model after a timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const triedModels = [];
  let onFirstFetch;
  const firstFetchStarted = new Promise((resolve) => { onFirstFetch = resolve; });
  globalThis.fetch = (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    triedModels.push(body.model);
    if (body.model === "slow-model") {
      onFirstFetch();
      return new Promise(() => {});
    }
    return Promise.resolve(jsonResponse({
      choices: [{ message: { content: verdict } }]
    }));
  };

  const state = track(triageEnvelope(
    { from: "a@example.com", subject: "Hi", body: "Hello", messageId: "<m1@x>" },
    {},
    {
      settings: {
        aiProvider: "openai",
        aiModels: "slow-model, fast-model",
        aiApiKey: "sk-fallback-secret",
        aiBaseUrl: "https://api.openai.com/v1"
      }
    }
  ));
  await firstFetchStarted;
  await flushMicrotasks();
  assert.deepEqual(triedModels, ["slow-model"]);

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await flushMicrotasks();

  assert.equal(state.settled, true);
  assert.deepEqual(triedModels, ["slow-model", "fast-model"]);
  assert.equal(state.value?._meta.model, "fast-model");
  assert.equal(state.value?._meta.fallbackAttempts, 1);
});

test("when every model times out during sync, the mailbox stays connected and the message is retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tenant = { orgId: "default", userId: "default", accountId: "default" };
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  const apiKey = "gem-sync-timeout-secret";
  const settings = {
    aiProvider: "gemini",
    aiModels: "slow-1, slow-2",
    aiApiKey: apiKey,
    summarize: false,
    notifyOnError: true
  };

  await upsertEmailSource(env, { id: "s1", connectorType: "imap", label: "Test", email: "a@example.com" }, tenant);
  const persisted = createStoreBackedSyncCursorStore(store);
  const cursors = createDeferrableCursorStore(persisted);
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
  const syncOnce = async () => {
    const [source] = await listEmailSources(env, tenant);
    return syncEmailSource(source, env, {
      connector,
      settings,
      dispatchNotifications: async (_e, payload) => {
        alerts.push(payload);
      }
    });
  };

  let fetchCount = 0;
  const resolvers = [];
  const waitForFetch = (n) => new Promise((resolve) => {
    if (fetchCount >= n) resolve();
    else resolvers.push({ n, resolve });
  });
  globalThis.fetch = () => {
    fetchCount++;
    for (const waiter of resolvers.splice(0)) {
      if (fetchCount >= waiter.n) waiter.resolve();
      else resolvers.push(waiter);
    }
    return new Promise(() => {});
  };
  const syncState = track(syncOnce());
  await waitForFetch(1);
  await flushMicrotasks();

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await waitForFetch(2);
  await flushMicrotasks();
  assert.equal(syncState.settled, false);

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await flushMicrotasks();
  assert.equal(syncState.settled, true);
  assert.equal(syncState.value?.newCount, 0);
  assert.equal(syncState.value?.error, undefined);

  const [afterTimeout] = await listEmailSources(env, tenant);
  assert.equal(afterTimeout.status, "connected");
  assert.equal(afterTimeout.paused, false);
  assert.match(afterTimeout.lastError || "", /All models failed/i);
  assert.match(afterTimeout.lastError || "", /timed out/i);
  assert.equal(afterTimeout.lastError.includes(apiKey), false);
  assert.equal((await persisted.getCursor(scope)).lastUid, 0);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /timed out/i);
  assert.equal(alerts[0].message.includes(apiKey), false);

  globalThis.fetch = async () => jsonResponse({
    candidates: [{ content: { parts: [{ text: '{"is_urgent":false,"account_type":"OTHER","reason":"r"}' }] } }]
  });
  const recovered = await syncOnce();
  assert.equal(recovered.newCount, 1);
  assert.equal((await persisted.getCursor(scope)).lastUid, 1);
  assert.equal((await listEmailSources(env, tenant))[0].lastError, null);
});

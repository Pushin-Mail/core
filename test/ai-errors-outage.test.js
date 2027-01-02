import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { classifyAiError, redactAiSecrets, invokeOpenAI, invokeAnthropic, invokeGemini } from "../src/providers/index.js";
import {
  classifyTriageOutageOutcome,
  getAiOutageState,
  recordAiFailure,
  recordAiRecovery,
  reportProcessingFailure,
  reportTriageBatchOutage
} from "../src/core/ai-outage.js";
import { triageEnvelope, runTriage } from "../src/core/triage.js";
import { getSettings, saveSettings } from "../src/core/settings.js";
import { createMemoryStore } from "../src/core/store.js";
import { handleRequest } from "../src/app.js";
import { notifyFailure } from "../src/routes/inbound.js";
import { syncEmailSource } from "../src/core/email-sync.js";
import { listEmailSources, upsertEmailSource } from "../src/core/email-sources.js";
import { createDeferrableCursorStore, createStoreBackedSyncCursorStore } from "../src/core/sync-stores.js";
import { createDurableObjectBufferClass } from "../src/runtimes/cloudflare-do-buffer.js";
import { buildProviderHttpError } from "../src/providers/errors.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const tenant = { orgId: "default", userId: "default", accountId: "default" };
const verdict = '{"is_urgent":false,"account_type":"OTHER","reason":"ok","summary":"fine"}';

test("classifyAiError covers all 7 failure types across cloudflare, openai, anthropic, and gemini", () => {
  const cases = [
    ["cloudflare", "Cloudflare Workers AI binding (AI) is not configured", null, "unreachable"],
    ["cloudflare", "AiError: You have run out of Unified Billing credits", null, "no_credit"],
    ["cloudflare", "AiError: 10000: Authentication error", 401, "invalid_key"],
    ["cloudflare", "AiError: 3040: Capacity temporarily exceeded, rate limit", 429, "rate_limited"],
    ["cloudflare", "AiError: 4006: You have exceeded your daily free allocation", 429, "rate_limited"],
    ["cloudflare", "AiError: 5007: No such model: @cf/missing/model", 404, "unknown_model"],
    ["cloudflare", "Model timed out after 60000ms", null, "timed_out"],
    ["cloudflare", "Invalid JSON output: not json", null, "invalid_output"],

    ["openai", "OpenAI-compatible API key is required. Save a key for this host", null, "invalid_key"],
    ["openai", "OpenAI-compatible error (401): Incorrect API key provided", 401, "invalid_key"],
    ["openai", "OpenAI-compatible error (429): You exceeded your current quota (insufficient_quota)", 429, "no_credit"],
    ["openai", "OpenAI-compatible error (402): Payment Required: insufficient credits", 402, "no_credit"],
    ["openai", "OpenAI-compatible error (429): Rate limit reached for requests per minute", 429, "rate_limited"],
    ["openai", "OpenAI-compatible error (404): The model `gpt-missing` does not exist", 404, "unknown_model"],
    ["openai", "fetch failed: ECONNREFUSED 127.0.0.1:11434", null, "unreachable"],
    ["openai", "OpenAI-compatible error (530): error code: 1016", 530, "unreachable"],
    ["openai", "OpenAI-compatible error (530): error code: 1033", 530, "unreachable"],
    ["openai", "OpenAI-compatible error (521): error code: 521", 521, "unreachable"],
    ["openai", "OpenAI-compatible error (522): error code: 522", 522, "unreachable"],
    ["openai", "OpenAI-compatible error (523): error code: 523", 523, "unreachable"],
    ["openai", "Model timed out after 300000ms", null, "timed_out"],
    ["openai", "Output violated schema: {}", null, "invalid_output"],

    ["anthropic", "Anthropic API key is required", null, "invalid_key"],
    ["anthropic", "Anthropic error (401): invalid x-api-key", 401, "invalid_key"],
    ["anthropic", "Anthropic error (400): Your credit balance is too low to access the Anthropic API.", 400, "no_credit"],
    ["anthropic", "Anthropic error (429): rate_limit_error", 429, "rate_limited"],
    ["anthropic", "Anthropic error (529): overloaded_error", 529, "rate_limited"],
    ["anthropic", "Anthropic error (404): not_found_error: model: claude-missing", 404, "unknown_model"],
    ["anthropic", "Model timed out after 60000ms", null, "timed_out"],
    ["anthropic", "Empty response from Anthropic provider", null, "invalid_output"],

    ["gemini", "Gemini API key is required", null, "invalid_key"],
    ["gemini", "Gemini error (400): API key not valid. Please pass a valid API key.", 400, "invalid_key"],
    ["gemini", "Gemini error (403): PERMISSION_DENIED", 403, "invalid_key"],
    ["gemini", "Gemini error (402): billing account is not active", 402, "no_credit"],
    ["gemini", "Gemini error (429): RESOURCE_EXHAUSTED: Quota exceeded for quota metric", 429, "rate_limited"],
    ["gemini", "Gemini error (404): models/gemini-missing is not found", 404, "unknown_model"],
    ["gemini", "Model timed out after 60000ms", null, "timed_out"],
    ["gemini", "Empty response from Gemini provider", null, "invalid_output"]
  ];

  for (const [provider, message, status, expectedType] of cases) {
    const err = status ? Object.assign(new Error(message), { statusCode: status }) : new Error(message);
    if (expectedType === "timed_out") err.name = "TimeoutError";
    const info = classifyAiError(err, { provider, model: "test-model" });
    assert.equal(info.type, expectedType, `${provider}: ${message}`);
    assert.ok(info.summary.length > 0);
    assert.ok(info.fixField);
    assert.ok(info.fixLabel);
  }
});

test("provider adapters and redactAiSecrets strip keys from error text", async () => {
  const oaiKey = "sk-proj-secretOpenAIKeyValue999";
  const antKey = "sk-ant-secretAnthropicKeyValue888";
  const gemKey = "AIzaSySecretGeminiKeyValue77777";
  const customKey = "my-custom-provider-token-1234";

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("openai")) return new Response(`Bad key ${oaiKey} and ${customKey}`, { status: 401 });
    if (u.includes("anthropic")) return new Response(`Invalid x-api-key: ${antKey}`, { status: 401 });
    return new Response(`Rejected URL https://x.example?key=${gemKey}`, { status: 400 });
  };

  for (const [fn, key] of [
    [() => invokeOpenAI({}, "m", "p", { apiKey: oaiKey }), oaiKey],
    [() => invokeAnthropic({}, "m", "p", { apiKey: antKey }), antKey],
    [() => invokeGemini({}, "m", "p", { apiKey: gemKey }), gemKey]
  ]) {
    await assert.rejects(fn, (err) => {
      assert.equal(err.message.includes(key), false, `key leaked in ${err.message}`);
      assert.match(err.message, /\[redacted\]/);
      return true;
    });
  }

  const scrubbed = redactAiSecrets(
    `Bearer secret-bearer-123 https://a.test/v1?key=${gemKey} api_key=${customKey}`,
    [customKey]
  );
  assert.equal(scrubbed.includes(gemKey), false);
  assert.equal(scrubbed.includes(customKey), false);
  assert.equal(scrubbed.includes("secret-bearer-123"), false);
});

test("diagnostics 502 responses include classified aiError without leaking keys", async () => {
  const secretKey = "sk-proj-neverLeakThisDiagnosticKey123";
  const store = createMemoryStore();
  const env = { ADMIN_TOKEN: "adm", SETTINGS_STORE: store };
  await saveSettings(env, { aiProvider: "openai", aiApiKey: secretKey, aiBaseUrl: "https://api.openai.com/v1" });

  globalThis.fetch = async () => new Response(`Incorrect API key provided: ${secretKey}`, { status: 401 });

  const res = await handleRequest(new Request("https://ex.com/test/ai", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ sender: "a@b.com", subject: "s", body: "b" })
  }), env);
  assert.equal(res.status, 502);
  const json = await res.json();
  assert.equal(json.status, "error");
  assert.equal(json.aiError.type, "invalid_key");
  assert.equal(json.aiError.fixField, "aiApiKey");
  assert.equal(JSON.stringify(json).includes(secretKey), false);
});

test("long outage produces one alert across multiple messages, no extra writes, and one recovery alert", async () => {
  const baseStore = createMemoryStore();
  const writes = [];
  const store = {
    ...baseStore,
    putJson: async (key, value, opts) => {
      writes.push(key);
      return baseStore.putJson(key, value, opts);
    }
  };
  const env = { SETTINGS_STORE: store };
  const settings = { aiProvider: "openai", aiModels: "gpt-6-luna", aiApiKey: "sk-long-secret-key", notifyOnError: true };
  const alerts = [];
  const dispatch = async (_env, payload) => { alerts.push(payload); };

  const err1 = Object.assign(new Error("All models failed"), { code: "ai_unavailable", provider: "openai" });
  const first = await recordAiFailure(env, err1, settings, { tenant, dispatchNotifications: dispatch });
  assert.equal(first.alerted, true);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /AI Provider Error/i);
  assert.equal(alerts[0].message.includes("sk-long-secret-key"), false);
  const writesAfterFirst = writes.length;
  assert.equal(writesAfterFirst, 2);

  for (let i = 0; i < 5; i++) {
    const repeat = await recordAiFailure(env, err1, settings, { tenant, dispatchNotifications: dispatch });
    assert.equal(repeat.alerted, false);
    assert.equal(repeat.transitioned, false);
  }
  assert.equal(alerts.length, 1);
  assert.equal(writes.length, writesAfterFirst);
  assert.ok(await getAiOutageState(env, tenant));

  const rec1 = await recordAiRecovery(env, "openai", settings, { tenant, dispatchNotifications: dispatch });
  assert.equal(rec1.alerted, true);
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].title, /AI Provider Recovered/i);
  assert.equal(await getAiOutageState(env, tenant), null);

  const writesAfterRecovery = writes.length;
  const rec2 = await recordAiRecovery(env, "openai", settings, { tenant, dispatchNotifications: dispatch });
  assert.equal(rec2.alerted, false);
  assert.equal(writes.length, writesAfterRecovery);
});

test("notifyFailure alerts once for ai_unavailable inbound errors", async () => {
  const store = createMemoryStore({
    settings: {
      aiProvider: "openai",
      notifyOnError: true,
      notificationTargets: [{ id: "t1", type: "ntfy", topic: "outage-test", enabled: true }]
    }
  });
  const env = { SETTINGS_STORE: store };
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: String(init?.body || "") });
    return new Response(JSON.stringify({ ok: true }));
  };
  const aiErr = Object.assign(new Error("All models failed. Details: m: 503"), { code: "ai_unavailable", provider: "openai" });
  await notifyFailure(env, "a@ex.com", "First", aiErr, tenant);
  await notifyFailure(env, "b@ex.com", "Second", aiErr, tenant);
  await notifyFailure(env, "c@ex.com", "Third", aiErr, tenant);
  assert.equal(sent.length, 1);
});

test("aiFailureMode defaults to retry and supports rules_only and low_priority fallback", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  assert.equal((await getSettings(env)).aiFailureMode, "retry");

  await saveSettings(env, { aiFailureMode: "bogus" });
  assert.equal((await getSettings(env)).aiFailureMode, "retry");

  const failInvoker = async () => { throw Object.assign(new Error("Service unavailable"), { statusCode: 503 }); };

  await assert.rejects(
    () => runTriage("x@ex.com", "Hello", "Body", env, { settings: { aiProvider: "openai", aiModels: "m", aiFailureMode: "retry" }, invokeModel: failInvoker }),
    (err) => err.code === "ai_unavailable"
  );

  const dispatches = [];
  const rulesOnlyEnv = { SETTINGS_STORE: createMemoryStore() };
  const rulesOnlyRes = await triageEnvelope(
    { source: { kind: "email", provider: "imap" }, sender: { address: "x@ex.com" }, subject: "Hi", bodyText: "Body" },
    rulesOnlyEnv,
    {
      settings: { aiProvider: "openai", aiModels: "m", aiFailureMode: "rules_only", notifyOnError: true },
      invokeModel: failInvoker,
      dispatchNotifications: async (_e, payload) => { dispatches.push(payload); return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] }; }
    }
  );
  assert.equal(rulesOnlyRes._meta.source, "fallback");
  assert.equal(rulesOnlyRes._meta.fallbackMode, "rules_only");
  assert.equal(rulesOnlyRes.is_urgent, false);
  assert.equal(dispatches.length, 1);
  assert.match(dispatches[0].title, /AI Provider Error/i);

  const lowPrioDispatches = [];
  const lowPrioEnv = { SETTINGS_STORE: createMemoryStore() };
  const lowPrioRes = await triageEnvelope(
    { source: { kind: "email", provider: "imap" }, sender: { address: "x@ex.com" }, subject: "Need info", bodyText: "Please reply" },
    lowPrioEnv,
    {
      settings: { aiProvider: "openai", aiModels: "m", aiFailureMode: "low_priority", notifyOnError: true },
      invokeModel: failInvoker,
      dispatchNotifications: async (_e, payload) => { lowPrioDispatches.push(payload); return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] }; }
    }
  );
  assert.equal(lowPrioRes._meta.source, "fallback");
  assert.equal(lowPrioRes._meta.fallbackMode, "low_priority");
  assert.equal(lowPrioRes.is_urgent, true);
  assert.equal(lowPrioDispatches.length, 2);
  assert.match(lowPrioDispatches[0].title, /AI Provider Error/i);
  assert.equal(lowPrioDispatches[1].priority, -1);
  assert.equal(lowPrioDispatches[1].sound, "none");

  const ruleMatchRes = await triageEnvelope(
    { source: { kind: "email", provider: "imap" }, sender: { address: "vip@ex.com" }, subject: "Hi", bodyText: "Body" },
    rulesOnlyEnv,
    {
      settings: { aiProvider: "openai", aiModels: "m", aiFailureMode: "rules_only", rules: { alwaysUrgentSenders: ["vip@ex.com"] } },
      invokeModel: failInvoker
    }
  );
  assert.equal(ruleMatchRes._meta.source, "rule");
  assert.equal(ruleMatchRes.is_urgent, true);
});

test("mailbox sync in rules_only mode advances cursor and sends outage then recovery alert", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  await upsertEmailSource(env, { id: "s1", connectorType: "imap", label: "Work", email: "a@example.com" }, tenant);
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
  const settings = { aiProvider: "openai", aiModels: "m", aiApiKey: "sk-sync-secret-1234", aiFailureMode: "rules_only", notifyOnError: true };
  const alerts = [];
  const sync = async () => {
    const [source] = await listEmailSources(env, tenant);
    return syncEmailSource(source, env, { connector, settings, dispatchNotifications: async (_e, payload) => { alerts.push(payload); return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] }; } });
  };

  globalThis.fetch = async () => new Response("down", { status: 503 });
  await sync();
  assert.equal((await persisted.getCursor(scope)).lastUid, 1);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /AI Provider Error/i);

  mail.push({ ...mail[0], messageId: "<2@x>", subject: "two" });
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
  await sync();
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].title, /AI Provider Recovered/i);
});

test("alternating invalid_output and good responses do not open ai-outage or emit alert pairs", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  await upsertEmailSource(env, { id: "s1", connectorType: "imap", label: "Work", email: "a@example.com" }, tenant);
  const persisted = createStoreBackedSyncCursorStore(store);
  const cursors = createDeferrableCursorStore(persisted);
  const scope = { tenant, provider: "imap", accountId: "s1" };
  await persisted.setCursor(scope, { lastUid: 0 });
  const mail = [];
  const connector = {
    cursorStage: cursors,
    async syncNew() {
      const { lastUid } = await cursors.getCursor(scope);
      const envelopes = mail.slice(lastUid);
      await cursors.setCursor(scope, { lastUid: mail.length });
      return { envelopes };
    }
  };
  const settings = { aiProvider: "openai", aiModels: "m", aiApiKey: "sk-alt-test-1234", notifyOnError: true };
  const alerts = [];
  const sync = async (idx, good) => {
    mail.push({ kind: "email", messageId: `<${idx}@x>`, subject: `m${idx}`, bodyText: "b", sender: { address: "x@example.com" }, source: { kind: "email", provider: "imap" } });
    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: good ? verdict : "not json" } }] }));
    const [source] = await listEmailSources(env, tenant);
    return syncEmailSource(source, env, { connector, settings, dispatchNotifications: async (_e, payload) => { alerts.push(payload); return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] }; } });
  };
  await sync(1, false);
  await sync(2, true);
  await sync(3, false);
  await sync(4, true);
  await sync(5, false);
  await sync(6, true);
  assert.equal(await getAiOutageState(env, tenant), null);
  assert.equal(alerts.length, 1);
  assert.doesNotMatch(alerts[0].title, /Recovered/i);
});

test("inbound notifyFailure never promises automatic retry and includes sender and subject", async () => {
  const store = createMemoryStore({
    settings: {
      aiProvider: "openai",
      notifyOnError: true,
      notificationTargets: [{ id: "t1", type: "ntfy", topic: "inbound-outage", enabled: true }]
    }
  });
  const env = { SETTINGS_STORE: store };
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(String(init?.body || ""));
    return new Response(JSON.stringify({ ok: true }));
  };
  const aiErr = Object.assign(new Error("All models failed: 503"), { code: "ai_unavailable", provider: "openai", retryable: true });
  await notifyFailure(env, "boss@example.com", "Urgent Contract", aiErr, tenant);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /boss@example\.com/);
  assert.match(sent[0], /Urgent Contract/);
  assert.match(sent[0], /not processed|resent/i);
  assert.doesNotMatch(sent[0], /retried automatically/i);
});

test("buffered chat DO routes ai_unavailable through outage tracking across alarm retries", async () => {
  const memStore = createMemoryStore();
  const env = { SETTINGS_STORE: memStore };
  const alerts = [];
  const data = new Map();
  const state = {
    storage: {
      get: async (k) => data.get(k),
      put: async (k, v) => data.set(k, v),
      delete: async (k) => data.delete(k),
      setAlarm: async () => {},
      deleteAlarm: async () => {}
    }
  };
  const aiErr = Object.assign(new Error("All models failed: 503"), { code: "ai_unavailable", provider: "openai", retryable: true });
  const DoClass = createDurableObjectBufferClass({
    triageFn: async () => { throw aiErr; },
    dispatchNotifications: async (_e, payload) => { alerts.push(payload); return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] }; }
  });
  const instance = new DoClass(state, env);
  data.set("conv", {
    tenant, accountId: "a1", source: { kind: "chat", provider: "slack" },
    conversation: { id: "c1", type: "group", name: "Ops" },
    pending: [{ messageId: "m1", bodyText: "hi", source: { kind: "chat", provider: "slack" } }],
    context: [], recentArrivalTimes: [], firstPendingAt: Date.now(), nextFlushAt: null, lastAlertedAt: null, lastAlertPriority: null
  });
  await assert.rejects(() => instance.flushPending("alarm"));
  await assert.rejects(() => instance.flushPending("alarm"));
  await assert.rejects(() => instance.flushPending("alarm"));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /AI Provider Error/i);
  assert.ok(await getAiOutageState(env, tenant));

  const badOutAlerts = [];
  const badOutData = new Map();
  const badOutState = {
    storage: {
      get: async (k) => badOutData.get(k),
      put: async (k, v) => badOutData.set(k, v),
      delete: async (k) => badOutData.delete(k),
      setAlarm: async () => {},
      deleteAlarm: async () => {}
    }
  };
  const badOutErr = Object.assign(new Error("All models failed: Invalid JSON output"), {
    code: "ai_unavailable",
    provider: "openai",
    aiFailure: classifyAiError(new Error("Invalid JSON output: garbage"), { provider: "openai" })
  });
  const BadOutDo = createDurableObjectBufferClass({
    triageFn: async () => { throw badOutErr; },
    dispatchNotifications: async (_e, payload) => {
      badOutAlerts.push(payload);
      const cur = badOutData.get("conv");
      badOutData.set("conv", { ...cur, pending: [...cur.pending, { messageId: "concurrent-msg", bodyText: "keep", source: { kind: "chat", provider: "slack" } }] });
      return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
    }
  });
  const badOutInstance = new BadOutDo(badOutState, { SETTINGS_STORE: createMemoryStore() });
  badOutData.set("conv", {
    tenant, accountId: "a1", source: { kind: "chat", provider: "slack" },
    conversation: { id: "c2", type: "group", name: "Dev" },
    pending: [{ messageId: "m2", bodyText: "hi", source: { kind: "chat", provider: "slack" } }],
    context: [], recentArrivalTimes: [], firstPendingAt: Date.now(), nextFlushAt: null, lastAlertedAt: null, lastAlertPriority: null
  });
  await assert.rejects(() => badOutInstance.flushPending("alarm"));
  assert.ok(badOutData.get("conv").pending.some((m) => m.messageId === "concurrent-msg"));
  await assert.rejects(() => badOutInstance.flushPending("alarm"));
  await assert.rejects(() => badOutInstance.flushPending("alarm"));
  assert.equal(badOutAlerts.length, 1);
});

test("concurrent outage failures send one alert even with a slow notifier", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  const settings = { aiProvider: "openai", notifyOnError: true };
  const aiErr = Object.assign(new Error("503 down"), { code: "ai_unavailable", provider: "openai" });
  const alerts = [];
  const slowDispatch = async (_e, payload) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    alerts.push(payload);
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  await Promise.all([
    recordAiFailure(env, aiErr, settings, { tenant, dispatchNotifications: slowDispatch }),
    new Promise((resolve) => setTimeout(resolve, 15)).then(() => recordAiFailure(env, aiErr, settings, { tenant, dispatchNotifications: slowDispatch }))
  ]);
  assert.equal(alerts.length, 1);
  assert.ok((await getAiOutageState(env, tenant))?.alertSentAt);
});

function createMockDoNamespace(DoClass, env) {
  const instances = new Map();
  return {
    idFromName: (name) => String(name),
    get: (id) => {
      if (!instances.has(id)) {
        const data = new Map();
        const state = {
          storage: {
            get: async (k) => data.get(k),
            put: async (k, v) => data.set(k, v),
            delete: async (k) => data.delete(k),
            setAlarm: async () => {},
            deleteAlarm: async () => {}
          }
        };
        const instance = new DoClass(state, env);
        instances.set(id, { instance, data });
      }
      return instances.get(id).instance;
    },
    getData: (id) => instances.get(String(id))?.data
  };
}

async function sendBufferedInbound(env, text, id) {
  return handleRequest(new Request("https://ex.com/inbound/message", {
    method: "POST",
    headers: { "X-Ingest-Token": "ing-tok", "Content-Type": "application/json" },
    body: JSON.stringify({
      source: { kind: "chat", provider: "slack" },
      conversation: { id: "c-outage", type: "dm", name: "Ana" },
      sender: { id: "u1", displayName: "Ana" },
      messageId: id,
      bodyText: text
    })
  }), env);
}

test("buffered chat through /inbound/message sends one outage alert during a provider-wide outage", async () => {
  const store = createMemoryStore({
    settings: {
      aiProvider: "cloudflare",
      aiModels: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      notifyOnError: true,
      notificationTargets: [{ id: "t1", type: "webhook", url: "https://hook.example/alert", enabled: true }]
    }
  });
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")) });
    return new Response("ok", { status: 200 });
  };
  const DoClass = createDurableObjectBufferClass({ bufferConfig: { maxBatchSize: 1 } });
  const env = {
    INGEST_TOKEN: "ing-tok",
    SETTINGS_STORE: store,
    AI: { run: async () => { throw new TypeError("fetch failed: ECONNREFUSED"); } }
  };
  env.CONVERSATION_BUFFER_DO = createMockDoNamespace(DoClass, env);

  for (let i = 1; i <= 4; i++) {
    const res = await sendBufferedInbound(env, `msg ${i}`, `m-${i}`);
    assert.equal(res.status, 500);
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.title, /AI Provider Error/i);
  assert.ok(await getAiOutageState(env, tenant));
});

test("buffered chat through /inbound/message rate-limits repeated invalid_output alerts and keeps 24h stamp only when sent", async () => {
  const store = createMemoryStore({
    settings: {
      aiProvider: "cloudflare",
      aiModels: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      notifyOnError: true,
      notificationTargets: [{ id: "t1", type: "webhook", url: "https://hook.example/alert", enabled: true }]
    }
  });
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")) });
    return new Response("ok", { status: 200 });
  };
  const DoClass = createDurableObjectBufferClass({ bufferConfig: { maxBatchSize: 1 } });
  const env = {
    INGEST_TOKEN: "ing-tok",
    SETTINGS_STORE: store,
    AI: { run: async () => ({ response: "not valid json" }) }
  };
  env.CONVERSATION_BUFFER_DO = createMockDoNamespace(DoClass, env);

  for (let i = 1; i <= 4; i++) {
    const res = await sendBufferedInbound(env, `bad ${i}`, `b-${i}`);
    assert.equal(res.status, 500);
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.title, /AI Provider Error/i);
  assert.equal(await getAiOutageState(env, tenant), null);

  const failStore = createMemoryStore({
    settings: {
      aiProvider: "cloudflare",
      aiModels: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      notifyOnError: true,
      notificationTargets: [{ id: "t1", type: "webhook", url: "https://hook.example/alert", enabled: true }]
    }
  });
  let webhookHits = 0;
  globalThis.fetch = async () => {
    webhookHits++;
    return new Response("down", { status: 500 });
  };
  const DoFailClass = createDurableObjectBufferClass({ bufferConfig: { maxBatchSize: 1 } });
  const failEnv = {
    INGEST_TOKEN: "ing-tok",
    SETTINGS_STORE: failStore,
    AI: { run: async () => { throw new TypeError("fetch failed: ECONNREFUSED"); } }
  };
  failEnv.CONVERSATION_BUFFER_DO = createMockDoNamespace(DoFailClass, failEnv);

  for (let i = 1; i <= 3; i++) {
    const res = await sendBufferedInbound(failEnv, `outage ${i}`, `f-${i}`);
    assert.equal(res.status, 500);
  }
  assert.equal(webhookHits, 1);
  assert.equal((await getAiOutageState(failEnv, tenant))?.alertSentAt, null);

  const mutedStore = createMemoryStore({
    settings: {
      aiProvider: "cloudflare",
      aiModels: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      notifyOnError: false,
      notificationTargets: [{ id: "t1", type: "webhook", url: "https://hook.example/alert", enabled: true }]
    }
  });
  let mutedHits = 0;
  globalThis.fetch = async () => { mutedHits++; return new Response("ok", { status: 200 }); };
  const DoMutedClass = createDurableObjectBufferClass({ bufferConfig: { maxBatchSize: 1 } });
  const mutedEnv = {
    INGEST_TOKEN: "ing-tok",
    SETTINGS_STORE: mutedStore,
    AI: { run: async () => { throw new TypeError("fetch failed: ECONNREFUSED"); } }
  };
  mutedEnv.CONVERSATION_BUFFER_DO = createMockDoNamespace(DoMutedClass, mutedEnv);
  assert.equal((await sendBufferedInbound(mutedEnv, "muted 1", "mu-1")).status, 500);
  assert.equal((await sendBufferedInbound(mutedEnv, "muted 2", "mu-2")).status, 500);
  assert.equal(mutedHits, 0);
});

test("outage tracking retries KV write after 1s rate limit, serializes simultaneous calls, and skips cleared DO state", async () => {
  const mem = createMemoryStore();
  const lastWriteMs = new Map();
  let rejectedWrites = 0;
  const kvStore = {
    ...mem,
    putJson: async (key, value, opts) => {
      const nowMs = Date.now();
      const prev = lastWriteMs.get(key) ?? -Infinity;
      if (nowMs - prev < 1000) {
        rejectedWrites++;
        throw new Error("429 Too Many Requests: KV write limit");
      }
      lastWriteMs.set(key, nowMs);
      return mem.putJson(key, value, opts);
    }
  };
  const env = { SETTINGS_STORE: kvStore };
  const settings = { aiProvider: "openai", notifyOnError: true };
  const aiErr = Object.assign(new Error("503 down"), { code: "ai_unavailable", provider: "openai" });
  const alerts = [];
  const start = Date.now();
  const fastDispatch = async (_e, payload) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    alerts.push(payload);
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  for (let elapsed = 0; elapsed <= 6 * 60 * 60 * 1000; elapsed += 5 * 60 * 1000) {
    await recordAiFailure(env, aiErr, settings, { tenant, now: start + elapsed, dispatchNotifications: fastDispatch });
  }
  assert.equal(rejectedWrites, 1);
  assert.equal(alerts.length, 1);
  assert.ok((await getAiOutageState(env, tenant))?.alertSentAt);

  const raceAlerts = [];
  const raceEnv = { SETTINGS_STORE: createMemoryStore() };
  const trackDispatch = async (_e, payload) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    raceAlerts.push(payload);
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  await Promise.all([
    recordAiFailure(raceEnv, aiErr, settings, { tenant, dispatchNotifications: trackDispatch }),
    recordAiFailure(raceEnv, aiErr, settings, { tenant, dispatchNotifications: trackDispatch })
  ]);
  assert.equal(raceAlerts.length, 1);

  const clearedData = new Map();
  const clearedState = {
    storage: {
      get: async (k) => clearedData.get(k),
      put: async (k, v) => clearedData.set(k, v),
      delete: async (k) => clearedData.delete(k),
      setAlarm: async () => {},
      deleteAlarm: async () => {}
    }
  };
  const badOutErr = Object.assign(new Error("Malformed System One response"), {
    code: "ai_unavailable",
    provider: "cloudflare",
    aiFailure: classifyAiError(new Error("Malformed System One response: missing answers"), { provider: "cloudflare" })
  });
  assert.equal(badOutErr.aiFailure.type, "invalid_output");
  assert.equal(badOutErr.aiFailure.providerWide, false);
  const ClearDo = createDurableObjectBufferClass({
    triageFn: async () => { throw badOutErr; },
    dispatchNotifications: async () => {
      clearedData.delete("conv");
      return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
    }
  });
  const clearInstance = new ClearDo(clearedState, { SETTINGS_STORE: createMemoryStore() });
  clearedData.set("conv", {
    tenant, accountId: "a1", source: { kind: "chat", provider: "slack" },
    conversation: { id: "c-clear", type: "group", name: "Ops" },
    pending: [{ messageId: "m-clear", bodyText: "hi", source: { kind: "chat", provider: "slack" } }],
    context: [], recentArrivalTimes: [], firstPendingAt: Date.now(), nextFlushAt: null, lastAlertedAt: null, lastAlertPriority: null
  });
  await assert.rejects(() => clearInstance.flushPending("alarm"));
  assert.equal(clearedData.get("conv"), undefined);

  const kvData = new Map();
  const mockKv = {
    get: async (k, opts) => {
      const val = kvData.get(k);
      if (val === undefined) return null;
      return opts === "json" || opts?.type === "json" ? JSON.parse(val) : val;
    },
    put: async (k, v) => { kvData.set(k, String(v)); },
    delete: async (k) => { kvData.delete(k); }
  };
  const kvEnv = { SETTINGS_KV: mockKv };
  const kvOutageAlerts = [];
  const kvRecoveryAlerts = [];
  const slowOutageDispatch = async (_e, payload) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    kvOutageAlerts.push(payload);
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  const slowRecoveryDispatch = async (_e, payload) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    kvRecoveryAlerts.push(payload);
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  await Promise.all([
    recordAiFailure(kvEnv, aiErr, settings, { tenant, dispatchNotifications: slowOutageDispatch }),
    recordAiFailure(kvEnv, aiErr, settings, { tenant, dispatchNotifications: slowOutageDispatch })
  ]);
  assert.equal(kvOutageAlerts.length, 1);

  await Promise.all([
    recordAiRecovery(kvEnv, "openai", settings, { tenant, dispatchNotifications: slowRecoveryDispatch }),
    recordAiRecovery(kvEnv, "openai", settings, { tenant, dispatchNotifications: slowRecoveryDispatch })
  ]);
  assert.equal(kvRecoveryAlerts.length, 1);
});

test("redact runs before truncation, tightens numeric/billing classification, and retries undelivered outage alerts", async () => {
  const secret = "unprefixedLongSecretValueCrossingThe400CharBoundary123456";
  const err = buildProviderHttpError("OpenAI-compatible", 400, `${"x".repeat(385)}${secret}`, [secret]);
  assert.equal(err.message.includes(secret.slice(0, 12)), false);

  const gem429Body = JSON.stringify({
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: "You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests"
    }
  });
  const gem429Err = buildProviderHttpError("Gemini", 429, gem429Body, []);
  const gem429 = classifyAiError(gem429Err, { provider: "gemini" });
  assert.equal(gem429.type, "rate_limited");

  const maxTok = classifyAiError(
    Object.assign(new Error("max_tokens must be <= 10000"), { statusCode: 400 }),
    { provider: "openai" }
  );
  assert.equal(maxTok.type, "unknown");

  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  const settings = { aiProvider: "openai", notifyOnError: true };
  const aiErr = Object.assign(new Error("503 down"), { code: "ai_unavailable", provider: "openai" });
  const failed = await recordAiFailure(env, aiErr, settings, {
    tenant, now: 1000, dispatchNotifications: async () => ({ total: 1, sent: 0, failed: 1, skipped: 0, results: [] })
  });
  assert.equal(failed.alerted, false);
  assert.equal((await getAiOutageState(env, tenant))?.alertSentAt, null);

  const retried = await recordAiFailure(env, aiErr, settings, {
    tenant, now: 1000 + 61 * 60 * 1000, dispatchNotifications: async () => ({ total: 1, sent: 1, failed: 0, skipped: 0, results: [] })
  });
  assert.equal(retried.alerted, true);
  assert.ok((await getAiOutageState(env, tenant))?.alertSentAt);
});

test("ai-outage lifecycle classifies outcomes uniformly and enforces 24h message alert cap", async () => {
  assert.equal(classifyTriageOutageOutcome({ _meta: { source: "ai", provider: "openai" } }).kind, "recovered");
  assert.equal(classifyTriageOutageOutcome({ _meta: { source: "decision", provider: "local-decision" } }).kind, "neutral");
  assert.equal(classifyTriageOutageOutcome({ _meta: { source: "rule", provider: "rule" } }).kind, "neutral");
  assert.equal(classifyTriageOutageOutcome({ _meta: { source: "fallback", provider: "openai", aiError: { summary: "down" } } }).kind, "failure");

  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };
  const cfg = { aiProvider: "openai", notifyOnError: true };
  const alerts = [];
  const dispatch = async (_e, payload) => { alerts.push(payload); return { sent: 1 }; };
  const nonProviderWide = Object.assign(new Error("Output violated schema"), {
    code: "ai_unavailable",
    provider: "openai",
    aiFailure: { type: "invalid_output", provider: "openai", providerWide: false, summary: "bad output", detail: "bad" }
  });

  const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  const first = await reportProcessingFailure(env, nonProviderWide, cfg, {
    tenant, now: t0, sender: "alice", subject: "sub", itemKind: "message", willRetry: true, dispatchNotifications: dispatch
  });
  assert.equal(first.sent, true);
  assert.equal(first.shouldStampMessageAlert, true);

  const second = await reportProcessingFailure(env, nonProviderWide, cfg, {
    tenant, now: t0 + 60_000, sender: "alice", subject: "sub", itemKind: "message", willRetry: true,
    lastMessageAlertAt: new Date(t0).toISOString(), dispatchNotifications: dispatch
  });
  assert.equal(second.sent, false);
  assert.equal(second.shouldStampMessageAlert, false);

  const neutral = await reportTriageBatchOutage(env, { failures: [], recovered: false }, cfg, {
    tenant, now: t0 + 120_000, dispatchNotifications: dispatch
  });
  assert.equal(neutral.kind, "neutral");
  assert.equal(alerts.length, 1);
});

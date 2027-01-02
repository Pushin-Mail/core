import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildAiCredentialSavePayload,
  buildBoxPromptProfile,
  extractBoxState,
  getServerlessPrivateUrlWarning,
  initAiCredentialFormState,
  isLegacyDefaultCascade,
  matchCascadePreset,
  switchAiCredentialFormProvider
} from "../src/core/settings-form-state.js";
import { getSettings, saveSettings, resetSettings, dispatchNotifications, getNotificationTargets } from "../src/core/settings.js";
import { getConfiguredModels, DEFAULT_MODELS } from "../src/core/config.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { createMemoryStore } from "../src/core/store.js";
import { createModelInvoker } from "../src/providers/index.js";
import { runTriage } from "../src/core/triage.js";
import { handleRequest } from "../src/app.js";
import { notifyFailure } from "../src/routes/inbound.js";

const realFetch = globalThis.fetch;
let fetchCalls;

beforeEach(() => {
  fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return new Response(JSON.stringify({ status: 1, ok: true }));
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("getSettings returns default settings when KV is not configured", async () => {
  const settings = await getSettings({});
  assert.ok(settings.urgencyPrompt);
  assert.equal(settings.aiProvider, "cloudflare");
  assert.equal(settings.aiModels, "");
  assert.equal(settings.aiGatewayId, "");
  assert.ok(Array.isArray(settings.notificationTargets));
  assert.ok(settings.rules);
});

test("getSettings honors optional env AI_GATEWAY_ID override and explicit empty stored value", async () => {
  const fromEnv = await getSettings({ AI_GATEWAY_ID: "my-gw" });
  assert.equal(fromEnv.aiGatewayId, "my-gw");

  const emptyStored = createMemoryStore({ settings: { aiGatewayId: "" } });
  const loadedEmpty = await getSettings({ AI_GATEWAY_ID: "my-gw", SETTINGS_STORE: emptyStored });
  assert.equal(loadedEmpty.aiGatewayId, "");
});

test("getSettings loads from KV when available", async () => {
  const env = {
    SETTINGS_KV: {
      get: async (key) => (key === "settings" ? {
        urgencyPrompt: "Custom prompt",
        aiProvider: "openai",
        aiModels: "gpt-4o-mini",
        aiGatewayId: "custom-gateway",
        notificationTargets: []
      } : null)
    }
  };
  const settings = await getSettings(env);
  assert.equal(settings.urgencyPrompt, "Custom prompt");
  assert.equal(settings.aiProvider, "openai");
  assert.equal(settings.aiModels, "gpt-4o-mini");
  assert.equal(settings.aiGatewayId, "custom-gateway");
});

test("saveSettings merges partial updates without wiping existing fields", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };

  await saveSettings(env, {
    urgencyPrompt: "Keep me",
    aiProvider: "openai",
    notificationTargets: [{ id: "t1", type: "ntfy", topic: "abc" }]
  });
  await saveSettings(env, { urgencyPrompt: "Updated prompt" });

  const loaded = await getSettings(env);
  assert.equal(loaded.urgencyPrompt, "Updated prompt");
  assert.equal(loaded.aiProvider, "openai");
  assert.equal(loaded.notificationTargets.length, 1);

  await resetSettings(env, { keepTargets: true });
  const afterReset = await getSettings(env);
  assert.equal(afterReset.aiProvider, "cloudflare");
  assert.equal(afterReset.notificationTargets.length, 1);
});

test("saveSettings throws when store is not configured", async () => {
  await assert.rejects(
    async () => await saveSettings({}, { urgencyPrompt: "test" }),
    /SETTINGS_KV binding not configured/
  );
});

test("dispatchNotifications sends to enabled matching targets and skips disabled/filtered", async () => {
  const store = createMemoryStore({
    settings: {
      notificationTargets: [
        { id: "1", type: "ntfy", topic: "all-work", accountTypes: ["WORK"], enabled: true },
        { id: "2", type: "ntfy", topic: "disabled-target", enabled: false },
        { id: "3", type: "ntfy", topic: "personal-only", accountTypes: ["PERSONAL"], enabled: true },
        { id: "4", type: "pushover", token: "app", user: "user", enabled: true }
      ]
    }
  });

  const summary = await dispatchNotifications({ SETTINGS_STORE: store }, { title: "Work", message: "Msg", accountType: "WORK" });
  assert.equal(summary.sent, 2);
  assert.equal(summary.skipped, 2);
  assert.ok(fetchCalls.some((c) => c.url.includes("ntfy.sh/all-work")));
  assert.ok(fetchCalls.some((c) => c.url.includes("pushover.net")));
});

test("dispatchNotifications skips when no targets configured and handles failures gracefully", async () => {
  const emptyStore = createMemoryStore({ settings: { notificationTargets: [] } });
  await dispatchNotifications({ SETTINGS_STORE: emptyStore }, { title: "Test", message: "Msg" });
  assert.equal(fetchCalls.length, 0);

  let callCount = 0;
  globalThis.fetch = async () => {
    callCount++;
    if (callCount === 1) return new Response(JSON.stringify({ ok: true }));
    throw new Error("Network error");
  };
  const failStore = createMemoryStore({
    settings: {
      notificationTargets: [
        { type: "ntfy", topic: "test1" },
        { type: "pushover", token: "app", user: "user" }
      ]
    }
  });
  const res = await dispatchNotifications({ SETTINGS_STORE: failStore }, { title: "Test", message: "Msg" });
  assert.equal(res.sent, 1);
  assert.equal(res.failed, 1);
});

test("getNotificationTargets falls back to env Pushover secrets if no targets saved", async () => {
  const targets = await getNotificationTargets({ PUSHOVER_APP_TOKEN: "a", PUSHOVER_USER_KEY: "u" });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].type, "pushover");
});

test("getSettings defaults summarize to true and preserves summarize false", async () => {
  const defaults = await getSettings({});
  assert.equal(defaults.summarize, true);

  const missingInStore = createMemoryStore({ settings: { aiProvider: "openai" } });
  const loadedMissing = await getSettings({ SETTINGS_STORE: missingInStore });
  assert.equal(loadedMissing.summarize, true);

  const disabledStore = createMemoryStore({ settings: { summarize: false } });
  const loadedDisabled = await getSettings({ SETTINGS_STORE: disabledStore });
  assert.equal(loadedDisabled.summarize, false);
});

test("saveSettings rejects non-object payloads and getSettings recovers from corrupt stored state", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };

  for (const badPayload of [null, [], "invalid"]) {
    await assert.rejects(() => saveSettings(env, badPayload), TypeError);
  }

  const fromString = await getSettings({ SETTINGS_STORE: { getJson: async () => "corrupt-string" } });
  assert.equal(fromString.aiProvider, "cloudflare");
  assert.deepEqual(fromString.notificationTargets, []);

  await store.putJson("settings", []);
  const fromArray = await getSettings(env);
  assert.equal(fromArray.aiProvider, "cloudflare");
  assert.deepEqual(fromArray.notificationTargets, []);

  await store.putJson("settings", {
    aiProvider: 123,
    notificationTargets: [null, "bad", [], { id: "ok", type: "ntfy", topic: "valid" }]
  });
  const sanitized = await getSettings(env);
  assert.equal(sanitized.aiProvider, "cloudflare");
  assert.equal(sanitized.notificationTargets.length, 1);
  assert.equal(sanitized.notificationTargets[0].id, "ok");
});

test("saving unrelated settings or resetting does not store model names and clearing returns to defaults", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store, AI_MODELS: "env-model-1,env-model-2" };

  await saveSettings(env, { urgencyPrompt: "Custom prompt" });
  const rawAfterSave = await store.getJson("settings");
  assert.equal(rawAfterSave.aiModels, "");

  assert.deepEqual(getConfiguredModels(env, await getSettings(env)), ["env-model-1", "env-model-2"]);
  assert.deepEqual(getConfiguredModels({ SETTINGS_STORE: store }, await getSettings({ SETTINGS_STORE: store })), DEFAULT_MODELS);

  await saveSettings(env, { aiModels: "custom-a,custom-b" });
  await saveSettings(env, { urgencyPrompt: "Another edit" });
  assert.equal((await store.getJson("settings")).aiModels, "custom-a,custom-b");
  assert.deepEqual(getConfiguredModels(env, await getSettings(env)), ["custom-a", "custom-b"]);

  await saveSettings(env, { aiModels: ["arr-a", " arr-b "] });
  assert.equal((await store.getJson("settings")).aiModels, "arr-a,arr-b");
  assert.deepEqual(getConfiguredModels(env, await getSettings(env)), ["arr-a", "arr-b"]);

  await store.putJson("settings", { aiModels: ["stored-a", "stored-b"] });
  assert.equal((await getSettings(env)).aiModels, "stored-a,stored-b");
  await saveSettings(env, { urgencyPrompt: "Preserve array" });
  assert.equal((await store.getJson("settings")).aiModels, "stored-a,stored-b");

  await saveSettings(env, { aiModels: "   " });
  assert.equal((await store.getJson("settings")).aiModels, "");

  await saveSettings(env, { aiModels: "custom-z" });
  await resetSettings(env, { keepTargets: true });
  assert.equal((await store.getJson("settings")).aiModels, "");
});

test("empty aiModels resolves per-provider defaults, honors AI_MODELS and org-locked models", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };

  assert.deepEqual(getConfiguredModels({}, { aiProvider: "cloudflare", aiModels: "" }), DEFAULT_MODELS);
  assert.deepEqual(getConfiguredModels({}, { aiProvider: "openai", aiModels: "" }), ["gpt-6-luna"]);
  assert.deepEqual(getConfiguredModels({}, { aiProvider: "anthropic", aiModels: "" }), ["claude-haiku-5-5"]);
  assert.deepEqual(getConfiguredModels({}, { aiProvider: "gemini", aiModels: "" }), ["gemini-3.5-flash-lite"]);

  await saveSettings(env, { aiProvider: "gemini" });
  assert.deepEqual(getConfiguredModels(env, await getSettings(env)), ["gemini-3.5-flash-lite"]);
  await saveSettings(env, { aiProvider: "openai" });
  assert.deepEqual(getConfiguredModels(env, await getSettings(env)), ["gpt-6-luna"]);

  assert.deepEqual(getConfiguredModels({ AI_MODELS: "env-m1,env-m2" }, { aiProvider: "openai", aiModels: "" }), ["env-m1", "env-m2"]);

  const tenant = { orgId: "org1", userId: "u1", accountId: "a1" };
  await saveOrgPolicy(env, "org1", { orgLockedPolicies: { aiModels: "org-m1,org-m2" } });
  const effective = await getSettings(env, tenant);
  assert.deepEqual(getConfiguredModels({ AI_MODELS: "env-m1" }, effective), ["org-m1", "org-m2"]);
});

test("AI_PROVIDER applies on an empty store without overriding saved providers or freezing env defaults", async () => {
  const noStore = await getSettings({ AI_PROVIDER: "gemini" });
  assert.equal(noStore.aiProvider, "gemini");
  assert.equal(noStore.aiModels, "");
  assert.deepEqual(getConfiguredModels({ AI_PROVIDER: "gemini" }, noStore), ["gemini-3.5-flash-lite"]);

  const emptyStore = createMemoryStore();
  const envGemini = { SETTINGS_STORE: emptyStore, AI_PROVIDER: "gemini" };
  const fresh = await getSettings(envGemini);
  assert.equal(fresh.aiProvider, "gemini");
  assert.deepEqual(getConfiguredModels(envGemini, fresh), ["gemini-3.5-flash-lite"]);

  const envWithModels = { SETTINGS_STORE: emptyStore, AI_PROVIDER: "gemini", AI_MODELS: "gemini-override" };
  assert.deepEqual(getConfiguredModels(envWithModels, await getSettings(envWithModels)), ["gemini-override"]);

  await saveSettings(envGemini, { urgencyPrompt: "Unrelated change" });
  assert.equal((await emptyStore.getJson("settings")).aiProvider, "");
  assert.equal((await getSettings({ SETTINGS_STORE: emptyStore, AI_PROVIDER: "openai" })).aiProvider, "openai");

  await saveSettings(envGemini, { aiProvider: "anthropic" });
  assert.equal((await getSettings(envGemini)).aiProvider, "anthropic");
  assert.equal((await getSettings({ SETTINGS_STORE: emptyStore, AI_PROVIDER: "bogus" })).aiProvider, "anthropic");

  assert.equal((await getSettings({ SETTINGS_STORE: createMemoryStore() })).aiProvider, "cloudflare");

  const badStore = createMemoryStore({
    settings: {
      notificationTargets: [{ id: "t1", type: "ntfy", topic: "alerts", enabled: true }],
      rules: { alwaysUrgentSenders: ["vip@example.com"] }
    }
  });
  const badEnv = { SETTINGS_STORE: badStore, ADMIN_TOKEN: "tok", AI_PROVIDER: "not-a-provider" };
  const badSettings = await getSettings(badEnv);
  assert.equal(badSettings.aiProvider, "not-a-provider");
  assert.throws(() => getConfiguredModels(badEnv, badSettings), /Unknown AI provider: not-a-provider/);
  assert.throws(() => createModelInvoker(badSettings, badEnv), /Unknown AI provider: not-a-provider/);
  assert.throws(() => createModelInvoker({ aiProvider: "toString" }, {}), /Unknown AI provider: toString/);
  assert.throws(() => createModelInvoker({ aiProvider: "local-decision" }, {}), /decision classifier/);

  const settingsResp = await handleRequest(new Request("https://ex.com/settings", {
    headers: { Accept: "application/json", "X-Admin-Token": "tok" }
  }), badEnv);
  assert.equal(settingsResp.status, 200);
  const settingsJson = await settingsResp.json();
  assert.match(settingsJson._meta.aiProviderError, /Unknown AI provider: not-a-provider/);

  const tenant = { orgId: "locked-org", userId: "u1", accountId: "a1" };
  await saveOrgPolicy(badEnv, "locked-org", { orgLockedPolicies: { aiProvider: "openai" } });
  assert.equal((await getSettings(badEnv, tenant)).aiProvider, "openai");

  const ruleRes = await runTriage("vip@example.com", "Ping", "Body", badEnv, { dryRun: true });
  assert.equal(ruleRes.is_urgent, true);
  assert.equal(ruleRes._meta.source, "rule");

  await notifyFailure(badEnv, "s@example.com", "Sub", new Error("boom"));
  assert.ok(fetchCalls.some((c) => c.url.includes("ntfy.sh/alerts")));

  const resetResp = await handleRequest(new Request("https://ex.com/settings/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Token": "tok" },
    body: JSON.stringify({ keepTargets: true })
  }), badEnv);
  assert.equal(resetResp.status, 200);
  assert.match((await resetResp.json())._meta.aiProviderError, /Unknown AI provider: not-a-provider/);

  const postResp = await handleRequest(new Request("https://ex.com/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Token": "tok" },
    body: JSON.stringify({ urgencyPrompt: "check" })
  }), badEnv);
  assert.equal(postResp.status, 200);
  assert.match((await postResp.json())._meta.aiProviderError, /Unknown AI provider: not-a-provider/);

  const importResp = await handleRequest(new Request("https://ex.com/settings/import", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Token": "tok" },
    body: JSON.stringify({ aiProvider: "still-bad" })
  }), badEnv);
  assert.equal(importResp.status, 200);
  assert.match((await importResp.json())._meta.aiProviderError, /Unknown AI provider: still-bad/);
});

test("empty store with AI_PROVIDER=openai uses OPENAI_BASE_URL and OPENAI_API_KEY in triage", async () => {
  const verdict = '{"is_urgent":false,"account_type":"OTHER","reason":"r","summary":"s"}';
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization });
    return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
  };
  const env = {
    SETTINGS_STORE: createMemoryStore(),
    AI_PROVIDER: "openai",
    OPENAI_API_KEY: "sk-env-groq",
    OPENAI_BASE_URL: "https://api.groq.com/openai/v1"
  };
  const result = await runTriage("s@example.com", "Hello", "World", env, { dryRun: true });
  assert.equal(result._meta.provider, "openai");
  assert.equal(result._meta.model, "gpt-6-luna");
  assert.deepEqual(calls, [{ url: "https://api.groq.com/openai/v1/chat/completions", auth: "Bearer sk-env-groq" }]);
});

test("settings-form-state handles box conversion, cascade presets, host warnings, and AI credential transitions", () => {
  const priorityProfile = buildBoxPromptProfile({
    priorityMode: true,
    critical: "Production outage",
    important: "Customer escalation",
    normal: "Delivery updates",
    dontNotify: "Marketing",
    criticalQuietHoursOverride: false
  });
  const extracted = extractBoxState(priorityProfile);
  assert.equal(extracted.isBoxMode, true);
  assert.equal(extracted.priorityMode, true);
  assert.equal(extracted.critical, "Production outage");
  assert.equal(extracted.criticalQuietHoursOverride, false);
  assert.equal(extracted.dontNotify, "Marketing");

  assert.equal(matchCascadePreset({ lowThreshold: 0.05, highThreshold: 0.9 }), "cautious");
  assert.equal(matchCascadePreset({ lowThreshold: 0.03, highThreshold: 0.97 }), "custom");
  assert.equal(isLegacyDefaultCascade({ enabled: false, decisionProvider: "local-decision", decisionModel: "heuristic-v1", lowThreshold: 0.3, highThreshold: 0.75 }), true);
  assert.match(getServerlessPrivateUrlWarning("cloudflare", "http://127.0.0.1:11434", "ai"), /localhost or a private network address/);
  assert.match(getServerlessPrivateUrlWarning("cloudflare", "http://127.0.0.1:8011", "cascade"), /public HTTPS tunnel/);
  assert.equal(getServerlessPrivateUrlWarning("node", "http://127.0.0.1:11434", "ai"), "");

  const catalog = [
    { id: "openai", label: "OpenAI-Compatible", requiresApiKey: true, supportsBaseUrl: true, defaultBaseUrl: "https://api.openai.com/v1" },
    { id: "anthropic", label: "Anthropic (Claude)", requiresApiKey: true, supportsBaseUrl: true, defaultBaseUrl: "https://api.anthropic.com/v1" }
  ];
  const init = initAiCredentialFormState(
    { aiProvider: "anthropic", aiApiKey: "sk-oai", aiApiKeyProvider: "openai", aiBaseUrl: "https://api.openai.com/v1" },
    catalog[1],
    {},
    (id) => id
  );
  assert.equal(init.aiForeignCredentials, true);
  assert.equal(init.visibleKey, "");
  assert.deepEqual(buildAiCredentialSavePayload(init.aiForeignCredentials, init.aiKeyOwner, "", ""), {});

  const switched = switchAiCredentialFormProvider(
    { aiKeyOwner: "openai", aiKeyDrafts: {} },
    catalog[1],
    "sk-oai",
    "https://api.openai.com/v1",
    catalog,
    [],
    (id) => id
  );
  assert.equal(switched.visibleKey, "");
  assert.equal(switched.visibleBaseUrl, "https://api.anthropic.com/v1");
  assert.equal(switched.aiKeyOwner, "");
});

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { detectEnvAiKeys, detectInitialAiProvider } from "../src/core/ai-detect.js";
import { getSettings, saveSettings } from "../src/core/settings.js";
import { createMemoryStore } from "../src/core/store.js";
import { handleRequest } from "../src/app.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const envFor = (extra = {}) => ({ SETTINGS_STORE: createMemoryStore(), ADMIN_TOKEN: "adm-tok", ...extra });

test("detection follows priority order: AI_PROVIDER > Workers AI > env key > local Ollama on Node > none", async () => {
  let fetchCount = 0;
  globalThis.fetch = async (url, init) => {
    fetchCount++;
    assert.equal(init?.body, undefined);
    assert.ok(String(url).endsWith("/api/tags"));
    return new Response(JSON.stringify({ models: [{ name: "llama3.2:latest" }] }));
  };

  const fromEnvProvider = await detectInitialAiProvider({
    AI_PROVIDER: "anthropic",
    AI: { run: async () => ({}) },
    GEMINI_API_KEY: "AIzaSecret",
    UPDATE_RUNTIME: "node"
  }, { probeLocal: true });
  assert.equal(fromEnvProvider.provider, "anthropic");
  assert.equal(fromEnvProvider.source, "env_provider");
  assert.equal(fetchCount, 0);

  const fromWorkersAi = await detectInitialAiProvider({
    AI: { run: async () => ({}) },
    GEMINI_API_KEY: "AIzaSecret",
    UPDATE_RUNTIME: "cloudflare"
  }, { probeLocal: true });
  assert.equal(fromWorkersAi.provider, "cloudflare");
  assert.equal(fromWorkersAi.source, "workers_ai");
  assert.equal(fetchCount, 0);

  const fromGeminiKey = await detectInitialAiProvider({
    GEMINI_API_KEY: "AIzaSecretKeyValue12345",
    UPDATE_RUNTIME: "node"
  }, { probeLocal: true });
  assert.equal(fromGeminiKey.provider, "gemini");
  assert.equal(fromGeminiKey.source, "env_key");
  assert.match(fromGeminiKey.label, /Gemini/i);
  assert.equal(fromGeminiKey.label.includes("AIzaSecretKeyValue12345"), false);
  assert.equal(fetchCount, 0);

  const fromOllama = await detectInitialAiProvider({ UPDATE_RUNTIME: "node" }, { probeLocal: true });
  assert.equal(fromOllama.provider, "ollama");
  assert.equal(fromOllama.source, "local_ollama");
  assert.equal(fromOllama.configured, false);
  assert.match(fromOllama.label, /select and save/i);
  assert.deepEqual(fromOllama.models, ["llama3.2:latest"]);
  assert.equal(fetchCount, 1);

  const noProbeOnServerless = await detectInitialAiProvider({ UPDATE_RUNTIME: "cloudflare" }, { probeLocal: true });
  assert.equal(noProbeOnServerless.configured, false);
  assert.equal(noProbeOnServerless.source, "none");
  assert.equal(fetchCount, 1);
});

test("empty store adopts detected env key default without overriding a saved choice", async () => {
  const env = envFor({ GEMINI_API_KEY: "AIzaSecretEmptyStore123" });
  assert.equal((await getSettings(env)).aiProvider, "gemini");

  await saveSettings(env, { aiProvider: "openai", aiApiKey: "sk-user", aiBaseUrl: "https://api.openai.com/v1" });
  assert.equal((await getSettings(env)).aiProvider, "openai");
  assert.equal((await getSettings({ ...env, AI_PROVIDER: "anthropic" })).aiProvider, "openai");
});

test("GET /settings adds no network probe, never exposes env key values, and reports detection state", async () => {
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response("unexpected", { status: 500 });
  };

  const secret = "AIzaNeverExposeThisEnvKeyValue999";
  const env = envFor({ GEMINI_API_KEY: secret, UPDATE_RUNTIME: "node" });
  const res = await handleRequest(new Request("https://ex.com/settings", {
    headers: { Accept: "application/json", "X-Admin-Token": "adm-tok" }
  }), env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(fetchCalled, false);
  assert.equal(text.includes(secret), false);
  const json = JSON.parse(text);
  assert.equal(json._meta.hasSavedAiProvider, false);
  assert.equal(json._meta.envAiKeys.gemini, true);
  assert.equal(json._meta.envAiKeys.openai, false);
  assert.equal(json._meta.aiDetection.provider, "gemini");
  assert.equal(json._meta.aiDetection.source, "env_key");

  const bareEnv = envFor({ UPDATE_RUNTIME: "node" });
  const bareRes = await handleRequest(new Request("https://ex.com/settings", {
    headers: { Accept: "application/json", "X-Admin-Token": "adm-tok" }
  }), bareEnv);
  assert.equal(fetchCalled, false);
  const bareJson = await bareRes.json();
  assert.equal(bareJson._meta.aiDetection.source, "none");
  assert.equal(bareJson._meta.aiDetection.configured, false);
});

test("/test/ai/detect requires admin auth, probes local Ollama only when unconfigured, and never overrides saved provider", async () => {
  let probeHits = 0;
  globalThis.fetch = async (url, init) => {
    probeHits++;
    assert.equal(init?.body, undefined);
    assert.ok(String(url).endsWith("/api/tags"));
    return new Response(JSON.stringify({ models: [{ name: "llama3.2" }] }));
  };

  const unauth = await handleRequest(new Request("https://ex.com/test/ai/detect"), envFor());
  assert.equal(unauth.status, 401);

  const env = envFor({ UPDATE_RUNTIME: "node" });
  const detected = await (await handleRequest(new Request("https://ex.com/test/ai/detect", {
    headers: { "X-Admin-Token": "adm-tok" }
  }), env)).json();
  assert.equal(probeHits, 1);
  assert.equal(detected.detection.source, "local_ollama");
  assert.equal(detected.detection.provider, "ollama");
  assert.equal(detected.detection.configured, false);

  await saveSettings(env, { aiProvider: "openai" });
  const saved = await (await handleRequest(new Request("https://ex.com/test/ai/detect", {
    headers: { "X-Admin-Token": "adm-tok" }
  }), env)).json();
  assert.equal(probeHits, 1);
  assert.equal(saved.hasSavedAiProvider, true);
  assert.equal(saved.detection.source, "saved");
  assert.equal(saved.detection.provider, "openai");
});

test("detectEnvAiKeys returns booleans only", () => {
  const keys = detectEnvAiKeys({ OPENAI_API_KEY: "sk-1", GEMINI_API_KEY: "   " });
  assert.equal(keys.openai, true);
  assert.equal(keys.gemini, false);
  for (const val of Object.values(keys)) assert.equal(typeof val, "boolean");
});

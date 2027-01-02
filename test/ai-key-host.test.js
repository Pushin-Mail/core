import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createModelInvoker, invokeAnthropic, invokeGemini, invokeOpenAI } from "../src/providers/index.js";
import { resolveUnsavedAiConfig } from "../src/providers/probe.js";
import { createRbacAuthProvider } from "../src/core/auth-provider.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { handleTestRoute } from "../src/routes/diagnostics.js";
import { getSettings, saveSettings } from "../src/core/settings.js";
import { createMemoryStore } from "../src/core/store.js";
import { handleSettingsRoute } from "../src/routes/settings.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const OPENAI = "https://api.openai.com/v1";
const OPENROUTER = "https://openrouter.ai/api/v1";
const GROQ = "https://api.groq.com/openai/v1";
const OLLAMA = "http://localhost:11434/v1";
const verdict = '{"is_urgent":false,"account_type":"OTHER","reason":"r","summary":"s"}';

function captureFetch() {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization });
    return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
  };
  return calls;
}

const envFor = (extra = {}) => ({ SETTINGS_STORE: createMemoryStore(), ADMIN_TOKEN: "admin-synthetic", ...extra });

async function post(env, path, body) {
  const res = await handleSettingsRoute(new Request(`https://worker.example${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-synthetic" },
    body: JSON.stringify(body)
  }), env);
  assert.equal(res.status, 200);
  return (await res.json()).settings;
}

async function sentAuth(env) {
  const calls = captureFetch();
  const invoke = createModelInvoker(await getSettings(env), env);
  await invoke(undefined, "synthetic-model", "p").catch((err) => assert.match(err.message, /API key is required/));
  return calls.map((c) => c.auth);
}

const savedKey = (aiBaseUrl, aiApiKey = "sk-saved") => ({ aiProvider: "openai", aiApiKey, aiBaseUrl });

for (const path of ["/settings", "/settings/import"]) {
  test(`POST ${path} never carries a saved key to another host`, async () => {
    for (const from of [OPENAI, OPENROUTER, GROQ, OLLAMA]) {
      for (const to of [OPENAI, OPENROUTER, GROQ, OLLAMA, "https://proxy.example/v1", ""]) {
        const env = envFor();
        await saveSettings(env, savedKey(from));
        const saved = await post(env, path, { aiBaseUrl: to });
        const same = new URL(from).origin === new URL(to || OPENAI).origin;
        assert.equal(saved.aiApiKey, same ? "sk-saved" : "", `${from} -> ${to}`);
        const auth = await sentAuth(env);
        assert.equal(auth.includes("Bearer sk-saved"), same, `${from} -> ${to}`);
      }
    }
  });

  test(`POST ${path} drops a round-tripped key whose base URL changed`, async () => {
    const env = envFor();
    await saveSettings(env, savedKey(OPENAI));
    const exported = await getSettings(env);
    assert.equal((await post(env, path, { ...exported, aiBaseUrl: GROQ })).aiApiKey, "");
    assert.equal((await post(env, path, { ...exported, aiBaseUrl: GROQ })).aiApiKey, "");
    assert.equal((await post(envFor(), path, { ...exported, aiBaseUrl: GROQ })).aiApiKey, "");
    assert.equal((await post(envFor(), path, exported)).aiApiKey, "sk-saved");
  });
}

test("claiming a host or provider without a new key does not rebind the saved key", async () => {
  const env = envFor();
  await saveSettings(env, savedKey(OPENAI));
  await saveSettings(env, { aiBaseUrl: GROQ, aiApiKeyOrigin: "https://api.groq.com" });
  assert.equal((await getSettings(env)).aiApiKey, "");
  await saveSettings(env, { aiProvider: "anthropic", aiApiKey: "sk-ant", aiBaseUrl: "" });
  await saveSettings(env, { aiProvider: "openai", aiApiKeyProvider: "openai" });
  assert.deepEqual(await sentAuth(env), []);
});

test("a new key is bound to the host it is saved with and a path change keeps it", async () => {
  const env = envFor();
  await saveSettings(env, savedKey(OPENAI));
  const exported = await getSettings(env);
  await saveSettings(env, { ...exported, aiApiKey: "gsk-new", aiBaseUrl: GROQ });
  assert.deepEqual(await sentAuth(env), ["Bearer gsk-new"]);
  await saveSettings(env, { aiBaseUrl: "https://api.groq.com/openai/v1/chat/completions" });
  assert.deepEqual(await sentAuth(env), ["Bearer gsk-new"]);
});

test("a Groq key does not reach OpenAI after a provider round trip clears the base URL", async () => {
  const env = envFor();
  await saveSettings(env, savedKey(GROQ));
  await saveSettings(env, { aiProvider: "anthropic" });
  await saveSettings(env, { aiProvider: "openai" });
  assert.deepEqual(await sentAuth(env), []);
});

test("keys saved before host tracking stay with the saved host", async () => {
  const env = envFor();
  await env.SETTINGS_STORE.putJson("settings", savedKey(GROQ));
  assert.deepEqual(await sentAuth(env), ["Bearer sk-saved"]);
  await saveSettings(env, { aiBaseUrl: OPENAI });
  assert.deepEqual(await sentAuth(env), []);

  const parked = envFor();
  await parked.SETTINGS_STORE.putJson("settings", { aiProvider: "anthropic", aiApiKeyProvider: "openai", aiApiKey: "sk-saved", aiBaseUrl: "" });
  await saveSettings(parked, { aiProvider: "openai" });
  assert.deepEqual(await sentAuth(parked), []);
});

test("a saved key stays home when the operator moves OPENAI_BASE_URL", async () => {
  const env = envFor({ OPENAI_BASE_URL: GROQ });
  await saveSettings(env, { aiProvider: "openai", aiApiKey: "gsk-saved" });
  assert.deepEqual(await sentAuth(env), ["Bearer gsk-saved"]);
  env.OPENAI_BASE_URL = OPENROUTER;
  assert.deepEqual(await sentAuth(env), []);
  env.OPENAI_API_KEY = "sk-or-env";
  assert.deepEqual(await sentAuth(env), ["Bearer sk-or-env"]);
});

test("OPENAI_API_KEY with OPENAI_BASE_URL keeps working", async () => {
  for (const OPENAI_BASE_URL of ["", OPENAI, GROQ, "http://192.168.1.5:11434/v1"]) {
    const env = envFor({ OPENAI_API_KEY: "sk-env", OPENAI_BASE_URL });
    await saveSettings(env, { aiProvider: "openai" });
    assert.deepEqual(await sentAuth(env), ["Bearer sk-env"]);
    await saveSettings(env, { aiBaseUrl: OPENAI_BASE_URL });
    assert.deepEqual(await sentAuth(env), ["Bearer sk-env"]);
  }
});

test("OPENAI_API_KEY only reaches the operator's host", async () => {
  const env = envFor({ OPENAI_API_KEY: "sk-env" });
  await saveSettings(env, { aiProvider: "openai", aiBaseUrl: GROQ });
  assert.deepEqual(await sentAuth(env), []);
  await assert.rejects(async () => createModelInvoker(await getSettings(env), env)(undefined, "m", "p"), /OPENAI_BASE_URL/);
  await saveSettings(env, { aiBaseUrl: "http://192.168.1.5:11434/v1" });
  assert.deepEqual(await sentAuth(env), [undefined]);
});

test("loopback, private and Docker Compose hosts work without a key", async () => {
  for (const host of [
    "localhost:11434", "LOCALHOST", "127.0.0.1:1234", "127.8.9.1", "10.0.0.4", "172.16.0.1", "172.31.255.254", "192.168.1.5:11434",
    "[::1]:11434", "[fc00::1]", "[fd12:3456:789a::5]:11434", "ollama:11434"
  ]) {
    const calls = captureFetch();
    await invokeOpenAI({}, "llama3.2", "p", { baseUrl: `http://${host}/v1` });
    assert.equal(calls.length, 1, host);
    assert.equal(calls[0].auth, undefined, host);
  }
});

test("public hosts need a key wherever localhost, ollama or a private address appears", async () => {
  const calls = captureFetch();
  for (const baseUrl of [
    "https://ollama.com/v1", "https://ollama.example.com/v1", "https://localhost.example.com/v1", "https://127.0.0.1.example.com/v1",
    "https://10.0.0.4.example.com/v1", "https://api.example.com/localhost/v1", "https://api.example.com/ollama", "https://localhost@api.example.com/v1",
    "https://api.example.com/v1?h=127.0.0.1", "http://172.15.0.1/v1", "http://172.32.0.1/v1", "http://192.169.1.1/v1", "http://11.0.0.1/v1",
    "http://[2001:db8::1]/v1", "http://[fc::1]/v1", "https://fd12.example.com/v1"
  ]) {
    await assert.rejects(() => invokeOpenAI({}, "m", "p", { baseUrl }), /API key is required/, baseUrl);
  }
  assert.equal(calls.length, 0);
});

test("an unusable base URL sends nothing and a blank one falls back to OPENAI_BASE_URL", async () => {
  const calls = captureFetch();
  const env = { OPENAI_API_KEY: "sk-env", OPENAI_BASE_URL: GROQ };
  for (const baseUrl of ["localhost:11434/v1", "not a url", "ftp://localhost/v1"]) {
    await assert.rejects(() => invokeOpenAI({ OPENAI_API_KEY: "sk-env", OPENAI_BASE_URL: "also bad" }, "m", "p", { baseUrl }), /valid http/, baseUrl);
  }
  assert.equal(calls.length, 0);
  await invokeOpenAI(env, "m", "p", { baseUrl: "   " });
  assert.deepEqual(calls, [{ url: `${GROQ}/chat/completions`, auth: "Bearer sk-env" }]);
});

test("a key saved for a local host is still sent to it", async () => {
  const env = envFor();
  await saveSettings(env, savedKey("http://192.168.1.5:11434/v1", "lan-key"));
  assert.deepEqual(await sentAuth(env), ["Bearer lan-key"]);
});

test("anthropic and gemini keys are host-origin bound uniformly across save, probe, and invoke", async () => {
  for (const [provider, key, envKeyName, customUrl, invokeFn] of [
    ["anthropic", "sk-ant-saved-1", "ANTHROPIC_API_KEY", "https://anthropic-proxy.example/v1", invokeAnthropic],
    ["gemini", "AIzaSavedGeminiKey1", "GEMINI_API_KEY", "https://gemini-proxy.example/v1beta", invokeGemini]
  ]) {
    const env = envFor();
    await saveSettings(env, { aiProvider: provider, aiApiKey: key });
    const saved = await getSettings(env);
    assert.equal(saved.aiApiKey, key, provider);
    assert.ok(saved.aiApiKeyOrigin, provider);

    const probeMoved = resolveUnsavedAiConfig({ aiProvider: provider, aiBaseUrl: customUrl }, saved, env);
    assert.equal(probeMoved.keySource, "none", `${provider} probe should withhold key on moved host`);
    assert.equal(probeMoved.apiKey, "", `${provider} probe apiKey empty on moved host`);

    const savedMoved = await saveSettings(env, { aiBaseUrl: customUrl });
    assert.equal(savedMoved.aiApiKey, "", `${provider} save should drop key on moved host`);

    const calls = captureFetch();
    const movedEnv = envFor({ [envKeyName]: "env-secret-should-not-leak" });
    await assert.rejects(() => invokeFn(movedEnv, "m", "p", { baseUrl: customUrl }), /API key is required/, `${provider} env key must not leak to custom host`);
    assert.equal(calls.length, 0, `${provider} made no outbound request`);
  }
});

const PROVIDER_HOMES = {
  openai: OPENAI,
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  ollama: "http://localhost:11434",
  "ollama-cloud": "https://ollama.com/v1"
};
const CANARY = "canary-synthetic-key-123456";

async function hostsThatReceiveCanary(env, tenant, unsaved) {
  const hosts = new Set();
  globalThis.fetch = async (url, init = {}) => {
    const headers = JSON.stringify([...new Headers(init.headers)]);
    if (`${url} ${headers} ${init.body || ""}`.includes(CANARY)) hosts.add(new URL(String(url)).origin);
    return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }], data: [], models: [] }));
  };
  const settings = await getSettings(env, tenant);
  await Promise.resolve().then(() => createModelInvoker(settings, env)(undefined, "synthetic-model", "p")).catch(() => void 0);
  for (const path of ["/test/ai/connection", "/test/ai/models"]) {
    await handleTestRoute(new Request(`https://worker.example${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-synthetic" },
      body: JSON.stringify(unsaved)
    }), env);
  }
  return [...hosts];
}

test("a saved key reaches only its own host for every provider, host, and way of changing them", async () => {
  for (const [owner, home] of Object.entries(PROVIDER_HOMES)) {
    const homeOrigin = new URL(home).origin;
    const stay = envFor();
    await saveSettings(stay, { aiProvider: owner, aiBaseUrl: home, aiApiKey: CANARY });
    assert.deepEqual(await hostsThatReceiveCanary(stay, undefined, {}), [homeOrigin], `${owner} at home`);

    for (const target of Object.keys(PROVIDER_HOMES)) {
      for (const aiBaseUrl of [...Object.values(PROVIDER_HOMES), "https://proxy.example/v1", "", undefined]) {
        const change = { aiProvider: target, ...(aiBaseUrl === undefined ? {} : { aiBaseUrl }) };
        const label = `${owner} -> ${JSON.stringify(change)}`;
        const unsaved = envFor();
        await saveSettings(unsaved, { aiProvider: owner, aiBaseUrl: home, aiApiKey: CANARY });
        const moved = envFor();
        await saveSettings(moved, { aiProvider: owner, aiBaseUrl: home, aiApiKey: CANARY });
        await saveSettings(moved, change);
        for (const [how, env, body] of [["probed", unsaved, change], ["saved", moved, {}]]) {
          const leaks = (await hostsThatReceiveCanary(env, undefined, body)).filter((origin) => origin !== homeOrigin);
          assert.deepEqual(leaks, [], `${label} ${how}`);
        }
      }
    }
  }
});

test("an organization provider lock never sends a member's saved key to the locked provider", async () => {
  const tenant = { orgId: "acme", userId: "u1", accountId: "default" };
  for (const [owner, home] of Object.entries(PROVIDER_HOMES)) {
    for (const locked of Object.keys(PROVIDER_HOMES)) {
      const AUTH_PROVIDER = createRbacAuthProvider({ verify: async () => ({ authenticated: true, principal: { id: "u1", roles: ["member"] }, tenant }) });
      const env = envFor({ AUTH_PROVIDER });
      await saveSettings(env, { aiProvider: owner, aiBaseUrl: home, aiApiKey: CANARY }, tenant);
      await saveOrgPolicy(env, "acme", { orgLockedPolicies: { aiProvider: locked } });
      assert.equal((await getSettings(env, tenant)).aiProvider, locked);
      const hosts = await hostsThatReceiveCanary(env, tenant, {});
      assert.deepEqual(hosts, owner === locked ? [new URL(home).origin] : [], `${owner} locked to ${locked}`);
    }
  }
});

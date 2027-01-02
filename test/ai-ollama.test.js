import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createModelInvoker, getProvider, listProviders } from "../src/providers/index.js";
import { formatOllamaPullCommand, getOllamaRuntimeGuidance, normalizeOllamaOpenAIBaseUrl, normalizeOllamaRootUrl } from "../src/providers/ollama.js";
import { getSettings, saveSettings } from "../src/core/settings.js";
import { createMemoryStore } from "../src/core/store.js";
import { handleRequest } from "../src/app.js";
import { settingsClientScript } from "../src/ui/clientScript.js";
import { createSettingsFormState } from "../src/core/settings-form-state.js";
import { settingsUiHelpers } from "../src/ui/uiHelpers.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const verdict = '{"is_urgent":false,"account_type":"OTHER","reason":"ok","summary":"s"}';
const envFor = (extra = {}) => ({ SETTINGS_STORE: createMemoryStore(), ADMIN_TOKEN: "adm-tok", ...extra });

test("ollama and ollama-cloud are separate catalog entries with ollama keyless and cloud keyed", () => {
  const ollama = getProvider("ollama");
  const cloud = getProvider("ollama-cloud");
  assert.equal(ollama.requiresApiKey, false);
  assert.equal(ollama.supportsApiKey, true);
  assert.equal(ollama.defaultBaseUrl, "http://localhost:11434");
  assert.equal(cloud.requiresApiKey, true);
  assert.match(cloud.label, /cloud/i);
  assert.equal(cloud.defaultBaseUrl, "https://ollama.com/v1");
  assert.equal(ollama.defaultModels[0], "llama3.2");
  assert.ok(listProviders().some((p) => p.id === "ollama"));
  assert.ok(listProviders().some((p) => p.id === "ollama-cloud"));
});

test("ollama URL normalization handles root, /v1, and /v1/chat/completions", () => {
  assert.equal(normalizeOllamaRootUrl("http://localhost:11434/v1"), "http://localhost:11434");
  assert.equal(normalizeOllamaRootUrl("http://ollama:11434/v1/chat/completions"), "http://ollama:11434");
  assert.equal(normalizeOllamaOpenAIBaseUrl("http://localhost:11434"), "http://localhost:11434/v1");
  assert.equal(normalizeOllamaOpenAIBaseUrl("http://192.168.1.50:11434/v1"), "http://192.168.1.50:11434/v1");
});

test("private LAN and Compose Ollama addresses work without a key and never receive OPENAI_API_KEY", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization });
    return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
  };

  for (const baseUrl of ["http://localhost:11434", "http://192.168.1.50:11434", "http://10.0.0.9:11434", "http://ollama:11434"]) {
    const env = envFor({ OPENAI_API_KEY: "sk-openai-never-send" });
    await saveSettings(env, { aiProvider: "ollama", aiBaseUrl: baseUrl, aiModels: "llama3.2" });
    const invoker = createModelInvoker(await getSettings(env), env);
    await invoker(env, "llama3.2", "prompt");
  }
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.equal(call.auth, undefined);
    assert.ok(call.url.endsWith("/v1/chat/completions"));
  }
});

test("settings saved as openai with an Ollama URL keep working without a key", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization });
    if (String(url).endsWith("/models")) return new Response("not found", { status: 404 });
    if (String(url).endsWith("/api/tags")) {
      return new Response(JSON.stringify({ models: [{ name: "llama3.2:latest" }] }));
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
  };
  const env = envFor();
  await saveSettings(env, { aiProvider: "openai", aiBaseUrl: "http://192.168.1.25:11434/v1", aiModels: "llama3.2" });
  const invoker = createModelInvoker(await getSettings(env), env);
  const res = await invoker(env, "llama3.2", "prompt");
  assert.equal(res.is_urgent, false);
  assert.equal(calls[0].auth, undefined);

  const modelsRes = await handleRequest(new Request("https://ex.com/test/ai/models", {
    method: "POST",
    headers: { "X-Admin-Token": "adm-tok", "Content-Type": "application/json" },
    body: JSON.stringify({})
  }), env);
  const modelsJson = await modelsRes.json();
  assert.equal(modelsJson.ok, true);
  assert.deepEqual(modelsJson.models.map((m) => m.id), ["llama3.2:latest"]);
});

test("Ollama key is origin-bound and never leaks to another Ollama host or Ollama Cloud", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization });
    return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
  };
  const env = envFor({ OLLAMA_API_KEY: "ol-cloud-env" });
  await saveSettings(env, { aiProvider: "ollama", aiBaseUrl: "http://192.168.1.10:11434", aiApiKey: "lan-secret-1" });
  assert.equal((await getSettings(env)).aiApiKeyOrigin, "http://192.168.1.10:11434");
  const moved = await saveSettings(env, { aiBaseUrl: "http://192.168.1.20:11434" });
  assert.equal(moved.aiApiKey, "");

  await saveSettings(env, { aiProvider: "ollama-cloud" });
  const invoker = createModelInvoker(await getSettings(env), env);
  await invoker(env, "llama3.2", "prompt");
  assert.equal(calls[0].url, "https://ollama.com/v1/chat/completions");
  assert.equal(calls[0].auth, "Bearer ol-cloud-env");
});

test("runtime guidance suggests Node/Compose addresses and warns on serverless localhost/private URLs", async () => {
  const node = getOllamaRuntimeGuidance("node", "http://localhost:11434");
  assert.equal(node.serverless, false);
  assert.equal(node.warning, null);
  assert.deepEqual(node.presets.map((p) => p.baseUrl), ["http://localhost:11434", "http://ollama:11434"]);

  const workerLocal = getOllamaRuntimeGuidance("cloudflare", "http://localhost:11434");
  assert.equal(workerLocal.serverless, true);
  assert.equal(workerLocal.presets.length, 0);
  assert.equal(workerLocal.warning?.code, "serverless_private_url");

  const workerLan = getOllamaRuntimeGuidance("vercel", "http://192.168.1.5:11434");
  assert.equal(workerLan.warning?.code, "serverless_private_url");

  const workerPublic = getOllamaRuntimeGuidance("cloudflare", "https://ollama-tunnel.example.com");
  assert.equal(workerPublic.warning, null);

  const env = envFor({ UPDATE_RUNTIME: "cloudflare" });
  const res = await handleRequest(new Request("https://ex.com/settings", {
    headers: { Accept: "application/json", "X-Admin-Token": "adm-tok" }
  }), env);
  const meta = (await res.json())._meta;
  assert.equal(meta.runtime, "cloudflare");
  assert.equal(meta.ollamaGuidance.serverless, true);
});

test("Ollama missing model returns safe ollama pull command and rejects shell metacharacters", async () => {
  assert.equal(formatOllamaPullCommand("llama3.2:latest"), "ollama pull llama3.2:latest");
  assert.equal(formatOllamaPullCommand("bad; rm -rf /"), "");

  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/tags")) {
      return new Response(JSON.stringify({ models: [{ name: "qwen2.5:7b" }] }));
    }
    return new Response("model 'llama3.2' not found, try pulling it first", { status: 404 });
  };

  const env = envFor();
  const conn = await (await handleRequest(new Request("https://ex.com/test/ai/connection", {
    method: "POST",
    headers: { "X-Admin-Token": "adm-tok", "Content-Type": "application/json" },
    body: JSON.stringify({ aiProvider: "ollama", aiBaseUrl: "http://localhost:11434", model: "llama3.2" })
  }), env)).json();
  assert.equal(conn.ok, false);
  assert.equal(conn.aiError.type, "unknown_model");
  assert.equal(conn.aiError.command, "ollama pull llama3.2");

  const models = await (await handleRequest(new Request("https://ex.com/test/ai/models", {
    method: "POST",
    headers: { "X-Admin-Token": "adm-tok", "Content-Type": "application/json" },
    body: JSON.stringify({ aiProvider: "ollama", aiBaseUrl: "http://localhost:11434" })
  }), env)).json();
  assert.equal(models.ok, true);
  assert.deepEqual(models.models.map((m) => m.id), ["qwen2.5:7b"]);
});

test("UI warns Workers users before saving localhost or private address", () => {
  const nodes = new Map();
  const makeNode = () => {
    const classes = new Set();
    return {
      value: "", textContent: "", innerHTML: "", className: "", open: false, checked: false, children: [],
      classList: {
        add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
        toggle: (c, force) => ((force === undefined ? !classes.has(c) : force) ? classes.add(c) : classes.delete(c))
      },
      appendChild(child) { this.children.push(child); },
      querySelectorAll: () => [],
      prepend() {},
      closest: () => null
    };
  };
  const el = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode());
    return nodes.get(id);
  };
  const body = settingsClientScript.split("bindPipelineTests();")[0];
  const api = new Function("document", "window", "readPromptProfile", "readTargetCard", "renderPromptProfile", "createTargetCard",
    `${settingsUiHelpers}\n${body}\nreturn { updateBaseUrlWarning, setMeta: (m) => { metaState = m; } };`
  )({ getElementById: el, createElement: makeNode, createTextNode: makeNode }, { location: { origin: "https://example.com" }, PushinSettingsFormState: createSettingsFormState() }, () => null, () => ({}), () => {}, () => makeNode());

  api.setMeta({ runtime: "cloudflare" });
  el("aiBaseUrl").value = "http://localhost:11434";
  api.updateBaseUrlWarning();
  assert.equal(el("aiBaseUrlWarning").classList.contains("hidden"), false);
  assert.match(el("aiBaseUrlWarning").textContent, /tunnel|Ollama Cloud/i);

  el("aiBaseUrl").value = "https://ollama-tunnel.example.com";
  api.updateBaseUrlWarning();
  assert.equal(el("aiBaseUrlWarning").classList.contains("hidden"), true);

  api.setMeta({ runtime: "node" });
  el("aiBaseUrl").value = "http://localhost:11434";
  api.updateBaseUrlWarning();
  assert.equal(el("aiBaseUrlWarning").classList.contains("hidden"), true);
});

test("bare OLLAMA_HOST gets default port 11434 while schemed or explicit-port values stay untouched", async () => {
  const { resolveOllamaBaseUrl } = await import("../src/providers/ollama.js");
  assert.equal(resolveOllamaBaseUrl({ OLLAMA_HOST: "127.0.0.1" }, ""), "http://127.0.0.1:11434");
  assert.equal(resolveOllamaBaseUrl({ OLLAMA_HOST: "ollama" }, ""), "http://ollama:11434");
  assert.equal(resolveOllamaBaseUrl({ OLLAMA_HOST: "host:80" }, ""), "http://host:80");
  assert.equal(resolveOllamaBaseUrl({ OLLAMA_HOST: "http://proxy:80" }, ""), "http://proxy:80");
  assert.equal(resolveOllamaBaseUrl({ OLLAMA_HOST: "https://ollama.example.com" }, ""), "https://ollama.example.com");
  assert.equal(resolveOllamaBaseUrl({ OLLAMA_HOST: "http://192.168.1.9:11435" }, ""), "http://192.168.1.9:11435");
});

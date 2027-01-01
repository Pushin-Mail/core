import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { invokeOpenAI, invokeAnthropic, invokeGemini, createModelInvoker, listProviders, getProvider } from "../src/providers/index.js";
import { getSettings, saveSettings } from "../src/core/settings.js";
import { createMemoryStore } from "../src/core/store.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { settingsClientScript } from "../src/ui/clientScript.js";
import { settingsUiHelpers } from "../src/ui/uiHelpers.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const verdict = '{"is_urgent":false,"account_type":"OTHER","reason":"r","summary":"s"}';

function captureFetch() {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      content: [{ type: "thinking", thinking: "" }, { type: "text", text: verdict }],
      choices: [{ message: { content: verdict } }],
      candidates: [{ content: { parts: [{ text: verdict }] } }]
    }));
  };
  return calls;
}

test("built-in defaults are supported models", () => {
  assert.deepEqual(getProvider("openai").defaultModels, ["gpt-6-luna"]);
  assert.deepEqual(getProvider("anthropic").defaultModels, ["claude-haiku-5-5"]);
  assert.deepEqual(getProvider("gemini").defaultModels, ["gemini-3.5-flash-lite"]);
  const presets = new Function(`${settingsUiHelpers}\nreturn OPENAI_HOST_PRESETS;`)();
  assert.deepEqual(presets.map((p) => p.model), ["gpt-6-luna", "openai/gpt-6-luna", "openai/gpt-oss-120b", "llama3.2"]);
  for (const provider of listProviders()) {
    for (const model of provider.defaultModels) assert.equal(provider.retiredModels?.[model], undefined);
  }
});

test("new default models get request bodies they accept", async () => {
  const calls = captureFetch();
  const options = { apiKey: "k", temperature: 0.1 };
  await invokeAnthropic({}, "claude-haiku-5-5", "p", options);
  await invokeOpenAI({}, "gpt-6-luna", "p", { ...options, maxTokens: 900 });
  await invokeGemini({}, "gemini-3.5-flash-lite", "p", options);
  const [anthropic, openai, gemini] = calls.map((c) => c.body);
  assert.equal("temperature" in anthropic, false);
  assert.ok(anthropic.max_tokens >= 4096);
  assert.deepEqual(anthropic.output_config, { effort: "low" });
  assert.equal("temperature" in openai, false);
  assert.equal("max_tokens" in openai, false);
  assert.equal(openai.max_completion_tokens, 900);
  assert.equal("temperature" in gemini.generationConfig, false);
});

test("older models keep temperature and their previous caps", async () => {
  const calls = captureFetch();
  await invokeAnthropic({}, "claude-haiku-4-5", "p", { apiKey: "k" });
  await invokeAnthropic({}, "claude-sonnet-4-6", "p", { apiKey: "k" });
  for (const model of ["claude-opus-4-7", "claude-opus-4-8"]) await invokeAnthropic({}, model, "p", { apiKey: "k" });
  await invokeOpenAI({}, "openai/gpt-oss-120b", "p", { apiKey: "k", maxTokens: 100 });
  assert.equal(calls[0].body.temperature, 0.1);
  assert.equal(calls[0].body.max_tokens, 512);
  assert.equal("output_config" in calls[1].body, false);
  assert.equal("temperature" in calls[2].body, false);
  assert.equal("temperature" in calls[3].body, false);
  assert.equal(calls[4].body.temperature, 0.1);
  assert.equal(calls[4].body.max_tokens, 100);
});

const envFor = () => ({ SETTINGS_STORE: createMemoryStore() });

test("a key saved for one provider is never sent to another", async () => {
  const env = envFor();
  await saveSettings(env, { aiProvider: "openai", aiApiKey: "sk-openai", aiBaseUrl: "https://api.openai.com/v1" });
  await saveSettings(env, { aiProvider: "anthropic" });
  const settings = await getSettings(env);
  assert.equal(settings.aiBaseUrl, "");
  const calls = captureFetch();
  await createModelInvoker(settings, { ANTHROPIC_API_KEY: "sk-ant-env" })(undefined, "claude-haiku-5-5", "p");
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].headers["x-api-key"], "sk-ant-env");
  await saveSettings(env, { aiProvider: "openai" });
  assert.equal((await getSettings(env)).aiApiKey, "sk-openai");
  await createModelInvoker(await getSettings(env), {})({}, "gpt-6-luna", "p");
  assert.equal(calls[1].headers.Authorization, "Bearer sk-openai");
});

test("legacy saved keys belong to the saved provider and a new key is bound to the new one", async () => {
  const env = envFor();
  await env.SETTINGS_STORE.putJson("settings", { aiProvider: "openai", aiApiKey: "sk-legacy" });
  assert.equal((await getSettings(env)).aiApiKeyProvider, "openai");
  await saveSettings(env, { aiProvider: "gemini", aiApiKey: "gem-key" });
  assert.equal((await getSettings(env)).aiApiKeyProvider, "gemini");
});

test("an org-locked provider never receives the user's key or base URL", async () => {
  const env = envFor();
  const tenant = { orgId: "acme", userId: "u1", accountId: "a1" };
  await saveSettings(env, { aiProvider: "openai", aiApiKey: "sk-openai", aiBaseUrl: "https://proxy.example/v1" }, tenant);
  await saveOrgPolicy(env, "acme", { orgLockedPolicies: { aiProvider: "anthropic" } });
  const calls = captureFetch();
  await createModelInvoker(await getSettings(env, tenant), { ANTHROPIC_API_KEY: "sk-ant-env" })(undefined, "claude-haiku-5-5", "p");
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].headers["x-api-key"], "sk-ant-env");
});

test("an install already left on another provider's default URL sends nothing", async () => {
  const calls = captureFetch();
  const invoker = createModelInvoker({ aiProvider: "anthropic", aiApiKey: "sk-ant", aiBaseUrl: "https://api.openai.com/v1/" }, {});
  await assert.rejects(async () => invoker({}, "claude-haiku-5-5", "p"), /Base URL .* another provider/);
  for (const aiBaseUrl of ["https://openrouter.ai/api/v1", "https://api.groq.com/openai/v1"]) {
    const preset = createModelInvoker({ aiProvider: "anthropic", aiApiKey: "sk-ant", aiBaseUrl }, {});
    await assert.rejects(async () => preset({}, "claude-haiku-5-5", "p"), /another provider/);
  }
  assert.equal(calls.length, 0);
});

test("a custom base URL survives a provider change", async () => {
  const env = envFor();
  await saveSettings(env, { aiProvider: "openai", aiBaseUrl: "https://proxy.example/v1" });
  await saveSettings(env, { aiProvider: "anthropic" });
  assert.equal((await getSettings(env)).aiBaseUrl, "https://proxy.example/v1");
});

function createUi() {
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
  const api = new Function("document", "window",
    `${settingsUiHelpers}\n${body}\nreturn { renderOpenAIPresets, renderProviderOptions, updateProviderFields, buildAiCredentialFields, loadAiFields, noteAiKeyInput, reconcileSavedKey, setCatalog: (c) => { providerCatalog = c; } };`
  )({ getElementById: el, createElement: makeNode, createTextNode: makeNode }, {});
  api.setCatalog(listProviders());
  const load = (settings) => api.loadAiFields(settings);
  const switchTo = (id) => {
    el("aiProvider").value = id;
    api.updateProviderFields(true);
  };
  const type = (key) => {
    el("aiApiKey").value = key;
    api.noteAiKeyInput();
  };
  return { ...api, el, load, switchTo, type };
}

const savedOpenAI = { aiProvider: "openai", aiModels: "gpt-6-luna", aiBaseUrl: "https://api.openai.com/v1", aiApiKey: "sk-openai" };

test("switching provider in /settings replaces the old base URL and clears the old key", () => {
  const ui = createUi();
  ui.load(savedOpenAI);
  ui.switchTo("anthropic");
  assert.equal(ui.el("aiBaseUrl").value, "https://api.anthropic.com/v1");
  assert.equal(ui.el("aiModels").value, "claude-haiku-5-5");
  assert.equal(ui.el("aiApiKey").value, "");
  assert.match(ui.el("aiSwitchNote").textContent, /key/i);
  ui.switchTo("cloudflare");
  ui.switchTo("openai");
  assert.equal(ui.el("aiApiKey").value, "sk-openai");
  ui.switchTo("anthropic");
  ui.type("sk-ant");
  assert.deepEqual(ui.buildAiCredentialFields(), { aiApiKey: "sk-ant", aiApiKeyProvider: "anthropic", aiBaseUrl: "https://api.anthropic.com/v1" });
});

test("a host preset counts as another provider's base URL and a custom one is kept with a warning", () => {
  const ui = createUi();
  ui.load({ ...savedOpenAI, aiBaseUrl: "https://api.groq.com/openai/v1" });
  ui.switchTo("gemini");
  assert.equal(ui.el("aiBaseUrl").value, "https://generativelanguage.googleapis.com/v1beta");
  ui.load({ ...savedOpenAI, aiBaseUrl: "https://proxy.example/v1" });
  ui.switchTo("anthropic");
  assert.equal(ui.el("aiBaseUrl").value, "https://proxy.example/v1");
  assert.match(ui.el("aiSwitchNote").textContent, /custom base URL/i);
});

test("changing host preset drops the saved key", () => {
  const ui = createUi();
  ui.load(savedOpenAI);
  ui.renderOpenAIPresets();
  ui.el("openaiPresets").children[2].onclick();
  assert.equal(ui.el("aiApiKey").value, "");
});

test("a saved retired default prompts a switch", () => {
  const ui = createUi();
  ui.load({ aiProvider: "anthropic", aiModels: "claude-3-5-haiku-latest", aiBaseUrl: "", aiApiKey: "" });
  assert.equal(ui.el("aiRetiredNote").classList.contains("hidden"), false);
  assert.match(ui.el("aiRetiredText").textContent, /claude-haiku-5-5/);
  ui.el("aiRetiredSwitch").onclick();
  assert.equal(ui.el("aiModels").value, "claude-haiku-5-5");
  assert.equal(ui.el("aiRetiredNote").classList.contains("hidden"), true);
});

test("returning to a provider restores its key together with its host", () => {
  const ui = createUi();
  ui.load({ ...savedOpenAI, aiBaseUrl: "https://api.groq.com/openai/v1", aiApiKey: "gsk" });
  ui.switchTo("anthropic");
  ui.switchTo("openai");
  assert.deepEqual(ui.buildAiCredentialFields(), { aiApiKey: "gsk", aiApiKeyProvider: "openai", aiBaseUrl: "https://api.groq.com/openai/v1" });
});

test("saving untouched settings under a locked provider keeps the user's credentials", () => {
  const ui = createUi();
  ui.load({ aiProvider: "anthropic", aiApiKey: "sk-openai", aiApiKeyProvider: "openai", aiBaseUrl: "https://proxy.example/v1" });
  assert.equal(ui.el("aiApiKey").value, "");
  assert.deepEqual(ui.buildAiCredentialFields(), {});
});

test("a round-tripped settings export with a new key binds it to the new provider", async () => {
  const env = envFor();
  await saveSettings(env, { aiProvider: "openai", aiApiKey: "sk-openai" });
  const exported = await getSettings(env);
  await saveSettings(env, { ...exported, aiProvider: "anthropic", aiApiKey: "sk-ant" });
  assert.equal((await getSettings(env)).aiApiKeyProvider, "anthropic");
});

test("returning to the saved key's host preset restores the key", () => {
  const ui = createUi();
  ui.load(savedOpenAI);
  ui.renderOpenAIPresets();
  ui.el("openaiPresets").children[2].onclick();
  ui.el("openaiPresets").children[0].onclick();
  assert.equal(ui.el("aiApiKey").value, "sk-openai");
});

test("a key the server dropped on save is cleared from the form so the next save cannot resend it", () => {
  const ui = createUi();
  ui.load(savedOpenAI);
  ui.el("aiBaseUrl").value = "https://proxy.example/v1";
  const sent = ui.buildAiCredentialFields();
  ui.reconcileSavedKey(sent, { ...savedOpenAI, aiBaseUrl: "https://proxy.example/v1", aiApiKey: "", aiApiKeyProvider: "" });
  assert.equal(ui.buildAiCredentialFields().aiApiKey, "");
  assert.equal(ui.buildAiCredentialFields().aiBaseUrl, "https://proxy.example/v1");
  assert.match(ui.el("aiSwitchNote").textContent, /enter a key/i);
});

test("a key replaced by a save is the one cleared when the host preset changes", () => {
  const ui = createUi();
  ui.load(savedOpenAI);
  ui.renderOpenAIPresets();
  ui.el("aiBaseUrl").value = "https://proxy.example/v1";
  ui.type("sk-proxy");
  const sent = ui.buildAiCredentialFields();
  ui.reconcileSavedKey(sent, { ...savedOpenAI, ...sent });
  ui.el("openaiPresets").children[0].onclick();
  assert.equal(ui.el("aiApiKey").value, "");
});

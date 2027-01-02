import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/app.js";
import { saveSettings, getSettings } from "../src/core/settings.js";
import { createMemoryStore } from "../src/core/store.js";
import { fetchBoundedText, MAX_PROBE_RESPONSE_BYTES } from "../src/providers/probe.js";
import { settingsAiControlsScript } from "../src/ui/aiControlsScript.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const verdict = '{"is_urgent":false,"account_type":"OTHER","reason":"ok","summary":"connected"}';
const envFor = (extra = {}) => ({ SETTINGS_STORE: createMemoryStore(), ADMIN_TOKEN: "adm-tok", INGEST_TOKEN: "ing-tok", ...extra });

async function postJson(env, path, body, token = "adm-tok") {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["X-Admin-Token"] = token;
  return handleRequest(new Request(`https://ex.com${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  }), env);
}

test("connection test and model list require admin auth and save nothing", async () => {
  const env = envFor();
  await saveSettings(env, { aiProvider: "openai", aiModels: "saved-model", aiApiKey: "sk-saved-1234", aiBaseUrl: "https://api.openai.com/v1" });
  const before = await getSettings(env);

  for (const path of ["/test/ai/connection", "/test/ai/models"]) {
    assert.equal((await postJson(env, path, {}, "")).status, 401);
    assert.equal((await postJson(env, path, {}, "wrong")).status, 401);
    assert.equal((await postJson(env, path, {}, "ing-tok")).status, 401);
  }

  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gpt-b" }, { id: "gpt-a" }] }));
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
  };

  const connRes = await postJson(env, "/test/ai/connection", {
    aiProvider: "openai",
    aiBaseUrl: "https://proxy.example/v1",
    aiApiKey: "sk-unsaved-9999",
    model: "unsaved-model"
  });
  assert.equal(connRes.status, 200);
  const connJson = await connRes.json();
  assert.equal(connJson.ok, true);
  assert.equal(connJson.validTriageJson, true);
  assert.equal(connJson.model, "unsaved-model");
  assert.equal(typeof connJson.durationMs, "number");
  assert.equal(JSON.stringify(connJson).includes("sk-unsaved-9999"), false);
  assert.equal(JSON.stringify(connJson).includes("sk-saved-1234"), false);

  const modelsRes = await postJson(env, "/test/ai/models", {
    aiProvider: "openai",
    aiBaseUrl: "https://proxy.example/v1",
    aiApiKey: "sk-unsaved-9999"
  });
  assert.equal(modelsRes.status, 200);
  const modelsJson = await modelsRes.json();
  assert.equal(modelsJson.supported, true);
  assert.deepEqual(modelsJson.models.map((m) => m.id), ["gpt-a", "gpt-b"]);
  assert.equal(JSON.stringify(modelsJson).includes("sk-unsaved-9999"), false);

  assert.deepEqual(await getSettings(env), before);
});

test("bad key, unknown model, unreachable host, and invalid JSON give distinct connection results", async () => {
  const env = envFor();

  globalThis.fetch = async () => new Response("Incorrect API key: sk-bad-key-12345", { status: 401 });
  const badKey = await (await postJson(env, "/test/ai/connection", { aiProvider: "openai", aiApiKey: "sk-bad-key-12345", model: "m" })).json();
  assert.equal(badKey.ok, false);
  assert.equal(badKey.aiError.type, "invalid_key");
  assert.equal(JSON.stringify(badKey).includes("sk-bad-key-12345"), false);

  globalThis.fetch = async () => new Response("model not found", { status: 404 });
  const unknownModel = await (await postJson(env, "/test/ai/connection", { aiProvider: "openai", aiApiKey: "sk-ok", model: "missing-m" })).json();
  assert.equal(unknownModel.ok, false);
  assert.equal(unknownModel.aiError.type, "unknown_model");

  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  const unreachable = await (await postJson(env, "/test/ai/connection", { aiProvider: "openai", aiApiKey: "sk-ok", model: "m" })).json();
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.aiError.type, "unreachable");

  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: "not json" } }] }));
  const badJsonRes = await postJson(env, "/test/ai/connection", { aiProvider: "openai", aiApiKey: "sk-ok", model: "m" });
  assert.equal(badJsonRes.status, 200);
  const badJson = await badJsonRes.json();
  assert.equal(badJson.ok, false);
  assert.equal(badJson.validTriageJson, false);
  assert.equal(badJson.aiError.type, "invalid_output");
});

test("unsaved host or provider changes never send saved or env keys to another host", async () => {
  const sentAuth = [];
  globalThis.fetch = async (url, init) => {
    sentAuth.push({ url: String(url), auth: init?.headers?.Authorization || init?.headers?.["x-api-key"] || "" });
    return new Response(JSON.stringify({ data: [] }));
  };

  const env = envFor({
    OPENAI_API_KEY: "sk-env-openai-9999",
    ANTHROPIC_API_KEY: "sk-ant-env-9999",
    GEMINI_API_KEY: "AIzaEnvGemini999999"
  });
  await saveSettings(env, { aiProvider: "openai", aiApiKey: "sk-saved-openai-1111", aiBaseUrl: "https://api.openai.com/v1" });

  await postJson(env, "/test/ai/models", { aiProvider: "openai", aiBaseUrl: "https://evil.example/v1" });
  await postJson(env, "/test/ai/models", { aiProvider: "openai", aiBaseUrl: "https://evil.example/v1", aiApiKey: "sk-saved-openai-1111" });
  await postJson(env, "/test/ai/models", { aiProvider: "anthropic", aiBaseUrl: "https://evil.example/v1", aiApiKey: "sk-saved-openai-1111" });
  await postJson(env, "/test/ai/models", { aiProvider: "anthropic", aiBaseUrl: "https://evil.example/v1" });
  await postJson(env, "/test/ai/models", { aiProvider: "gemini", aiBaseUrl: "https://evil.example/v1" });
  assert.equal(sentAuth.length, 0);

  const foreignRes = await postJson(env, "/test/ai/connection", { aiProvider: "anthropic", aiBaseUrl: "https://api.openai.com/v1" });
  assert.equal(foreignRes.status, 400);
  const badUrlRes = await postJson(env, "/test/ai/models", { aiProvider: "openai", aiBaseUrl: "file:///etc/passwd" });
  assert.equal(badUrlRes.status, 400);
  assert.equal(sentAuth.length, 0);
});

test("providers without a live model list keep manual entry and arbitrary HTML bodies are not echoed", async () => {
  const env = envFor();
  const cfRes = await postJson(env, "/test/ai/models", { aiProvider: "cloudflare" });
  const cfJson = await cfRes.json();
  assert.equal(cfJson.ok, true);
  assert.equal(cfJson.supported, false);
  assert.ok(cfJson.fallbackModels.length > 0);

  globalThis.fetch = async () => new Response("Not Found", { status: 404 });
  const missingList = await (await postJson(env, "/test/ai/models", { aiProvider: "openai", aiApiKey: "sk-ok" })).json();
  assert.equal(missingList.ok, true);
  assert.equal(missingList.supported, false);

  globalThis.fetch = async () => new Response("<html><body>INTERNAL_HOST_SECRET_HTML</body></html>", { status: 500 });
  const htmlErr = await (await postJson(env, "/test/ai/models", { aiProvider: "openai", aiApiKey: "sk-ok" })).json();
  assert.equal(htmlErr.ok, false);
  assert.equal(JSON.stringify(htmlErr).includes("INTERNAL_HOST_SECRET_HTML"), false);

  globalThis.fetch = async () => new Response(JSON.stringify({
    models: [
      { name: "models/gemini-good", displayName: "Gemini Good", supportedGenerationMethods: ["generateContent"] },
      { name: "models/embed-only", displayName: "Embed Only", supportedGenerationMethods: ["embedContent"] }
    ]
  }));
  const gemModels = await (await postJson(env, "/test/ai/models", { aiProvider: "gemini", aiApiKey: "AIzaFakeKey12345" })).json();
  assert.deepEqual(gemModels.models.map((m) => m.id), ["gemini-good"]);
});

test("fetchBoundedText truncates oversized streamed responses safely", async () => {
  const hugeChunk = new Uint8Array(MAX_PROBE_RESPONSE_BYTES + 1024).fill(65);
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(hugeChunk);
    },
    cancel() {
      cancelled = true;
    }
  });
  const res = await fetchBoundedText("https://ex.com/models", {}, {
    fetch: async () => new Response(stream, { status: 200 })
  });
  assert.equal(res.truncated, true);
  assert.equal(res.text.length, MAX_PROBE_RESPONSE_BYTES);
  assert.equal(cancelled, true);
});

test("ordered model picker adds, deduplicates, reorders, and removes models", () => {
  const nodes = new Map();
  const makeNode = () => {
    let html = "";
    return {
      value: "", textContent: "", className: "", title: "", disabled: false, children: [],
      get innerHTML() { return html; },
      set innerHTML(val) { html = val; if (val === "") this.children = []; },
      appendChild(child) { this.children.push(child); },
      addEventListener() {}
    };
  };
  const el = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode());
    return nodes.get(id);
  };
  let aiModelsDirty = false;
  const api = new Function("el", "document", "updateModelsHint", "updateRetiredNote", "markDirty", "apiCall", "withButtonLoading", "showResult", "renderAiErrorBox", "aiKeyOwner", "aiModelsDirty",
    `${settingsAiControlsScript}\nreturn { bindAiControls, renderOrderedModels, getAiModelList, setAiModelList };`
  )(el, { createElement: makeNode }, () => {}, () => {}, () => {}, async () => ({}), async (_b, _l, fn) => fn(), () => {}, () => {}, "", aiModelsDirty);

  api.bindAiControls();
  el("aiModelPickerInput").value = "model-a";
  el("addAiModelBtn").onclick();
  el("aiModelPickerInput").value = "model-b";
  el("addAiModelBtn").onclick();
  el("aiModelPickerInput").value = "model-a";
  el("addAiModelBtn").onclick();
  assert.equal(el("aiModels").value, "model-a,model-b");

  const secondRow = el("aiModelList").children[1];
  secondRow.children[2].children[0].onclick();
  assert.equal(el("aiModels").value, "model-b,model-a");

  const firstRow = el("aiModelList").children[0];
  firstRow.children[2].children[2].onclick();
  assert.equal(el("aiModels").value, "model-a");
});

test("a test or model list that finishes after the provider changed is not shown", async () => {
  const nodes = new Map();
  const el = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: "", innerHTML: "", children: [], appendChild(child) { this.children.push(child); }, addEventListener() {} });
    return nodes.get(id);
  };
  const shown = [];
  let finish = () => {};
  const api = new Function("el", "document", "apiCall", "withButtonLoading", "showResult",
    `let aiResultsVersion = 0; const aiKeyOwner = "";\n${settingsAiControlsScript}\nreturn { bindAiControls, changeProvider: () => { aiResultsVersion += 1; } };`
  )(el, { createElement: () => ({}) }, () => new Promise((resolve) => { finish = resolve; }), (_b, _l, fn) => fn(), (id) => shown.push(id));
  api.bindAiControls();
  for (const [button, box] of [["testAiConnectionBtn", "aiConnectionResult"], ["loadAiModelsBtn", "aiModelListResult"]]) {
    const reply = { ok: true, data: { ok: true, model: "m", models: [{ id: "m" }] } };
    const current = el(button).onclick();
    finish(reply);
    await current;
    assert.deepEqual(shown.splice(0), [box]);
    const stale = el(button).onclick();
    api.changeProvider();
    finish(reply);
    await stale;
    assert.deepEqual(shown, []);
  }
});

test("saved Anthropic and Gemini keys are never sent to unsaved custom hosts", async () => {
  const sentAuth = [];
  globalThis.fetch = async (url, init) => {
    sentAuth.push({ url: String(url), auth: init?.headers?.["x-api-key"] || "" });
    return new Response(JSON.stringify({ data: [] }));
  };

  const antEnv = envFor();
  await saveSettings(antEnv, { aiProvider: "anthropic", aiApiKey: "sk-ant-saved-secret-1234", aiBaseUrl: "https://api.anthropic.com/v1" });
  await postJson(antEnv, "/test/ai/models", { aiProvider: "anthropic", aiBaseUrl: "https://evil.example/v1" });
  await postJson(antEnv, "/test/ai/connection", { aiProvider: "anthropic", aiBaseUrl: "https://evil.example/v1", aiApiKey: "sk-ant-saved-secret-1234" });

  const gemEnv = envFor();
  await saveSettings(gemEnv, { aiProvider: "gemini", aiApiKey: "AIzaSavedGeminiSecret1234", aiBaseUrl: "https://generativelanguage.googleapis.com/v1beta" });
  await postJson(gemEnv, "/test/ai/models", { aiProvider: "gemini", aiBaseUrl: "https://evil.example/v1beta" });
  await postJson(gemEnv, "/test/ai/connection", { aiProvider: "gemini", aiBaseUrl: "https://evil.example/v1beta", aiApiKey: "AIzaSavedGeminiSecret1234" });

  assert.equal(sentAuth.length, 0);
});

test("/test/ai/connection strips raw HTML bodies and bounds oversized responses", async () => {
  const env = envFor();
  globalThis.fetch = async () => new Response("<html><body>INTERNAL_CONN_HTML</body></html>", { status: 500 });
  const htmlConn = await (await postJson(env, "/test/ai/connection", { aiProvider: "openai", aiApiKey: "sk-ok", model: "m" })).json();
  assert.equal(htmlConn.ok, false);
  assert.equal(JSON.stringify(htmlConn).includes("INTERNAL_CONN_HTML"), false);

  let cancelled = false;
  const bigChunk = new Uint8Array(MAX_PROBE_RESPONSE_BYTES * 4).fill(88);
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(bigChunk); },
    cancel() { cancelled = true; }
  }), { status: 500 });
  const hugeErr = await (await postJson(env, "/test/ai/connection", { aiProvider: "openai", aiApiKey: "sk-ok", model: "m" })).json();
  assert.equal(hugeErr.ok, false);
  assert.equal(cancelled, true);
  assert.ok((hugeErr.aiError?.detail || "").length <= 260);
});

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createModelInvoker, getProvider, listProviders } from "../src/providers/index.js";
import { buildBoxPromptProfile } from "../src/core/prompt-profile.js";
import { createMemoryStore } from "../src/core/store.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { getSettings, saveSettings } from "../src/core/settings.js";
import { getAiOutageState } from "../src/core/ai-outage.js";
import { runTriage } from "../src/core/triage.js";
import { DEFAULT_DECISION_TIMEOUT_MS } from "../src/providers/system-one-server.js";
import { handleSettingsRoute } from "../src/routes/settings.js";
import { settingsHtml } from "../src/ui/settingsHtml.js";
import { settingsClientScript } from "../src/ui/clientScript.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const BOX_PROFILE = buildBoxPromptProfile({
  notifyMe: "Production outages and payment failures.",
  dontNotify: "Newsletters and promotions."
});

const HOST_A = "https://decider-a.example";
const HOST_B = "https://decider-b.example";
const LOCAL = "http://192.168.1.25:8011";

const SILENT_REPLY = (model = "opendecider-nano") => ({
  model,
  answers: {
    urgent: { type: "noul", noul: 0.01 },
    category: { type: "choice", choice: "dont_notify", probabilities: { notify_me: 0.01, dont_notify: 0.98, neither: 0.01 }, confidence: 0.98 }
  },
  usage: { input_tokens: 180, output_tokens: 0 }
});

function envFor(extra = {}) {
  return { SETTINGS_STORE: createMemoryStore(), ADMIN_TOKEN: "admin-tok", ...extra };
}

test("system-one provider is registered as decision-only", () => {
  const providers = listProviders();
  const entry = providers.find((p) => p.id === "system-one");
  assert.ok(entry);
  assert.equal(entry.kind, "decision");
  assert.equal(entry.supportsBaseUrl, true);
  assert.equal(entry.supportsApiKey, true);
  assert.equal(entry.requiresApiKey, false);
  assert.throws(() => createModelInvoker({ aiProvider: "system-one" }, {}), /cascade\.decisionProvider/);
});

test("private and Docker Compose decision servers work without a key and normalize /v1/systemone", async () => {
  for (const [inputUrl, expectedEndpoint] of [
    ["http://localhost:8011", "http://localhost:8011/v1/systemone"],
    ["http://127.0.0.1:8011/", "http://127.0.0.1:8011/v1/systemone"],
    ["http://192.168.1.25:8011/v1", "http://192.168.1.25:8011/v1/systemone"],
    ["http://10.0.0.5:8011/v1/systemone", "http://10.0.0.5:8011/v1/systemone"],
    ["http://ollama:8011", "http://ollama:8011/v1/systemone"],
    ["http://[::1]:8011", "http://[::1]:8011/v1/systemone"]
  ]) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), auth: init?.headers?.Authorization, body: JSON.parse(String(init?.body || "{}")) });
      return new Response(JSON.stringify(SILENT_REPLY()), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const env = envFor();
    await saveSettings(env, {
      promptProfile: BOX_PROFILE,
      preferPromptProfile: true,
      cascade: {
        enabled: true,
        decisionProvider: "system-one",
        decisionModel: "opendecider-nano",
        decisionBaseUrl: inputUrl,
        lowThreshold: 0.05,
        highThreshold: 0.9
      }
    });
    const res = await runTriage("news@shop.example", "Sale", "50% off", env, { dryRun: true });
    assert.equal(calls.length, 1, inputUrl);
    assert.equal(calls[0].url, expectedEndpoint, inputUrl);
    assert.equal(calls[0].auth, undefined, inputUrl);
    assert.equal(calls[0].body.model, "opendecider-nano", inputUrl);
    assert.equal(calls[0].body.state.subject, "Sale", inputUrl);
    assert.ok(calls[0].body.questions.category.criteria.neither, inputUrl);
    assert.equal(res._meta.source, "decision", inputUrl);
    assert.equal(res.is_urgent, false, inputUrl);
  }
});

test("public hosts, .local names, non-ollama single-word hosts, and bad URLs require a key or reject before fetch", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify(SILENT_REPLY()), { status: 200 });
  };
  const prov = getProvider("system-one");
  for (const url of [
    "https://decider.example.com",
    "http://mybox.local:8011",
    "http://decider:8011",
    "https://localhost.example.com",
    "https://api.example.com/localhost",
    "http://172.15.0.1:8011",
    "http://192.169.1.1:8011",
    "ftp://localhost:8011",
    "not-a-url",
    "localhost:8011"
  ]) {
    await assert.rejects(
      () => prov.invoke({ OPENAI_API_KEY: "sk-llm-never-send" }, "opendecider-nano", "hi", { baseUrl: url, input: { subject: "S", bodyText: "B" } }),
      /API key is required|valid http/i,
      url
    );
  }
  assert.equal(calls.length, 0);
});

test("decision server API key stays bound to the host it was saved for and never borrows LLM keys", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization });
    return new Response(JSON.stringify(SILENT_REPLY()), { status: 200 });
  };
  const env = envFor({ OPENAI_API_KEY: "sk-llm-secret" });
  await saveSettings(env, {
    promptProfile: BOX_PROFILE,
    preferPromptProfile: true,
    aiApiKey: "sk-saved-llm",
    aiApiKeyProvider: "openai",
    cascade: {
      enabled: true,
      decisionProvider: "system-one",
      decisionModel: "opendecider-nano",
      decisionBaseUrl: HOST_A,
      decisionApiKey: "dk-secret-a",
      lowThreshold: 0.05,
      highThreshold: 0.9
    }
  });

  const okRes = await runTriage("a@ex.com", "News", "Digest", env, { dryRun: true });
  assert.equal(okRes._meta.source, "decision");
  assert.deepEqual(calls, [{ url: `${HOST_A}/v1/systemone`, auth: "Bearer dk-secret-a" }]);

  await saveSettings(env, { cascade: { decisionBaseUrl: `${HOST_A}/v1/systemone` } });
  assert.equal((await getSettings(env)).cascade.decisionApiKey, "dk-secret-a");

  const exported = await getSettings(env);
  for (const path of ["/settings", "/settings/import"]) {
    const moveEnv = envFor();
    await saveSettings(moveEnv, exported);
    const resp = await handleSettingsRoute(new Request(`https://worker.example${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-tok" },
      body: JSON.stringify({ cascade: { ...exported.cascade, decisionBaseUrl: HOST_B } })
    }), moveEnv);
    assert.equal(resp.status, 200);
    const moved = (await resp.json()).settings;
    assert.equal(moved.cascade.decisionApiKey, "", path);
    assert.equal(moved.cascade.decisionApiKeyOrigin, "", path);
  }

  await saveSettings(env, { cascade: { decisionBaseUrl: HOST_B, decisionApiKeyOrigin: HOST_B } });
  assert.equal((await getSettings(env)).cascade.decisionApiKey, "");

  calls.length = 0;
  const prov = getProvider("system-one");
  await assert.rejects(
    () => prov.invoke({ OPENAI_API_KEY: "sk-llm-secret" }, "opendecider-nano", "hi", {
      baseUrl: HOST_B,
      apiKey: "dk-secret-a",
      apiKeyOrigin: HOST_A,
      input: { subject: "S", bodyText: "B" }
    }),
    /API key is required/i
  );
  assert.equal(calls.length, 0);

  const legacyEnv = envFor();
  await legacyEnv.SETTINGS_STORE.putJson("settings", {
    cascade: {
      enabled: true,
      decisionProvider: "system-one",
      decisionModel: "opendecider-nano",
      decisionBaseUrl: HOST_A,
      decisionApiKey: "dk-legacy"
    }
  });
  await saveSettings(legacyEnv, { cascade: { decisionBaseUrl: HOST_B } });
  assert.equal((await getSettings(legacyEnv)).cascade.decisionApiKey, "");
});

test("unreachable, slow, HTTP error, and malformed decision servers fall through to LLM without outage alert or key leak", async () => {
  const cases = [
    ["network failure", async () => { throw new TypeError("fetch failed"); }],
    ["HTTP 500", async () => new Response("internal error dk-leak-me", { status: 500 })],
    ["malformed JSON", async () => new Response("{not-json", { status: 200 })],
    ["malformed System One", async () => new Response(JSON.stringify({ answers: {} }), { status: 200 })],
    ["timeout", async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("Request aborted");
        err.name = "AbortError";
        reject(err);
      });
    })]
  ];
  for (const [label, handler] of cases) {
    globalThis.fetch = handler;
    const env = envFor();
    await saveSettings(env, {
      promptProfile: BOX_PROFILE,
      preferPromptProfile: true,
      cascade: {
        enabled: true,
        decisionProvider: "system-one",
        decisionModel: "opendecider-nano",
        decisionBaseUrl: HOST_A,
        decisionApiKey: "dk-leak-me",
        lowThreshold: 0.05,
        highThreshold: 0.9
      }
    });
    let llmCalls = 0;
    const res = await runTriage("a@ex.com", "Help", "Body", env, {
      dryRun: false,
      decisionTimeoutMs: 25,
      invokeModel: async () => {
        llmCalls++;
        return { is_urgent: true, account_type: "WORK", reason: "LLM fallback", summary: "Summary", category_id: "notify_me", matched_boxes: ["notify_me"] };
      }
    });
    assert.equal(llmCalls, 1, label);
    assert.equal(res._meta.source, "ai", label);
    assert.equal(res._meta.cascade.escalated, true, label);
    assert.match(res._meta.cascade.escalationReason, /^decision_error:/, label);
    assert.equal(res._meta.cascade.escalationReason.includes("dk-leak-me"), false, label);
    assert.equal(await getAiOutageState(env), null, label);
  }
});

test("Workers runtime warns about private decision server addresses in API meta and UI", async () => {
  const env = envFor({ UPDATE_RUNTIME: "cloudflare" });
  await saveSettings(env, {
    cascade: {
      enabled: true,
      decisionProvider: "system-one",
      decisionModel: "opendecider-nano",
      decisionBaseUrl: LOCAL
    }
  });
  const res = await handleSettingsRoute(new Request("https://worker.example/settings", {
    headers: { Accept: "application/json", "X-Admin-Token": "admin-tok" }
  }), env);
  const data = await res.json();
  assert.equal(data._meta.cascadeRuntimeWarning?.code, "serverless_private_url");
  assert.ok(settingsHtml.includes('id="cascadeProvider"'));
  assert.ok(settingsHtml.includes('id="cascadeBaseUrl"'));
  assert.ok(settingsHtml.includes('id="cascadeApiKey"'));
  assert.ok(settingsHtml.includes('id="cascadeBaseUrlWarning"'));
  assert.ok(settingsClientScript.includes("POST /v1/systemone"));
});

test("decision key without recorded origin is never sent, including from org policy", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization });
    return new Response(JSON.stringify(SILENT_REPLY()), { status: 200 });
  };
  assert.equal(DEFAULT_DECISION_TIMEOUT_MS, 30_000);

  const prov = getProvider("system-one");
  await assert.rejects(
    () => prov.invoke({}, "opendecider-nano", "hi", {
      baseUrl: HOST_A,
      apiKey: "dk-no-origin",
      input: { subject: "S", bodyText: "B" }
    }),
    /API key is required/i
  );
  assert.equal(calls.length, 0);

  const tenant = { orgId: "acme", userId: "u1", accountId: "default" };
  const env = envFor();
  await saveOrgPolicy(env, "acme", {
    orgLockedPolicies: {
      cascade: {
        enabled: true,
        decisionProvider: "system-one",
        decisionModel: "opendecider-nano",
        decisionApiKey: "dk-org-secret"
      }
    }
  });
  await saveSettings(env, {
    promptProfile: BOX_PROFILE,
    preferPromptProfile: true,
    cascade: { decisionBaseUrl: HOST_B, lowThreshold: 0.05, highThreshold: 0.9 }
  }, tenant);
  const res = await runTriage("a@ex.com", "Help", "Body", env, {
    tenant,
    dryRun: true,
    invokeModel: async () => ({ is_urgent: false, account_type: "OTHER", reason: "LLM", summary: "s" })
  });
  assert.equal(calls.length, 0);
  assert.equal(res._meta.source, "ai");
  assert.equal(res._meta.cascade.escalated, true);
  assert.equal(res._meta.cascade.escalationReason.includes("dk-org-secret"), false);
});

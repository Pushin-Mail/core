import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { executeModelWithFallback, explainActiveModelStatus } from "../src/core/model-execution.js";
import { RETIRED_MODEL_ENTRIES, RETIRED_MODELS } from "../src/providers/models.js";
import {
  getRetiredModelEntry,
  isPastShutdownDate,
  resolveActiveModels
} from "../src/providers/model-lifecycle.js";
import {
  AI_MODEL_SWAP_KEY,
  clearRememberedModel,
  getRememberedModel,
  rankLiveCandidates,
  selectLiveReplacement
} from "../src/providers/live-model-swap.js";
import { runTriage } from "../src/core/triage.js";
import { createMemoryStore } from "../src/core/store.js";
import { getSettings, saveSettings } from "../src/core/settings.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { handleSettingsRoute } from "../src/routes/settings.js";
import { syncEmailSource } from "../src/core/email-sync.js";
import { createStoreBackedDedupeStore } from "../src/core/sync-stores.js";
import { settingsUiHelpers } from "../src/ui/uiHelpers.js";
import { settingsClientScript } from "../src/ui/clientScript.js";
import { createSettingsFormState } from "../src/core/settings-form-state.js";
import { listProviders } from "../src/providers/index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const okVerdict = {
  is_urgent: false,
  account_type: "OTHER",
  reason: "Routine update",
  summary: "Nothing urgent."
};

const envWithStore = (extra = {}) => ({
  ADMIN_TOKEN: "adm-tok",
  SETTINGS_STORE: createMemoryStore(),
  ...extra
});

test("retired entries include verified shutdown dates, sources, and stay in sync with RETIRED_MODELS", () => {
  for (const [provider, entries] of Object.entries(RETIRED_MODEL_ENTRIES)) {
    assert.ok(RETIRED_MODELS[provider], `missing RETIRED_MODELS.${provider}`);
    for (const [model, entry] of Object.entries(entries)) {
      assert.equal(RETIRED_MODELS[provider][model], entry.replacement);
      assert.ok(entry.source && entry.source.startsWith("https://"));
      if (entry.shutdownDate !== null) {
        assert.match(entry.shutdownDate, /^\d{4}-\d{2}-\d{2}$/);
      }
    }
  }
  assert.equal(RETIRED_MODEL_ENTRIES.cloudflare["@cf/meta/llama-3.1-8b-instruct"].shutdownDate, "2026-05-30");
  assert.equal(RETIRED_MODEL_ENTRIES.openai["gpt-4o-mini"].shutdownDate, "2027-01-14");
  assert.equal(RETIRED_MODEL_ENTRIES.openai["llama-3.3-70b-versatile"].shutdownDate, "2026-08-16");
  assert.equal(RETIRED_MODEL_ENTRIES.openai["openai/gpt-4o-mini"].shutdownDate, null);
  assert.equal(RETIRED_MODEL_ENTRIES.anthropic["claude-3-5-haiku-20241022"].shutdownDate, "2026-02-19");
  assert.equal(RETIRED_MODEL_ENTRIES.anthropic["claude-3-5-haiku-latest"].shutdownDate, "2026-02-19");
  assert.deepEqual(resolveActiveModels("anthropic", ["claude-3-5-haiku-latest"], { now: new Date("2026-02-19T00:00:00Z") }).models, ["claude-haiku-5-5"]);
  assert.equal(RETIRED_MODEL_ENTRIES.gemini["gemini-2.5-flash"].shutdownDate, "2026-12-01");
});

test("isPastShutdownDate handles the day before, the day of, and missing dates in UTC", () => {
  const entry = { replacement: "gpt-6-luna", shutdownDate: "2027-01-14" };
  assert.equal(isPastShutdownDate(entry, new Date("2027-01-13T23:59:59.999Z")), false);
  assert.equal(isPastShutdownDate(entry, new Date("2027-01-14T00:00:00.000Z")), true);
  assert.equal(isPastShutdownDate(entry, new Date("2027-01-15T12:00:00.000Z")), true);
  assert.equal(isPastShutdownDate({ replacement: "x", shutdownDate: null }, new Date("2030-01-01T00:00:00Z")), false);
});

test("swap never crosses provider or host boundaries", () => {
  assert.equal(getRetiredModelEntry("openai", "gpt-4o-mini", "https://api.openai.com/v1")?.replacement, "gpt-6-luna");
  assert.equal(getRetiredModelEntry("openai", "gpt-4o-mini", "https://proxy.example/v1"), null);
  assert.equal(getRetiredModelEntry("openai", "gpt-4o-mini", "https://api.groq.com/openai/v1"), null);
  assert.equal(getRetiredModelEntry("openai", "llama-3.3-70b-versatile", "https://api.groq.com/openai/v1")?.replacement, "openai/gpt-oss-120b");
  assert.equal(getRetiredModelEntry("openai", "llama-3.3-70b-versatile", "https://api.openai.com/v1"), null);
  assert.equal(getRetiredModelEntry("anthropic", "claude-3-5-haiku-20241022", "https://proxy.example/v1"), null);
  assert.equal(getRetiredModelEntry("gemini", "models/gemini-2.5-flash", "https://generativelanguage.googleapis.com/v1beta")?.replacement, "gemini-3.5-flash-lite");
  assert.equal(getRetiredModelEntry("ollama", "llama3.2", "http://localhost:11434"), null);
});

test("no swap happens before the shutdown date; swap happens on the day of shutdown", () => {
  const before = resolveActiveModels("openai", ["gpt-4o-mini"], {
    baseUrl: "https://api.openai.com/v1",
    now: new Date("2027-01-13T23:59:59Z")
  });
  assert.deepEqual(before.models, ["gpt-4o-mini"]);
  assert.equal(before.swapped, false);
  assert.equal(before.upcomingRetirements.length, 1);
  assert.equal(before.upcomingRetirements[0].shutdownDate, "2027-01-14");

  const onDay = resolveActiveModels("openai", ["gpt-4o-mini"], {
    baseUrl: "https://api.openai.com/v1",
    now: new Date("2027-01-14T00:00:00Z")
  });
  assert.deepEqual(onDay.models, ["gpt-6-luna"]);
  assert.equal(onDay.swapped, true);
  assert.equal(onDay.skippedRetired.length, 1);
});

test("while at least one configured model is not retired, skip retired ones and do not add replacements", () => {
  const res = resolveActiveModels("cloudflare", [
    "@cf/meta/llama-3.1-8b-instruct",
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
  ], { now: new Date("2027-01-02T00:00:00Z") });
  assert.deepEqual(res.models, ["@cf/meta/llama-3.3-70b-instruct-fp8-fast"]);
  assert.equal(res.swapped, false);
  assert.equal(res.skippedRetired.length, 1);
  assert.equal(res.skippedRetired[0].model, "@cf/meta/llama-3.1-8b-instruct");
});

test("chained retired replacement never selects another retired model", () => {
  const prevA = RETIRED_MODEL_ENTRIES.openai["test-old-a"];
  const prevB = RETIRED_MODEL_ENTRIES.openai["test-old-b"];
  RETIRED_MODEL_ENTRIES.openai["test-old-a"] = {
    replacement: "test-old-b",
    shutdownDate: "2026-01-01",
    source: "https://developers.openai.com/api/docs/deprecations",
    hosts: ["api.openai.com"]
  };
  RETIRED_MODEL_ENTRIES.openai["test-old-b"] = {
    replacement: "gpt-6-luna",
    shutdownDate: "2026-02-01",
    source: "https://developers.openai.com/api/docs/deprecations",
    hosts: ["api.openai.com"]
  };
  try {
    const resolved = resolveActiveModels("openai", ["test-old-a"], {
      baseUrl: "https://api.openai.com/v1",
      now: new Date("2027-01-02T00:00:00Z")
    });
    assert.deepEqual(resolved.models, ["gpt-6-luna"]);
    assert.equal(resolved.swapped, true);

    RETIRED_MODEL_ENTRIES.openai["test-old-b"] = {
      replacement: "test-old-a",
      shutdownDate: "2026-02-01",
      source: "https://developers.openai.com/api/docs/deprecations",
      hosts: ["api.openai.com"]
    };
    const cyclic = resolveActiveModels("openai", ["test-old-a"], {
      baseUrl: "https://api.openai.com/v1",
      now: new Date("2027-01-02T00:00:00Z")
    });
    assert.deepEqual(cyclic.models, []);
    assert.equal(cyclic.swapped, false);
  } finally {
    if (prevA === undefined) delete RETIRED_MODEL_ENTRIES.openai["test-old-a"];
    else RETIRED_MODEL_ENTRIES.openai["test-old-a"] = prevA;
    if (prevB === undefined) delete RETIRED_MODEL_ENTRIES.openai["test-old-b"];
    else RETIRED_MODEL_ENTRIES.openai["test-old-b"] = prevB;
  }
});

test("triage skips past-shutdown model, swaps when all are past shutdown, and keeps saved aiModels intact", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "gpt-4o-mini"
  });

  const beforeCalls = [];
  const beforeRes = await runTriage("a@b.com", "Hi", "Please reply", env, {
    now: new Date("2027-01-13T23:59:59Z"),
    invokeModel: async (_e, model) => {
      beforeCalls.push(model);
      return okVerdict;
    }
  });
  assert.deepEqual(beforeCalls, ["gpt-4o-mini"]);
  assert.equal(beforeRes._meta.model, "gpt-4o-mini");
  assert.equal(beforeRes._meta.modelSwap, undefined);

  const afterCalls = [];
  const afterRes = await runTriage("a@b.com", "Hi", "Please reply", env, {
    now: new Date("2027-01-14T00:00:00Z"),
    invokeModel: async (_e, model) => {
      afterCalls.push(model);
      return okVerdict;
    }
  });
  assert.deepEqual(afterCalls, ["gpt-6-luna"]);
  assert.equal(afterRes._meta.model, "gpt-6-luna");
  assert.equal(afterRes._meta.modelSwap?.kind, "listed_replacement");
  assert.equal((await getSettings(env)).aiModels, "gpt-4o-mini");
});

test("with live list off, triage never picks a model outside configured and listed replacements", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "missing-model-xyz",
    aiAutoSelectModel: false
  });
  let fetchedList = false;
  globalThis.fetch = async () => {
    fetchedList = true;
    return new Response(JSON.stringify({ data: [{ id: "gpt-6-luna" }] }));
  };
  await assert.rejects(async () => runTriage("a@b.com", "Hi", "Body", env, {
    invokeModel: async () => {
      throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
    }
  }), /All models failed/);
  assert.equal(fetchedList, false);
});

test("with live list on, bad key, rate limit, timeout, outage, or mixed failures never swap", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "custom-a,custom-b",
    aiAutoSelectModel: true
  });
  let listCalls = 0;
  const listModels = async () => {
    listCalls++;
    return { ok: true, supported: true, models: [{ id: "gpt-6-luna" }] };
  };

  for (const err of [
    Object.assign(new Error("invalid_api_key"), { statusCode: 401 }),
    Object.assign(new Error("rate limit exceeded"), { statusCode: 429 }),
    Object.assign(new Error("Request timed out"), { name: "TimeoutError" }),
    Object.assign(new Error("Service unavailable"), { statusCode: 503 })
  ]) {
    await assert.rejects(async () => runTriage("a@b.com", "Hi", "Body", env, {
      listModels,
      invokeModel: async () => { throw err; }
    }), /All models failed/);
  }

  await assert.rejects(async () => runTriage("a@b.com", "Hi", "Body", env, {
    listModels,
    invokeModel: async (_e, model) => {
      if (model === "custom-a") throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
      throw Object.assign(new Error("rate limit exceeded"), { statusCode: 429 });
    }
  }), /All models failed/);
  assert.equal(listCalls, 0);
});

test("rankLiveCandidates filters non-text/retired models and prefers same family and lower price", () => {
  const candidates = [
    { id: "dall-e-4", architecture: { modality: "text->image" } },
    { id: "text-embedding-3-small" },
    { id: "gpt-4o-mini", pricing: { prompt: "0.0000001", completion: "0.0000002" } },
    { id: "whisper-2" },
    { id: "other/expensive", pricing: { prompt: "0.00001", completion: "0.00003" }, architecture: { modality: "text->text" } },
    { id: "gpt-6-pro", pricing: { prompt: "0.000005", completion: "0.00002" }, architecture: { modality: "text->text" } },
    { id: "gpt-6-luna", pricing: { prompt: "0.0000001", completion: "0.0000005" }, architecture: { modality: "text+image->text" } },
    { id: "other/cheap", pricing: { prompt: "0.00000005", completion: "0.0000001" }, architecture: { modality: "text->text" } }
  ];
  const ranked = rankLiveCandidates(candidates, {
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    configuredModels: ["gpt-5-mini"],
    now: new Date("2027-01-14T00:00:00Z")
  });
  assert.deepEqual(ranked.map((c) => c.id), ["gpt-6-luna", "gpt-6-pro", "other/cheap", "other/expensive"]);
});

test("live list verifies candidate with synthetic email, remembers choice, and notifies once", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "gpt-vanished-1",
    aiAutoSelectModel: true
  });

  let listCalls = 0;
  const listModels = async () => {
    listCalls++;
    return {
      ok: true,
      supported: true,
      models: [
        { id: "gpt-bad-json" },
        { id: "gpt-good-2" }
      ]
    };
  };
  const notices = [];
  const dispatchNotifications = async (_e, payload) => {
    notices.push(payload);
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  const calledModels = [];
  const invokeModel = async (_e, model) => {
    calledModels.push(model);
    if (model === "gpt-vanished-1") throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
    if (model === "gpt-bad-json") return { not: "valid" };
    return okVerdict;
  };

  const first = await runTriage("a@b.com", "Hi", "Urgent?", env, { listModels, invokeModel, dispatchNotifications });
  assert.equal(first._meta.model, "gpt-good-2");
  assert.equal(first._meta.modelSwap?.kind, "live_list");
  assert.equal(listCalls, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /gpt-good-2/);
  assert.equal((await getSettings(env)).aiModels, "gpt-vanished-1");

  const remembered = await getRememberedModel(env, "default", {
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    configuredModels: ["gpt-vanished-1"]
  });
  assert.equal(remembered?.chosenModel, "gpt-good-2");
  assert.ok(remembered?.notifiedAt);

  calledModels.length = 0;
  const second = await runTriage("a@b.com", "Hi 2", "Urgent?", env, { listModels, invokeModel, dispatchNotifications });
  assert.equal(second._meta.model, "gpt-good-2");
  assert.equal(listCalls, 1);
  assert.equal(notices.length, 1);
  assert.deepEqual(calledModels, ["gpt-good-2"]);

  assert.equal(await getRememberedModel(env, "default", {
    provider: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    configuredModels: ["gpt-vanished-1"]
  }), null);

  await clearRememberedModel(env, "default");
  assert.equal(await env.SETTINGS_STORE.getJson(AI_MODEL_SWAP_KEY), null);
});

test("live list skips org-locked aiModels and fails with usual AI error if no candidate passes", async () => {
  const env = envWithStore();
  const tenant = { orgId: "acme", userId: "u1", accountId: "a1" };
  await saveSettings(env, { aiAutoSelectModel: true, aiApiKey: "sk-org" }, tenant);
  await saveOrgPolicy(env, "acme", { orgLockedPolicies: { aiProvider: "openai", aiModels: "org-missing-model" } });
  let listCalls = 0;
  await assert.rejects(async () => runTriage("a@b.com", "Hi", "Body", env, {
    tenant,
    listModels: async () => {
      listCalls++;
      return { ok: true, supported: true, models: [{ id: "gpt-6-luna" }] };
    },
    invokeModel: async () => {
      throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
    }
  }), /All models failed/);
  assert.equal(listCalls, 0);

  const unlockedEnv = envWithStore();
  await saveSettings(unlockedEnv, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "missing-only",
    aiAutoSelectModel: true
  });
  await assert.rejects(async () => selectLiveReplacement({
    env: unlockedEnv,
    settings: await getSettings(unlockedEnv),
    tenant: "default",
    configuredModels: ["missing-only"],
    baseUrl: "https://api.openai.com/v1",
    reason: "unknown_model",
    listModels: async () => ({ ok: true, supported: true, models: [{ id: "gpt-broken" }] }),
    invokeModel: async () => ({ bad: true })
  }), /No valid candidate/);
  await assert.rejects(async () => runTriage("a@b.com", "Hi", "Body", unlockedEnv, {
    listModels: async () => ({ ok: true, supported: true, models: [{ id: "gpt-broken" }] }),
    invokeModel: async (_e, model) => {
      if (model === "missing-only") throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
      return { bad: true };
    }
  }), (err) => Boolean(err && err.code === "ai_unavailable"));
});

test("GET /settings reports active model swap and upcoming retirement without modifying saved aiModels", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "llama-3.3-70b-versatile"
  });
  await saveSettings(env, {
    aiBaseUrl: "https://api.groq.com/openai/v1",
    aiApiKey: "gsk-test",
    aiModels: "llama-3.3-70b-versatile"
  });
  const req = new Request("https://example.com/settings", {
    headers: { Accept: "application/json", "X-Admin-Token": "adm-tok" }
  });
  const res = await handleSettingsRoute(req, env);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.aiModels, "llama-3.3-70b-versatile");
  assert.equal(json.aiAutoSelectModel, false);
  assert.equal(json._meta.aiModelStatus.activeModel, "openai/gpt-oss-120b");
  assert.equal(json._meta.aiModelStatus.swap.kind, "listed_replacement");
});

test("swap notice does not steal an urgent email alert slot during mailbox sync", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "gpt-vanished-sync",
    aiAutoSelectModel: true
  });
  const sent = [];
  const dispatchNotifications = async (_e, payload) => {
    sent.push(payload);
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  const dedupeStore = createStoreBackedDedupeStore(env.SETTINGS_STORE);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gpt-6-luna" }] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body || "{}"));
    if (body.model === "gpt-vanished-sync") {
      return new Response(JSON.stringify({ error: { message: "model_not_found" } }), { status: 404 });
    }
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            is_urgent: true,
            account_type: "WORK",
            reason: "Production outage",
            summary: "Server down right now."
          })
        }
      }]
    }), { status: 200 });
  };
  try {
    await syncEmailSource({
      id: "src-1",
      connectorType: "imap",
      label: "Work",
      enabled: true,
      folders: ["INBOX"]
    }, env, {
      dedupeStore,
      dispatchNotifications,
      connector: {
        syncNew: async () => ({
          envelopes: [{
            messageId: "msg-urgent-1",
            source: { kind: "email", provider: "imap" },
            from: "ops@example.com",
            subject: "Server down",
            bodyText: "Primary DB is unreachable.",
            date: new Date().toISOString()
          }]
        })
      }
    });
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.ok(sent.some((p) => p.title.includes("AI Model Switched")), "expected switch notice");
  assert.ok(sent.some((p) => p.title.includes("Server down")), "expected real urgent email alert");
  assert.equal(sent.length, 2);
});

test("remembered live-list model is reused when listed replacement is also 404 and reflected in /settings", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.groq.com/openai/v1",
    aiApiKey: "gsk-test",
    aiModels: "llama-3.3-70b-versatile",
    aiAutoSelectModel: true
  });
  let listCalls = 0;
  let notices = 0;
  const listModels = async () => {
    listCalls++;
    return { ok: true, supported: true, models: [{ id: "openai/gpt-alt-ok" }] };
  };
  const invokeModel = async (_e, model) => {
    if (model === "openai/gpt-oss-120b") throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
    return okVerdict;
  };
  const dispatchNotifications = async () => {
    notices++;
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  await runTriage("a@b.com", "1", "b", env, { listModels, invokeModel, dispatchNotifications });
  await runTriage("a@b.com", "2", "b", env, { listModels, invokeModel, dispatchNotifications });
  await runTriage("a@b.com", "3", "b", env, { listModels, invokeModel, dispatchNotifications });
  assert.equal(listCalls, 1);
  assert.equal(notices, 1);

  const req = new Request("https://example.com/settings", {
    headers: { Accept: "application/json", "X-Admin-Token": "adm-tok" }
  });
  const res = await handleSettingsRoute(req, env);
  const json = await res.json();
  assert.equal(json._meta.aiModelStatus.activeModel, "openai/gpt-alt-ok");
  assert.equal(json._meta.aiModelStatus.swap.kind, "live_list");
});

test("mixed retired and not-found models try listed replacement before live list", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "gpt-4o-mini,gone-model",
    aiAutoSelectModel: true
  });
  let listCalls = 0;
  const called = [];
  const res = await runTriage("a@b.com", "Hi", "Body", env, {
    now: new Date("2027-01-14T00:00:00Z"),
    listModels: async () => {
      listCalls++;
      return { ok: true, supported: true, models: [{ id: "gpt-3.5-turbo" }] };
    },
    invokeModel: async (_e, model) => {
      called.push(model);
      if (model === "gone-model") throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
      return okVerdict;
    }
  });
  assert.equal(listCalls, 0);
  assert.deepEqual(called, ["gone-model", "gpt-6-luna"]);
  assert.equal(res._meta.model, "gpt-6-luna");
  assert.equal(res._meta.modelSwap?.kind, "listed_replacement");
});

test("rankLiveCandidates prefers matching tier and newer version across Anthropic, Gemini, and OpenAI", () => {
  const anthropic = rankLiveCandidates(
    [{ id: "claude-fable-5-2" }, { id: "claude-haiku-5-5" }, { id: "claude-opus-5-6" }],
    { provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", configuredModels: ["claude-3-5-haiku-20241022"] }
  );
  assert.equal(anthropic[0].id, "claude-haiku-5-5");

  const gemini = rankLiveCandidates(
    [{ id: "gemini-3-pro" }, { id: "gemini-3.7-flash" }],
    { provider: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", configuredModels: ["gemini-3.5-flash"] }
  );
  assert.equal(gemini[0].id, "gemini-3.7-flash");

  const openai = rankLiveCandidates(
    [{ id: "gpt-3.5-turbo" }, { id: "gpt-4" }, { id: "gpt-6-luna" }],
    { provider: "openai", baseUrl: "https://api.openai.com/v1", configuredModels: ["gpt-5-nano"] }
  );
  assert.equal(openai[0].id, "gpt-6-luna");
});

test("strict boolean aiAutoSelectModel, empty org-lock blocking, save-before-notify, failure cooldown, and preserved aiFailure", async () => {
  const env = envWithStore();
  await saveSettings(env, { aiAutoSelectModel: "false" });
  assert.equal((await getSettings(env)).aiAutoSelectModel, false);

  const lockedEnv = envWithStore();
  const tenant = { orgId: "empty-lock-org", userId: "u1", accountId: "a1" };
  await saveSettings(lockedEnv, { aiAutoSelectModel: true }, tenant);
  await saveOrgPolicy(lockedEnv, "empty-lock-org", { orgLockedPolicies: { aiProvider: "openai", aiModels: "" } });
  let lockedListCalls = 0;
  await assert.rejects(async () => runTriage("a@b.com", "Hi", "Body", lockedEnv, {
    tenant,
    listModels: async () => {
      lockedListCalls++;
      return { ok: true, supported: true, models: [{ id: "gpt-alt" }] };
    },
    invokeModel: async () => {
      throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
    }
  }), (err) => {
    assert.equal(err.aiFailure.type, "unknown_model");
    return true;
  });
  assert.equal(lockedListCalls, 0);

  const coolEnv = envWithStore();
  await saveSettings(coolEnv, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "missing-cool",
    aiAutoSelectModel: true
  });
  let coolListCalls = 0;
  const coolList = async () => {
    coolListCalls++;
    return { ok: true, supported: true, models: [{ id: "gpt-broken" }] };
  };
  const coolInvoke = async (_e, model) => {
    if (model === "missing-cool") throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
    return { bad: true };
  };
  await assert.rejects(async () => runTriage("a@b.com", "1", "b", coolEnv, { listModels: coolList, invokeModel: coolInvoke }), (err) => {
    assert.equal(err.aiFailure.type, "unknown_model");
    assert.equal(err.aiFailure.providerWide, false);
    return true;
  });
  await assert.rejects(async () => runTriage("a@b.com", "2", "b", coolEnv, { listModels: coolList, invokeModel: coolInvoke }), /All models failed/);
  assert.equal(coolListCalls, 1);

  const failingStoreEnv = envWithStore();
  await saveSettings(failingStoreEnv, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "missing-save-fail",
    aiAutoSelectModel: true
  });
  const origPutJson = failingStoreEnv.SETTINGS_STORE.putJson.bind(failingStoreEnv.SETTINGS_STORE);
  failingStoreEnv.SETTINGS_STORE.putJson = async (key, value, opts) => {
    if (String(key).includes(AI_MODEL_SWAP_KEY)) throw new Error("kv write failed");
    return origPutJson(key, value, opts);
  };
  let failNotices = 0;
  await assert.rejects(async () => selectLiveReplacement({
    env: failingStoreEnv,
    settings: await getSettings(failingStoreEnv),
    tenant: "default",
    configuredModels: ["missing-save-fail"],
    baseUrl: "https://api.openai.com/v1",
    reason: "unknown_model",
    listModels: async () => ({ ok: true, supported: true, models: [{ id: "gpt-1" }, { id: "gpt-2" }] }),
    invokeModel: async () => okVerdict,
    dispatchNotifications: async () => { failNotices++; }
  }), /kv write failed/);
  assert.equal(failNotices, 0);
});

test("settings UI never renders 'retires on null' for undated retired models", () => {
  const nodes = new Map();
  const makeNode = () => {
    const classes = new Set();
    return {
      value: "", textContent: "", innerHTML: "", className: "", open: false, checked: false, disabled: false, children: [],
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
    `${settingsUiHelpers}\n${body}\nreturn { populateSettings, setCatalog: (c) => { providerCatalog = c; } };`
  )({ getElementById: el, createElement: makeNode, createTextNode: makeNode }, { location: { origin: "https://example.com" }, PushinSettingsFormState: createSettingsFormState() }, () => null, () => ({}), () => {}, () => makeNode());
  api.setCatalog(listProviders());
  api.populateSettings({
    aiProvider: "anthropic",
    aiModels: "claude-3-5-haiku-latest",
    aiAutoSelectModel: false,
    _meta: {
      ingestToken: "tok",
      aiModelStatus: {
        liveListAllowed: true,
        upcomingRetirements: [{ model: "claude-3-5-haiku-latest", shutdownDate: null, replacement: "claude-haiku-5-5" }]
      }
    }
  });
  const text = el("aiActiveModelNote").textContent;
  assert.equal(text.includes("null"), false);
  assert.match(text, /shutdown date not published/);
});

test("concurrent live-list selections run once and send only one switch notice", async () => {
  const env = envWithStore();
  await saveSettings(env, {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "missing-concurrent",
    aiAutoSelectModel: true
  });
  let listCalls = 0;
  let notices = 0;
  const listModels = async () => {
    const call = ++listCalls;
    await new Promise((resolve) => setTimeout(resolve, call === 1 ? 5 : 40));
    return { ok: true, supported: true, models: [{ id: "gpt-6-luna" }] };
  };
  const invokeModel = async (_e, model) => {
    if (model === "missing-concurrent") throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
    return okVerdict;
  };
  const dispatchNotifications = async () => {
    notices++;
    return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
  };
  const [a, b] = await Promise.all([
    runTriage("a@b.com", "1", "b", env, { listModels, invokeModel, dispatchNotifications }),
    runTriage("a@b.com", "2", "b", env, { listModels, invokeModel, dispatchNotifications })
  ]);
  assert.equal(a._meta.model, "gpt-6-luna");
  assert.equal(b._meta.model, "gpt-6-luna");
  assert.equal(listCalls, 1);
  assert.equal(notices, 1);
});

test("model-execution module executes fallback and explains status through one shared seam", async () => {
  const env = envWithStore();
  const settings = {
    aiProvider: "openai",
    aiBaseUrl: "https://api.openai.com/v1",
    aiApiKey: "sk-test",
    aiModels: "gpt-4o-mini",
    aiAutoSelectModel: false
  };
  const nowAfterShutdown = new Date("2027-02-01T00:00:00Z");
  const calledModels = [];
  const executed = await executeModelWithFallback({
    env,
    settings,
    prompt: "triage prompt",
    useProfile: false,
    summarizeEnabled: true,
    now: nowAfterShutdown,
    invokeModel: async (_e, model) => {
      calledModels.push(model);
      return okVerdict;
    }
  });
  assert.deepEqual(calledModels, ["gpt-6-luna"]);
  assert.equal(executed.usedModel, "gpt-6-luna");
  assert.equal(executed.modelSwap?.kind, "listed_replacement");

  const status = await explainActiveModelStatus(env, settings);
  assert.equal(status.provider, "openai");
  assert.deepEqual(status.configuredModels, ["gpt-4o-mini"]);
});

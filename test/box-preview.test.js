import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_PREVIEW_SAMPLES, PREVIEW_MAX_EMAILS, previewEmailBoxes } from "../src/core/email-sync.js";
import { buildBoxPromptProfile } from "../src/core/prompt-profile.js";
import { createMemoryStore } from "../src/core/store.js";
import { createMemoryDedupeStore } from "../src/core/sync-stores.js";
import { saveSettings } from "../src/core/settings.js";
import { handleTestRoute } from "../src/routes/diagnostics.js";
import { upsertEmailSource } from "../src/core/email-sources.js";
import { runTriage } from "../src/core/triage.js";
import { saveRememberedModel } from "../src/providers/live-model-swap.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { settingsHtml } from "../src/ui/settingsHtml.js";
import { settingsProfileScript } from "../src/ui/profileScript.js";

test("previewEmailBoxes uses built-in samples when no mailbox source is provided and caps email count", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store, AI_MODELS: "m1" };
  await saveSettings(env, { promptProfile: buildBoxPromptProfile({ notifyMe: "saved text", dontNotify: "saved noise" }), preferPromptProfile: true });
  const beforeSettings = await store.getJson("settings");

  const unsavedProfile = buildBoxPromptProfile({ notifyMe: "deliveries arriving today, upset clients", dontNotify: "newsletters" });
  const seenPrompts = [];
  const res = await previewEmailBoxes(null, env, {
    promptProfile: unsavedProfile,
    preferPromptProfile: true,
    limit: 99,
    triageOptions: {
      invokeModel: async (_env, _model, prompt) => {
        seenPrompts.push(prompt);
        if (prompt.includes("package is out for delivery")) {
          return { is_urgent: false, account_type: "AUTOMATED", reason: "Delivery today", summary: "Delivery", category_id: "notify_me", matched_boxes: ["notify_me"] };
        }
        if (prompt.includes("Weekly product roundup")) {
          return { is_urgent: false, account_type: "AUTOMATED", reason: "Newsletter", summary: "Roundup", category_id: "dont_notify", matched_boxes: ["dont_notify"] };
        }
        return { is_urgent: true, account_type: "WORK", reason: "Unrecognized", summary: "Other", category_id: "", matched_boxes: [] };
      }
    }
  });

  assert.equal(BUILTIN_PREVIEW_SAMPLES.length, 3);
  assert.equal(res.usedSamples, true);
  assert.equal(res.maxEmails, PREVIEW_MAX_EMAILS);
  assert.equal(res.emailCount, 3);
  assert.equal(res.modelCount, 1);
  assert.equal(res.aiCallCap, 3);
  assert.equal(res.overriddenBySourceProfile, false);
  assert.equal(res.emails.length, 3);
  assert.ok(seenPrompts.every((p) => p.includes("deliveries arriving today, upset clients")));
  assert.ok(seenPrompts.every((p) => !p.includes("saved text")));

  const afterSettings = await store.getJson("settings");
  assert.deepEqual(afterSettings, beforeSettings);

  const delivery = res.emails.find((e) => e.subject.toLowerCase().includes("delivery"));
  assert.equal(delivery.wouldAlert, true);
  assert.equal(delivery.box, "Notify me about");

  const newsletter = res.emails.find((e) => e.subject.toLowerCase().includes("roundup"));
  assert.equal(newsletter.wouldAlert, false);
  assert.equal(newsletter.box, "Don't notify me about");

  const unmatched = res.emails.find((e) => e.subject.toLowerCase().includes("invoice"));
  assert.equal(unmatched.wouldAlert, false);
  assert.equal(unmatched.box, "Don't notify me about");
  assert.equal(unmatched.reason, "nothing matched");
});

test("previewEmailBoxes has zero side effects: no notification, no stored message content, no cursor move, no dedupe mutation", async () => {
  const store = createMemoryStore();
  let storeWrites = 0;
  const origPutJson = store.putJson.bind(store);
  const origPutText = store.putText.bind(store);
  const origDelete = store.delete.bind(store);
  store.putJson = async (...args) => { storeWrites++; return origPutJson(...args); };
  store.putText = async (...args) => { storeWrites++; return origPutText(...args); };
  store.delete = async (...args) => { storeWrites++; return origDelete(...args); };
  const dedupe = createMemoryDedupeStore();
  const env = { SETTINGS_STORE: store, DEDUPE_STORE: dedupe, AI_MODELS: "m1" };
  let notified = false;
  let cursorWritten = false;
  let fetchedLimit = 0;
  const fakeEmails = [
    { messageId: "m-1", from: "a@ex.test", subject: "Secret body 1", bodyText: "Top secret content 1", date: "2026-01-01T10:00:00Z" },
    { messageId: "m-2", from: "b@ex.test", subject: "Secret body 2", bodyText: "Top secret content 2", date: "2026-01-01T11:00:00Z" },
    { messageId: "m-3", from: "c@ex.test", subject: "Secret body 3", bodyText: "Top secret content 3", date: "2026-01-01T12:00:00Z" },
    { messageId: "m-4", from: "d@ex.test", subject: "Secret body 4", bodyText: "Top secret content 4", date: "2026-01-01T13:00:00Z" }
  ];
  const connector = {
    fetchRecent: async (limit) => {
      fetchedLimit = limit;
      return fakeEmails.slice(0, limit);
    },
    cursorStage: {
      begin: () => {},
      commit: async () => { cursorWritten = true; },
      discard: () => {}
    },
    disconnect: async () => {}
  };

  const res = await previewEmailBoxes(
    { id: "src-1", label: "Work", connectorType: "imap" },
    env,
    {
      connector,
      limit: 10,
      promptProfile: buildBoxPromptProfile({ notifyMe: "Secret", dontNotify: "" }),
      preferPromptProfile: true,
      triageOptions: {
        dedupeStore: dedupe,
        dispatchNotifications: async () => { notified = true; return { sent: 1 }; },
        invokeModel: async () => ({ is_urgent: true, account_type: "WORK", reason: "Matched", summary: "Hit", category_id: "notify_me", matched_boxes: ["notify_me"] })
      }
    }
  );

  assert.equal(fetchedLimit, PREVIEW_MAX_EMAILS);
  assert.equal(res.emails.length, PREVIEW_MAX_EMAILS);
  assert.equal(notified, false);
  assert.equal(cursorWritten, false);
  assert.equal(storeWrites, 0);
  assert.equal(await dedupe.has({ tenant: "default", accountId: "src-1", messageId: "m-1" }), false);
});

test("previewEmailBoxes isolates per-email failures without hiding other results", async () => {
  const env = { SETTINGS_STORE: createMemoryStore(), AI_MODELS: "m1" };
  let callIndex = 0;
  const res = await previewEmailBoxes(null, env, {
    promptProfile: buildBoxPromptProfile({ notifyMe: "Deliveries", dontNotify: "Newsletters" }),
    preferPromptProfile: true,
    triageOptions: {
      invokeModel: async () => {
        callIndex++;
        if (callIndex === 2) throw new Error("boom sk-secret1234567890");
        return { is_urgent: true, account_type: "WORK", reason: "Matched", summary: "Ok", category_id: "notify_me", matched_boxes: ["notify_me"] };
      }
    }
  });

  assert.equal(res.emails.length, 3);
  assert.equal(res.emails[0].ok, true);
  assert.equal(res.emails[1].ok, false);
  assert.ok(res.emails[1].error.includes("boom"));
  assert.ok(!res.emails[1].error.includes("sk-secret1234567890"));
  assert.equal(res.emails[2].ok, true);
});

test("preview never searches the live model list, so AI calls stay within the shown cap", async () => {
  const env = { SETTINGS_STORE: createMemoryStore(), AI_PROVIDER: "openai", AI_MODELS: "gone-model", OPENAI_API_KEY: "k" };
  await saveSettings(env, { aiProvider: "openai", aiModels: "gone-model", aiAutoSelectModel: true });
  let aiCalls = 0;
  let listCalls = 0;
  const res = await previewEmailBoxes(null, env, {
    promptProfile: buildBoxPromptProfile({ notifyMe: "deliveries" }),
    preferPromptProfile: true,
    triageOptions: {
      listModels: async () => { listCalls++; return { ok: true, supported: true, models: ["gpt-6-luna", "gpt-6-mini"] }; },
      invokeModel: async () => { aiCalls++; throw new Error("OpenAI error (404): model_not_found"); }
    }
  });
  assert.equal(listCalls, 0);
  assert.equal(aiCalls, res.aiCallCap);
  assert.ok(res.emails.every((e) => e.ok === false));
});

const notFound = () => { throw new Error("OpenAI error (404): model_not_found"); };

test("preview stays within the shown cap when a remembered live model has disappeared", async () => {
  const env = { SETTINGS_STORE: createMemoryStore(), OPENAI_API_KEY: "k" };
  await saveSettings(env, { aiProvider: "openai", aiModels: "gone-model", aiAutoSelectModel: true });
  await saveRememberedModel(env, undefined, {
    provider: "openai", origin: "https://api.openai.com", configuredModels: "gone-model",
    listedReplacements: [], chosenModel: "stale-live", reason: "unknown_model", chosenAt: "2027-01-01T00:00:00Z", notifiedAt: null
  });
  const tried = [];
  const res = await previewEmailBoxes(null, env, {
    promptProfile: buildBoxPromptProfile({ notifyMe: "deliveries" }),
    preferPromptProfile: true,
    triageOptions: { invokeModel: async (_env, model) => { tried.push(model); return notFound(); } }
  });
  assert.ok(tried.includes("stale-live"));
  assert.ok(tried.length <= res.aiCallCap, `${tried.length} calls exceeds ${res.aiCallCap}`);
});

test("preview stays within the shown cap with retired, missing and replacement models", async () => {
  const env = { SETTINGS_STORE: createMemoryStore(), AI: {} };
  await saveSettings(env, { aiProvider: "cloudflare", aiModels: "@cf/meta/llama-3.1-8b-instruct, gone-model" });
  const tried = [];
  const res = await previewEmailBoxes(null, env, {
    promptProfile: buildBoxPromptProfile({ notifyMe: "deliveries" }),
    preferPromptProfile: true,
    triageOptions: { invokeModel: async (_env, model) => { tried.push(model); throw Object.assign(new Error("5007: No such model"), { status: 404 }); } }
  });
  assert.deepEqual([...new Set(tried)], ["gone-model", "@cf/google/gemma-4-26b-a4b-it"]);
  assert.equal(tried.length, res.aiCallCap);
});

test("an unmatched email answered by a replacement model reports both facts", async () => {
  const env = { SETTINGS_STORE: createMemoryStore(), AI: {} };
  await saveSettings(env, {
    aiProvider: "cloudflare", aiModels: "@cf/meta/llama-3.1-8b-instruct",
    promptProfile: buildBoxPromptProfile({ notifyMe: "deliveries" }), preferPromptProfile: true
  });
  const result = await runTriage("a@example.com", "Hello", "Hi", env, {
    dryRun: true,
    invokeModel: async () => ({ is_urgent: false, account_type: "OTHER", reason: "None", summary: "Hi", category_id: "dont_notify", matched_boxes: [] })
  });
  assert.equal(result._meta.unmatched, true);
  assert.equal(result._meta.modelSwap.kind, "listed_replacement");
});

test("POST /test/preview enforces auth, tenant/role boundaries, and org-locked policies", async () => {
  const store = createMemoryStore();
  const orgEnv = {
    SETTINGS_STORE: store,
    ADMIN_TOKEN: "admin-tok",
    AUTH_PROVIDER: {
      id: "rbac",
      authenticate: async (req) => {
        const tok = req.headers.get("X-Admin-Token");
        if (tok === "member-tok") {
          return { authenticated: true, status: 200, tenant: { orgId: "acme", userId: "u1", accountId: "default" }, principal: { id: "u1", roles: ["member"] }, isCapabilityToken: false };
        }
        if (tok === "admin-tok") {
          return { authenticated: true, status: 200, tenant: { orgId: "acme", userId: "a1", accountId: "default" }, principal: { id: "a1", roles: ["org_admin"] }, isCapabilityToken: false };
        }
        return { authenticated: false, status: 401, error: "Unauthorized" };
      }
    },
    AI_MODELS: "m1"
  };
  await saveOrgPolicy(orgEnv, "acme", {
    orgLockedPolicies: {
      rules: { neverUrgentSenders: ["blocked@acme.test"] }
    }
  });
  await upsertEmailSource(orgEnv, { id: "src-acme", providerId: "custom_imap", connectorType: "imap", authMode: "app_password", email: "a@acme.test", label: "Acme" }, { orgId: "acme", userId: "a1", accountId: "default" });

  const unauth = await handleTestRoute(new Request("https://ex.test/test/preview", { method: "POST", body: "{}" }), orgEnv);
  assert.equal(unauth.status, 401);

  const memberOnMailbox = await handleTestRoute(
    new Request("https://ex.test/test/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "member-tok" },
      body: JSON.stringify({ sourceId: "src-acme" })
    }),
    orgEnv
  );
  assert.equal(memberOnMailbox.status, 403);

  assert.ok(settingsHtml.includes('id="previewBoxesBtn"'));
  assert.ok(settingsHtml.includes('id="previewAiCallEstimate"'));
  assert.ok(settingsHtml.includes('id="previewBoxesResults"'));
  assert.ok(settingsProfileScript.includes("/test/preview"));

  const multiModelEnv = { SETTINGS_STORE: createMemoryStore({ settings: { promptProfile: buildBoxPromptProfile({ notifyMe: "saved", dontNotify: "" }), preferPromptProfile: true } }), AI_MODELS: "m1,m2,m3" };
  let seenNullPrompt = "";
  const nullPreview = await previewEmailBoxes(null, multiModelEnv, {
    promptProfile: null,
    preferPromptProfile: false,
    urgencyPrompt: "UNSAVED RAW PROMPT {{subject}}",
    limit: 2,
    triageOptions: {
      invokeModel: async (_env, _model, prompt) => {
        seenNullPrompt = prompt;
        return { is_urgent: false, account_type: "OTHER", reason: "Raw", summary: "Raw" };
      }
    }
  });
  assert.equal(nullPreview.emailCount, 2);
  assert.equal(nullPreview.modelCount, 3);
  assert.equal(nullPreview.aiCallCap, 6);
  assert.ok(seenNullPrompt.startsWith("UNSAVED RAW PROMPT "));

  const overrideSource = await previewEmailBoxes(
    { id: "src-ovr", label: "Override", connectorType: "imap", promptProfileOverride: buildBoxPromptProfile({ notifyMe: "Mailbox only", dontNotify: "" }) },
    multiModelEnv,
    {
      connector: { fetchRecent: async () => [{ from: "a@ex.test", subject: "Hi", bodyText: "Body" }], disconnect: async () => {} },
      promptProfile: buildBoxPromptProfile({ notifyMe: "Global", dontNotify: "" }),
      preferPromptProfile: true,
      triageOptions: { invokeModel: async () => ({ is_urgent: true, account_type: "WORK", reason: "Hit", summary: "Hit", category_id: "notify_me", matched_boxes: ["notify_me"] }) }
    }
  );
  assert.equal(overrideSource.overriddenBySourceProfile, true);

  const csrfBlocked = await handleTestRoute(
    new Request("https://ex.test/test/preview", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cookie": "et_admin_token=admin-tok",
        "Origin": "https://evil.example"
      },
      body: JSON.stringify({})
    }),
    { SETTINGS_STORE: createMemoryStore(), ADMIN_TOKEN: "admin-tok" }
  );
  assert.equal(csrfBlocked.status, 403);
});

test("updatePreviewCallEstimate uses saved model settings instead of unsaved inputs and discloses retries", () => {
  const makeEl = (value = "") => ({
    value,
    textContent: "",
    addEventListener: () => {},
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false }
  });
  const els = {
    previewAiCallEstimate: makeEl(),
    previewSourceSelect: makeEl(""),
    aiModels: makeEl("unsaved-single-model"),
    aiProvider: makeEl("openai")
  };
  const metaState = { savedAiProvider: "cloudflare", savedAiModels: "m1,m2,m3", envAiModels: "" };
  const providerCatalog = [{ id: "cloudflare", defaultModels: ["c1", "c2"] }, { id: "openai", defaultModels: ["o1"] }];
  const ui = new Function(
    "el", "metaState", "providerCatalog", "isPopulating", "markDirty",
    `${settingsProfileScript}\nreturn { updatePreviewCallEstimate, estimateConfiguredModelCount };`
  )((id) => els[id] || null, metaState, providerCatalog, false, () => {});

  assert.equal(ui.estimateConfiguredModelCount(), 3);
  ui.updatePreviewCallEstimate();
  assert.match(els.previewAiCallEstimate.textContent, /Up to 9 model attempts/);
  assert.match(els.previewAiCallEstimate.textContent, /3 fallback models/);
  assert.match(els.previewAiCallEstimate.textContent, /retries or Stage 1 calls/);

  els.previewSourceSelect.value = "src-1";
  metaState.savedAiModels = "";
  metaState.savedAiProvider = "cloudflare";
  assert.equal(ui.estimateConfiguredModelCount(), 2);
  ui.updatePreviewCallEstimate();
  assert.match(els.previewAiCallEstimate.textContent, /Up to 6 model attempts across 3 latest emails/);
});

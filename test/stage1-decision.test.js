import { test } from "node:test";
import assert from "node:assert/strict";
import { runTriage, triageEnvelope } from "../src/core/triage.js";
import { buildBoxPromptProfile } from "../src/core/prompt-profile.js";
import { createMemoryStore } from "../src/core/store.js";
import { getSettings, saveSettings } from "../src/core/settings.js";
import { getAiOutageState } from "../src/core/ai-outage.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { previewEmailBoxes } from "../src/core/email-sync.js";
import { handleSettingsRoute } from "../src/routes/settings.js";
import { settingsHtml } from "../src/ui/settingsHtml.js";
import { settingsTestPipelineScript } from "../src/ui/testPipelineScript.js";
import { settingsProfileScript } from "../src/ui/profileScript.js";
import { settingsClientScript } from "../src/ui/clientScript.js";
import { createSettingsFormState } from "../src/core/settings-form-state.js";

const BOX_PROFILE = buildBoxPromptProfile({
  notifyMe: "Client emergencies, failed payments, or deliveries arriving today.",
  dontNotify: "Newsletters, promotions, and weekly digests."
});

const PRIORITY_PROFILE = buildBoxPromptProfile({
  priorityMode: true,
  critical: "Production outages or security lockouts.",
  important: "Upset clients or failed payments.",
  normal: "Deliveries arriving today.",
  dontNotify: "Newsletters and promotions.",
  criticalQuietHoursOverride: true
});

const CAUTIOUS = {
  enabled: true,
  decisionProvider: "cloudflare",
  decisionModel: "@cf/cloudflare/clef-flash",
  lowThreshold: 0.05,
  highThreshold: 0.9
};

function boxReply(model, urgent, choice, probabilities, confidence) {
  return {
    model,
    answers: {
      urgent: { type: "noul", noul: urgent },
      category: { type: "choice", choice, probabilities, confidence }
    },
    usage: { input_tokens: 200, output_tokens: 0 }
  };
}

function makeEnv(settings, aiRun) {
  return {
    SETTINGS_STORE: createMemoryStore({ settings }),
    ADMIN_TOKEN: "admin-tok",
    AI: { run: aiRun }
  };
}

test("Stage 1 stays off by default and never invokes clef", async () => {
  const seen = [];
  const env = makeEnv({ promptProfile: BOX_PROFILE, preferPromptProfile: true }, async (model) => {
    seen.push(model);
    return { response: '{"is_urgent":false,"account_type":"OTHER","reason":"LLM","summary":"LLM summary","category_id":"dont_notify","matched_boxes":[]}' };
  });
  const fresh = await getSettings(env);
  assert.equal(fresh.cascade.enabled, false);
  const res = await runTriage("a@example.com", "Hello", "Just checking in", env, { dryRun: true });
  assert.equal(res._meta.source, "ai");
  assert.deepEqual(seen, ["@cf/meta/llama-3.3-70b-instruct-fp8-fast"]);
});

test("confident neither stays silent, skips LLM, and sends structured envelope without prompt", async () => {
  const calls = [];
  const env = makeEnv(
    { promptProfile: BOX_PROFILE, preferPromptProfile: true, cascade: CAUTIOUS },
    async (model, payload) => {
      calls.push({ model, payload });
      if (model === "@cf/cloudflare/clef-flash") {
        return boxReply("clef-flash", 0.02, "neither", { notify_me: 0.01, dont_notify: 0.02, neither: 0.97 }, 0.97);
      }
      throw new Error("LLM should not be called");
    }
  );
  const res = await runTriage("friend@example.com", "Lunch?", "Want to grab tacos Friday?", env, { dryRun: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "@cf/cloudflare/clef-flash");
  assert.equal(calls[0].payload.state.sender, "friend@example.com");
  assert.equal(calls[0].payload.state.subject, "Lunch?");
  assert.equal(calls[0].payload.state.body, "Want to grab tacos Friday?");
  assert.ok(calls[0].payload.questions.category.criteria.neither);
  assert.equal(JSON.stringify(calls[0].payload).includes("OUTPUT SPECIFICATION"), false);
  assert.equal(res._meta.source, "decision");
  assert.equal(res._meta.cascade.escalated, false);
  assert.equal(res.is_urgent, false);
  assert.equal(res.priority, 0);
  assert.equal(res.category_id, "dont_notify");
  assert.equal(res._meta.unmatched, true);
  assert.equal(res.summary, "");
  assert.equal(res._meta.summarized, false);
});

test("uncertain or contradictory neither and exclusion answers escalate to LLM", async () => {
  const cases = [
    ["uncertain neither below silent cutoff", boxReply("clef-flash", 0.02, "neither", { notify_me: 0.1, dont_notify: 0.1, neither: 0.8 }, 0.8)],
    ["contradictory neither with high urgent", boxReply("clef-flash", 0.4, "neither", { notify_me: 0.01, dont_notify: 0.01, neither: 0.98 }, 0.98)],
    ["dont_notify passes alert cutoff 0.90 but fails silent cutoff 0.95", boxReply("clef-flash", 0.01, "dont_notify", { notify_me: 0.04, dont_notify: 0.92, neither: 0.04 }, 0.92)],
    ["dont_notify low confidence", boxReply("clef-flash", 0.01, "dont_notify", { notify_me: 0.3, dont_notify: 0.4, neither: 0.3 }, 0.04)]
  ];
  for (const [label, reply] of cases) {
    let llmCalls = 0;
    const env = makeEnv(
      { promptProfile: BOX_PROFILE, preferPromptProfile: true, cascade: CAUTIOUS },
      async (model) => {
        if (model === "@cf/cloudflare/clef-flash") return reply;
        llmCalls++;
        return { response: '{"is_urgent":true,"account_type":"WORK","reason":"LLM caught it","summary":"Important","category_id":"notify_me","matched_boxes":["notify_me"]}' };
      }
    );
    const res = await runTriage("sender@example.com", "Check", "Body", env, { dryRun: true });
    assert.equal(res._meta.source, "ai", label);
    assert.equal(res._meta.cascade.escalated, true, label);
    assert.equal(llmCalls, 1, label);
    assert.equal(res.is_urgent, true, label);
  }
});

test("stricter silent cutoff allows confident alert at 0.91 and escalates contradictory or low-confidence alerts", async () => {
  let llmCalls = 0;
  const dispatched = [];
  const env = makeEnv(
    { promptProfile: BOX_PROFILE, preferPromptProfile: true, cascade: CAUTIOUS },
    async (model) => {
      if (model === "@cf/cloudflare/clef-flash") {
        return boxReply("clef-flash", 0.92, "notify_me", { notify_me: 0.91, dont_notify: 0.05, neither: 0.04 }, 0.91);
      }
      llmCalls++;
      return { response: '{"is_urgent":false,"account_type":"OTHER","reason":"LLM","summary":"s"}' };
    }
  );
  const res = await runTriage("billing@acme.example", "Payment failed", "Invoice #99 could not be charged.", env, {
    to: "you@example.com",
    dispatchNotifications: async (_env, payload) => {
      dispatched.push(payload);
      return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
    }
  });
  assert.equal(llmCalls, 0);
  assert.equal(res._meta.source, "decision");
  assert.equal(res.is_urgent, true);
  assert.equal(res.category_id, "notify_me");
  assert.equal(res.summary, "");
  assert.equal(res._meta.summarized, false);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].summarized, false);
  assert.match(dispatched[0].message, /Invoice #99 could not be charged\./);
  assert.match(dispatched[0].message, /From: billing@acme\.example/);

  let contradictionCalls = 0;
  const contradictionEnv = makeEnv(
    { promptProfile: BOX_PROFILE, preferPromptProfile: true, cascade: CAUTIOUS },
    async (model) => {
      if (model === "@cf/cloudflare/clef-flash") {
        return boxReply("clef-flash", 0.15, "notify_me", { notify_me: 0.95, dont_notify: 0.02, neither: 0.03 }, 0.95);
      }
      contradictionCalls++;
      return { response: '{"is_urgent":false,"account_type":"OTHER","reason":"LLM checked contradiction","summary":"Not urgent","category_id":"dont_notify","matched_boxes":[]}' };
    }
  );
  const cRes = await runTriage("x@example.com", "Test", "Body", contradictionEnv, { dryRun: true });
  assert.equal(contradictionCalls, 1);
  assert.equal(cRes._meta.source, "ai");

  let lowConfCalls = 0;
  const lowConfEnv = makeEnv(
    { promptProfile: BOX_PROFILE, preferPromptProfile: true, cascade: CAUTIOUS },
    async (model) => {
      if (model === "@cf/cloudflare/clef-flash") {
        return boxReply("clef-flash", 0.95, "notify_me", { notify_me: 0.4, dont_notify: 0.3, neither: 0.3 }, 0.04);
      }
      lowConfCalls++;
      return { response: '{"is_urgent":true,"account_type":"WORK","reason":"LLM","summary":"s","category_id":"notify_me","matched_boxes":["notify_me"]}' };
    }
  );
  const lcRes = await runTriage("x@example.com", "Test", "Body", lowConfEnv, { dryRun: true });
  assert.equal(lowConfCalls, 1);
  assert.equal(lcRes._meta.cascade.escalationReason, "box_low_confidence");
});

test("rules, quiet hours, priority boxes, and org exclusions behave the same for Stage 1 and LLM", async () => {
  let aiCalls = 0;
  const baseSettings = {
    promptProfile: PRIORITY_PROFILE,
    preferPromptProfile: true,
    cascade: CAUTIOUS,
    rules: {
      neverUrgentSenders: ["spam@blocked.example"],
      alwaysUrgentSenders: ["ceo@vip.example"],
      ignoreKeywords: ["annual report"],
      urgentKeywords: ["wire transfer"],
      quietHours: { enabled: true, start: "22:00", end: "07:00", timezoneOffsetMinutes: 0, allowPriorityRules: true }
    }
  };
  const quietTime = new Date("2027-01-02T23:30:00Z");
  const env = makeEnv(baseSettings, async () => {
    aiCalls++;
    return boxReply("clef-flash", 0.96, "critical", { critical: 0.95, important: 0.02, normal: 0.01, dont_notify: 0.01, neither: 0.01 }, 0.95);
  });

  const denied = await runTriage("spam@blocked.example", "URGENT wire transfer", "Body", env, { dryRun: true, now: quietTime });
  assert.equal(denied._meta.source, "rule");
  assert.equal(denied.is_urgent, false);
  assert.equal(aiCalls, 0);

  const allowed = await runTriage("ceo@vip.example", "Call me", "Now", env, { dryRun: true, now: quietTime });
  assert.equal(allowed._meta.source, "rule");
  assert.equal(allowed.is_urgent, true);
  assert.equal(allowed._meta.suppressedByQuietHours, false);
  assert.equal(aiCalls, 0);

  const kwIgnored = await runTriage("team@example.com", "annual report", "Read later", env, { dryRun: true, now: quietTime });
  assert.equal(kwIgnored._meta.source, "rule");
  assert.equal(kwIgnored.is_urgent, false);
  assert.equal(aiCalls, 0);

  const kwUrgent = await runTriage("team@example.com", "wire transfer", "Confirm", env, { dryRun: true, now: quietTime });
  assert.equal(kwUrgent._meta.source, "rule");
  assert.equal(kwUrgent.is_urgent, true);
  assert.equal(aiCalls, 0);

  const sentPayloads = [];
  const criticalRes = await runTriage("ops@example.com", "API outage", "500s everywhere", env, {
    now: quietTime,
    dispatchNotifications: async (_env, payload) => {
      sentPayloads.push(payload);
      return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] };
    }
  });
  assert.equal(criticalRes._meta.source, "decision");
  assert.equal(criticalRes.priority, 3);
  assert.equal(criticalRes._meta.quietHoursOverride, true);
  assert.equal(criticalRes._meta.suppressedByQuietHours, false);
  assert.equal(sentPayloads[0].priorityScale, "core");

  const importantEnv = makeEnv(baseSettings, async () => (
    boxReply("clef-flash", 0.96, "important", { critical: 0.01, important: 0.94, normal: 0.02, dont_notify: 0.02, neither: 0.01 }, 0.94)
  ));
  const importantRes = await runTriage("client@example.com", "Invoice", "Double billed", importantEnv, { dryRun: true, now: quietTime });
  assert.equal(importantRes._meta.source, "decision");
  assert.equal(importantRes.priority, 2);
  assert.equal(importantRes._meta.quietHoursOverride, false);
  assert.equal(importantRes._meta.suppressedByQuietHours, true);

  const tenant = { orgId: "acme", userId: "u1", accountId: "default" };
  const orgEnv = makeEnv(
    {},
    async (model, payload) => {
      if (model === "@cf/cloudflare/clef-flash") {
        const isLockedCase = String(payload.state.body).includes("salary");
        if (isLockedCase) {
          return boxReply("clef-flash", 0.01, "org_no_hr", { notify_me: 0.01, dont_notify: 0.01, org_no_hr: 0.97, neither: 0.01 }, 0.97);
        }
        return boxReply("clef-flash", 0.96, "notify_me", { notify_me: 0.95, dont_notify: 0.02, org_no_hr: 0.02, neither: 0.01 }, 0.95);
      }
      return { response: '{"is_urgent":false,"account_type":"WORK","reason":"Org exclusion checked","summary":"HR","category_id":"org_no_hr","matched_boxes":["notify_me","org_no_hr"]}' };
    }
  );
  await saveSettings(orgEnv, { promptProfile: BOX_PROFILE, preferPromptProfile: true, cascade: { ...CAUTIOUS, enabled: false } }, tenant);
  await saveOrgPolicy(orgEnv, "acme", {
    orgLockedPolicies: {
      cascade: CAUTIOUS,
      promptProfile: {
        id: "org",
        categories: [{ id: "org_no_hr", label: "No HR", priority: 0, notify: "never", enabled: true, promptGuidance: "No salary or HR mail." }]
      }
    }
  });
  const orgSilent = await runTriage("hr@acme.example", "Update", "Your salary review", orgEnv, { tenant, dryRun: true });
  assert.equal(orgSilent._meta.source, "decision");
  assert.equal(orgSilent.is_urgent, false);
  assert.equal(orgSilent.category_id, "org_no_hr");

  const orgCheck = await runTriage("hr@acme.example", "Client issue", "Client upset about billing", orgEnv, { tenant, dryRun: true });
  assert.equal(orgCheck._meta.source, "ai");
  assert.equal(orgCheck._meta.cascade.escalationReason, "org_locked_exclusion_check");
  assert.equal(orgCheck.is_urgent, false);
  assert.equal(orgCheck.category_id, "org_no_hr");
});

test("decision model errors, malformed responses, timeouts, and missing AI binding fall through to LLM without outage alert", async () => {
  const failures = [
    ["thrown error", async () => { throw new Error("Workers AI 500"); }],
    ["malformed output", async () => ({ model: "clef-flash", answers: { urgent: { type: "noul", noul: 0.9 } } })],
    ["timeout error", async () => { const e = new Error("Model timed out"); e.name = "TimeoutError"; throw e; }]
  ];
  for (const [label, fn] of failures) {
    let alerts = 0;
    const env = makeEnv(
      { promptProfile: BOX_PROFILE, preferPromptProfile: true, cascade: CAUTIOUS },
      async (model) => {
        if (model === "@cf/cloudflare/clef-flash") return fn();
        return { response: '{"is_urgent":true,"account_type":"WORK","reason":"LLM fallback","summary":"Ok","category_id":"notify_me","matched_boxes":["notify_me"]}' };
      }
    );
    const res = await runTriage("a@example.com", "Help", "Please check", env, {
      dispatchNotifications: async () => { alerts++; return { total: 1, sent: 1, failed: 0, skipped: 0, results: [] }; }
    });
    assert.equal(res._meta.source, "ai", label);
    assert.equal(res._meta.cascade.escalated, true, label);
    assert.match(res._meta.cascade.escalationReason, /^decision_error:/, label);
    assert.equal(await getAiOutageState(env), null, label);
    assert.equal(alerts, 1, label);
  }

  let llmCalls = 0;
  const nodeEnv = {
    SETTINGS_STORE: createMemoryStore({ settings: { promptProfile: BOX_PROFILE, preferPromptProfile: true, cascade: CAUTIOUS } })
  };
  const fallbackRes = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "a@example.com", subject: "Hi", bodyText: "Body" },
    nodeEnv,
    { invokeModel: async () => { llmCalls++; return { is_urgent: false, account_type: "OTHER", reason: "LLM", summary: "s" }; } }
  );
  assert.equal(llmCalls, 1);
  assert.equal(fallbackRes._meta.source, "ai");
  assert.equal(await getAiOutageState(nodeEnv), null);
});

test("no-profile System One cascade uses low and high thresholds symmetrically", async () => {
  const mk = (noul) => makeEnv({ cascade: CAUTIOUS }, async (model) => {
    if (model === "@cf/cloudflare/clef-flash") {
      return { model: "clef-flash", answers: { urgent: { type: "noul", noul } }, usage: { input_tokens: 50, output_tokens: 0 } };
    }
    return { response: '{"is_urgent":true,"account_type":"WORK","reason":"LLM","summary":"s"}' };
  });
  const low = await runTriage("a@ex.com", "S", "B", mk(0.02), { dryRun: true });
  assert.equal(low._meta.source, "decision");
  assert.equal(low.is_urgent, false);

  const mid = await runTriage("a@ex.com", "S", "B", mk(0.5), { dryRun: true });
  assert.equal(mid._meta.source, "ai");
  assert.equal(mid._meta.cascade.escalated, true);

  const high = await runTriage("a@ex.com", "S", "B", mk(0.95), { dryRun: true });
  assert.equal(high._meta.source, "decision");
  assert.equal(high.is_urgent, true);
});

test("previewEmailBoxes counts Stage 1 call in aiCallCap when enabled and reports decider", async () => {
  const env = {
    SETTINGS_STORE: createMemoryStore({
      settings: {
        promptProfile: BOX_PROFILE,
        preferPromptProfile: true,
        aiModels: "m1,m2",
        cascade: CAUTIOUS
      }
    }),
    AI: {
      run: async () => boxReply("clef-flash", 0.02, "neither", { notify_me: 0.01, dont_notify: 0.02, neither: 0.97 }, 0.97)
    }
  };
  const preview = await previewEmailBoxes(null, env, { limit: 3 });
  assert.equal(preview.emailCount, 3);
  assert.equal(preview.modelCount, 2);
  assert.equal(preview.decisionCallCap, 3);
  assert.equal(preview.aiCallCap, 9);
  assert.equal(preview.emails[0].source, "decision");
  assert.equal(preview.emails[0].model, "@cf/cloudflare/clef-flash");
  assert.equal(preview.emails[0].escalated, false);
});

test("settings UI exposes Stage 1 switch, preserves custom thresholds, and reports decider", async () => {
  assert.ok(settingsHtml.includes("Skip the LLM for clear emails"));
  assert.ok(settingsHtml.includes('id="cascadeEnabled"'));
  assert.ok(settingsHtml.includes('id="cascadePreset"'));
  assert.ok(settingsHtml.includes("no AI summary"));
  assert.ok(settingsHtml.includes('id="cascadeDestinationNote"'));
  assert.ok(settingsTestPipelineScript.includes("Decision model"));
  assert.ok(settingsClientScript.includes("cascadeDirty"));
  assert.ok(settingsProfileScript.includes("Stage 1"));

  const env = {
    SETTINGS_STORE: createMemoryStore({
      settings: {
        cascade: {
          enabled: true,
          decisionProvider: "cloudflare",
          decisionModel: "@cf/cloudflare/clef-flash",
          lowThreshold: 0.03,
          highThreshold: 0.97
        }
      }
    }),
    ADMIN_TOKEN: "admin-tok"
  };
  const getRes = await handleSettingsRoute(new Request("https://ex.test/settings", {
    headers: { Accept: "application/json", "X-Admin-Token": "admin-tok" }
  }), env);
  const body = await getRes.json();
  assert.equal(body.cascade.lowThreshold, 0.03);
  assert.equal(body.cascade.highThreshold, 0.97);
  assert.equal(body._meta.cascadeLocked, false);

  await saveSettings(env, { urgencyPrompt: "unrelated edit" });
  const after = await getSettings(env);
  assert.equal(after.cascade.lowThreshold, 0.03);
  assert.equal(after.cascade.highThreshold, 0.97);

  const tenant = { orgId: "locked", userId: "u1", accountId: "default" };
  await saveOrgPolicy(env, "locked", { orgLockedPolicies: { cascade: { enabled: false } } });
  assert.equal((await getSettings(env, tenant)).cascade.enabled, false);
});

test("settings UI cascade helper keeps custom API thresholds untouched on open and save", () => {
  const makeEl = (tag = "div") => {
    const attrs = {};
    const children = [];
    const classes = new Set();
    return {
      tag,
      value: "",
      checked: false,
      disabled: false,
      textContent: "",
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => {
          if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
          else if (force) classes.add(c);
          else classes.delete(c);
        },
        contains: (c) => classes.has(c)
      },
      querySelector: (sel) => (sel === 'option[value="custom"]' ? children.find((c) => c.value === "custom") || null : null),
      appendChild: (child) => { children.push(child); return child; },
      setAttribute: (k, v) => { attrs[k] = v; },
      remove: () => {
        const idx = children.indexOf(attrs);
        if (idx >= 0) children.splice(idx, 1);
      },
      _children: children
    };
  };
  const els = {
    cascadeEnabled: makeEl("input"),
    cascadePreset: makeEl("select"),
    cascadeDestinationNote: makeEl("div"),
    cascadeCustomNote: makeEl("div"),
    cascadeLockedNote: makeEl("div")
  };
  const doc = { createElement: () => makeEl("option") };
  const start = settingsClientScript.indexOf("const DEFAULT_CASCADE_PRESETS =");
  const end = settingsClientScript.indexOf("const populateSettings =");
  const snippet = settingsClientScript.slice(start, end);
  const run = new Function(
    "el", "document", "window", "metaState", "cascadeStateRef",
    `let cascadeState = cascadeStateRef.state; let cascadeDirty = false; let cascadeLoadedUntouchedDefault = false;\n${snippet}\nreturn { loadCascadeFields, getState: () => ({ cascadeState, cascadeDirty }), matchCascadePreset };`
  );
  const custom = { enabled: true, decisionProvider: "cloudflare", decisionModel: "@cf/cloudflare/clef-flash", lowThreshold: 0.03, highThreshold: 0.97, escalateCategories: [] };
  const mockWin = { PushinSettingsFormState: createSettingsFormState() };
  const api = run((id) => els[id] || null, doc, mockWin, { cascadeLocked: false }, { state: null });
  api.loadCascadeFields(custom);
  assert.equal(api.matchCascadePreset(custom), "custom");
  assert.equal(els.cascadePreset.value, "custom");
  assert.equal(api.getState().cascadeDirty, false);
  assert.equal(api.getState().cascadeState.lowThreshold, 0.03);
  assert.equal(api.getState().cascadeState.highThreshold, 0.97);
  assert.equal(els.cascadeCustomNote.classList.contains("hidden"), false);
  assert.match(els.cascadeDestinationNote.textContent, /Cloudflare Workers AI/);

  const lockedApi = run((id) => els[id] || null, doc, mockWin, { cascadeLocked: true }, { state: null });
  lockedApi.loadCascadeFields(custom);
  assert.equal(els.cascadeEnabled.disabled, true);
  assert.equal(els.cascadePreset.disabled, true);
  assert.equal(els.cascadeLockedNote.classList.contains("hidden"), false);

  const partialEls = {
    cascadeEnabled: makeEl("input"),
    cascadePreset: makeEl("select"),
    cascadeProvider: makeEl("select"),
    cascadeBaseUrl: makeEl("input"),
    cascadeModel: makeEl("input"),
    cascadeApiKey: makeEl("input"),
    cascadeDestinationNote: makeEl("div"),
    cascadeCustomNote: makeEl("div"),
    cascadeLockedNote: makeEl("div")
  };
  const partialApi = run((id) => partialEls[id] || null, doc, mockWin, { cascadeLocked: true, lockedCascadeFields: ["highThreshold"] }, { state: null });
  partialApi.loadCascadeFields(custom);
  assert.equal(partialEls.cascadePreset.disabled, true);
  assert.equal(partialEls.cascadeEnabled.disabled, false);

  const freshEls = {
    cascadeEnabled: makeEl("input"),
    cascadePreset: makeEl("select"),
    cascadeProvider: makeEl("select"),
    cascadeBaseUrl: makeEl("input"),
    cascadeModel: makeEl("input"),
    cascadeApiKey: makeEl("input"),
    cascadeServerFields: makeEl("div"),
    cascadeBaseUrlWarning: makeEl("div"),
    cascadeDestinationNote: makeEl("div"),
    cascadeCustomNote: makeEl("div"),
    cascadeLockedNote: makeEl("div")
  };
  const freshDefaults = { enabled: false, decisionProvider: "local-decision", decisionModel: "heuristic-v1", lowThreshold: 0.3, highThreshold: 0.75, escalateCategories: [] };
  const freshApi = run((id) => freshEls[id] || null, doc, mockWin, { cascadeLocked: false, runtime: "node" }, { state: null });
  freshApi.loadCascadeFields(freshDefaults);
  assert.equal(freshEls.cascadeProvider.value, "local-decision");
  assert.equal(freshEls.cascadePreset.value, "cautious");
  assert.equal(freshEls.cascadeCustomNote.textContent.includes("Custom thresholds set via the API"), false);
  assert.equal(freshApi.getState().cascadeDirty, false);

  const localOnEls = {
    cascadeEnabled: makeEl("input"),
    cascadePreset: makeEl("select"),
    cascadeProvider: makeEl("select"),
    cascadeBaseUrl: makeEl("input"),
    cascadeModel: makeEl("input"),
    cascadeApiKey: makeEl("input"),
    cascadeServerFields: makeEl("div"),
    cascadeBaseUrlWarning: makeEl("div"),
    cascadeDestinationNote: makeEl("div"),
    cascadeCustomNote: makeEl("div"),
    cascadeLockedNote: makeEl("div")
  };
  const localOnApi = run((id) => localOnEls[id] || null, doc, mockWin, { cascadeLocked: false, runtime: "node" }, { state: null });
  localOnApi.loadCascadeFields({ enabled: true, decisionProvider: "local-decision", decisionModel: "heuristic-v1", lowThreshold: 0.1, highThreshold: 0.95, escalateCategories: [] });
  assert.equal(localOnEls.cascadeProvider.value, "local-decision");
  assert.match(localOnEls.cascadeDestinationNote.textContent, /stays on this server/);
});

test("unknown decisionProvider falls through to LLM without throwing or raising outage alert", async () => {
  let llmCalls = 0;
  const env = makeEnv(
    {
      promptProfile: BOX_PROFILE,
      preferPromptProfile: true,
      cascade: { enabled: true, decisionProvider: "typo-provider", decisionModel: "m1", lowThreshold: 0.05, highThreshold: 0.9 }
    },
    async () => {
      llmCalls++;
      return { response: '{"is_urgent":true,"account_type":"WORK","reason":"LLM handled typo","summary":"Ok","category_id":"notify_me","matched_boxes":["notify_me"]}' };
    }
  );
  const res = await runTriage("a@ex.com", "Help", "Body", env, { dryRun: true });
  assert.equal(llmCalls, 1);
  assert.equal(res._meta.source, "ai");
  assert.equal(res._meta.cascade.escalated, true);
  assert.match(res._meta.cascade.escalationReason, /Unknown AI provider: typo-provider/);
  assert.equal(await getAiOutageState(env), null);
});

test("selecting self-hosted server before enabling Stage 1 still applies Cautious cutoffs", () => {
  const makeEl = () => {
    const children = [];
    const classes = new Set();
    const node = {
      value: "",
      checked: false,
      disabled: false,
      textContent: "",
      onchange: null,
      oninput: null,
      parent: null,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, f) => { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        contains: (c) => classes.has(c)
      },
      querySelector: (sel) => (sel === 'option[value="custom"]' ? children.find((c) => c.value === "custom") || null : null),
      appendChild: (child) => { child.parent = children; children.push(child); return child; },
      remove: () => {
        if (!node.parent) return;
        const idx = node.parent.indexOf(node);
        if (idx >= 0) node.parent.splice(idx, 1);
      }
    };
    return node;
  };
  const els = {
    cascadeEnabled: makeEl(),
    cascadePreset: makeEl(),
    cascadeProvider: makeEl(),
    cascadeBaseUrl: makeEl(),
    cascadeModel: makeEl(),
    cascadeApiKey: makeEl(),
    cascadeServerFields: makeEl(),
    cascadeBaseUrlWarning: makeEl(),
    cascadeDestinationNote: makeEl(),
    cascadeCustomNote: makeEl(),
    cascadeLockedNote: makeEl()
  };
  const helperStart = settingsClientScript.indexOf("const DEFAULT_CASCADE_PRESETS =");
  const helperEnd = settingsClientScript.indexOf("const populateSettings =");
  const handlerStart = settingsClientScript.indexOf("if (el('cascadeEnabled')) {");
  const handlerEnd = settingsClientScript.indexOf("el('useDefaultModels').onclick =");
  const snippet = `${settingsClientScript.slice(helperStart, helperEnd)}\n${settingsClientScript.slice(handlerStart, handlerEnd)}`;
  const api = new Function(
    "el", "document", "window", "metaState", "markDirty", "isLocalOrPrivateHost", "updatePreviewCallEstimate",
    `let cascadeState = null; let cascadeDirty = false; let cascadeLoadedUntouchedDefault = false;\n${snippet}\nreturn { loadCascadeFields, getState: () => cascadeState };`
  )((id) => els[id] || null, { createElement: () => makeEl() }, { PushinSettingsFormState: createSettingsFormState() }, { cascadeLocked: false, runtime: "node" }, () => {}, () => false, () => {});
  api.loadCascadeFields({ enabled: false, decisionProvider: "local-decision", decisionModel: "heuristic-v1", lowThreshold: 0.3, highThreshold: 0.75, escalateCategories: [] });
  els.cascadeProvider.value = "system-one";
  els.cascadeProvider.onchange();
  els.cascadeBaseUrl.value = "http://127.0.0.1:8011";
  els.cascadeBaseUrl.oninput();
  els.cascadeEnabled.checked = true;
  els.cascadeEnabled.onchange();
  assert.equal(api.getState().decisionProvider, "system-one");
  assert.equal(api.getState().enabled, true);
  assert.equal(api.getState().lowThreshold, 0.05);
  assert.equal(api.getState().highThreshold, 0.9);

  api.loadCascadeFields({ enabled: false, decisionProvider: "local-decision", decisionModel: "heuristic-v1", lowThreshold: 0.3, highThreshold: 0.75, escalateCategories: [] });
  els.cascadeEnabled.checked = true;
  els.cascadeEnabled.onchange();
  assert.equal(api.getState().decisionProvider, "cloudflare");
  els.cascadeProvider.value = "local-decision";
  els.cascadeProvider.onchange();
  els.cascadePreset.value = "balanced";
  els.cascadePreset.onchange();
  assert.equal(api.getState().decisionProvider, "local-decision");
  assert.equal(api.getState().lowThreshold, 0.08);
  assert.equal(api.getState().highThreshold, 0.85);

  api.loadCascadeFields({ enabled: true, decisionProvider: "local-decision", decisionModel: "heuristic-v1", lowThreshold: 0.3, highThreshold: 0.75, escalateCategories: [] });
  els.cascadeEnabled.checked = false;
  els.cascadeEnabled.onchange();
  els.cascadeEnabled.checked = true;
  els.cascadeEnabled.onchange();
  assert.equal(api.getState().decisionProvider, "local-decision");
  assert.equal(api.getState().lowThreshold, 0.3);
  assert.equal(api.getState().highThreshold, 0.75);

  api.loadCascadeFields({ enabled: false, decisionProvider: "local-decision", decisionModel: "heuristic-v1", lowThreshold: 0.3, highThreshold: 0.75, escalateCategories: [] });
  els.cascadePreset.value = "balanced";
  els.cascadePreset.onchange();
  assert.equal(api.getState().decisionProvider, "cloudflare");
  assert.equal(api.getState().lowThreshold, 0.08);
  assert.equal(api.getState().highThreshold, 0.85);
});

test("updatePreviewCallEstimate follows saved Stage 1 setting rather than unsaved checkbox", () => {
  const makeEl = (value = "") => ({
    value,
    checked: false,
    textContent: "",
    addEventListener: () => {},
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false }
  });
  const els = {
    previewAiCallEstimate: makeEl(),
    previewSourceSelect: makeEl(""),
    aiModels: makeEl(""),
    aiProvider: makeEl("cloudflare"),
    cascadeEnabled: makeEl()
  };
  const metaState = { savedAiProvider: "cloudflare", savedAiModels: "m1,m2", envAiModels: "", savedCascadeEnabled: true };
  const ui = new Function(
    "el", "metaState", "providerCatalog", "isPopulating", "markDirty",
    `${settingsProfileScript}\nreturn { updatePreviewCallEstimate };`
  )((id) => els[id] || null, metaState, [{ id: "cloudflare", defaultModels: ["m1", "m2"] }], false, () => {});
  els.cascadeEnabled.checked = false;
  ui.updatePreviewCallEstimate();
  assert.match(els.previewAiCallEstimate.textContent, /Up to 9 model attempts/);
  assert.match(els.previewAiCallEstimate.textContent, /Save first to preview your unsaved Stage 1 switch change/);

  metaState.savedCascadeEnabled = false;
  els.cascadeEnabled.checked = true;
  ui.updatePreviewCallEstimate();
  assert.match(els.previewAiCallEstimate.textContent, /Up to 6 model attempts/);
  assert.match(els.previewAiCallEstimate.textContent, /Save first to preview your unsaved Stage 1 switch change/);
});

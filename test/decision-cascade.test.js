import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalDecisionProvider, createModelCascade, createModelInvoker, normalizeDecisionOutput, listProviders } from "../src/providers/index.js";
import { triageEnvelope } from "../src/core/triage.js";
import { buildBoxPromptProfile, DEFAULT_PROMPT_PROFILE } from "../src/core/prompt-profile.js";
import { applyCategoryPolicy, resolveProfileBoxDisplayLabel } from "../src/core/prompt-profile-verdict.js";
import { createMemoryStore } from "../src/core/store.js";

test("PROVIDER_CATALOG marks kind llm/decision and exposes local-decision", () => {
  const providers = listProviders();
  assert.equal(providers.find((p) => p.id === "cloudflare").kind, "llm");
  assert.equal(providers.find((p) => p.id === "local-decision").kind, "decision");
});

test("normalizeDecisionOutput supports array, label/score, and scoresByCategory", () => {
  const arr = normalizeDecisionOutput([{ label: "newsletter_noise", score: 0.9 }], DEFAULT_PROMPT_PROFILE);
  assert.equal(arr.is_urgent, false);
  assert.equal(arr.priority, 0);

  const mapOut = normalizeDecisionOutput({ scoresByCategory: { critical_security: 0.92, work_blocker: 0.1 } }, DEFAULT_PROMPT_PROFILE, { threshold: 0.7 });
  assert.equal(mapOut.is_urgent, true);
  assert.equal(mapOut.category_id, "critical_security");
  assert.equal(mapOut.priority, 3);

  assert.equal(normalizeDecisionOutput({ label: "NOT_URGENT", score: 0.95 }, DEFAULT_PROMPT_PROFILE).is_urgent, false);
  assert.equal(normalizeDecisionOutput({ label: "LABEL_0", score: 0.9 }, DEFAULT_PROMPT_PROFILE).is_urgent, false);
  assert.equal(normalizeDecisionOutput({ label: "AMBIGUOUS", score: 0.5 }, DEFAULT_PROMPT_PROFILE).is_urgent, false);
  assert.throws(() => createModelInvoker({ aiProvider: "local-decision" }, {}), /cascade\.decisionProvider/);
});

test("createModelCascade resolves clear cases locally and escalates uncertain or errored cases", async () => {
  let llmCalls = 0;
  const decision = createLocalDecisionProvider({
    profile: DEFAULT_PROMPT_PROFILE,
    classify: async (prompt) => {
      if (prompt.includes("BROKEN")) throw new Error("onnx crash");
      if (prompt.includes("SALE")) return { label: "newsletter_noise", score: 0.1 };
      if (prompt.includes("OUTAGE")) return { label: "critical_security", score: 0.95 };
      return { label: "work_blocker", score: 0.55 };
    }
  });
  const cascade = createModelCascade({
    decisionInvoker: decision.invoke,
    llmInvoker: async () => {
      llmCalls++;
      return { is_urgent: true, account_type: "WORK", reason: "LLM review", summary: "Escalated", priority: 2, category_id: "work_blocker" };
    },
    lowThreshold: 0.3,
    highThreshold: 0.75,
    escalateCategories: [],
    profile: DEFAULT_PROMPT_PROFILE
  });

  const noise = await cascade({}, "m", "SALE 50% off");
  assert.equal(noise.is_urgent, false);
  assert.equal(noise._cascade.stage, "decision");
  assert.equal(llmCalls, 0);

  const urgent = await cascade({}, "m", "OUTAGE prod down");
  assert.equal(urgent.is_urgent, true);
  assert.equal(urgent._cascade.stage, "decision");
  assert.equal(llmCalls, 0);

  const ambig = await cascade({}, "m", "can we chat tomorrow?");
  assert.equal(ambig._cascade.stage, "llm");
  assert.equal(ambig._cascade.escalationReason, "uncertain_confidence");
  assert.equal(llmCalls, 1);

  const errCase = await cascade({}, "m", "BROKEN input");
  assert.equal(errCase._cascade.stage, "llm");
  assert.ok(errCase._cascade.escalationReason.startsWith("decision_error:"));
  assert.equal(llmCalls, 2);
});

test("triageEnvelope runs two-stage cascade with zero LLM tokens on clear noise and escalates uncertain items", async () => {
  let llmCalls = 0;
  const env = { SETTINGS_STORE: createMemoryStore({ settings: { cascade: { enabled: true, lowThreshold: 0.3, highThreshold: 0.75 } } }) };
  const noiseRes = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "deals@shop.com", subject: "Weekly newsletter sale", bodyText: "Unsubscribe promo discount receipt" },
    env,
    { invokeModel: async () => { llmCalls++; return { is_urgent: false, account_type: "AUTOMATED", reason: "r", summary: "s" }; } }
  );
  assert.equal(noiseRes._meta.source, "decision");
  assert.equal(noiseRes._meta.cascade.escalated, false);
  assert.equal(noiseRes.is_urgent, false);
  assert.equal(llmCalls, 0);

  const ambigRes = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "alex@example.com", subject: "Checking in", bodyText: "Thoughts on next week?" },
    env,
    { invokeModel: async () => { llmCalls++; return { is_urgent: true, account_type: "PERSONAL", reason: "Direct", summary: "Reply" }; } }
  );
  assert.equal(ambigRes._meta.source, "ai");
  assert.equal(ambigRes._meta.cascade.escalated, true);
  assert.equal(llmCalls, 1);

  const rawDecisionRes = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "sec@ex.com", subject: "Alert", bodyText: "Account breach" },
    env,
    {
      decisionInvoker: async () => ({ label: "critical_security", score: 0.95 }),
      invokeModel: async () => { llmCalls++; return { is_urgent: false, account_type: "OTHER", reason: "r", summary: "s" }; }
    }
  );
  assert.equal(rawDecisionRes._meta.source, "decision");
  assert.equal(rawDecisionRes.is_urgent, true);
  assert.equal(rawDecisionRes.category_id, "critical_security");
  assert.equal(rawDecisionRes.priority, 3);
  assert.equal(llmCalls, 1);
});

test("heuristic classifier matches whole words, ignores bare down, and does not mislabel urgent emails as critical_security", async () => {
  const env = { SETTINGS_STORE: createMemoryStore({ settings: { cascade: { enabled: true, lowThreshold: 0.3, highThreshold: 0.75 } } }) };
  const escalateCases = [
    { name: "download substring", subject: "Download your photos", bodyText: "Your album is ready to download" },
    { name: "scroll down phrase", subject: "Your invoice", bodyText: "Scroll down to view it" },
    { name: "wholesale substring", subject: "Wholesale contract", bodyText: "Please sign today or we lose it" }
  ];
  for (const item of escalateCases) {
    let llmCalls = 0;
    const res = await triageEnvelope(
      { source: { kind: "email", provider: "email" }, from: "sender@example.com", subject: item.subject, bodyText: item.bodyText },
      env,
      { invokeModel: async () => { llmCalls++; return { is_urgent: false, account_type: "OTHER", reason: "LLM decided", summary: "Summary" }; } }
    );
    assert.equal(res._meta.source, "ai", item.name);
    assert.equal(res._meta.cascade.escalated, true, item.name);
    assert.equal(llmCalls, 1, item.name);
  }

  let labelCheckLlmCalls = 0;
  const urgentWithDown = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "boss@example.com", subject: "Urgent: please approve", bodyText: "Scroll down to view the request" },
    env,
    { invokeModel: async () => { labelCheckLlmCalls++; return { is_urgent: true, account_type: "WORK", reason: "LLM", summary: "s" }; } }
  );
  assert.equal(urgentWithDown._meta.source, "decision");
  assert.equal(urgentWithDown.category_id, "work_blocker");
  assert.equal(urgentWithDown.priority, 2);
  assert.equal(labelCheckLlmCalls, 0);

  for (const item of [
    { name: "site is down with unsubscribe", subject: "Site is down", bodyText: "Unsubscribe" },
    { name: "scroll down with unsubscribe", subject: "Your invoice", bodyText: "Scroll down to view it. Unsubscribe" }
  ]) {
    let llmCalls = 0;
    const res = await triageEnvelope(
      { source: { kind: "email", provider: "email" }, from: "sender@example.com", subject: item.subject, bodyText: item.bodyText },
      env,
      { invokeModel: async () => { llmCalls++; return { is_urgent: true, account_type: "WORK", reason: "LLM decided", summary: "Summary" }; } }
    );
    assert.equal(res._meta.source, "ai", item.name);
    assert.equal(res._meta.cascade.escalated, true, item.name);
    assert.equal(llmCalls, 1, item.name);
  }

  let plainNewsletterCalls = 0;
  const plainNewsletter = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "news@example.com", subject: "Weekly update", bodyText: "Unsubscribe" },
    env,
    { invokeModel: async () => { plainNewsletterCalls++; return { is_urgent: false, account_type: "AUTOMATED", reason: "LLM", summary: "s" }; } }
  );
  assert.equal(plainNewsletter._meta.source, "decision");
  assert.equal(plainNewsletter._meta.cascade.escalated, false);
  assert.equal(plainNewsletter.is_urgent, false);
  assert.equal(plainNewsletterCalls, 0);

  const inflectedCases = [
    { name: "outages with unsubscribe", subject: "Multiple outages detected in production", bodyText: "Unsubscribe", expectedLabel: "critical_security" },
    { name: "urgently with unsubscribe", subject: "We urgently need your reply", bodyText: "Unsubscribe", expectedLabel: "work_blocker" },
    { name: "breached with unsubscribe", subject: "Your account was breached", bodyText: "Unsubscribe", expectedLabel: "critical_security" },
    { name: "approvals and deadlines with unsubscribe", subject: "Approvals needed before two deadlines", bodyText: "Unsubscribe", expectedLabel: "work_blocker" },
    { name: "emergencies with unsubscribe", subject: "Active emergencies reported", bodyText: "Unsubscribe", expectedLabel: "work_blocker" },
    { name: "breaches with unsubscribe", subject: "Two security breaches detected", bodyText: "Unsubscribe", expectedLabel: "critical_security" }
  ];
  for (const item of inflectedCases) {
    let llmCalls = 0;
    const res = await triageEnvelope(
      { source: { kind: "email", provider: "email" }, from: "sender@example.com", subject: item.subject, bodyText: item.bodyText },
      env,
      { invokeModel: async () => { llmCalls++; return { is_urgent: true, account_type: "WORK", reason: "LLM decided", summary: "Summary" }; } }
    );
    assert.equal(res._meta.source, "ai", item.name);
    assert.equal(res._meta.cascade.escalated, true, item.name);
    assert.equal(res._meta.cascade.decisionLabel, item.expectedLabel, item.name);
    assert.equal(llmCalls, 1, item.name);
  }
});

test("heuristic classifier escalates custom profiles while keeping built-in categories working", async () => {
  const customProfile = {
    id: "custom",
    name: "Client Profile",
    categories: [
      { id: "client_requests", label: "Client Requests", priority: 2, notify: "if_urgent", enabled: true, promptGuidance: "Messages from clients." }
    ]
  };
  const mixedProfileWithDefaultId = {
    id: "default",
    name: "Default Triage Profile",
    categories: [
      ...DEFAULT_PROMPT_PROFILE.categories,
      { id: "client_requests", label: "Client Requests", priority: 2, notify: "if_urgent", enabled: true, promptGuidance: "Messages from clients." }
    ]
  };
  const savedDefaultsProfile = {
    id: "custom",
    name: "Custom Triage Profile",
    categories: DEFAULT_PROMPT_PROFILE.categories.map((c) => ({ ...c }))
  };
  const criticalOnlyProfile = {
    id: "custom",
    name: "Critical Only",
    categories: [DEFAULT_PROMPT_PROFILE.categories[0]]
  };

  for (const [label, profile] of [["custom only", customProfile], ["mixed with default id", mixedProfileWithDefaultId]]) {
    let llmCalls = 0;
    const env = {
      SETTINGS_STORE: createMemoryStore({
        settings: { promptProfile: profile, cascade: { enabled: true, lowThreshold: 0.3, highThreshold: 0.75 } }
      })
    };
    const res = await triageEnvelope(
      { source: { kind: "email", provider: "email" }, from: "ops@example.com", subject: "Production outage", bodyText: "The site is down" },
      env,
      { invokeModel: async () => { llmCalls++; return { is_urgent: true, account_type: "WORK", reason: "Outage", summary: "Site down", category_id: "client_requests", priority: 2 }; } }
    );
    assert.equal(res._meta.source, "ai", label);
    assert.equal(res._meta.cascade.escalated, true, label);
    assert.equal(llmCalls, 1, label);
  }

  let emptyProfileCalls = 0;
  const emptyEnv = {
    SETTINGS_STORE: createMemoryStore({
      settings: { promptProfile: { id: "custom", name: "Empty", categories: [] }, cascade: { enabled: true, lowThreshold: 0.3, highThreshold: 0.75 } }
    })
  };
  const emptyRes = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "ops@example.com", subject: "Production outage", bodyText: "The site is down" },
    emptyEnv,
    { invokeModel: async () => { emptyProfileCalls++; return { is_urgent: true, account_type: "WORK", reason: "Outage", summary: "Site down" }; } }
  );
  assert.equal(emptyRes._meta.source, "ai");
  assert.equal(emptyProfileCalls, 1);

  let savedDefaultCalls = 0;
  const savedDefaultEnv = {
    SETTINGS_STORE: createMemoryStore({
      settings: { promptProfile: savedDefaultsProfile, cascade: { enabled: true, lowThreshold: 0.3, highThreshold: 0.75 } }
    })
  };
  const outageRes = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "ops@example.com", subject: "Production outage", bodyText: "Investigating now" },
    savedDefaultEnv,
    { invokeModel: async () => { savedDefaultCalls++; return { is_urgent: false, account_type: "OTHER", reason: "r", summary: "s" }; } }
  );
  assert.equal(outageRes._meta.source, "decision");
  assert.equal(outageRes.is_urgent, true);
  assert.equal(outageRes.category_id, "critical_security");
  assert.equal(savedDefaultCalls, 0);

  let criticalOnlyCalls = 0;
  const criticalOnlyEnv = {
    SETTINGS_STORE: createMemoryStore({
      settings: { promptProfile: criticalOnlyProfile, cascade: { enabled: true, lowThreshold: 0.3, highThreshold: 0.75 } }
    })
  };
  const subsetOutage = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "ops@example.com", subject: "Production outage", bodyText: "Investigating now" },
    criticalOnlyEnv,
    { invokeModel: async () => { criticalOnlyCalls++; return { is_urgent: false, account_type: "OTHER", reason: "r", summary: "s" }; } }
  );
  assert.equal(subsetOutage._meta.source, "decision");
  assert.equal(subsetOutage.category_id, "critical_security");
  assert.equal(criticalOnlyCalls, 0);

  const subsetNoise = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "deals@shop.com", subject: "Weekly newsletter sale", bodyText: "Unsubscribe promo discount receipt" },
    criticalOnlyEnv,
    { invokeModel: async () => { criticalOnlyCalls++; return { is_urgent: false, account_type: "AUTOMATED", reason: "Noise", summary: "Promo" }; } }
  );
  assert.equal(subsetNoise._meta.source, "ai");
  assert.equal(subsetNoise._meta.cascade.escalated, true);
  assert.equal(subsetNoise._meta.cascade.escalationReason, "unknown_category:newsletter_noise");
  assert.equal(criticalOnlyCalls, 1);

  const rewrittenNoise = {
    id: "custom",
    name: "Custom",
    categories: [
      ...DEFAULT_PROMPT_PROFILE.categories.slice(0, 3),
      { id: "newsletter_noise", label: "LinkedIn recruiters", priority: 2, notify: "if_urgent", enabled: true, promptGuidance: "LinkedIn recruiter messages I must answer today." }
    ]
  };
  const promotedNoise = {
    id: "custom",
    name: "Custom",
    categories: [
      ...DEFAULT_PROMPT_PROFILE.categories.slice(0, 3),
      { ...DEFAULT_PROMPT_PROFILE.categories[3], priority: 2, notify: "if_urgent" }
    ]
  };
  const editedCriticalGuidance = {
    id: "custom",
    name: "Custom",
    categories: [
      { ...DEFAULT_PROMPT_PROFILE.categories[0], promptGuidance: "Only wire transfers over 10k." },
      ...DEFAULT_PROMPT_PROFILE.categories.slice(1)
    ]
  };
  const demotedCritical = {
    id: "custom",
    name: "Custom",
    categories: [
      { ...DEFAULT_PROMPT_PROFILE.categories[0], priority: 1, notify: "if_urgent" },
      ...DEFAULT_PROMPT_PROFILE.categories.slice(1)
    ]
  };
  for (const [name, profile, subject, bodyText] of [
    ["rewritten newsletter_noise", rewrittenNoise, "LinkedIn recruiter message", "Can you talk today?"],
    ["promoted newsletter_noise", promotedNoise, "LinkedIn recruiter message", "Can you talk today?"],
    ["edited critical_security guidance", editedCriticalGuidance, "Production outage", "Investigating now"],
    ["demoted critical_security priority", demotedCritical, "Production outage", "Investigating now"]
  ]) {
    let calls = 0;
    const editedEnv = {
      SETTINGS_STORE: createMemoryStore({
        settings: { promptProfile: profile, cascade: { enabled: true, lowThreshold: 0.3, highThreshold: 0.75 } }
      })
    };
    const res = await triageEnvelope(
      { source: { kind: "email", provider: "email" }, from: "sender@example.com", subject, bodyText },
      editedEnv,
      { invokeModel: async () => { calls++; return { is_urgent: true, account_type: "WORK", reason: "LLM", summary: "s" }; } }
    );
    assert.equal(res._meta.source, "ai", name);
    assert.equal(res._meta.cascade.escalated, true, name);
    assert.equal(calls, 1, name);
  }
});

test("cascade escalates missing profile labels and preserves other decision providers", async () => {
  const customProfile = {
    id: "custom",
    name: "Client Profile",
    categories: [
      { id: "client_requests", label: "Client Requests", priority: 2, notify: "if_urgent", enabled: true }
    ]
  };

  let triageLlmCalls = 0;
  const env = {
    SETTINGS_STORE: createMemoryStore({
      settings: { promptProfile: customProfile, cascade: { enabled: true, lowThreshold: 0.3, highThreshold: 0.75 } }
    })
  };
  const missingInTriage = await triageEnvelope(
    { source: { kind: "email", provider: "email" }, from: "ops@example.com", subject: "Production outage", bodyText: "The site is down" },
    env,
    {
      decisionInvoker: async () => ({ label: "critical_security", score: 0.86 }),
      invokeModel: async () => { triageLlmCalls++; return { is_urgent: true, account_type: "WORK", reason: "Outage", summary: "Site down", category_id: "client_requests", priority: 2 }; }
    }
  );
  assert.equal(missingInTriage._meta.source, "ai");
  assert.equal(missingInTriage._meta.cascade.escalated, true);
  assert.equal(missingInTriage._meta.cascade.escalationReason, "unknown_category:critical_security");
  assert.equal(missingInTriage.is_urgent, true);
  assert.equal(triageLlmCalls, 1);

  let normalizedPassthroughCalls = 0;
  const normalizedProvider = createLocalDecisionProvider({
    profile: customProfile,
    classify: async () => ({ label: "critical_security", score: 0.86 })
  });
  const missingCascade = createModelCascade({
    decisionInvoker: normalizedProvider.invoke,
    llmInvoker: async () => { normalizedPassthroughCalls++; return { is_urgent: true, account_type: "WORK", reason: "LLM", summary: "s", category_id: "client_requests", priority: 2 }; },
    lowThreshold: 0.3,
    highThreshold: 0.75,
    profile: customProfile
  });
  const missingRes = await missingCascade({}, "m", "Production outage, the site is down");
  assert.equal(missingRes._cascade.stage, "llm");
  assert.equal(missingRes._cascade.escalated, true);
  assert.equal(missingRes._cascade.decisionLabel, "critical_security");
  assert.equal(missingRes._cascade.escalationReason, "unknown_category:critical_security");
  assert.equal(normalizedPassthroughCalls, 1);

  for (const raw of [
    { label: "critical_security", score: 0.1 },
    { scoresByCategory: { unknown_cat: 0.92 } },
    { is_urgent: false, category_id: "unknown_cat", confidence: 0.9 },
    { scoresByCategory: {} },
    { scoresByCategory: { "": 0.9 } },
    { label: "", score: 0.9 },
    [{ score: 0.9 }],
    [{ label: "", score: 0.9 }]
  ]) {
    let calls = 0;
    const c = createModelCascade({
      decisionInvoker: async () => raw,
      llmInvoker: async () => { calls++; return { is_urgent: true, account_type: "WORK", reason: "LLM", summary: "s" }; },
      lowThreshold: 0.3,
      highThreshold: 0.75,
      profile: customProfile
    });
    const out = await c({}, "m", "input");
    assert.equal(out._cascade.stage, "llm");
    assert.equal(calls, 1);
  }

  for (const raw of [
    { label: "client_requests", score: 0.9 },
    { label: "URGENT", score: 0.95 },
    { label: "NOT_URGENT", score: 0.95 },
    { label: "LABEL_1", score: 0.9 },
    { label: "LABEL_0", score: 0.9 },
    { label: "POSITIVE", score: 0.9 },
    { label: "NEGATIVE", score: 0.9 },
    { label: "TRUE", score: 0.9 },
    { label: "FALSE", score: 0.9 },
    { is_urgent: true, confidence: 0.95 },
    { is_urgent: false, confidence: 0.1 }
  ]) {
    let calls = 0;
    const c = createModelCascade({
      decisionInvoker: async () => raw,
      llmInvoker: async () => { calls++; return { is_urgent: false, account_type: "OTHER", reason: "LLM", summary: "s" }; },
      lowThreshold: 0.3,
      highThreshold: 0.75,
      profile: customProfile
    });
    const out = await c({}, "m", "input");
    assert.equal(out._cascade.stage, "decision", JSON.stringify(raw));
    assert.equal(calls, 0, JSON.stringify(raw));
  }

  let ambiguousTightCalls = 0;
  const tightCascade = createModelCascade({
    decisionInvoker: async () => ({ label: "AMBIGUOUS", score: 0.5 }),
    llmInvoker: async () => { ambiguousTightCalls++; return { is_urgent: false, account_type: "OTHER", reason: "LLM", summary: "s" }; },
    lowThreshold: 0.5,
    highThreshold: 0.5,
    profile: customProfile
  });
  const tightOut = await tightCascade({}, "m", "input");
  assert.equal(tightOut._cascade.stage, "llm");
  assert.equal(tightOut._cascade.escalationReason, "unknown_category:AMBIGUOUS");
  assert.equal(ambiguousTightCalls, 1);

  assert.equal(
    normalizeDecisionOutput({ is_urgent: false, category_id: null, label: "critical_security", score: 0.86 }, customProfile).label,
    "critical_security"
  );
});

test("createModelCascade and triage agree on box_low_confidence escalation and PromptProfile verdicts", async () => {
  const boxProfile = buildBoxPromptProfile({
    notifyMe: "Direct customer escalations",
    dontNotify: "Marketing blasts"
  });
  let llmCalls = 0;
  const cascade = createModelCascade({
    decisionInvoker: async () => ({ label: "notify_me", score: 0.1 }),
    llmInvoker: async () => {
      llmCalls++;
      return { is_urgent: true, account_type: "WORK", reason: "LLM escalated", summary: "Escalated" };
    },
    lowThreshold: 0.3,
    highThreshold: 0.75,
    profile: boxProfile
  });
  const out = await cascade({}, "m", "Unclear customer note");
  assert.equal(out._cascade.stage, "llm");
  assert.equal(out._cascade.escalated, true);
  assert.equal(out._cascade.escalationReason, "box_low_confidence");
  assert.equal(llmCalls, 1);

  const conflictVerdict = applyCategoryPolicy({
    is_urgent: false,
    account_type: "WORK",
    reason: "matched both",
    summary: "s",
    matched_boxes: ["notify_me", "dont_notify"],
    conflict_resolution: "unclear",
    confidence: 0.8
  }, boxProfile, {});
  assert.equal(conflictVerdict.triage.is_urgent, true);
  assert.equal(conflictVerdict.triage.category_id, "notify_me");
  assert.equal(resolveProfileBoxDisplayLabel(conflictVerdict.triage, boxProfile), "Notify me about");
  assert.equal(resolveProfileBoxDisplayLabel({ category_id: "dont_notify", _meta: { unmatched: true } }, boxProfile), "Don't notify me about");
});

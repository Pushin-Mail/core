import { test } from "node:test";
import assert from "node:assert/strict";
import { invokeModel } from "../src/providers/cloudflare.js";
import { buildSystemOneRequest, isClefModel, parseSystemOneResponse, resolveSystemOneModel } from "../src/providers/system-one.js";
import { runTriage, triageEnvelope } from "../src/core/triage.js";
import { createMemoryStore } from "../src/core/store.js";

const CUSTOM_PROFILE = {
  id: "ops",
  name: "Ops Profile",
  categories: [
    {
      id: "incident",
      label: "Production Incident",
      priority: 3,
      notify: "always",
      enabled: true,
      quietHoursOverride: true,
      promptGuidance: "Active outages, database failures, or paging alerts."
    },
    {
      id: "review",
      label: "Code Review",
      priority: 2,
      notify: "if_urgent",
      enabled: true,
      quietHoursOverride: false,
      promptGuidance: "Direct request to review or approve a pull request."
    },
    {
      id: "digest",
      label: "Daily Digest",
      priority: 0,
      notify: "never",
      enabled: true,
      quietHoursOverride: false,
      promptGuidance: "Automated daily summaries and newsletters."
    }
  ]
};

const DOC_RESPONSE = (model, noul = 0.96, choice = "incident", probs = { incident: 0.94, review: 0.04, digest: 0.02 }, confidence = 0.91) => ({
  model,
  answers: {
    urgent: { type: "noul", noul },
    category: { type: "choice", choice, probabilities: probs, confidence }
  },
  usage: { input_tokens: 320, output_tokens: 0 }
});

test("isClefModel and resolveSystemOneModel match documented Clef models", () => {
  assert.equal(isClefModel("@cf/cloudflare/clef"), true);
  assert.equal(isClefModel("@cf/cloudflare/clef-flash"), true);
  assert.equal(isClefModel("@cf/cloudflare/clef-2"), true);
  assert.equal(isClefModel("clef"), true);
  assert.equal(isClefModel("clef-flash"), true);
  assert.equal(isClefModel("clef-2"), true);
  assert.equal(isClefModel("@cf/meta/llama-3.3-70b-instruct-fp8-fast"), false);
  assert.equal(isClefModel("@cf/google/gemma-4-26b-a4b-it"), false);
  assert.equal(isClefModel("@cf/cloudflare/clef-omni"), false);
  assert.equal(isClefModel("my-clefairy-llm"), false);

  assert.equal(resolveSystemOneModel("@cf/cloudflare/clef"), "clef");
  assert.equal(resolveSystemOneModel("@cf/cloudflare/clef-flash"), "clef-flash");
  assert.equal(resolveSystemOneModel("@cf/cloudflare/clef-2"), "clef-2");
});

test("buildSystemOneRequest produces documented schema from envelope and profile without LLM prompt text", () => {
  const envelope = {
    source: { kind: "chat", provider: "slack" },
    sender: { displayName: "Maya", address: "maya@acme.example.com" },
    subject: "Deploy blocked",
    bodyText: "@alex can you approve PR #412?",
    conversation: { id: "c-1", type: "channel", name: "#release" },
    signals: { isDirectMessage: false, mentionsMe: true, isReplyToMe: true, isSystemEvent: false, attachmentTypes: ["audio"] },
    labels: ["prod", "release"],
    attachmentsMeta: [{ name: "note.ogg", mimeType: "audio/ogg", durationSec: 12 }],
    quotedMessage: { sender: "Alex", text: "Ping me when ready" }
  };

  const req = buildSystemOneRequest(envelope, { model: "@cf/cloudflare/clef-2", profile: CUSTOM_PROFILE });

  assert.equal(req.model, "clef-2");
  assert.deepEqual(Object.keys(req).sort(), ["model", "questions", "state"]);
  assert.equal(req.state.sender, "Maya <maya@acme.example.com>");
  assert.equal(req.state.subject, "Deploy blocked");
  assert.equal(req.state.body, "@alex can you approve PR #412?");
  assert.deepEqual(req.state.signals, {
    isDirectMessage: false,
    mentionsMe: true,
    isReplyToMe: true,
    isSystemEvent: false,
    attachmentTypes: ["audio"]
  });
  assert.deepEqual(req.state.labels, ["prod", "release"]);
  assert.deepEqual(req.state.attachmentsMeta, [{ name: "note.ogg", mimeType: "audio/ogg", durationSec: 12 }]);
  assert.deepEqual(req.state.conversation, { id: "c-1", type: "channel", name: "#release" });
  assert.equal(req.state.quotedMessage.text, "Ping me when ready");

  assert.equal(req.questions.urgent.type, "noul");
  assert.ok(req.questions.urgent.criteria.true.includes("Active outages"));
  assert.ok(req.questions.urgent.criteria.false.includes("Automated daily summaries"));
  assert.equal(req.questions.category.type, "choice");
  assert.deepEqual(req.questions.category.criteria, {
    incident: "Active outages, database failures, or paging alerts.",
    review: "Direct request to review or approve a pull request.",
    digest: "Automated daily summaries and newsletters."
  });
});

test("buildSystemOneRequest handles envelope batches and omits choice when fewer than two categories are enabled", () => {
  const singleCategoryProfile = {
    id: "one",
    name: "One",
    categories: [{ id: "only", label: "Only", priority: 2, notify: "if_urgent", enabled: true, promptGuidance: "Only category." }]
  };
  const batch = {
    kind: "batch",
    source: { kind: "chat", provider: "telegram" },
    conversation: { id: "g-1", type: "group", name: "Ops Room" },
    contextMessages: [{ sender: "Sam", bodyText: "Checking deploy", signals: {} }],
    messages: [{ sender: "Maya", bodyText: "API is down!", signals: { mentionsMe: true } }]
  };
  const req = buildSystemOneRequest(batch, { model: "@cf/cloudflare/clef-flash", profile: singleCategoryProfile });
  assert.equal(req.model, "clef-flash");
  assert.equal(req.state.kind, "batch");
  assert.equal(req.state.signals.mentionsMe, true);
  assert.equal(req.state.context.length, 1);
  assert.equal(req.state.messages[0].body, "API is down!");
  assert.equal(req.questions.urgent.type, "noul");
  assert.equal(req.questions.category, undefined);
});

test("buildSystemOneRequest deduplicates options, drops unsafe keys, and sorts before capping at 255", () => {
  const dupProfile = {
    id: "dup",
    name: "Dup",
    categories: [
      { id: "same", label: "Same 1", priority: 2, notify: "if_urgent", enabled: true },
      { id: "same", label: "Same 2", priority: 2, notify: "if_urgent", enabled: true },
      { id: "__proto__", label: "Bad", priority: 2, notify: "if_urgent", enabled: true }
    ]
  };
  assert.equal(buildSystemOneRequest({ bodyText: "hi" }, { model: "clef", profile: dupProfile }).questions.category, undefined);

  const manyCategories = Array.from({ length: 260 }, (_, i) => ({
    id: `cat_${i}`, label: `Cat ${i}`, priority: i === 259 ? 3 : 1, notify: i === 259 ? "always" : "if_urgent", enabled: true
  }));
  const manyReq = buildSystemOneRequest({ bodyText: "hi" }, { model: "clef", profile: { id: "many", categories: manyCategories } });
  assert.equal(Object.keys(manyReq.questions.category.criteria).length, 255);
  assert.ok(Object.prototype.hasOwnProperty.call(manyReq.questions.category.criteria, "cat_259"));
});

test("parseSystemOneResponse validates documented format and rejects malformed answers and unknown options", () => {
  const req = buildSystemOneRequest(
    { sender: "a@example.com", subject: "Outage", bodyText: "DB down" },
    { model: "@cf/cloudflare/clef", profile: CUSTOM_PROFILE }
  );

  const ok = parseSystemOneResponse(DOC_RESPONSE("clef"), req, { threshold: 0.5 });
  assert.equal(ok.is_urgent, true);
  assert.equal(ok.category_id, "incident");
  assert.equal(ok.confidence, 0.91);
  assert.equal(ok.account_type, "OTHER");
  assert.equal(ok.summary, "");

  const badPayloads = [
    ["legacy array format", [{ label: "URGENT", score: 0.99 }]],
    ["null response", null],
    ["missing answers", { model: "clef", usage: { input_tokens: 1, output_tokens: 0 } }],
    ["missing urgent answer", { model: "clef", answers: { category: DOC_RESPONSE("clef").answers.category } }],
    ["wrong urgent type", { model: "clef", answers: { urgent: { type: "choice", choice: "yes" }, category: DOC_RESPONSE("clef").answers.category } }],
    ["urgent noul > 1", DOC_RESPONSE("clef", 1.2)],
    ["urgent noul NaN", DOC_RESPONSE("clef", Number.NaN)],
    ["urgent noul string", DOC_RESPONSE("clef", "0.9")],
    ["missing category answer", { model: "clef", answers: { urgent: { type: "noul", noul: 0.9 } } }],
    ["unknown choice option", DOC_RESPONSE("clef", 0.9, "unknown_category", { unknown_category: 1 }, 0.9)],
    ["prototype choice option", DOC_RESPONSE("clef", 0.9, "toString", { toString: 1 }, 0.9)],
    ["unknown option in probabilities", DOC_RESPONSE("clef", 0.9, "incident", { incident: 0.8, review: 0.1, digest: 0, rogue: 0.1 }, 0.8)],
    ["empty probabilities", DOC_RESPONSE("clef", 0.9, "incident", {}, 0.8)],
    ["probabilities missing chosen option", DOC_RESPONSE("clef", 0.9, "incident", { review: 0.6, digest: 0.4 }, 0.8)],
    ["probabilities missing non-chosen option", DOC_RESPONSE("clef", 0.9, "incident", { incident: 0.8, review: 0.2 }, 0.8)],
    ["chosen option below max probability", DOC_RESPONSE("clef", 0.9, "incident", { incident: 0, review: 1, digest: 0 }, 0.9)],
    ["probability out of range", DOC_RESPONSE("clef", 0.9, "incident", { incident: 1.5, review: 0, digest: 0 }, 0.8)],
    ["confidence out of range", DOC_RESPONSE("clef", 0.9, "incident", { incident: 0.9, review: 0.05, digest: 0.05 }, -0.1)]
  ];

  for (const [label, payload] of badPayloads) {
    assert.throws(
      () => parseSystemOneResponse(payload, req),
      /Malformed System One|unknown option/i,
      `Expected rejection for ${label}`
    );
  }
});

test("invokeModel sends exact System One payload for clef, clef-flash, and clef-2 and never falls back to LLM", async () => {
  for (const [modelId, selector] of [
    ["@cf/cloudflare/clef", "clef"],
    ["@cf/cloudflare/clef-flash", "clef-flash"],
    ["@cf/cloudflare/clef-2", "clef-2"]
  ]) {
    let capturedModel = "";
    let capturedPayload = null;
    const result = await invokeModel(
      {
        AI: {
          run: async (m, payload) => {
            capturedModel = m;
            capturedPayload = payload;
            return DOC_RESPONSE(selector);
          }
        }
      },
      modelId,
      "COMPILED LLM PROMPT THAT MUST NOT BE SENT",
      {
        input: {
          source: { kind: "email", provider: "email" },
          sender: "ops@example.com",
          subject: "DB unreachable",
          bodyText: "Primary database node unreachable."
        },
        profile: CUSTOM_PROFILE
      }
    );
    assert.equal(capturedModel, modelId);
    assert.equal(capturedPayload.model, selector);
    assert.equal(capturedPayload.text, undefined);
    assert.equal(capturedPayload.messages, undefined);
    assert.equal(capturedPayload.state.body, "Primary database node unreachable.");
    assert.equal(JSON.stringify(capturedPayload).includes("COMPILED LLM PROMPT"), false);
    assert.equal(result.is_urgent, true);
    assert.equal(result.category_id, "incident");
    assert.equal(result.summary, "");
  }

  let calls = 0;
  await assert.rejects(
    async () => invokeModel(
      { AI: { run: async () => { calls++; return [{ label: "NOT_URGENT", score: 0.99 }]; } } },
      "@cf/cloudflare/clef",
      "prompt",
      { input: { subject: "S", bodyText: "B" }, profile: CUSTOM_PROFILE }
    ),
    /Malformed System One/i
  );
  assert.equal(calls, 1);
});

test("triageEnvelope passes raw message and profile categories to Clef and treats malformed output as a failed attempt", async () => {
  const captured = [];
  const store = createMemoryStore({
    settings: {
      aiModels: "@cf/cloudflare/clef,@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      promptProfile: CUSTOM_PROFILE
    }
  });
  const env = {
    SETTINGS_STORE: store,
    AI: {
      run: async (model, payload) => {
        captured.push({ model, payload });
        if (model === "@cf/cloudflare/clef") {
          return DOC_RESPONSE("clef", 0.9, "nonexistent_option", { nonexistent_option: 1 }, 0.9);
        }
        return { response: '{"is_urgent":true,"account_type":"WORK","reason":"fallback worked","summary":"Outage","category_id":"incident"}' };
      }
    }
  };

  const res = await triageEnvelope(
    {
      from: "pager@example.com",
      subject: "Outage",
      body: "Checkout returning 503.",
      signals: { mentionsMe: true, isReplyToMe: false }
    },
    env
  );

  assert.equal(captured.length, 2);
  assert.equal(captured[0].model, "@cf/cloudflare/clef");
  assert.equal(captured[0].payload.model, "clef");
  assert.equal(captured[0].payload.state.body, "Checkout returning 503.");
  assert.equal(captured[0].payload.state.signals.mentionsMe, true);
  assert.equal(JSON.stringify(captured[0].payload).includes("OUTPUT SPECIFICATION"), false);
  assert.equal(JSON.stringify(captured[0].payload).includes("executive priority triage assistant"), false);
  assert.equal(captured[0].payload.questions.category.criteria.incident, "Active outages, database failures, or paging alerts.");

  assert.equal(res._meta.model, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  assert.equal(res._meta.fallbackAttempts, 1);
  assert.equal(res.is_urgent, true);
});

test("triageEnvelope without a saved profile omits category question and returns null category_id", async () => {
  let captured = null;
  const store = createMemoryStore({ settings: { aiModels: "@cf/cloudflare/clef-2" } });
  const res = await triageEnvelope(
    { from: "boss@example.com", subject: "Need approval", body: "Please approve before 5pm." },
    {
      SETTINGS_STORE: store,
      AI: {
        run: async (_model, payload) => {
          captured = payload;
          return { model: "clef-2", answers: { urgent: { type: "noul", noul: 0.91 } }, usage: { input_tokens: 80, output_tokens: 0 } };
        }
      }
    }
  );
  assert.equal(captured.questions.category, undefined);
  assert.equal(res.is_urgent, true);
  assert.equal(res.category_id, null);
  assert.equal(res.priority, 1);
  assert.equal(res.confidence, 0.91);
});

test("runTriage with only Clef throws non-retryable ai_unavailable on malformed answer instead of returning not urgent", async () => {
  const store = createMemoryStore({
    settings: { aiModels: "@cf/cloudflare/clef-2", promptProfile: CUSTOM_PROFILE }
  });
  await assert.rejects(
    async () => runTriage(
      "ops@example.com",
      "Alert",
      "Primary DB down",
      {
        SETTINGS_STORE: store,
        AI: { run: async () => ({ model: "clef-2", answers: { urgent: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 10, output_tokens: 0 } }) }
      }
    ),
    (err) => {
      assert.equal(err.code, "ai_unavailable");
      assert.equal(err.retryable, false);
      assert.match(err.message, /Malformed System One/i);
      return true;
    }
  );
});

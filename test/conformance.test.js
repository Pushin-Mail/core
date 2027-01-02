import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_MOBILE_ENVELOPE_BYTES, buildAlertFrame, buildWakeupFrame, encryptMobileFrame } from "../src/notifiers/mobile-e2ee-frame.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePreRules, isWithinQuietHours, matchesConversationPattern, matchesKeyword, matchesSenderPattern, shouldSuppressForQuietHours } from "../src/core/rules.js";
import { createConversationBuffer, evaluateStructuralFilter, resolveBatchMode } from "../src/core/conversation-buffer.js";
import { createPersistentConversationBuffer } from "../src/core/stores/persistent-buffer.js";
import { createMemoryStore } from "../src/core/store.js";
import { createDurableObjectBufferClass } from "../src/runtimes/cloudflare-do-buffer.js";
import { composePrompt, normalizePromptProfile, projectProfileForDecisionModel, renderLegacyPrompt } from "../src/core/prompt-profile.js";
import { buildEmailTitle, composeBoundedMessage, formatShortSender, truncateText, truncateUtf8Bytes } from "../src/core/notification-format.js";
import { EMAIL_PROVIDER_CATALOG, EMAIL_PROVIDER_CATALOG_VERSION, lookupProviderByDomain, lookupProviderByMxHosts } from "../src/connectors/email/provider-catalog.js";
import { parseAutoconfigXml } from "../src/connectors/email/discovery.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const conformanceDir = path.join(repoRoot, "conformance");

function loadFixture(fileName) {
  return JSON.parse(readFileSync(path.join(conformanceDir, fileName), "utf8"));
}

function base64ToBytes(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

test("conformance manifest lists all suites", () => {
  const manifest = loadFixture("manifest.json");
  assert.equal(manifest.schemaVersion, "1.0");
  assert.equal(manifest.owner, "@pushin-mail/core");
  assert.deepEqual(manifest.suites, ["rules.json", "conversation-buffer.json", "prompt-profile.json", "notification-format.json", "mobile-e2ee.json", "email-providers.json"]);
});

test("conformance rules.json matches rules engine", () => {
  const fixture = loadFixture("rules.json");
  for (const c of fixture.senderPatterns) {
    assert.equal(matchesSenderPattern(c.sender, c.patterns), c.expected, c.name);
  }
  for (const c of fixture.conversationPatterns) {
    assert.equal(matchesConversationPattern(c.conversation, c.patterns), c.expected, c.name);
  }
  for (const c of fixture.keywords) {
    assert.equal(matchesKeyword(c.text, c.keywords), c.expected, c.name);
  }
  for (const c of fixture.preRules) {
    const actual = evaluatePreRules(c.input, c.settings);
    if (c.expected === null) assert.equal(actual, null, c.name);
    else assert.deepEqual({ is_urgent: actual?.is_urgent, account_type: actual?.account_type, priority: actual?.priority, matchedRule: actual?._ruleMatch?.rule, matchedPattern: actual?._ruleMatch?.pattern }, c.expected, c.name);
  }
  for (const c of fixture.quietHours.windows) {
    assert.equal(isWithinQuietHours(c.quietHours, new Date(c.nowIso)), c.expected, c.name);
  }
  for (const c of fixture.quietHours.suppression) {
    assert.equal(shouldSuppressForQuietHours(c.triageResult, c.settings, new Date(c.nowIso)), c.expected, c.name);
  }
});

function createDoConformanceAdapter(config, getClock) {
  const instances = new Map();
  let lastBatch = null;
  const DoClass = createDurableObjectBufferClass({
    bufferConfig: config,
    now: getClock,
    triageFn: async (batch) => {
      lastBatch = batch;
      return { is_urgent: false, priority: 0 };
    },
    dispatchNotifications: async () => ({ total: 0, sent: 0, failed: 0, skipped: 0, results: [] })
  });
  const getOrCreate = (key) => {
    let entry = instances.get(key);
    if (!entry) {
      const storageMap = new Map();
      entry = {
        alarmAt: null,
        doObj: new DoClass({
          storage: {
            get: async (k) => storageMap.get(k),
            put: async (k, v) => { storageMap.set(k, structuredClone(v)); },
            delete: async (k) => { storageMap.delete(k); },
            setAlarm: async (ts) => { entry.alarmAt = ts; },
            deleteAlarm: async () => { entry.alarmAt = null; }
          }
        }, {})
      };
      instances.set(key, entry);
    }
    return entry;
  };
  return {
    async ingest(envelope) {
      const convId = envelope?.conversation?.id || "default";
      const accountId = envelope?.accountId || "default";
      const key = `default:default:conv:${accountId}:${convId}`;
      const entry = getOrCreate(key);
      const res = await entry.doObj.fetch(new Request("https://do.internal/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ envelope, settings: config.settings || {} })
      }));
      return res.json();
    },
    async flushDue(atMs) {
      const out = [];
      for (const entry of instances.values()) {
        if (entry.alarmAt !== null && entry.alarmAt <= atMs) {
          lastBatch = null;
          const res = await entry.doObj.flushPending("due", {});
          if (res) out.push(res);
          else if (lastBatch) out.push({ batch: lastBatch });
        }
      }
      return out;
    },
    async recordAlert(key, priority, atMs) {
      const entry = getOrCreate(key);
      const conv = await entry.doObj.loadConv();
      if (!conv) return;
      const recorded = { lastAlertedAt: null, lastAlertPriority: null };
      entry.doObj.buildCooldownTracker(conv, recorded).recordAlert(key, priority, atMs);
      await entry.doObj.saveConv(conv);
    },
    async shouldSuppressAlert(key, priority, atMs) {
      const entry = getOrCreate(key);
      const conv = await entry.doObj.loadConv();
      const recorded = { lastAlertedAt: null, lastAlertPriority: null };
      return entry.doObj.buildCooldownTracker(conv || { lastAlertedAt: null, lastAlertPriority: null }, recorded)
        .shouldSuppressAlert(key, priority, atMs);
    },
    dispose() {}
  };
}

test("conformance conversation-buffer.json matches buffer semantics across all three adapters", async () => {
  const fixture = loadFixture("conversation-buffer.json");
  for (const c of fixture.batchModes) {
    assert.equal(resolveBatchMode(c.envelope, c.config), c.expected, c.name);
  }
  for (const c of fixture.structuralFilters) {
    assert.deepEqual(evaluateStructuralFilter(c.envelope, c.config, c.settings, c.state, c.nowMs), c.expected, c.name);
  }
  const adapters = [
    {
      name: "memory",
      create: (config, getClock) => createConversationBuffer({ ...config, autoSchedule: false, now: getClock })
    },
    {
      name: "persistent",
      create: (config, getClock) => createPersistentConversationBuffer(createMemoryStore(), { ...config, autoSchedule: false, now: getClock })
    },
    {
      name: "durable-object",
      create: (config, getClock) => createDoConformanceAdapter(config, getClock)
    }
  ];
  for (const adapter of adapters) {
    for (const scenario of fixture.lifecycleScenarios) {
      let clock = 0;
      const buffer = adapter.create(scenario.config, () => clock);
      for (const step of scenario.steps) {
        clock = step.atMs;
        if (step.op === "ingest") {
          const res = await buffer.ingest(step.envelope);
          assert.equal(res.action, step.expect.action, `${adapter.name}/${scenario.name}: action`);
          if (step.expect.pendingCount !== undefined) {
            assert.equal(res.pendingCount, step.expect.pendingCount, `${adapter.name}/${scenario.name}: pendingCount`);
          }
          if (step.expect.nextFlushAt !== undefined) {
            assert.equal(res.nextFlushAt, step.expect.nextFlushAt, `${adapter.name}/${scenario.name}: nextFlushAt`);
          }
          if (step.expect.reason !== undefined) {
            assert.equal(res.reason, step.expect.reason, `${adapter.name}/${scenario.name}: reason`);
          }
          if (step.expect.messageIds !== undefined) {
            assert.deepEqual(res.batch.messages.map((m) => m.messageId), step.expect.messageIds, `${adapter.name}/${scenario.name}: messageIds`);
          }
        } else if (step.op === "flushDue") {
          const flushed = await buffer.flushDue(step.atMs);
          assert.equal(flushed.length, step.expect.batchCount, `${adapter.name}/${scenario.name}: batchCount`);
          if (step.expect.messageIds !== undefined) {
            assert.deepEqual(flushed[0].batch.messages.map((m) => m.messageId), step.expect.messageIds, `${adapter.name}/${scenario.name}: flushed messageIds`);
          }
          if (step.expect.contextMessageIds !== undefined) {
            assert.deepEqual(flushed[0].batch.contextMessages.map((m) => m.messageId), step.expect.contextMessageIds, `${adapter.name}/${scenario.name}: contextMessageIds`);
          }
        } else if (step.op === "recordAlert") {
          await buffer.recordAlert(step.key, step.priority, step.atMs);
        } else if (step.op === "shouldSuppressAlert") {
          const res = await buffer.shouldSuppressAlert(step.key, step.priority, step.atMs);
          assert.equal(res.suppressed, step.expect.suppressed, `${adapter.name}/${scenario.name}: suppressed`);
          assert.equal(res.escalated, step.expect.escalated, `${adapter.name}/${scenario.name}: escalated`);
        }
      }
      buffer.dispose();
    }
  }
});

test("conformance prompt-profile.json matches prompt compiler", () => {
  const fixture = loadFixture("prompt-profile.json");
  for (const c of fixture.normalize) {
    const actual = normalizePromptProfile(c.input);
    assert.equal(actual.id, c.expected.id, c.name);
    assert.equal(actual.name, c.expected.name, c.name);
    if (c.expected.categoryIds) {
      assert.deepEqual(actual.categories.map((cat) => cat.id), c.expected.categoryIds, c.name);
    }
    if (c.expected.categories) {
      assert.deepEqual(
        actual.categories.map((cat) => ({ id: cat.id, priority: cat.priority, notify: cat.notify, enabled: cat.enabled })),
        c.expected.categories,
        c.name
      );
    }
  }
  for (const c of fixture.decisionProjection) {
    const actual = projectProfileForDecisionModel(c.profile);
    assert.deepEqual({ labels: actual.labels, priorities: actual.priorities, exclusions: actual.exclusions }, c.expected, c.name);
  }
  for (const c of fixture.composePrompt) {
    const actual = composePrompt(c.profile, c.input, c.settings);
    for (const part of c.includes) assert.ok(actual.includes(part), `${c.name}: missing ${part}`);
    for (const part of c.excludes) assert.ok(!actual.includes(part), `${c.name}: unexpected ${part}`);
    if (c.orderedSubstrings) {
      let lastIndex = -1;
      for (const part of c.orderedSubstrings) {
        const idx = actual.indexOf(part);
        assert.ok(idx > lastIndex, `${c.name}: ordering failed for ${part}`);
        lastIndex = idx;
      }
    }
  }
  for (const c of fixture.legacyPrompt) {
    assert.equal(renderLegacyPrompt(c.template, c.input, c.settings), c.expected, c.name);
  }
});

test("conformance notification-format.json matches formatting helpers", () => {
  const fixture = loadFixture("notification-format.json");
  for (const c of fixture.truncateText) {
    assert.equal(truncateText(c.text, c.maxLength), c.expected, c.name);
  }
  for (const c of fixture.truncateUtf8Bytes) {
    const actual = truncateUtf8Bytes(c.text, c.maxBytes);
    assert.equal(actual, c.expected, c.name);
    assert.ok(new TextEncoder().encode(actual).length <= c.maxBytes, `${c.name}: byte budget`);
  }
  for (const c of fixture.formatShortSender) {
    assert.equal(formatShortSender(c.sender), c.expected, c.name);
  }
  for (const c of fixture.buildEmailTitle) {
    assert.equal(buildEmailTitle(c.payload, c.maxLength), c.expected, c.name);
  }
  for (const c of fixture.composeBoundedMessage) {
    assert.equal(composeBoundedMessage(c.input), c.expected, c.name);
  }
});

test("conformance mobile-e2ee.json matches AES-256-GCM framing and rejects tampering", async () => {
  const fixture = loadFixture("mobile-e2ee.json");
  assert.equal(fixture.protocol.maxEncryptedFrameBytes, MAX_MOBILE_ENVELOPE_BYTES);
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const key = await crypto.subtle.importKey("raw", base64ToBytes(fixture.keyBase64), { name: "AES-GCM" }, false, ["decrypt"]);
  const wrongKey = await crypto.subtle.importKey("raw", base64ToBytes(fixture.negativeCases.wrongKeyBase64), { name: "AES-GCM" }, false, ["decrypt"]);
  for (const vec of fixture.vectors) {
    const iv = base64ToBytes(vec.ivBase64);
    const aad = enc.encode(vec.aad);
    const alert = JSON.parse(vec.plaintextJson);
    const frame = alert.type === "wakeup" ? buildWakeupFrame(alert) : buildAlertFrame(alert);
    assert.equal(JSON.stringify(frame), vec.plaintextJson, `${vec.name}: frame field order`);
    const sealed = await encryptMobileFrame(JSON.stringify(frame), { deviceId: vec.deviceId, e2eeKey: fixture.keyBase64, iv });
    assert.equal(JSON.stringify(sealed), JSON.stringify(vec.wireEnvelope), `${vec.name}: shipped envelope`);
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad, tagLength: fixture.protocol.tagLengthBits },
      key,
      base64ToBytes(vec.ciphertextBase64)
    );
    assert.equal(dec.decode(decrypted), vec.plaintextJson, `${vec.name}: plaintext`);
    const frameBytes = enc.encode(JSON.stringify(vec.wireEnvelope)).length;
    assert.ok(frameBytes <= fixture.protocol.maxEncryptedFrameBytes, `${vec.name}: frame size`);
    assert.deepEqual(vec.wireEnvelope, {
      v: fixture.protocol.version,
      alg: fixture.protocol.alg,
      deviceId: vec.deviceId,
      iv: vec.ivBase64,
      data: vec.ciphertextBase64
    }, `${vec.name}: wireEnvelope`);
  }
  const sample = fixture.vectors[0];
  const sampleIv = base64ToBytes(sample.ivBase64);
  const sampleCt = base64ToBytes(sample.ciphertextBase64);
  await assert.rejects(() => crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sampleIv, additionalData: enc.encode(`v1:${fixture.negativeCases.wrongAadDeviceId}`), tagLength: fixture.protocol.tagLengthBits },
    key,
    sampleCt
  ));
  await assert.rejects(() => crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sampleIv, additionalData: enc.encode(sample.aad), tagLength: fixture.protocol.tagLengthBits },
    wrongKey,
    sampleCt
  ));
  const tampered = sampleCt.slice();
  tampered[tampered.length - 1] ^= 1;
  await assert.rejects(() => crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sampleIv, additionalData: enc.encode(sample.aad), tagLength: fixture.protocol.tagLengthBits },
    key,
    tampered
  ));
});

test("conformance email-providers.json matches catalog, domain, MX, and autoconfig vectors", () => {
  const fixture = loadFixture("email-providers.json");
  assert.equal(fixture.catalogVersion, EMAIL_PROVIDER_CATALOG_VERSION);
  assert.deepEqual(fixture.providers, EMAIL_PROVIDER_CATALOG);
  for (const c of fixture.domainLookupCases) {
    const actual = lookupProviderByDomain(c.domain);
    assert.equal(actual ? actual.id : null, c.expectedProviderId, c.name);
    if (c.expectedTier) assert.equal(actual?.tier, c.expectedTier, c.name);
    if (c.expectedRegion) assert.equal(actual?.region, c.expectedRegion, c.name);
  }
  for (const c of fixture.mxLookupCases) {
    const actual = lookupProviderByMxHosts(c.mxHosts);
    assert.equal(actual ? actual.id : null, c.expectedProviderId, c.name);
    if (c.expectedRegion) assert.equal(actual?.region, c.expectedRegion, c.name);
  }
  for (const c of fixture.autoconfigXmlCases) {
    assert.deepEqual(parseAutoconfigXml(c.xml), c.expected, c.name);
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePreRules, isWithinQuietHours, matchesConversationPattern, matchesKeyword, matchesSenderPattern, shouldSuppressForQuietHours } from "../src/core/rules.js";
import { createConversationBuffer, evaluateStructuralFilter, resolveBatchMode } from "../src/core/conversation-buffer.js";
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

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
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

test("conformance conversation-buffer.json matches buffer semantics", async () => {
  const fixture = loadFixture("conversation-buffer.json");
  for (const c of fixture.batchModes) {
    assert.equal(resolveBatchMode(c.envelope, c.config), c.expected, c.name);
  }
  for (const c of fixture.structuralFilters) {
    assert.deepEqual(evaluateStructuralFilter(c.envelope, c.config, c.settings, c.state, c.nowMs), c.expected, c.name);
  }
  for (const scenario of fixture.lifecycleScenarios) {
    let clock = 0;
    const buffer = createConversationBuffer({
      ...scenario.config,
      autoSchedule: false,
      now: () => clock
    });
    for (const step of scenario.steps) {
      clock = step.atMs;
      if (step.op === "ingest") {
        const res = await buffer.ingest(step.envelope);
        assert.equal(res.action, step.expect.action, `${scenario.name}: action`);
        if (step.expect.pendingCount !== undefined) {
          assert.equal(res.pendingCount, step.expect.pendingCount, `${scenario.name}: pendingCount`);
        }
        if (step.expect.nextFlushAt !== undefined) {
          assert.equal(res.nextFlushAt, step.expect.nextFlushAt, `${scenario.name}: nextFlushAt`);
        }
        if (step.expect.reason !== undefined) {
          assert.equal(res.reason, step.expect.reason, `${scenario.name}: reason`);
        }
        if (step.expect.messageIds !== undefined) {
          assert.deepEqual(res.batch.messages.map((m) => m.messageId), step.expect.messageIds, `${scenario.name}: messageIds`);
        }
      } else if (step.op === "flushDue") {
        const flushed = await buffer.flushDue(step.atMs);
        assert.equal(flushed.length, step.expect.batchCount, `${scenario.name}: batchCount`);
        if (step.expect.messageIds !== undefined) {
          assert.deepEqual(flushed[0].batch.messages.map((m) => m.messageId), step.expect.messageIds, `${scenario.name}: flushed messageIds`);
        }
        if (step.expect.contextMessageIds !== undefined) {
          assert.deepEqual(flushed[0].batch.contextMessages.map((m) => m.messageId), step.expect.contextMessageIds, `${scenario.name}: contextMessageIds`);
        }
      } else if (step.op === "recordAlert") {
        buffer.recordAlert(step.key, step.priority, step.atMs);
      } else if (step.op === "shouldSuppressAlert") {
        const res = buffer.shouldSuppressAlert(step.key, step.priority, step.atMs);
        assert.equal(res.suppressed, step.expect.suppressed, `${scenario.name}: suppressed`);
        assert.equal(res.escalated, step.expect.escalated, `${scenario.name}: escalated`);
      }
    }
    buffer.dispose();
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
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const key = await crypto.subtle.importKey("raw", base64ToBytes(fixture.keyBase64), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  const wrongKey = await crypto.subtle.importKey("raw", base64ToBytes(fixture.negativeCases.wrongKeyBase64), { name: "AES-GCM" }, false, ["decrypt"]);
  for (const vec of fixture.vectors) {
    const iv = base64ToBytes(vec.ivBase64);
    const aad = enc.encode(vec.aad);
    const encrypted = new Uint8Array(await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad, tagLength: fixture.protocol.tagLengthBits },
      key,
      enc.encode(vec.plaintextJson)
    ));
    assert.equal(bytesToBase64(encrypted), vec.ciphertextBase64, `${vec.name}: ciphertext`);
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

import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_MOBILE_ENVELOPE_BYTES, encryptMobileFrame, sealMobileAlert } from "../src/notifiers/mobile-e2ee-frame.js";

const device = { deviceId: "dev-synthetic-01", e2eeKey: btoa("k".repeat(32)) };
const baseAlert = {
  alertId: "alert-1", sentAt: "2026-01-15T12:00:00.000Z", sourceKind: "email", title: "secret-title", subtitle: "secret-sender",
  body: "", summary: "secret-summary", reason: "secret-reason", accountType: "WORK", priority: 2, groupKey: "conv-1", conversationId: "conv-1"
};
const byteLength = (value) => new TextEncoder().encode(value).length;
const fromBase64 = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

async function open(body) {
  const envelope = JSON.parse(body);
  const key = await crypto.subtle.importKey("raw", fromBase64(device.e2eeKey), { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(envelope.iv), additionalData: new TextEncoder().encode(`v1:${envelope.deviceId}`) },
    key,
    fromBase64(envelope.data)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

async function alertSealedAt(targetBytes) {
  for (let idLength = 1; idLength <= 4; idLength++) {
    const sized = { ...device, deviceId: "d".repeat(idLength) };
    for (let length = 2000; length < 2700; length++) {
      const plainBytes = byteLength(JSON.stringify({
        type: "alert", ...baseAlert, body: "x".repeat(length), categoryId: null, quietHoursOverride: false, isUrgent: false, summarized: false, collapseId: null
      }));
      const overhead = byteLength(JSON.stringify({ v: 1, alg: "AES-256-GCM", deviceId: sized.deviceId, iv: "i".repeat(16), data: "" }));
      if (overhead + Math.ceil((plainBytes + 16) / 3) * 4 === targetBytes) return { alert: { ...baseAlert, body: "x".repeat(length) }, sized };
    }
  }
  throw new Error(`no synthetic alert seals to ${targetBytes} bytes`);
}

test("an envelope of exactly 3800 bytes is sent whole and 3801 bytes becomes a wakeup", async () => {
  const fits = await alertSealedAt(3800);
  const sealed = await sealMobileAlert(fits.alert, fits.sized);
  assert.equal(sealed.frameType, "alert");
  assert.equal(byteLength(sealed.body), 3800);

  const tooLarge = await alertSealedAt(3801);
  assert.equal((await sealMobileAlert(tooLarge.alert, tooLarge.sized)).frameType, "wakeup");
});

test("an oversized wakeup carries no alert text", async () => {
  const sealed = await sealMobileAlert({ ...baseAlert, body: "secret-body".repeat(500) }, device);
  const frame = await open(sealed.body);
  assert.deepEqual(frame, {
    type: "wakeup", alertId: "alert-1", sentAt: baseAlert.sentAt, priority: 2, groupKey: "conv-1", conversationId: "conv-1", reason: "payload_exceeds_limit"
  });
  assert.ok(!JSON.stringify(frame).includes("secret"));
});

test("size is measured in bytes, so multi-byte text splits earlier than its character count suggests", async () => {
  const body = "警".repeat(1000);
  const sealed = await sealMobileAlert({ ...baseAlert, body }, device);
  assert.ok(body.length < 2000);
  assert.equal(sealed.frameType, "wakeup");
  const short = await sealMobileAlert({ ...baseAlert, body: "警報 🚨" }, device);
  assert.equal((await open(short.body)).body, "警報 🚨");
  assert.ok(byteLength(short.body) <= MAX_MOBILE_ENVELOPE_BYTES);
});

test("two pushes of the same alert use different IVs", async () => {
  const first = JSON.parse((await sealMobileAlert(baseAlert, device)).body);
  const second = JSON.parse((await sealMobileAlert(baseAlert, device)).body);
  assert.notEqual(first.iv, second.iv);
  assert.notEqual(first.data, second.data);
});

test("keys that are not 32 bytes and IVs that are not 12 bytes are rejected", async () => {
  for (const e2eeKey of ["", btoa("k".repeat(16)), btoa("k".repeat(33)), "***"]) {
    await assert.rejects(() => sealMobileAlert(baseAlert, { ...device, e2eeKey }), /device key must be/);
  }
  await assert.rejects(() => encryptMobileFrame("{}", { ...device, iv: new Uint8Array(16) }), /iv must be/);
});

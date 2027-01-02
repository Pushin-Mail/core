import { utf8ByteLength } from "../core/notification-format.js";

export const MAX_MOBILE_ENVELOPE_BYTES = 3800;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_LENGTH_BITS = 128;

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeDeviceKey(keyBase64) {
  let binary;
  try {
    binary = atob(String(keyBase64 || ""));
  } catch {
    throw new Error("mobile-e2ee: device key must be base64");
  }
  if (binary.length !== KEY_BYTES) throw new Error("mobile-e2ee: device key must be exactly 32 bytes");
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const text = (value) => (value === undefined || value === null ? "" : String(value));
const optionalText = (value) => text(value) || null;
const integer = (value) => (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0);

export function buildAlertFrame(alert) {
  return {
    type: "alert",
    alertId: text(alert.alertId),
    sentAt: text(alert.sentAt),
    sourceKind: text(alert.sourceKind),
    title: text(alert.title),
    subtitle: text(alert.subtitle),
    body: text(alert.body),
    summary: text(alert.summary),
    reason: text(alert.reason),
    accountType: text(alert.accountType),
    priority: integer(alert.priority),
    categoryId: optionalText(alert.categoryId),
    quietHoursOverride: Boolean(alert.quietHoursOverride),
    isUrgent: Boolean(alert.isUrgent),
    summarized: Boolean(alert.summarized),
    groupKey: optionalText(alert.groupKey),
    conversationId: optionalText(alert.conversationId),
    collapseId: optionalText(alert.collapseId)
  };
}

export function buildWakeupFrame(alert) {
  return {
    type: "wakeup",
    alertId: text(alert.alertId),
    sentAt: text(alert.sentAt),
    priority: integer(alert.priority),
    groupKey: optionalText(alert.groupKey),
    conversationId: optionalText(alert.conversationId),
    reason: "payload_exceeds_limit"
  };
}

export async function encryptMobileFrame(plaintextJson, { deviceId, e2eeKey, iv }) {
  if (!deviceId) throw new Error("mobile-e2ee: deviceId is required");
  if (!(iv instanceof Uint8Array) || iv.length !== IV_BYTES) throw new Error("mobile-e2ee: iv must be exactly 12 bytes");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", decodeDeviceKey(e2eeKey), { name: "AES-GCM" }, false, ["encrypt"]);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: Uint8Array.from(iv), additionalData: encoder.encode(`v1:${deviceId}`), tagLength: TAG_LENGTH_BITS },
    key,
    encoder.encode(plaintextJson)
  );
  return { v: 1, alg: "AES-256-GCM", deviceId, iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(sealed)) };
}

async function sealFrame(frame, device) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const envelope = await encryptMobileFrame(JSON.stringify(frame), { deviceId: device.deviceId, e2eeKey: device.e2eeKey, iv });
  return JSON.stringify(envelope);
}

export async function sealMobileAlert(alert, device) {
  const direct = await sealFrame(buildAlertFrame(alert), device);
  if (utf8ByteLength(direct) <= MAX_MOBILE_ENVELOPE_BYTES) return { frameType: "alert", body: direct };
  return { frameType: "wakeup", body: await sealFrame(buildWakeupFrame(alert), device) };
}

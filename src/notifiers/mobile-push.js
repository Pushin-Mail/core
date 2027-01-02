import { buildMobileAlert } from "../core/alert-history.js";
import { isNtfyTopicUrl, resolveMobilePushTarget } from "../core/mobile-devices.js";
import { sealMobileAlert } from "./mobile-e2ee-frame.js";

const PUSH_TIMEOUT_MS = 10000;
const CHANNEL_HEADERS = {
  unifiedpush: {
    TTL: "86400",
    Urgency: "high",
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream"
  },
  "mobile-e2ee": { "Content-Type": "text/plain" }
};

async function resolveDevice(channel, target, context) {
  if (!target.deviceId) throw new Error(`${channel}: choose a paired phone`);
  let device;
  try {
    device = await resolveMobilePushTarget(context?.env, target.deviceId, context?.tenant);
  } catch {
    throw new Error(`${channel}: could not read this phone's saved key; pair the phone again if this continues`);
  }
  if (!device) throw new Error(`${channel}: this phone is not paired`);
  return device;
}

async function postEnvelope(channel, endpoint, body) {
  let res;
  try {
    res = await fetch(endpoint, { method: "POST", headers: CHANNEL_HEADERS[channel], body, redirect: "manual", signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
  } catch {
    throw new Error(`${channel}: could not reach the phone's push server`);
  }
  await res.body?.cancel().catch(() => void 0);
  if (res.status === 404 || res.status === 410) {
    throw new Error(`${channel}: the phone's push address has expired (${res.status}); open the app on the phone to reconnect`);
  }
  if (!res.ok) throw new Error(`${channel}: the phone's push server returned ${res.status}`);
}

async function sealForDevice(payload, device) {
  const { body } = await sealMobileAlert(buildMobileAlert(payload), device, { canFetch: payload.alertStored === true });
  return body;
}

async function sendToPhone(savedChannel, target, payload, context) {
  const device = await resolveDevice(savedChannel, target, context);
  const channel = device.connectionType || savedChannel;
  if (channel === "mobile-e2ee" && !isNtfyTopicUrl(device.pushEndpoint)) {
    throw new Error("mobile-e2ee: this phone did not register an ntfy topic; use the UnifiedPush channel for it");
  }
  await postEnvelope(channel, device.pushEndpoint, await sealForDevice(payload, device));
}

export const sendUnifiedPush = (target, payload, context) => sendToPhone("unifiedpush", target, payload, context);

export const sendMobileE2ee = (target, payload, context) => sendToPhone("mobile-e2ee", target, payload, context);

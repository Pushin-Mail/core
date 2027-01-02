import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/app.js";
import { buildMobileAlert, listAlerts } from "../src/core/alert-history.js";
import { createMobilePairing, deleteMobileDevice, authenticateDeviceToken, registerMobileDevice } from "../src/core/mobile-devices.js";
import { dispatchNotifications, saveSettings } from "../src/core/settings.js";
import { createMemoryStore } from "../src/core/store.js";
import { triageEnvelope } from "../src/core/triage.js";
import { MAX_MOBILE_ENVELOPE_BYTES, sealMobileAlert } from "../src/notifiers/mobile-e2ee-frame.js";

const TOPIC_URL = "https://ntfy.example.com/synthetic-topic";
const fromBase64 = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
const SECRETS = ["Secret title outage", "sender-name", "sender@example.com", "secret summary", "secret body", "secret-conversation"];

async function decrypt(body, e2eeKey) {
  const envelope = JSON.parse(body);
  const key = await crypto.subtle.importKey("raw", fromBase64(e2eeKey), { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(envelope.iv), additionalData: new TextEncoder().encode(`v1:${envelope.deviceId}`) }, key, fromBase64(envelope.data)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

async function pairPhone(env, pushEndpoint = TOPIC_URL, tenant = "default") {
  const pairing = await createMobilePairing(env, { serverUrl: "https://mail.example.com" }, tenant);
  await registerMobileDevice(env, await authenticateDeviceToken(env, pairing.apiToken), { pushEndpoint });
  return pairing;
}

const createEnv = () => ({ ADMIN_TOKEN: "adm", SECRET_VAULT_KEY: "synthetic", SETTINGS_STORE: createMemoryStore() });

async function captureFetch(fn, respond = () => new Response("ok")) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), ...init }); return respond(String(url)); };
  try { return { calls, result: await fn() }; } finally { globalThis.fetch = realFetch; }
}

const urgentEmail = (body = "secret body") => ({
  source: { kind: "email", provider: "email" }, from: "sender-name <sender@example.com>", subject: "Secret title outage", body, conversation: { id: "secret-conversation" }
});

const sendUrgent = (env, body, settings = {}) => triageEnvelope(urgentEmail(body), env, {
  settings: { maxBodyLength: 20000, summarize: true, rules: { urgentKeywords: ["outage"] }, ...settings }, dispatchNotifications
});

for (const type of ["unifiedpush", "mobile-e2ee"]) {
  test(`${type} sends only ciphertext, and the phone can decrypt the alert`, async () => {
    const env = createEnv();
    const phone = await pairPhone(env);
    await saveSettings(env, { notificationTargets: [{ id: "phone", type, deviceId: phone.deviceId }] });
    const { calls, result } = await captureFetch(() => sendUrgent(env));
    assert.equal(result._meta.dispatch.sent, 1);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.url, TOPIC_URL);
    assert.equal(call.redirect, "manual");
    const request = JSON.stringify([call.url, call.headers, call.body]);
    for (const secret of [...SECRETS, phone.e2eeKey, phone.apiToken]) assert.ok(!request.includes(secret), secret);
    assert.deepEqual(Object.keys(call.headers).sort(), type === "unifiedpush" ? ["Content-Encoding", "Content-Type", "TTL", "Urgency"] : ["Content-Type"]);

    const alert = await decrypt(call.body, phone.e2eeKey);
    const { alerts } = await listAlerts(env, "default");
    const { suppressed: _s, suppressedReason: _r, ...stored } = alerts[0];
    assert.deepEqual(alert, stored);
    assert.equal(alert.body, "secret body");
    assert.equal(alert.subtitle, "sender-name <sender@example.com>");
    assert.equal(alert.conversationId, "secret-conversation");
    assert.equal(alert.isUrgent, true);
  });
}

test("after a phone switches its connection, a saved channel follows it in both directions", async () => {
  const env = createEnv();
  const pairing = await createMobilePairing(env, { serverUrl: "https://mail.example.com" }, "default");
  const device = async (token) => authenticateDeviceToken(env, token);
  const { apiToken } = await registerMobileDevice(env, await device(pairing.apiToken), { pushEndpoint: TOPIC_URL, connectionType: "mobile-e2ee" });
  const connections = {
    unifiedpush: { pushEndpoint: "https://push.example.com/app/synthetic", headers: ["Content-Encoding", "Content-Type", "TTL", "Urgency"] },
    "mobile-e2ee": { pushEndpoint: TOPIC_URL, headers: ["Content-Type"] }
  };
  for (const saved of ["mobile-e2ee", "unifiedpush"]) {
    const targets = [{ id: "phone", type: saved, deviceId: pairing.deviceId }];
    await saveSettings(env, { notificationTargets: targets });
    for (const [connectionType, { pushEndpoint, headers }] of Object.entries(connections)) {
      await registerMobileDevice(env, await device(apiToken), { pushEndpoint, connectionType });
      const { calls, result } = await captureFetch(() => sendUrgent(env));
      assert.equal(result._meta.dispatch.sent, 1, `${saved} -> ${connectionType}`);
      assert.deepEqual(calls.map((call) => [call.url, Object.keys(call.headers).sort()]), [[pushEndpoint, headers]]);
      assert.equal((await decrypt(calls[0].body, pairing.e2eeKey)).body, "secret body");
    }
  }
});

test("reporting a connection type never creates a channel", async () => {
  const env = createEnv();
  const pairing = await createMobilePairing(env, { serverUrl: "https://mail.example.com" }, "default");
  await registerMobileDevice(env, await authenticateDeviceToken(env, pairing.apiToken), { pushEndpoint: TOPIC_URL, connectionType: "mobile-e2ee" });
  const { calls } = await captureFetch(() => sendUrgent(env));
  assert.equal(calls.length, 0);
});

test("a large alert sends a wakeup whose alertId returns the full record to the phone", async () => {
  const env = createEnv();
  const pairing = await createMobilePairing(env, { serverUrl: "https://mail.example.com" }, "default");
  const { apiToken } = await registerMobileDevice(env, await authenticateDeviceToken(env, pairing.apiToken), { pushEndpoint: TOPIC_URL });
  await saveSettings(env, { notificationTargets: [{ type: "unifiedpush", deviceId: pairing.deviceId }] });
  const { calls } = await captureFetch(() => sendUrgent(env, "x".repeat(9000)));
  const wakeup = await decrypt(calls[0].body, pairing.e2eeKey);
  assert.equal(wakeup.type, "wakeup");
  const res = await handleRequest(new Request(`https://mail.example.com/alerts/${wakeup.alertId}`, { headers: { Authorization: `Bearer ${apiToken}` } }), env);
  assert.equal((await res.json()).body.length, 9000);
});

test("without a stored record a large alert is shortened to fit instead of becoming a dead wakeup", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = createEnv();
  const phone = await pairPhone(env);
  const targets = [{ type: "mobile-e2ee", deviceId: phone.deviceId }];
  await saveSettings(env, { notificationTargets: targets });
  const failSave = async () => {
    const realPut = env.SETTINGS_STORE.putJson;
    env.SETTINGS_STORE.putJson = async () => { throw new Error("synthetic outage"); };
    try { return await sendUrgent(env, "x".repeat(9000)); } finally { env.SETTINGS_STORE.putJson = realPut; }
  };
  const sends = [
    failSave,
    () => sendUrgent(env, "警\n\"".repeat(6000), { alertHistory: "off" }),
    () => dispatchNotifications(env, { title: "Reconnect", message: "m".repeat(9000), priority: 1 }),
    () => dispatchNotifications(env, { title: "t".repeat(9000), message: "\u0001".repeat(9000), reason: "r".repeat(9000), summary: "警".repeat(9000) })
  ];
  for (const send of sends) {
    const { calls } = await captureFetch(send);
    assert.ok(new TextEncoder().encode(calls[0].body).length <= MAX_MOBILE_ENVELOPE_BYTES);
    const alert = await decrypt(calls[0].body, phone.e2eeKey);
    assert.equal(alert.type, "alert");
    assert.match(alert.alertId, /^al_/);
    assert.ok(alert.title);
  }
});

test("the longest identifiers still fit in an alert or a wakeup", async () => {
  const env = createEnv();
  const phone = await pairPhone(env);
  const device = { deviceId: phone.deviceId, e2eeKey: phone.e2eeKey };
  for (const char of ["警", "\u0001", "😀", "a"]) {
    const id = char.repeat(400);
    const alert = buildMobileAlert({ title: "t", body: "b".repeat(9000), groupKey: id, conversationId: id, collapseId: id, categoryId: id });
    for (const canFetch of [true, false]) {
      const { body } = await sealMobileAlert(alert, device, { canFetch });
      assert.ok(new TextEncoder().encode(body).length <= MAX_MOBILE_ENVELOPE_BYTES);
      const frame = await decrypt(body, phone.e2eeKey);
      assert.equal(frame.groupKey, alert.groupKey);
      assert.equal(frame.type, canFetch ? "wakeup" : "alert");
    }
  }
});

test("removing a phone stops its alerts without saving settings, and one failing phone does not affect others", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = createEnv();
  const removed = await pairPhone(env);
  const working = await pairPhone(env, "https://push.example.com/working");
  const expired = await pairPhone(env, "https://push.example.com/expired-secret");
  await saveSettings(env, { notificationTargets: [removed, working, expired].map((phone, i) => ({ id: `p${i}`, type: "unifiedpush", deviceId: phone.deviceId })) });
  await deleteMobileDevice(env, removed.deviceId, "default");
  const { calls, result } = await captureFetch(() => sendUrgent(env), (url) => new Response("private detail", { status: url.includes("expired") ? 410 : 200 }));
  assert.deepEqual(calls.map((call) => call.url).sort(), ["https://push.example.com/expired-secret", "https://push.example.com/working"]);
  const [gone, ok, stale] = result._meta.dispatch.results;
  assert.match(gone.error, /not paired/);
  assert.equal(ok.status, "sent");
  assert.match(stale.error, /expired \(410\).*open the app/);
  const output = JSON.stringify(result._meta.dispatch);
  for (const secret of ["push.example.com", "private detail", expired.e2eeKey, ...SECRETS]) assert.ok(!output.includes(secret), secret);
});

test("push failures never reveal the endpoint, and redirects are not followed", async () => {
  const env = createEnv();
  const phone = await pairPhone(env);
  const target = { type: "mobile-e2ee", deviceId: phone.deviceId };
  const test_ = (body) => handleRequest(new Request("https://mail.example.com/test/notify", {
    method: "POST", headers: { Authorization: "Bearer adm" }, body: JSON.stringify(body)
  }), env);
  for (const respond of [() => { throw new Error(`failed ${TOPIC_URL}`); }, () => new Response(null, { status: 302, headers: { Location: "http://10.0.0.1/" } }), () => new Response(TOPIC_URL, { status: 500 })]) {
    const { result, calls } = await captureFetch(() => test_(target), respond);
    assert.equal(result.status, 502);
    assert.equal(calls.length, 1);
    assert.ok(!(await result.text()).includes("ntfy.example.com"));
  }
  const notTopic = await pairPhone(env, "https://push.example.com/a/b");
  const { result } = await captureFetch(() => test_({ ...target, deviceId: notTopic.deviceId }));
  assert.match((await result.json()).message, /did not register an ntfy topic/);
});

test("saved and unsaved targets can be tested, but never for another tenant's phone", async () => {
  const env = createEnv();
  const mine = await pairPhone(env);
  const theirs = await pairPhone(env, TOPIC_URL, { orgId: "org-b" });
  await saveSettings(env, { notificationTargets: [{ id: "mine", type: "unifiedpush", deviceId: mine.deviceId }, { id: "theirs", type: "unifiedpush", deviceId: theirs.deviceId }] });
  const call = (id) => handleRequest(new Request(`https://mail.example.com/test/notify/${id}`, { method: "POST", headers: { Authorization: "Bearer adm" } }), env);
  const ok = await captureFetch(() => call("mine"));
  assert.equal(ok.result.status, 200);
  assert.equal((await decrypt(ok.calls[0].body, mine.e2eeKey)).title, "Test Notification");
  const denied = await captureFetch(() => call("theirs"));
  assert.equal(denied.result.status, 502);
  assert.equal(denied.calls.length, 0);
});

test("both channels are listed, and a phone's endpoint and key never appear in exports", async () => {
  const env = createEnv();
  const phone = await pairPhone(env);
  await saveSettings(env, { notificationTargets: [{ type: "unifiedpush", deviceId: phone.deviceId }] });
  const get = async (path) => (await handleRequest(new Request(`https://mail.example.com${path}`, { headers: { Authorization: "Bearer adm" } }), env)).text();
  const types = JSON.parse(await get("/notifiers")).notifiers.map((n) => n.type);
  assert.ok(types.includes("unifiedpush") && types.includes("mobile-e2ee"));
  assert.equal(types.length, 14);
  const exported = await get("/settings/export");
  assert.ok(exported.includes(phone.deviceId));
  assert.ok(!exported.includes(phone.e2eeKey) && !exported.includes(TOPIC_URL));
});

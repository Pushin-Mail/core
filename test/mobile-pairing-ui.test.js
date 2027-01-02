import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate } from "node:timers";
import { handleRequest } from "../src/app.js";
import { createRbacAuthProvider } from "../src/core/auth-provider.js";
import { PAIRING_TTL_MS } from "../src/core/mobile-devices.js";
import { createMemoryStore } from "../src/core/store.js";
import { settingsMobileDevicesScript } from "../src/ui/mobileDevicesScript.js";
import { encodeQr, settingsQrScript } from "../src/ui/qrEncoder.js";
import { settingsHtml } from "../src/ui/settingsHtml.js";
import { settingsTargetScript } from "../src/ui/targetScript.js";
import { settingsUiHelpers } from "../src/ui/uiHelpers.js";

const ORIGIN = "https://mail.example.com";
const ENDPOINT = "https://push.example.com/up?token=synthetic";
const TOPIC = "https://ntfy.example.com/upAAAAAAAAAAAA";
const START = Date.UTC(2027, 0, 2, 9);

function matches(node, selector) {
  const attribute = selector.match(/^(\w*)\[data-([\w-]+)="(.*)"\]$/);
  if (attribute) {
    const key = attribute[2].replace(/-(\w)/g, (_, letter) => letter.toUpperCase());
    return (!attribute[1] || node.tag === attribute[1]) && node.dataset[key] === attribute[3];
  }
  return selector.startsWith(".") ? node.classList.contains(selector.slice(1)) : node.tag === selector;
}

function createDocument() {
  const byId = new Map();
  const document = { activeElement: null, listeners: {}, addEventListener: (event, fn) => { document.listeners[event] = fn; } };
  const makeNode = (tag = "div") => {
    const classes = new Set();
    const node = {
      tag, children: [], dataset: {}, attributes: {}, text: "", value: "", disabled: false,
      get className() { return [...classes].join(" "); },
      set className(value) { classes.clear(); value.split(" ").filter(Boolean).forEach((name) => classes.add(name)); },
      set innerHTML(_value) { node.children = []; node.text = ""; },
      get textContent() { return node.text + node.children.map((child) => child.textContent).join(" "); },
      set textContent(value) { node.children = []; node.text = value; },
      classList: {
        add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name),
        toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); }
      },
      setAttribute: (key, value) => { node.attributes[key] = value; },
      appendChild: (child) => { node.children.push(child); return child; },
      contains: (other) => node === other || node.children.some((child) => child.contains(other)),
      querySelectorAll: (selector) => node.children.flatMap((child) => [...(matches(child, selector) ? [child] : []), ...child.querySelectorAll(selector)]),
      querySelector: (selector) => node.querySelectorAll(selector)[0] || null,
      focus: () => { document.activeElement = node; },
      scrollIntoView: () => { node.scrolled = true; }
    };
    return node;
  };
  return Object.assign(document, {
    createElement: makeNode,
    createElementNS: (_namespace, tag) => makeNode(tag),
    createTextNode: (text) => Object.assign(makeNode("#text"), { text }),
    querySelector: () => null,
    getElementById: (id) => {
      if (!byId.has(id)) byId.set(id, makeNode());
      return byId.get(id);
    }
  });
}

const PAGE_NAMES = ["document", "window", "apiCall", "el", "mobileDevices", "addQuickTarget", "loadEmailSources", "showCardResult"];

function openPage(t, { env = {}, token = "adm", origin = ORIGIN, confirmed = true, intercept = () => null, setupBroken = false } = {}) {
  mock.timers.enable({ apis: ["Date", "setInterval"], now: START });
  t.after(() => mock.timers.reset());
  const server = { ADMIN_TOKEN: "adm", INGEST_TOKEN: "ing", SECRET_VAULT_KEY: "synthetic-vault-key", SETTINGS_STORE: createMemoryStore(), ...env };
  const document = createDocument();
  const el = document.getElementById;
  el("pairingPanel").appendChild(el("pairingQr"));
  el("pairingPanel").appendChild(el("hidePairingBtn"));
  el("pairPhoneBtn").textContent = "Pair a Phone";
  const requests = [];
  const questions = [];
  const window = {
    location: new URL(`${origin}/settings`), listeners: {},
    addEventListener: (event, fn) => { window.listeners[event] = fn; },
    confirm: (question) => { questions.push(question); return confirmed; }
  };
  const call = async (path, options = {}, bearer = token) => {
    const res = await handleRequest(new Request(new URL(path, ORIGIN), { ...options, headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` } }), server);
    const text = await res.text();
    return { ok: res.ok, status: res.status, data: res.headers.get("Content-Type")?.includes("json") ? JSON.parse(text) : { error: text }, text };
  };
  const apiCall = async (path, options = {}) => {
    const reply = await intercept(path, options) || await call(path, options);
    requests.push({ path, method: options.method || "GET", body: options.body, reply });
    return reply;
  };
  const addQuickTarget = (type, values) => {
    const card = document.createElement("div");
    card.className = "notification-target";
    const picker = Object.assign(document.createElement("select"), { value: type, className: "targetType" });
    const phone = Object.assign(document.createElement("select"), { value: values.deviceId });
    phone.dataset.fieldKey = "deviceId";
    page.fillDeviceSelect(phone, values.deviceId);
    card.appendChild(picker);
    card.appendChild(phone);
    el("targetsContainer").appendChild(card);
    page.updatePhoneChannelHints();
    return card;
  };
  const cardNotes = [];
  const page = new Function(...PAGE_NAMES, `${settingsUiHelpers}\n${settingsTargetScript.replace("const showCardResult", "const unusedCardResult")}\n${settingsQrScript}\n${settingsMobileDevicesScript}
    return { loadPhones, bindMobileDeviceControls, updatePhoneChannelHints, fillDeviceSelect };`)(
    document, window, apiCall, el, [], addQuickTarget,
    async () => { if (setupBroken) throw new Error("offline"); el("sourceVaultBanner").classList.toggle("hidden", Boolean(server.SECRET_VAULT_KEY)); },
    (_card, message) => cardNotes.push(message)
  );
  el("sourceVaultBanner").classList.add("hidden");
  page.bindMobileDeviceControls();
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((resolve) => { setImmediate(resolve); }); };
  const pairing = () => requests.findLast((request) => request.path === "/mobile/pair").reply.data;
  return {
    server, document, window, el, requests, questions, cardNotes, call, settle, pairing,
    updatePhoneChannelHints: page.updatePhoneChannelHints,
    load: async () => page.loadPhones(await apiCall("/mobile/devices")),
    pair: () => el("pairPhoneBtn").onclick(),
    advance: async (ms) => { mock.timers.tick(ms); await settle(); },
    claim: (connectionType) => call("/mobile/pair", { method: "POST", body: JSON.stringify({ pushEndpoint: TOPIC, name: "Synthetic phone", connectionType }) }, pairing().apiToken),
    connectThrough: (bearer, connectionType) => call("/mobile/pair", { method: "POST", body: JSON.stringify({ pushEndpoint: connectionType === "unifiedpush" ? ENDPOINT : TOPIC, connectionType }) }, bearer),
    shown: (id) => !el(id).classList.contains("hidden"),
    status: () => el("phoneStatus").textContent,
    rowButton: (label) => el("phoneList").querySelectorAll("button").find((btn) => btn.textContent === label)
  };
}

const nothingSecretLeft = (page) => {
  assert.equal(page.el("pairingQr").children.length, 0);
  assert.equal(page.shown("pairingPanel"), false);
  assert.equal(page.el("pairingCountdown").textContent, "");
};

test("an admin pairs a phone from the QR code and is led to add it as a channel", async (t) => {
  const page = openPage(t);
  await page.load();
  assert.equal(page.shown("pairPhoneBtn"), true);
  await page.pair();
  const payload = page.pairing();
  assert.equal(JSON.parse(page.requests.find((request) => request.path === "/mobile/pair").body).serverUrl, ORIGIN);
  const svg = page.el("pairingQr").children[0];
  const drawn = new Set(svg.children[1].attributes.d.match(/M\d+ \d+/g));
  const { modules } = encodeQr(JSON.stringify(payload));
  const expected = modules.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x + 4} ${y + 4}`] : [])));
  assert.deepEqual(drawn, new Set(expected));
  assert.match(svg.attributes["aria-label"], /pairing a phone/);
  for (const secret of [payload.apiToken, payload.e2eeKey, payload.deviceId]) assert.equal(JSON.stringify(svg.attributes).includes(secret), false);
  assert.equal(page.el("pairingCountdown").textContent, "Expires in 10:00");
  assert.equal(page.document.activeElement, page.el("hidePairingBtn"));
  assert.equal(page.shown("pairPhoneBtn"), false);

  assert.equal((await page.claim()).status, 200);
  await page.advance(3000);
  nothingSecretLeft(page);
  assert.match(page.status(), /Synthetic phone is paired\..*add it as a notification channel/);
  assert.equal(page.document.activeElement, page.el("phonesHeading"));
  assert.equal((await page.claim()).status, 401);

  const hint = page.el("phoneList").querySelector(".phone-channel-hint");
  assert.equal(hint.classList.contains("hidden"), false);
  await page.rowButton("Add with UnifiedPush").onclick();
  assert.equal(hint.classList.contains("hidden"), true);
  assert.match(page.cardNotes[0], /Save All Settings/);
  const polls = page.requests.length;
  await page.advance(60000);
  assert.equal(page.requests.length, polls);
});

test("a phone that reports its connection gets one button, which adds the channel for the connection it uses now", async (t) => {
  for (const [reported, switched] of [["mobile-e2ee", "unifiedpush"], ["unifiedpush", "mobile-e2ee"], ["mobile-e2ee", null]]) {
    const page = openPage(t);
    await page.load();
    await page.pair();
    const token = (await page.claim("mobile-e2ee")).data.apiToken;
    await page.connectThrough(token, reported);
    await page.advance(3000);
    const buttons = page.el("phoneList").querySelectorAll("button").map((btn) => btn.textContent);
    assert.deepEqual(buttons, ["Remove", "Add as notification channel"]);
    assert.match(page.el("phoneList").textContent, reported === "unifiedpush" ? /through a UnifiedPush app/ : /through its built-in connection/);
    if (switched) await page.connectThrough(token, switched);
    const button = page.rowButton("Add as notification channel");
    await Promise.all([button.onclick(), button.onclick()]);
    const cards = page.el("targetsContainer").querySelectorAll(".notification-target");
    assert.deepEqual(cards.map((card) => card.querySelector(".targetType").value), [switched || reported]);
    assert.equal(page.el("phoneList").querySelector(".phone-switched-note").classList.contains("hidden"), true);
    mock.timers.reset();
  }
});

test("with an unknown connection both channels are offered, and a type reported before the click wins", async (t) => {
  for (const [reported, expected] of [[undefined, "unifiedpush"], ["mobile-e2ee", "mobile-e2ee"]]) {
    const page = openPage(t);
    await page.load();
    await page.pair();
    const token = (await page.claim()).data.apiToken;
    await page.advance(3000);
    assert.ok(page.rowButton("Add with built-in connection"));
    await page.connectThrough(token, reported);
    await page.rowButton("Add with UnifiedPush").onclick();
    assert.equal(page.el("targetsContainer").querySelector(".targetType").value, expected);
    mock.timers.reset();
  }
});

test("a channel added for another connection is explained, and a phone removed meanwhile is not added", async (t) => {
  const page = openPage(t);
  await page.load();
  await page.pair();
  const token = (await page.claim("mobile-e2ee")).data.apiToken;
  await page.advance(3000);
  await page.rowButton("Add as notification channel").onclick();
  await page.connectThrough(token, "unifiedpush");
  await page.load();
  page.updatePhoneChannelHints();
  const row = page.el("phoneList");
  assert.equal(row.querySelector(".phone-channel-hint").classList.contains("hidden"), true);
  assert.equal(row.querySelector(".phone-switched-note").classList.contains("hidden"), false);
  assert.match(row.querySelector(".phone-switched-note").textContent, /Alerts follow the connection the phone uses now/);

  page.el("targetsContainer").innerHTML = "";
  page.updatePhoneChannelHints();
  await page.call(`/mobile/devices/${page.pairing().deviceId}`, { method: "DELETE" });
  await page.rowButton("Add as notification channel").onclick();
  assert.match(page.status(), /is no longer paired/);
  assert.equal(page.el("targetsContainer").children.length, 0);
});

test("an expired code leaves the page and a new one can be shown", async (t) => {
  const page = openPage(t);
  await page.load();
  await page.pair();
  const first = page.pairing();
  await page.advance(PAIRING_TTL_MS - 1000);
  assert.equal(page.el("pairingCountdown").textContent, "Expires in 0:01");
  await page.advance(1000);
  nothingSecretLeft(page);
  assert.match(page.status(), /code expired/);
  assert.equal((await page.claim()).status, 401);
  await page.advance(3000);
  assert.equal(page.el("phoneList").children.length, 0);
  assert.equal(page.shown("pairPhoneBtn"), true);
  await page.pair();
  assert.notEqual(page.pairing().deviceId, first.deviceId);
  assert.equal(page.shown("pairingPanel"), true);
});

test("a claim that shows up just after expiry is still reported", async (t) => {
  let hideClaim = true;
  const page = openPage(t, { intercept: (path, options) => (hideClaim && path === "/mobile/devices" && !options.method ? { ok: true, status: 200, data: { devices: [], canManage: true } } : null) });
  await page.load();
  await page.pair();
  await page.advance(PAIRING_TTL_MS - 2000);
  assert.equal((await page.claim()).status, 200);
  await page.advance(5000);
  assert.match(page.status(), /code expired/);
  hideClaim = false;
  await page.advance(3000);
  assert.match(page.status(), /Synthetic phone is paired/);
});

test("hiding the code or leaving the page removes it", async (t) => {
  const page = openPage(t);
  await page.load();
  await page.pair();
  page.el("hidePairingBtn").onclick();
  nothingSecretLeft(page);
  assert.match(page.status(), /still works until it expires/);
  assert.equal(page.shown("pairPhoneBtn"), true);
  await page.pair();
  assert.equal(page.el("pairingQr").children.length, 1);
  page.window.listeners.pagehide();
  nothingSecretLeft(page);
});

test("removing a phone asks first, then cuts it off", async (t) => {
  const page = openPage(t);
  await page.load();
  await page.pair();
  const token = (await page.claim()).data.apiToken;
  await page.advance(3000);
  await page.rowButton("Add with built-in connection").onclick();
  page.window.confirm = (question) => { page.questions.push(question); return false; };
  await page.rowButton("Remove").onclick();
  assert.match(page.questions[0], /Remove Synthetic phone\?/);
  assert.equal((await page.call("/alerts", {}, token)).status, 200);
  page.window.confirm = () => true;
  await page.rowButton("Remove").onclick();
  assert.equal((await page.call("/alerts", {}, token)).status, 401);
  assert.equal(page.el("phoneList").children.length, 0);
  assert.match(page.status(), /app on the phone is not told.*about a minute.*Notification Targets/);
});

test("cancelling a waiting pairing hides its code and stops it working", async (t) => {
  const page = openPage(t);
  await page.load();
  await page.pair();
  await page.settle();
  await page.rowButton("Cancel").onclick();
  nothingSecretLeft(page);
  assert.equal(page.status(), "Pairing cancelled.");
  assert.equal((await page.claim()).status, 401);
});

test("a failed removal keeps the phone listed and says so", async (t) => {
  let failure = null;
  const page = openPage(t, { intercept: (_path, options) => {
    if (options.method !== "DELETE" || !failure) return null;
    if (failure === "offline") throw new Error("offline");
    return { ok: false, status: failure, data: {} };
  } });
  await page.load();
  await page.pair();
  await page.claim();
  await page.advance(3000);
  for (const [next, message] of [["offline", /Could not reach the server/], [500, /Could not remove Synthetic phone/], [401, /sign in again/], [403, /HTTPS proxy, set PUBLIC_URL to https:\/\/mail\.example\.com on/]]) {
    failure = next;
    await page.rowButton("Remove").onclick();
    assert.match(page.status(), message);
    assert.ok(page.rowButton("Remove"));
  }
});

test("a missing vault key leads to the setup steps, and plain HTTP explains itself", async (t) => {
  const page = openPage(t, { env: { SECRET_VAULT_KEY: "" } });
  await page.load();
  await page.pair();
  assert.equal(page.shown("phoneVaultNotice"), true);
  assert.equal(page.status(), "");
  await page.el("phoneVaultBtn").onclick();
  assert.equal(page.document.activeElement, page.el("sourceVaultBanner"));
  page.server.SECRET_VAULT_KEY = "synthetic-vault-key";
  await page.el("phoneVaultBtn").onclick();
  assert.equal(page.shown("phoneVaultNotice"), false);
  assert.match(page.status(), /Click Pair a Phone/);
  mock.timers.reset();
  const insecure = openPage(t, { origin: "http://mail.example.com" });
  await insecure.load();
  assert.equal(insecure.shown("phoneHttpsNote"), true);
  assert.equal(insecure.shown("pairPhoneBtn"), false);
});

test("members see the list without pairing or remove buttons", async (t) => {
  const AUTH_PROVIDER = createRbacAuthProvider({
    verify: async (request) => ({ userId: "synthetic", principal: { id: "synthetic" }, roles: [request.headers.get("Authorization").slice(7)], tenant: { orgId: "acme" } })
  });
  const admin = openPage(t, { env: { AUTH_PROVIDER }, token: "org_admin" });
  await admin.load();
  await admin.pair();
  await admin.claim();
  await admin.advance(3000);
  assert.ok(admin.rowButton("Remove"));
  mock.timers.reset();
  const member = openPage(t, { env: admin.server, token: "member" });
  await member.load();
  assert.match(member.el("phoneList").textContent, /Synthetic phone/);
  assert.equal(member.rowButton("Remove"), undefined);
  assert.equal(member.shown("pairPhoneBtn"), false);
  assert.equal(member.shown("phoneMemberNote"), true);
  mock.timers.reset();
  const viewer = openPage(t, { env: admin.server, token: "viewer" });
  await viewer.load();
  assert.match(viewer.el("phoneListEmpty").textContent, /Could not load/);
  assert.equal(viewer.shown("pairPhoneBtn"), false);
});

test("an unreadable pairing reply shows an error instead of a code", async (t) => {
  for (const data of [{}, { type: "pairing" }, { error: "<html>" }]) {
    const page = openPage(t, { intercept: (path) => (path === "/mobile/pair" ? { ok: true, status: 201, data } : null) });
    await page.load();
    await page.pair();
    nothingSecretLeft(page);
    assert.match(page.status(), /Could not create a pairing code/);
    mock.timers.reset();
  }
});

test("pairing stays on the server's own origin and out of settings and exports", async (t) => {
  const page = openPage(t);
  await page.load();
  await page.pair();
  const { apiToken, e2eeKey } = page.pairing();
  await page.claim();
  await page.advance(3000);
  for (const { path } of page.requests) assert.match(path, /^\/mobile\//);
  for (const path of ["/settings", "/settings/export"]) {
    const { text } = await page.call(path);
    assert.equal(text.includes(apiToken) || text.includes(e2eeKey), false);
  }
  assert.doesNotMatch(settingsMobileDevicesScript, /localStorage|sessionStorage|console\.|fetch\(|history\./);
  assert.doesNotMatch(settingsHtml, /<(script|link|img|iframe)[^>]+(src|href)="(https?:)?\/\//);
});

function holdReplies(shouldHold) {
  const held = [];
  return {
    held,
    intercept: (path, options) => (shouldHold(path, options, held.length) ? new Promise((resolve) => { held.push(resolve); }) : null)
  };
}

test("an older phone list that arrives late cannot undo a claim", async (t) => {
  let holdNext = false;
  const gate = holdReplies((path, options) => {
    const hold = holdNext && path === "/mobile/devices" && !options.method;
    if (hold) holdNext = false;
    return hold;
  });
  const page = openPage(t, { intercept: gate.intercept });
  await page.load();
  holdNext = true;
  await page.pair();
  const stale = await page.call("/mobile/devices");
  assert.equal(stale.data.devices[0].status, "pending");
  await page.claim();
  await page.advance(3000);
  assert.ok(page.rowButton("Remove"));
  gate.held[0](stale);
  await page.settle();
  assert.ok(page.rowButton("Remove"));
  assert.equal(page.rowButton("Cancel"), undefined);
});

test("a pairing reply that arrives after leaving, or after it expired, never shows a code", async (t) => {
  const interruptions = {
    left: (page) => page.window.listeners.pagehide(),
    reloaded: (page) => page.load(),
    expired: (page) => page.advance(PAIRING_TTL_MS)
  };
  for (const [name, interrupt] of Object.entries(interruptions)) {
    const gate = holdReplies((path) => path === "/mobile/pair");
    const page = openPage(t, { intercept: gate.intercept });
    await page.load();
    const pairing = page.pair();
    await page.settle();
    const reply = await page.call("/mobile/pair", { method: "POST", body: JSON.stringify({ serverUrl: ORIGIN }) });
    await interrupt(page);
    gate.held[0](reply);
    await pairing;
    nothingSecretLeft(page);
    assert.equal(page.shown("pairPhoneBtn"), true, name);
    mock.timers.reset();
  }
});

test("a failed key check never claims that the key is set", async (t) => {
  const offline = openPage(t, { env: { SECRET_VAULT_KEY: "" }, intercept: (path) => { if (path === "/sources") throw new Error("offline"); return null; } });
  const broken = async (page, message) => {
    await page.load();
    await page.pair();
    await page.el("phoneVaultBtn").onclick();
    assert.match(page.status(), message);
    assert.equal(page.shown("phoneVaultNotice"), true);
  };
  await broken(offline, /Could not reach the server/);
  mock.timers.reset();
  await broken(openPage(t, { env: { SECRET_VAULT_KEY: "" }, setupBroken: true }), /Could not load the setup steps/);
});

test("a removal that fails after cutting the phone off counts as removed, and its channel keeps its phone", async (t) => {
  const page = openPage(t, { intercept: async (path, options) => {
    if (options.method !== "DELETE") return null;
    await page.call(path, options);
    return { ok: false, status: 500, data: {} };
  } });
  await page.load();
  await page.pair();
  await page.claim();
  await page.advance(3000);
  const { deviceId } = page.pairing();
  await page.rowButton("Add with UnifiedPush").onclick();
  const select = page.el("targetsContainer").querySelector('select[data-field-key="deviceId"]');
  const labels = () => select.children.map((option) => option.textContent);
  assert.deepEqual(labels(), ["Choose a phone", "Synthetic phone"]);
  await page.rowButton("Remove").onclick();
  assert.match(page.status(), /was removed/);
  assert.equal(select.value, deviceId);
  assert.deepEqual(labels(), ["No paired phones yet", "Phone no longer paired"]);
});

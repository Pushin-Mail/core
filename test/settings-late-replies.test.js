import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate } from "node:timers";
import { handleRequest } from "../src/app.js";
import { createMemoryStore } from "../src/core/store.js";

const ORIGIN = "https://mail.example.com";
const VOID_TAGS = new Set(["input", "br", "link", "meta", "img", "hr"]);
const camel = (name) => name.replace(/-(\w)/g, (_, letter) => letter.toUpperCase());

function matchesOne(node, selector) {
  const [, tag, id, classes, attributes] = selector.match(/^([\w-]*)(?:#([\w-]+))?((?:\.[\w-]+)*)((?:\[[^\]]+\])*)$/);
  return (!tag || node.tag === tag) && (!id || node.id === id)
    && classes.split(".").filter(Boolean).every((name) => node.classList.contains(name))
    && [...attributes.matchAll(/\[data-([\w-]+)(?:="([^"]*)")?\]/g)].every(([, key, value]) => camel(key) in node.dataset && (value === undefined || node.dataset[camel(key)] === value));
}

function makeNode(tag = "div") {
  const classes = new Set();
  let text = "";
  const node = {
    tag, id: "", children: [], dataset: {}, style: {}, listeners: {}, parentNode: null, value: "", disabled: false, checked: false,
    get className() { return [...classes].join(" "); },
    set className(names) { classes.clear(); names.split(/\s+/).filter(Boolean).forEach((name) => classes.add(name)); },
    classList: {
      add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name),
      toggle: (name, on = !classes.has(name)) => { if (on) classes.add(name); else classes.delete(name); }
    },
    get textContent() { return text + node.children.map((child) => child.textContent).join(" "); },
    set textContent(value) { node.children = []; text = String(value); },
    set innerHTML(html) { node.textContent = ""; parseInto(node, html); },
    get firstChild() { return node.children[0]; },
    get parentElement() { return node.parentNode; },
    get previousElementSibling() { return node.parentNode?.children[node.parentNode.children.indexOf(node) - 1]; },
    get nextElementSibling() { return node.parentNode?.children[node.parentNode.children.indexOf(node) + 1]; },
    get nextSibling() { return node.nextElementSibling; },
    setAttribute: (key, value) => { if (key.startsWith("data-")) node.dataset[camel(key.slice(5))] = value; else if (key === "class") node.className = value; else node[key] = value; },
    insertBefore: (child, reference) => {
      child.remove?.();
      child.parentNode = node;
      node.children.splice(reference ? node.children.indexOf(reference) : node.children.length, 0, child);
      return child;
    },
    appendChild: (child) => node.insertBefore(child),
    prepend: (child) => node.insertBefore(child, node.children[0]),
    remove: () => { if (node.parentNode) node.parentNode.children.splice(node.parentNode.children.indexOf(node), 1); node.parentNode = null; },
    descendants: () => node.children.flatMap((child) => [child, ...child.descendants()]),
    querySelectorAll: (selector) => node.descendants().filter((child) => selector.split(",").some((part) => matchesOne(child, part.trim().split(/\s+/).at(-1)))),
    querySelector: (selector) => node.querySelectorAll(selector)[0] || null,
    addEventListener: (event, fn) => { (node.listeners[event] ||= []).push(fn); },
    contains: (other) => node === other || node.descendants().includes(other),
    focus() {}, scrollIntoView() {}, click: () => node.onclick?.()
  };
  return node;
}

function parseInto(root, html) {
  const open = [root];
  for (const [, closing, tag, attributes, text] of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g)) {
    if (text?.trim()) open.at(-1).appendChild(Object.assign(makeNode("#text"), { textContent: text.trim() }));
    if (!tag) continue;
    if (closing) {
      const index = open.findLastIndex((node) => node.tag === tag);
      if (index > 0) open.length = index;
      continue;
    }
    const node = makeNode(tag);
    for (const [, key, value] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) node.setAttribute(key, value ?? true);
    open.at(-1).appendChild(node);
    if (!VOID_TAGS.has(tag)) open.push(node);
  }
}

const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((resolve) => { setImmediate(resolve); }); };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

async function openSettings(t) {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  t.after(() => mock.timers.reset());
  const server = { ADMIN_TOKEN: "synthetic-admin", INGEST_TOKEN: "synthetic-ingest", DISABLE_UPDATE_CHECK: "true", SETTINGS_STORE: createMemoryStore() };
  const request = (path, options = {}) => handleRequest(new Request(new URL(path, ORIGIN), { ...options, headers: { "Content-Type": "application/json", Accept: "application/json", ...options.headers, "X-Admin-Token": "synthetic-admin" } }), server);
  const html = await (await request("/settings", { headers: { Accept: "text/html" } })).text();
  const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]).join("\n");
  const body = makeNode("body");
  parseInto(body, html.slice(html.indexOf("<body")).replace(/<script[\s\S]*?<\/script>/g, ""));
  const document = {
    body, activeElement: null, createElement: makeNode, createElementNS: (_namespace, tag) => makeNode(tag),
    createTextNode: (text) => Object.assign(makeNode("#text"), { textContent: text }), addEventListener() {},
    getElementById: (id) => body.descendants().find((node) => node.id === id) || null,
    querySelector: body.querySelector, querySelectorAll: body.querySelectorAll
  };
  const window = { location: new URL(`${ORIGIN}/settings`), crypto: globalThis.crypto, addEventListener() {}, confirm: () => true, history: { replaceState() {} } };
  new Function("window", await (await request("/settings/form-state.js")).text())(window);
  const requests = [];
  const held = [];
  const replies = [];
  const fetchPage = async (url, options) => {
    const path = new URL(url).pathname;
    const entry = { path, method: options.method || "GET", body: options.body && JSON.parse(options.body) };
    requests.push(entry);
    const rule = replies.find((reply) => reply.path === path && reply.method === entry.method);
    const data = rule && (rule.data.length > 1 ? rule.data.shift() : rule.data[0]);
    const reply = rule ? (Array.isArray(data) ? json(data[1], data[0]) : json(data)) : await request(path, options);
    if (held.some((hold) => hold.path === path && hold.method === entry.method && hold.take())) await new Promise((resolve, reject) => {
      entry.release = async () => { resolve(); await settle(); };
      entry.fail = async () => { reject(new Error("offline")); await settle(); };
    });
    return reply;
  };
  new Function("window", "document", "fetch", "navigator", "sessionStorage", "alert", "FileReader", code)(window, document, fetchPage, {}, { getItem: () => null, removeItem() {} }, (message) => assert.fail(message), class { readAsText(text) { this.result = text; this.onload(); } });
  await settle();
  const el = (id) => document.getElementById(id);
  return {
    el, request, settle,
    hold: (method, path, count = 1) => held.push({ method, path, take: () => count-- > 0 }),
    reply: (method, path, ...data) => replies.unshift({ method, path, data }),
    sent: (method, path) => requests.filter((entry) => entry.method === method && entry.path === path),
    click: async (id) => { el(id).onclick(); await settle(); },
    pick: async (label) => { el("sourceProviderPills").querySelectorAll("button").find((button) => button.textContent === label).onclick(); await settle(); },
    type: (id, value) => {
      el(id).value = value;
      el(id).oninput?.();
      for (const listener of el("settingsArea").listeners.input) listener({ target: { id, closest: (selector) => (selector.startsWith("#") ? null : el(id)) } });
    },
    advance: async (ms) => { mock.timers.tick(ms); await settle(); }
  };
}

test("an edit made while settings are saving stays unsaved and is sent by the next save", async (t) => {
  const page = await openSettings(t);
  page.type("urgentKeywords", "first");
  page.hold("POST", "/settings");
  await page.click("saveSettings");
  page.type("urgentKeywords", "second");
  page.type("aiModels", "synthetic-model");
  page.el("cascadeEnabled").checked = true;
  page.el("cascadeEnabled").onchange();
  await page.sent("POST", "/settings")[0].release();
  assert.equal(page.el("dirtyBadge").textContent, "Unsaved changes");
  assert.match(page.el("saveToast").textContent, /newer changes/);
  await page.click("saveSettings");
  const last = page.sent("POST", "/settings").at(-1).body;
  assert.match(JSON.stringify(last.rules.urgentKeywords), /second/);
  assert.equal(last.aiModels, "synthetic-model");
  assert.equal(last.cascade?.enabled, true);
  assert.equal(page.el("dirtyBadge").textContent, "Saved");
});

test("two saves never overlap, so the older one cannot land last", async (t) => {
  const page = await openSettings(t);
  page.type("urgentKeywords", "first");
  page.hold("POST", "/settings");
  await page.click("saveSettings");
  page.type("urgentKeywords", "second");
  await page.click("stickySaveBtn");
  assert.equal(page.sent("POST", "/settings").length, 1);
  await page.sent("POST", "/settings")[0].release();
  assert.equal(page.sent("POST", "/settings").length, 2);
  assert.match(JSON.stringify(page.sent("POST", "/settings")[1].body.rules.urgentKeywords), /second/);
  assert.equal(page.el("dirtyBadge").textContent, "Saved");
});

test("a save that fails on the way does not block the next one, and other writes wait for it", async (t) => {
  const page = await openSettings(t);
  page.type("urgentKeywords", "first");
  page.hold("POST", "/settings");
  const failed = page.el("saveSettings").onclick().catch((error) => error.message);
  await page.settle();
  page.el("updatePrompt").onclick();
  page.el("resetSettings").onclick();
  page.el("importFileInput").files = ["{}"];
  page.el("importFileInput").onchange();
  await page.settle();
  const others = () => page.sent("POST", "/settings/reset").length + page.sent("POST", "/settings/import").length;
  assert.equal(page.sent("POST", "/settings").length + others(), 1);
  await page.sent("POST", "/settings")[0].fail();
  assert.equal(await failed, "offline");
  assert.equal(page.sent("POST", "/settings").length, 2);
  assert.equal(others(), 2);
});

test("a rejected key is cleared even when it was pasted with spaces", async (t) => {
  const page = await openSettings(t);
  page.type("aiApiKey", " synthetic-key ");
  page.reply("POST", "/settings", { settings: { aiApiKey: "" } });
  await page.click("saveSettings");
  assert.equal(page.el("aiApiKey").value, "");
});

test("a key typed while another is being saved is not cleared", async (t) => {
  const page = await openSettings(t);
  page.type("aiApiKey", "synthetic-key-1");
  page.reply("POST", "/settings", { settings: { aiApiKey: "" } });
  page.hold("POST", "/settings");
  await page.click("saveSettings");
  page.type("aiApiKey", "synthetic-key-2");
  await page.sent("POST", "/settings")[0].release();
  assert.equal(page.el("aiApiKey").value, "synthetic-key-2");
});

test("a mailbox list that arrives late does not replace a newer one", async (t) => {
  const page = await openSettings(t);
  const mailbox = { id: "src-1", email: "ann@example.com", label: "Synthetic mailbox", status: "active" };
  page.reply("GET", "/sources", { sources: [mailbox], vaultReady: true }, { sources: [], vaultReady: true });
  page.hold("GET", "/sources");
  await page.click("sourceVaultCheckBtn");
  const late = page.sent("GET", "/sources").at(-1);
  page.el("sourceVaultCheckBtn").disabled = false;
  await page.click("sourceVaultCheckBtn");
  await late.release();
  assert.equal(page.el("connectedSourcesList").textContent.includes("Synthetic mailbox"), false);
  assert.equal(page.el("qsStep3").classList.contains("done"), false);
});

test("a mailbox list still appears when a newer request fails first", async (t) => {
  const page = await openSettings(t);
  page.reply("GET", "/sources", { sources: [{ id: "src-1", email: "ann@example.com", label: "Synthetic mailbox", status: "active" }], vaultReady: true }, [500, {}]);
  page.hold("GET", "/sources");
  await page.click("sourceVaultCheckBtn");
  const first = page.sent("GET", "/sources").at(-1);
  await page.click("sourceVaultCheckBtn");
  await first.release();
  assert.match(page.el("connectedSourcesList").textContent, /Synthetic mailbox/);
});

test("text typed and apps saved while a request is on its way are kept", async (t) => {
  const page = await openSettings(t);
  await page.pick("Outlook");
  page.reply("POST", "/sources/oauth-apps", { oauthApps: { ms_graph: { configured: true, clientIdPreview: "synthetic" } } });
  page.reply("POST", "/sources/connect", {});
  page.hold("GET", "/sources/catalog");
  await page.click("sourceVaultCheckBtn");
  for (const [button, input, path] of [["sourceSaveOAuthAppBtn", "sourceOAuthClientIdInput", "/sources/oauth-apps"], ["sourceClearOAuthAppBtn", "sourceOAuthClientIdInput", "/sources/oauth-apps"], ["sourceConnectBtn", "sourcePasswordInput", "/sources/connect"]]) {
    page.hold("POST", path);
    page.el(input).value = "synthetic-1";
    await page.click(button);
    page.el(input).value = "synthetic-2";
    await page.sent("POST", path).at(-1).release();
    assert.equal(page.el(input).value, "synthetic-2", button);
    if (button === "sourceSaveOAuthAppBtn") {
      const configured = page.el("sourceSignInCard").textContent;
      await page.sent("GET", "/sources/catalog").at(-1).release();
      assert.equal(page.el("sourceSignInCard").textContent, configured);
    }
  }
});

test("a provider list requested before a sign-in app was removed does not bring it back", async (t) => {
  const page = await openSettings(t);
  await page.pick("Outlook");
  const removed = page.el("sourceSignInCard").textContent;
  const catalog = await (await page.request("/sources/catalog")).json();
  page.reply("GET", "/sources/catalog", { ...catalog, oauthApps: { ms_graph: { configured: true, clientIdPreview: "synthetic" } } });
  page.reply("POST", "/sources/oauth-apps", { oauthApps: {} });
  await page.click("sourceVaultCheckBtn");
  assert.notEqual(page.el("sourceSignInCard").textContent, removed);
  page.hold("GET", "/sources/catalog");
  await page.click("sourceVaultCheckBtn");
  await page.click("sourceClearOAuthAppBtn");
  const afterRemoval = page.el("sourceSignInCard").textContent;
  await page.sent("GET", "/sources/catalog").at(-1).release();
  assert.equal(page.el("sourceSignInCard").textContent, afterRemoval);
});

test("a lookup for an address that has changed, or a provider picked meanwhile, is ignored", async (t) => {
  for (const change of [(page) => page.type("sourceEmailInput", "ann@other.example"), (page) => page.pick("Apple iCloud Mail")]) {
    const page = await openSettings(t);
    page.type("sourceEmailInput", "ann@example.com");
    page.reply("POST", "/sources/discover", { matched: true, providerId: "gmail" });
    page.hold("POST", "/sources/discover");
    await page.click("sourceDetectBtn");
    await change(page);
    const before = page.el("sourceCardTitle").textContent;
    await page.sent("POST", "/sources/discover")[0].release();
    assert.equal(page.el("sourceCardTitle").textContent, before);
    mock.timers.reset();
  }
});

async function startDeviceSignIn(page) {
  page.reply("POST", "/sources/oauth/ms_graph/device/start", { flowId: "flow-1", userCode: "CODE-1", interval: 5 }, { flowId: "flow-2", userCode: "CODE-2", interval: 5 });
  await page.pick("Outlook");
  page.el("sourceAuthModeTabs").querySelectorAll("button").find((button) => button.textContent === "Sign in with a code").onclick();
  await page.click("sourceOAuthActionBtn");
}

test("a late answer about an old sign-in code neither stops nor ends the new one", async (t) => {
  for (const status of ["expired", "authorized"]) {
    const page = await openSettings(t);
    page.reply("POST", "/sources/oauth/ms_graph/device/poll", { status }, { status: "pending" });
    page.hold("POST", "/sources/oauth/ms_graph/device/poll");
    await startDeviceSignIn(page);
    await page.advance(5000);
    const late = page.sent("POST", "/sources/oauth/ms_graph/device/poll")[0];
    await page.click("sourceOAuthActionBtn");
    assert.equal(page.el("sourceDeviceCode").textContent, "CODE-2");
    const lists = page.sent("GET", "/sources").length;
    await late.release();
    assert.match(page.el("sourceDeviceStatus").textContent, /Waiting/);
    assert.equal(page.el("sourceDeviceBox").classList.contains("hidden"), false);
    assert.equal(page.sent("GET", "/sources").length > lists, status === "authorized");
    await page.advance(5000);
    assert.equal(page.sent("POST", "/sources/oauth/ms_graph/device/poll").at(-1).body.flowId, "flow-2");
    mock.timers.reset();
  }
});

test("looking up another address or reconnecting another mailbox ends the sign-in code", async (t) => {
  const mailbox = { id: "src-1", providerId: "gmail", authMode: "oauth_pkce", email: "ann@example.com", label: "Synthetic mailbox", status: "active" };
  for (const leave of [
    (page) => { page.type("sourceEmailInput", "ann@example.com"); return page.click("sourceDetectBtn"); },
    (page) => { page.el("connectedSourcesList").querySelectorAll("button").find((button) => button.textContent === "Reconnect").onclick(); return page.settle(); }
  ]) {
    const page = await openSettings(t);
    page.reply("GET", "/sources", { sources: [mailbox], vaultReady: true });
    page.reply("POST", "/sources/discover", { matched: true, providerId: "gmail" });
    page.reply("POST", "/sources/oauth/gmail/start", {});
    await page.click("sourceVaultCheckBtn");
    await startDeviceSignIn(page);
    assert.equal(page.el("sourceDeviceBox").classList.contains("hidden"), false);
    await leave(page);
    assert.equal(page.el("sourceDeviceBox").classList.contains("hidden"), true);
    await page.advance(20000);
    assert.equal(page.sent("POST", "/sources/oauth/ms_graph/device/poll").length, 0);
    mock.timers.reset();
  }
});

test("a slow sign-in check is not sent again, and a code that arrives after leaving is not shown", async (t) => {
  const page = await openSettings(t);
  page.reply("POST", "/sources/oauth/ms_graph/device/poll", { status: "pending" });
  page.hold("POST", "/sources/oauth/ms_graph/device/poll");
  await startDeviceSignIn(page);
  await page.advance(5000);
  await page.advance(5000);
  assert.equal(page.sent("POST", "/sources/oauth/ms_graph/device/poll").length, 1);
  await page.sent("POST", "/sources/oauth/ms_graph/device/poll")[0].fail();
  await page.advance(5000);
  assert.equal(page.sent("POST", "/sources/oauth/ms_graph/device/poll").length, 2);

  page.hold("POST", "/sources/oauth/ms_graph/device/start");
  await page.click("sourceOAuthActionBtn");
  await page.pick("Apple iCloud Mail");
  await page.sent("POST", "/sources/oauth/ms_graph/device/start").at(-1).release();
  assert.equal(page.el("sourceDeviceBox").classList.contains("hidden"), true);
  await page.advance(20000);
  assert.equal(page.sent("POST", "/sources/oauth/ms_graph/device/poll").length, 2);
});

test("a sign-in code is hidden once a retry replaces it, even if the retry fails", async (t) => {
  const page = await openSettings(t);
  await startDeviceSignIn(page);
  assert.equal(page.el("sourceDeviceBox").classList.contains("hidden"), false);
  page.reply("POST", "/sources/oauth/ms_graph/device/start", [500, { error: "synthetic" }]);
  await page.click("sourceOAuthActionBtn");
  assert.equal(page.el("sourceDeviceBox").classList.contains("hidden"), true);
});

test("an update check that arrives late does not replace a newer one", async (t) => {
  const page = await openSettings(t);
  const status = (shortSha, updateAvailable) => ({ updateAvailable, signatureValid: true, checkedAt: "2027-01-02T00:00:00Z", latest: { shortSha }, adapter: {}, config: {} });
  page.reply("GET", "/system/update/status", status("old", false));
  page.reply("POST", "/system/update/check", status("new", true));
  page.reply("POST", "/system/update/credentials", {});
  page.reply("POST", "/system/update/config", { status: status("old", false) });
  page.reply("POST", "/system/update/apply", { latest: { commitSha: "synthetic-sha" } });
  for (const [button, method, path, finish] of [
    ["updateSaveCredsBtn", "GET", "/system/update/status", "release"],
    ["updateSaveCredsBtn", "GET", "/system/update/status", "fail"],
    ["updateSaveConfigBtn", "POST", "/system/update/config", "release"],
    ["updateApplyBtn", "GET", "/system/update/status", "release"]
  ]) {
    page.hold(method, path);
    await page.click(button);
    await page.advance(1250);
    await page.click("updateCheckBtn");
    assert.equal(page.el("updateSectionBadge").textContent, "Update available");
    await page.sent(method, path).at(-1)[finish]();
    assert.equal(page.el("updateSectionBadge").textContent, "Update available", `${button} ${finish}`);
    assert.doesNotMatch(page.el("updateAlertBox").textContent, /unavailable/);
  }
  page.hold("POST", "/system/update/check");
  await page.click("updateCheckBtn");
  await page.click("updateSaveConfigBtn");
  const newest = page.el("updateSectionBadge").textContent;
  assert.notEqual(newest, "Update available");
  await page.sent("POST", "/system/update/check").at(-1).release();
  assert.equal(page.el("updateSectionBadge").textContent, newest);
});

test("a credential typed while a one-time credential is in use is kept", async (t) => {
  const page = await openSettings(t);
  page.el("updateUseOnce").checked = true;
  for (const [button, path] of [["updateApplyBtn", "/system/update/apply"], ["updateRollbackBtn", "/system/update/rollback"]]) {
    page.reply("POST", path, [500, {}]);
    page.hold("POST", path);
    page.el("cfApiToken").value = "synthetic-token-1";
    await page.click(button);
    page.el("cfApiToken").value = "synthetic-token-2";
    await page.sent("POST", path)[0].release();
    assert.equal(page.el("cfApiToken").value, "synthetic-token-2", button);
    await page.click(button);
    assert.equal(page.el("cfApiToken").value, "", button);
  }
});

test("a credential typed while another is being saved is kept and stays unsaved", async (t) => {
  const page = await openSettings(t);
  page.reply("POST", "/system/update/credentials", {});
  page.hold("POST", "/system/update/credentials");
  page.reply("POST", "/system/update/config", { status: {} });
  page.hold("POST", "/system/update/config");
  const typeToken = (value) => {
    page.el("cfApiToken").value = value;
    page.el("cfApiToken").listeners.input.forEach((listener) => listener());
  };
  for (const [button, path] of [["updateSaveCredsBtn", "/system/update/credentials"], ["updateSaveConfigBtn", "/system/update/config"], ["updateClearCredsBtn", "/system/update/credentials"]]) {
    if (button === "updateClearCredsBtn") page.hold("POST", path);
    typeToken("synthetic-token-1");
    await page.click(button);
    typeToken("synthetic-token-2");
    await page.sent("POST", path).at(-1).release();
    assert.equal(page.el("cfApiToken").value, "synthetic-token-2", button);
    await page.click("saveSettings");
    assert.equal(page.sent("POST", "/system/update/credentials").at(-1).body.cloudflareApiToken, "synthetic-token-2", button);
    assert.equal(page.el("cfApiToken").value, "", button);
  }
});

test("a second upload replaces the first wait for the vault key", async (t) => {
  const page = await openSettings(t);
  page.reply("POST", "/sources/vault/cloudflare-secret", { workerName: "synthetic" });
  page.reply("GET", "/sources", { sources: [], vaultReady: false });
  await page.click("sourceVaultAutoBtn");
  page.hold("GET", "/sources");
  await page.advance(1250);
  const late = page.sent("GET", "/sources").at(-1);
  await page.click("sourceVaultAutoBtn");
  await late.release();
  const before = page.sent("GET", "/sources").length;
  await page.advance(1250);
  assert.equal(page.sent("GET", "/sources").length, before + 1);
});

test("a detected chat is dropped when the bot token or channel changed meanwhile", async (t) => {
  for (const change of [
    (card) => { card.querySelector('[data-field-key="botToken"]').value = "synthetic-bot-2"; },
    (card) => { card.querySelector(".targetType").value = "ntfy"; card.querySelector(".targetType").onchange(); }
  ]) {
    const page = await openSettings(t);
    page.el("addTarget").onclick();
    const card = page.el("targetsContainer").querySelectorAll(".notification-target").at(-1);
    card.querySelector(".targetType").value = "telegram";
    card.querySelector(".targetType").onchange();
    card.querySelector('[data-field-key="botToken"]').value = "synthetic-bot-1";
    page.reply("POST", "/test/telegram/chats", { chats: [{ chatId: "1", title: "Synthetic" }] });
    page.hold("POST", "/test/telegram/chats");
    const detecting = card.querySelectorAll("button").find((button) => button.textContent === "Detect Chat ID").onclick();
    await page.settle();
    change(card);
    await page.sent("POST", "/test/telegram/chats")[0].release();
    await detecting;
    assert.equal(card.querySelector('[data-field-key="chatId"]')?.value || "", "");
    mock.timers.reset();
  }
});

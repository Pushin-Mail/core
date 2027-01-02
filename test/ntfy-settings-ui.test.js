import assert from "node:assert/strict";
import { test } from "node:test";
import { settingsClientScript } from "../src/ui/clientScript.js";
import { createSettingsFormState } from "../src/core/settings-form-state.js";
import { settingsNtfyTargetScript } from "../src/ui/ntfyTargetScript.js";
import { settingsTargetScript } from "../src/ui/targetScript.js";
import { settingsUiHelpers } from "../src/ui/uiHelpers.js";

function makeNode() {
  const classes = new Set();
  const node = {
    children: [], dataset: {}, attributes: {}, listeners: {}, value: "", text: "", parentElement: null,
    set className(value) { classes.clear(); value.split(" ").filter(Boolean).forEach((name) => classes.add(name)); },
    get className() { return [...classes].join(" "); },
    set innerHTML(_value) { node.children = []; node.text = ""; },
    set textContent(value) { node.children = []; node.text = value; },
    get textContent() { return node.text + node.children.map((child) => child.textContent).join(""); },
    get firstChild() { return node.children[0]; },
    get nextSibling() { return node.parentElement.children[node.parentElement.children.indexOf(node) + 1]; },
    get previousElementSibling() { return node.parentElement.children[node.parentElement.children.indexOf(node) - 1]; },
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name))
    },
    setAttribute: (key, value) => { node.attributes[key] = value; },
    addEventListener: (event, fn) => { node.listeners[event] = fn; },
    appendChild: (child) => node.insertBefore(child),
    prepend: (child) => node.insertBefore(child, node.children[0]),
    insertBefore: (child, reference) => {
      child.parentElement = node;
      node.children.splice(reference ? node.children.indexOf(reference) : node.children.length, 0, child);
      return child;
    }
  };
  return node;
}

function descendants(node) {
  return node.children.flatMap((child) => [child, ...descendants(child)]);
}

const FIELDS = [{ key: "topic", label: "Topic", required: true }, { key: "server", label: "Server URL" }, { key: "token", label: "Bearer Token" }];

function loadUi(crypto) {
  const document = { createElement: makeNode, createTextNode: (text) => ({ textContent: text, children: [] }) };
  return new Function("window", "document", "notifierSchemas",
    `${settingsUiHelpers}\n${settingsNtfyTargetScript}\n${settingsTargetScript}\nreturn { generateNtfyTopic, renderTargetFields, findMissingRequiredFields, isNtfyPrivateServerInvalid };`
  )({ crypto }, document, [{ type: "ntfy", fields: FIELDS }]);
}

function renderCard(values, crypto = globalThis.crypto) {
  const ui = loadUi(crypto);
  const container = makeNode();
  const result = makeNode();
  const nodes = () => descendants(container);
  const field = (key) => nodes().find((node) => node.dataset?.fieldKey === key);
  const card = {
    dataset: {},
    querySelector: (selector) => {
      if (selector === ".targetFields") return container;
      if (selector === ".cardTestResult") return result;
      if (selector === ".targetType") return { value: "ntfy" };
      return field(selector.match(/data-field-key="(\w+)"/)[1]);
    },
    querySelectorAll: () => nodes().filter((node) => node.dataset?.required === "1")
  };
  ui.renderTargetFields(card, "ntfy", values);
  const type = (key, value) => {
    field(key).value = value;
    field(key).listeners.input();
  };
  const click = (label) => nodes().find((node) => node.onclick && node.textContent === label).onclick();
  const warning = () => nodes().find((node) => node.classList?.contains("warn"));
  return { ui, card, container, result, field, type, click, warning };
}

test("generateNtfyTopic returns an unlabelled 130-bit topic", () => {
  const { generateNtfyTopic } = loadUi(globalThis.crypto);
  const topics = new Set(Array.from({ length: 200 }, generateNtfyTopic));
  assert.equal(topics.size, 200);
  for (const topic of topics) assert.match(topic, /^[a-z2-7]{26}$/);
});

test("ntfy card reports missing secure randomness instead of creating a weak topic", () => {
  const { field, result } = renderCard({}, null);
  assert.equal(field("topic").value, "");
  assert.match(result.textContent, /cannot generate a secure topic/);
});

test("ntfy card picks its mode from the saved server and keeps saved values", () => {
  const cases = [[undefined, "quick"], ["https://ntfy.sh/", "quick"], ["https://ntfy.example.com", "private"]];
  for (const [server, mode] of cases) {
    const { card, field, container } = renderCard({ topic: "email-triage-old", server, token: "tk" });
    assert.equal(card.dataset.ntfyMode, mode);
    assert.equal(field("topic").value, "email-triage-old");
    assert.equal(field("server").value, server || "");
    assert.equal(field("token").value, "tk");
    assert.equal(field("server").parentElement.classList.contains("hidden"), mode === "quick");
    assert.equal(container.textContent.includes("Anyone who knows this topic name can read these alerts"), mode === "quick");
  }
});

test("switching ntfy modes never carries private values to ntfy.sh and restores them on return", () => {
  const { card, field, click } = renderCard({ topic: "alerts", server: "https://ntfy.example.com", token: "tk_private" });
  click("Quick (ntfy.sh)");
  assert.equal(card.dataset.ntfyMode, "quick");
  assert.equal(field("server").value, "");
  assert.equal(field("token").value, "");
  assert.match(field("topic").value, /^[a-z2-7]{26}$/);
  click("Private (your server)");
  assert.deepEqual(["topic", "server", "token"].map((key) => field(key).value), ["alerts", "https://ntfy.example.com", "tk_private"]);
});

test("a public ntfy topic is not reused on the private server", () => {
  const { field, click } = renderCard({ topic: "public-topic" });
  click("Private (your server)");
  assert.match(field("topic").value, /^[a-z2-7]{26}$/);
  click("Quick (ntfy.sh)");
  assert.equal(field("topic").value, "public-topic");
});

test("a saved plain-http ntfy.sh server stays visible so it can be fixed", () => {
  const { card, field, warning } = renderCard({ topic: "alerts", server: "http://ntfy.sh", token: "tk" });
  assert.equal(card.dataset.ntfyMode, "quick");
  assert.equal(field("server").parentElement.classList.contains("hidden"), false);
  assert.equal(warning().classList.contains("hidden"), false);
});

test("private ntfy mode requires a server so alerts cannot fall back to ntfy.sh", () => {
  const { ui, card, type, click } = renderCard({ topic: "alerts" });
  assert.equal(ui.isNtfyPrivateServerInvalid(card), false);
  click("Private (your server)");
  assert.equal(ui.isNtfyPrivateServerInvalid(card), true);
  assert.deepEqual(ui.findMissingRequiredFields(card), ["Server URL"]);
  for (const server of ["https://ntfy.sh", "ntfy.sh", "ntfy.example.com", "ftp://ntfy.example.com"]) {
    type("server", server);
    assert.equal(ui.isNtfyPrivateServerInvalid(card), true, server);
  }
  type("server", "https://ntfy.example.com");
  assert.equal(ui.isNtfyPrivateServerInvalid(card), false);
});

test("ntfy card warns only when a token would travel over plain http", () => {
  const { type, warning } = renderCard({ topic: "alerts", server: "http://ntfy.lan" });
  assert.equal(warning().classList.contains("hidden"), true);
  type("token", "tk");
  assert.equal(warning().classList.contains("hidden"), false);
  type("server", "http://localhost:8080");
  assert.equal(warning().classList.contains("hidden"), true);
  type("server", "https://ntfy.lan");
  assert.equal(warning().classList.contains("hidden"), true);
});

test("saving is blocked while a private ntfy card has no server", async () => {
  const requests = [];
  const messages = [];
  const cards = [{ missing: true }];
  const elements = { targetsContainer: { querySelectorAll: () => cards } };
  const document = { createElement: makeNode, getElementById: (id) => (elements[id] ||= makeNode()) };
  const { saveAllSettings } = new Function("document", "window", "fetch", "withButtonLoading", "isNtfyPrivateServerInvalid", "NTFY_PRIVATE_SERVER_ERROR", "showCardResult", "readTargetCard", "readPromptProfile",
    `${settingsClientScript.split("const initialParams")[0].split("bindPipelineTests();")[0]}\nreturn { saveAllSettings };`
  )(
    document,
    { location: { origin: "https://ex.com", search: "", href: "https://ex.com/settings" }, PushinSettingsFormState: createSettingsFormState() },
    async (url) => { requests.push(url); return { ok: true, status: 200, text: async () => "{}" }; },
    async (_btn, _label, fn) => fn(),
    (card) => card.missing,
    "private server required",
    (_card, message) => messages.push(message),
    () => ({}),
    () => ({})
  );
  assert.equal(await saveAllSettings({}), false);
  assert.equal(requests.length, 0);
  assert.match(messages[0], /private server required/);
  cards[0].missing = false;
  assert.equal(await saveAllSettings({}), true);
  assert.equal(requests.length, 1);
});

test("the phone picker lists claimed phones by name and keeps a removed phone visible", () => {
  const render = (devices, value) => {
    const document = { createElement: (tag) => Object.assign(makeNode(), { tag }), createTextNode: (text) => ({ textContent: text, children: [] }) };
    const wrap = new Function("document", "mobileDevices", `${settingsTargetScript}\nreturn buildFieldInput;`)(document, devices)(
      { key: "deviceId", label: "Paired phone", required: true, type: "mobile-device" }, value, "unifiedpush"
    );
    const select = wrap.children[1];
    assert.equal(select.tag, "select");
    return { value: select.value, options: select.children.map((option) => [option.value, option.textContent]) };
  };
  const devices = [
    { deviceId: "dev_aaaaaaaa", name: "Work phone", status: "claimed" },
    { deviceId: "dev_bbbbbbbb", name: "", status: "claimed" },
    { deviceId: "dev_cccccccc", name: "Unfinished", status: "pending" }
  ];
  assert.deepEqual(render(devices, "dev_aaaaaaaa"), {
    value: "dev_aaaaaaaa", options: [["", "Choose a phone"], ["dev_aaaaaaaa", "Work phone"], ["dev_bbbbbbbb", "Phone bbbbbb"]]
  });
  assert.deepEqual(render([], "dev_gone0000"), {
    value: "dev_gone0000", options: [["", "No paired phones yet"], ["dev_gone0000", "Phone no longer paired"]]
  });
});

test("the delete button asks first, then reports what happened", async () => {
  const run = async (confirmed, reply) => {
    const calls = [];
    const window = { confirm: () => confirmed };
    const button = { textContent: "Delete Saved Alerts", disabled: false };
    const status = { textContent: "" };
    const apiCall = async (path, options) => { calls.push([path, options.method, button.disabled]); return reply(); };
    await new Function("window", `${settingsUiHelpers}\nreturn deleteAlertHistory;`)(window)(button, status, apiCall);
    assert.equal(button.disabled, false);
    return { calls, status: status.textContent };
  };
  assert.deepEqual(await run(false, () => ({ ok: true })), { calls: [], status: "" });
  const sent = [["/alerts", "DELETE", true]];
  assert.deepEqual(await run(true, () => ({ ok: true })), { calls: sent, status: "Saved alerts deleted." });
  assert.match((await run(true, () => ({ ok: false, status: 403 }))).status, /Only an administrator/);
  assert.match((await run(true, () => ({ ok: false, status: 401 }))).status, /sign in again/);
  assert.match((await run(true, () => ({ ok: false, status: 500 }))).status, /Could not delete all/);
  assert.match((await run(true, () => { throw new Error("offline"); })).status, /Could not reach/);
});

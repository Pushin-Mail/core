import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { buildBoxPromptProfile, extractBoxState, composePrompt } from "../src/core/prompt-profile.js";
import { triageEnvelope } from "../src/core/triage.js";
import { createMemoryStore } from "../src/core/store.js";
import {
  sendApns,
  sendBark,
  sendFcm,
  sendGotify,
  sendLocalMobile,
  sendNtfy,
  sendPushbullet,
  sendPushover,
  sendWebhook
} from "../src/notifiers/index.js";
import { mapCorePriorityForChannel, corePriorityToLevel } from "../src/notifiers/priority.js";
import { settingsProfileScript } from "../src/ui/profileScript.js";
import { createSettingsFormState } from "../src/core/settings-form-state.js";
import { settingsHtml } from "../src/ui/settingsHtml.js";

const realFetch = globalThis.fetch;
let fetchCalls;

beforeEach(() => {
  fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return new Response(JSON.stringify({ status: 1, ok: true }), { status: 200 });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("buildBoxPromptProfile priority mode stores only non-empty alerting boxes and Critical quiet hours flag", () => {
  const profile = buildBoxPromptProfile({
    priorityMode: true,
    critical: "Production down",
    important: "",
    normal: "Deliveries arriving today",
    dontNotify: "Newsletters",
    criticalQuietHoursOverride: false
  });
  assert.equal(profile.mode, "boxes");
  assert.equal(profile.priorityMode, true);
  assert.deepEqual(profile.categories.map((c) => c.id), ["critical", "normal", "dont_notify"]);
  assert.equal(profile.categories[0].priority, 3);
  assert.equal(profile.categories[0].quietHoursOverride, false);
  assert.equal(profile.categories[1].priority, 1);
  assert.equal(profile.categories[2].priority, 0);

  const state = extractBoxState(profile);
  assert.equal(state.priorityMode, true);
  assert.equal(state.critical, "Production down");
  assert.equal(state.important, "");
  assert.equal(state.normal, "Deliveries arriving today");
  assert.equal(state.dontNotify, "Newsletters");
  assert.equal(state.criticalQuietHoursOverride, false);

  const prompt = composePrompt(profile, { source: { kind: "email", provider: "imap" }, from: "a@b.test", subject: "S", bodyText: "B" });
  assert.ok(prompt.includes("highest priority matching box"));
  assert.ok(prompt.indexOf("critical") < prompt.indexOf("normal"));
});

test("triageEnvelope picks highest priority alerting box, respects Critical quiet hours toggle, and keeps plain 2-box loudness unchanged", async () => {
  const priorityProfile = buildBoxPromptProfile({
    priorityMode: true,
    critical: "Site down",
    important: "Client escalation",
    normal: "Deliveries",
    dontNotify: "Newsletters",
    criticalQuietHoursOverride: true
  });
  let dispatched = null;
  const env = {
    SETTINGS_STORE: createMemoryStore({
      settings: {
        promptProfile: priorityProfile,
        preferPromptProfile: true,
        defaultPriority: 1,
        rules: { quietHours: { enabled: true, start: "22:00", end: "07:00", timezoneOffsetMinutes: 0 } }
      }
    }),
    AI_MODELS: "m1"
  };

  const multi = await triageEnvelope(
    { source: { kind: "email", provider: "imap" }, from: "ops@ex.test", subject: "Down", bodyText: "Outage" },
    env,
    {
      now: new Date("2026-01-01T23:30:00Z"),
      invokeModel: async () => ({
        is_urgent: true,
        account_type: "WORK",
        reason: "Matches normal and critical",
        summary: "Site down",
        category_id: "normal",
        matched_boxes: ["normal", "critical"]
      }),
      dispatchNotifications: async (_env, payload) => { dispatched = payload; return { sent: 1 }; }
    }
  );
  assert.equal(multi.category_id, "critical");
  assert.equal(multi.priority, 3);
  assert.equal(multi._meta.quietHoursOverride, true);
  assert.equal(multi._meta.suppressedByQuietHours, false);
  assert.equal(dispatched.triagePriority, 3);
  assert.equal(dispatched.priorityScale, "core");
  assert.equal(dispatched.priority, 1);

  const noOverrideProfile = buildBoxPromptProfile({
    priorityMode: true,
    critical: "Site down",
    normal: "Deliveries",
    dontNotify: "Newsletters",
    criticalQuietHoursOverride: false
  });
  const suppressed = await triageEnvelope(
    { source: { kind: "email", provider: "imap" }, from: "ops@ex.test", subject: "Down", bodyText: "Outage" },
    {
      SETTINGS_STORE: createMemoryStore({
        settings: {
          promptProfile: noOverrideProfile,
          preferPromptProfile: true,
          rules: { quietHours: { enabled: true, start: "22:00", end: "07:00", timezoneOffsetMinutes: 0 } }
        }
      }),
      AI_MODELS: "m1"
    },
    {
      now: new Date("2026-01-01T23:30:00Z"),
      invokeModel: async () => ({
        is_urgent: true,
        account_type: "WORK",
        reason: "Site down",
        summary: "Site down",
        category_id: "critical",
        matched_boxes: ["critical"]
      })
    }
  );
  assert.equal(suppressed._meta.quietHoursOverride, false);
  assert.equal(suppressed._meta.suppressedByQuietHours, true);

  let plainDispatched = null;
  await triageEnvelope(
    { source: { kind: "email", provider: "imap" }, from: "ship@ex.test", subject: "Delivery", bodyText: "Today" },
    {
      SETTINGS_STORE: createMemoryStore({
        settings: {
          defaultPriority: 0,
          promptProfile: buildBoxPromptProfile({ priorityMode: false, notifyMe: "Deliveries", dontNotify: "Spam" }),
          preferPromptProfile: true
        }
      }),
      AI_MODELS: "m1"
    },
    {
      invokeModel: async () => ({ is_urgent: true, account_type: "AUTOMATED", reason: "Delivery", summary: "Today", category_id: "notify_me" }),
      dispatchNotifications: async (_env, payload) => { plainDispatched = payload; return { sent: 1 }; }
    }
  );
  assert.equal(plainDispatched.priority, 0);
  assert.equal(plainDispatched.priorityScale, undefined);
});

test("core priority levels 0..3 map properly on every channel without auto-selecting Pushover emergency", async () => {
  assert.equal(corePriorityToLevel(3), "critical");
  assert.equal(corePriorityToLevel(2), "important");
  assert.equal(corePriorityToLevel(1), "normal");
  assert.equal(corePriorityToLevel(0), "none");

  const expected = {
    ntfy: ["min", "low", "default", "urgent"],
    pushover: [-2, -1, 0, 1],
    gotify: [0, 2, 5, 8],
    bark: ["passive", "passive", "active", "timeSensitive"],
    pushbullet: ["min", "low", "normal", "high"],
    webhook: [0, 1, 2, 3]
  };

  for (const level of [0, 1, 2, 3]) {
    assert.equal(mapCorePriorityForChannel("ntfy", level), expected.ntfy[level]);
    assert.equal(mapCorePriorityForChannel("pushover", level), expected.pushover[level]);
    assert.equal(mapCorePriorityForChannel("gotify", level), expected.gotify[level]);
    assert.equal(mapCorePriorityForChannel("bark", level), expected.bark[level]);
    assert.equal(mapCorePriorityForChannel("pushbullet", level), expected.pushbullet[level]);
    assert.equal(mapCorePriorityForChannel("webhook", level), expected.webhook[level]);

    const payload = {
      title: `Level ${level}`,
      message: "Msg",
      priorityScale: "core",
      triagePriority: level,
      priority: expected.pushover[level],
      priorityLevel: corePriorityToLevel(level)
    };

    fetchCalls = [];
    await sendNtfy({ topic: "t" }, payload);
    assert.equal(fetchCalls[0].init.headers.Priority, expected.ntfy[level], `ntfy level ${level}`);

    await sendPushover({ token: "tok", user: "usr" }, payload);
    const poBody = JSON.parse(fetchCalls[1].init.body);
    assert.equal(poBody.priority, expected.pushover[level], `pushover level ${level}`);
    assert.equal(poBody.retry, undefined, "must never auto-select Pushover emergency");

    await sendGotify({ server: "https://gotify.test", appToken: "g1" }, payload);
    assert.equal(JSON.parse(fetchCalls[2].init.body).priority, expected.gotify[level], `gotify level ${level}`);

    await sendBark({ deviceToken: "d1" }, payload);
    const barkUrl = new URL(fetchCalls[3].url);
    assert.equal(barkUrl.searchParams.get("level"), expected.bark[level], `bark level ${level}`);
    assert.equal(barkUrl.searchParams.get("priority"), null, `bark should not pass raw core priority for level ${level}`);

    await sendPushbullet({ accessToken: "pb" }, payload);
    assert.equal(JSON.parse(fetchCalls[4].init.body).priority, expected.pushbullet[level], `pushbullet level ${level}`);

    await sendWebhook({ url: "https://hook.test/in" }, payload);
    const hookBody = JSON.parse(fetchCalls[5].init.body);
    assert.equal(hookBody.priority, expected.webhook[level], `webhook level ${level}`);
    assert.equal(hookBody.priority_scale, "core");
    assert.equal(hookBody.priority_level, corePriorityToLevel(level));

    await sendApns({ deviceToken: "a1", topic: "com.test", jwt: "j1" }, payload);
    const apnsBody = JSON.parse(fetchCalls[6].init.body);
    assert.equal(apnsBody.aps["interruption-level"], level >= 3 ? "time-sensitive" : "active", `apns level ${level}`);

    await sendFcm({ projectId: "p1", deviceToken: "f1", accessToken: "at" }, payload);
    const fcmBody = JSON.parse(fetchCalls[7].init.body);
    assert.equal(fcmBody.message.data.priority, String(level), `fcm level ${level}`);

    let mobileNotif = null;
    await sendLocalMobile({ bridge: { notify: async (n) => { mobileNotif = n; } } }, payload);
    assert.equal(mobileNotif.priority, level, `local-mobile priority level ${level}`);
    assert.equal(mobileNotif.interruptionLevel, level >= 3 ? "timeSensitive" : "active", `local-mobile interruption level ${level}`);
  }
});

test("target priority override always wins (including Pushover emergency) and empty string does not override", async () => {
  const coreCritical = { title: "Crit", message: "Down", priorityScale: "core", triagePriority: 3, priority: 1, priorityLevel: "critical" };

  await sendPushover({ token: "t", user: "u", priority: 2 }, coreCritical);
  const emerg = JSON.parse(fetchCalls[0].init.body);
  assert.equal(emerg.priority, 2);
  assert.equal(emerg.retry, 60);

  await sendPushover({ token: "t", user: "u", priority: "" }, coreCritical);
  assert.equal(JSON.parse(fetchCalls[1].init.body).priority, 1);

  await sendNtfy({ topic: "t", priority: "low" }, coreCritical);
  assert.equal(fetchCalls[2].init.headers.Priority, "low");

  await sendNtfy({ topic: "t", priority: "" }, coreCritical);
  assert.equal(fetchCalls[3].init.headers.Priority, "urgent");

  await sendGotify({ server: "https://g.test", appToken: "a", priority: 9 }, coreCritical);
  assert.equal(JSON.parse(fetchCalls[4].init.body).priority, 9);

  await sendGotify({ server: "https://g.test", appToken: "a", priority: "" }, coreCritical);
  assert.equal(JSON.parse(fetchCalls[5].init.body).priority, 8);

  await sendBark({ deviceToken: "d1", level: "critical", priority: "5" }, coreCritical);
  const barkUrl = new URL(fetchCalls[6].url);
  assert.equal(barkUrl.searchParams.get("level"), "critical");
  assert.equal(barkUrl.searchParams.get("priority"), "5");

  await sendPushbullet({ accessToken: "pb", priority: "custom" }, coreCritical);
  assert.equal(JSON.parse(fetchCalls[7].init.body).priority, "custom");

  await sendWebhook({ url: "https://hook.test/in", priority: 99 }, coreCritical);
  assert.equal(JSON.parse(fetchCalls[8].init.body).priority, 99);
});

test("settings UI priority toggle moves text to Normal, shows combined preview when turning off, and never loses text", () => {
  assert.ok(settingsHtml.includes('id="usePriorityBoxes"'));
  assert.ok(settingsHtml.includes('id="boxCritical"'));
  assert.ok(settingsHtml.includes('id="boxImportant"'));
  assert.ok(settingsHtml.includes('id="boxNormal"'));
  assert.ok(settingsHtml.includes('id="boxCriticalQuietOverride"'));
  assert.ok(settingsHtml.includes('id="priorityCombineConfirm"'));

  const makeEl = (value = "") => {
    const classes = new Set();
    const listeners = {};
    return {
      value,
      checked: false,
      innerHTML: "",
      textContent: "",
      children: [],
      listeners,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c))
      },
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      appendChild(child) { this.children.push(child); },
      querySelector: () => ({ value: "", checked: false, textContent: "", oninput: null, onclick: null }),
      querySelectorAll: () => []
    };
  };

  const els = {
    boxNotifyMe: makeEl("Deliveries arriving today"),
    boxDontNotify: makeEl("Newsletters"),
    usePriorityBoxes: makeEl(),
    plainTwoBoxWrap: makeEl(),
    priorityBoxesWrap: makeEl(),
    boxCriticalWrap: makeEl(),
    boxImportantWrap: makeEl(),
    boxNormalWrap: makeEl(),
    addCriticalBoxBtn: makeEl(),
    addImportantBoxBtn: makeEl(),
    addNormalBoxBtn: makeEl(),
    boxCritical: makeEl(),
    boxImportant: makeEl(),
    boxNormal: makeEl(),
    boxCriticalQuietOverride: makeEl(),
    priorityCombineConfirm: makeEl(),
    priorityCombinePreview: makeEl(),
    priorityCombineConfirmBtn: makeEl(),
    priorityCombineCancelBtn: makeEl(),
    urgencyPrompt: makeEl("Default prompt"),
    preferPromptProfile: makeEl(),
    profileCategoriesContainer: makeEl(),
    customPromptOverrideWarning: makeEl(),
    advancedCategoriesNotice: makeEl(),
    useBoxesOverCustomPrompt: makeEl(),
    switchToPlainBoxes: makeEl()
  };

  const ui = new Function(
    "el", "document", "window", "metaState", "isPopulating", "markDirty",
    `${settingsProfileScript}\nreturn { renderPromptProfile, readPlainBoxesProfile, bindPlainBoxControls };`
  )((id) => els[id] || null, { createElement: () => makeEl() }, { PushinSettingsFormState: createSettingsFormState() }, { defaultUrgencyPrompt: "Default prompt" }, false, () => {});
  ui.bindPlainBoxControls();
  ui.renderPromptProfile(buildBoxPromptProfile({ priorityMode: false, notifyMe: "Deliveries arriving today", dontNotify: "Newsletters" }), true);

  els.usePriorityBoxes.checked = true;
  els.usePriorityBoxes.listeners.change();
  assert.equal(els.boxNormal.value, "Deliveries arriving today");
  assert.equal(els.boxCritical.value, "");
  assert.equal(els.boxCriticalQuietOverride.checked, true);
  assert.equal(els.boxDontNotify.value, "Newsletters");

  els.addCriticalBoxBtn.onclick();
  els.boxCritical.value = "Production outages";
  els.boxCriticalQuietOverride.checked = false;
  const savedPriorityProfile = ui.readPlainBoxesProfile();
  assert.equal(savedPriorityProfile.priorityMode, true);
  assert.deepEqual(savedPriorityProfile.categories.map((c) => c.id), ["critical", "normal", "dont_notify"]);
  assert.equal(savedPriorityProfile.categories[0].quietHoursOverride, false);

  els.usePriorityBoxes.checked = false;
  els.usePriorityBoxes.listeners.change();
  assert.equal(els.priorityCombineConfirm.classList.contains("hidden"), false);
  assert.ok(els.priorityCombinePreview.textContent.includes("Production outages"));
  assert.ok(els.priorityCombinePreview.textContent.includes("Deliveries arriving today"));
  assert.equal(els.usePriorityBoxes.checked, true, "must stay on until confirmed");

  els.priorityCombineCancelBtn.onclick();
  assert.equal(els.priorityCombineConfirm.classList.contains("hidden"), true);
  assert.equal(els.boxCritical.value, "Production outages");
  assert.equal(els.boxNormal.value, "Deliveries arriving today");

  els.usePriorityBoxes.checked = false;
  els.usePriorityBoxes.listeners.change();
  els.priorityCombineConfirmBtn.onclick();
  assert.equal(els.usePriorityBoxes.checked, false);
  assert.equal(els.boxCritical.value, "");
  assert.equal(els.boxImportant.value, "");
  assert.equal(els.boxNormal.value, "");
  assert.ok(els.boxNotifyMe.value.includes("Production outages"));
  assert.ok(els.boxNotifyMe.value.includes("Deliveries arriving today"));
  assert.equal(els.boxDontNotify.value, "Newsletters");

  els.usePriorityBoxes.checked = true;
  els.usePriorityBoxes.listeners.change();
  assert.equal(els.boxNotifyMe.value, "");
  assert.equal(els.boxNormal.value, "Production outages\n\nDeliveries arriving today");
  assert.equal(els.boxCritical.value, "");

  els.boxNormal.value = "";
  els.usePriorityBoxes.checked = false;
  els.usePriorityBoxes.listeners.change();
  assert.equal(els.usePriorityBoxes.checked, false);
  assert.equal(els.boxNotifyMe.value, "");
});

test("conflict fallback without matching box never escalates to Critical or breaks through quiet hours", async () => {
  const priorityProfile = buildBoxPromptProfile({
    priorityMode: true,
    critical: "Site down",
    important: "Client escalation",
    normal: "Deliveries",
    dontNotify: "Newsletters",
    criticalQuietHoursOverride: true
  });
  const env = {
    SETTINGS_STORE: createMemoryStore({
      settings: {
        promptProfile: priorityProfile,
        preferPromptProfile: true,
        rules: { quietHours: { enabled: true, start: "22:00", end: "07:00", timezoneOffsetMinutes: 0 } }
      }
    }),
    AI_MODELS: "m1"
  };

  const explicitNormal = await triageEnvelope(
    { source: { kind: "email", provider: "imap" }, from: "a@ex.test", subject: "Sub", bodyText: "Body" },
    env,
    {
      now: new Date("2026-01-01T23:30:00Z"),
      invokeModel: async () => ({
        is_urgent: true,
        account_type: "WORK",
        reason: "Inclusion wins",
        summary: "Normal alert",
        category_id: "normal",
        matched_boxes: ["dont_notify"],
        conflict_resolution: "inclusion_more_specific"
      })
    }
  );
  assert.equal(explicitNormal.is_urgent, true);
  assert.equal(explicitNormal.category_id, "normal");
  assert.equal(explicitNormal.priority, 1);
  assert.equal(explicitNormal._meta.quietHoursOverride, false);
  assert.equal(explicitNormal._meta.suppressedByQuietHours, true);

  const unclearNoCat = await triageEnvelope(
    { source: { kind: "email", provider: "imap" }, from: "a@ex.test", subject: "Sub", bodyText: "Body" },
    env,
    {
      now: new Date("2026-01-01T23:30:00Z"),
      invokeModel: async () => ({
        is_urgent: false,
        account_type: "WORK",
        reason: "Unclear",
        summary: "Alert",
        matched_boxes: ["dont_notify"],
        conflict_resolution: "unclear"
      })
    }
  );
  assert.equal(unclearNoCat.is_urgent, true);
  assert.equal(unclearNoCat.category_id, "normal");
  assert.equal(unclearNoCat.priority, 1);
  assert.equal(unclearNoCat._meta.quietHoursOverride, false);
});

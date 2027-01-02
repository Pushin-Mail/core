import { resolveTenantContext, tenantScopeKey } from "../core/context.js";
import {
  DEFAULT_BUFFER_CONFIG,
  applyIngestTransition,
  applyRecordedAlert,
  commitFlushFailure,
  commitFlushSuccess,
  evaluateAlertCooldown,
  mergeAlertMeta,
  prepareFlushTransition,
  resolveIngestTarget
} from "../core/conversation-buffer-state.js";
import { getSettings, dispatchNotifications as defaultDispatchNotifications } from "../core/settings.js";
import { resolveStore } from "../core/store.js";
import { createStoreBackedDedupeStore } from "../core/sync-stores.js";
import { triageEnvelope } from "../core/triage.js";
import { getErrorMessage, isAlertedError } from "../core/errors.js";
import { recordAiFailure } from "../core/ai-outage.js";

const DO_MESSAGE_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;

async function reportDoFailure(env, dispatchFn, conv, sender, subject, err, nowMs) {
  const settings = await getSettings(env, conv.tenant);
  if (settings.notifyOnError === false) return { handled: true, sent: false, state: null };
  if (err && typeof err === "object" && "code" in err && err.code === "ai_unavailable") {
    const skipMessageAlert = nowMs - Date.parse(conv.aiMessageAlertSentAt || "") < DO_MESSAGE_ALERT_WINDOW_MS;
    const outcome = await recordAiFailure(env, err, settings, {
      tenant: conv.tenant,
      now: nowMs,
      sourceLabel: sender,
      subject,
      willRetry: true,
      skipMessageAlert,
      dispatchNotifications: dispatchFn
    });
    return { handled: true, sent: Boolean(outcome?.alerted), state: outcome?.state ?? null };
  }
  await dispatchFn(env, {
    title: "Email Triage Failed",
    message: `Failed to triage message from ${sender} ("${String(subject || "").slice(0, 40)}").\nError: ${String(err?.message || err).slice(0, 150)}`,
    sound: "falling",
    priority: 0
  }, { tenant: conv.tenant });
  return { handled: true, sent: true, state: null };
}

function jsonReply(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function resolveDedupe(env) {
  if (env?.DEDUPE_STORE) return env.DEDUPE_STORE;
  const store = resolveStore(env);
  return store ? createStoreBackedDedupeStore(store) : undefined;
}

export function createDurableObjectBufferClass(deps = {}) {
  const triageFn = deps.triageFn || triageEnvelope;
  const dispatchFn = deps.dispatchNotifications || defaultDispatchNotifications;
  const config = { ...DEFAULT_BUFFER_CONFIG, ...(deps.bufferConfig || {}) };
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();

  return class ConversationBufferDO {
    constructor(state, env) { this.state = state; this.env = env; }
    async loadConv() { return (await this.state.storage.get("conv")) || null; }
    async saveConv(conv) { await this.state.storage.put("conv", conv); }

    buildCooldownTracker(conv, recordedAlert) {
      return {
        shouldSuppressAlert(_key, priority = 0, atMs = now()) {
          return evaluateAlertCooldown(conv, priority, config, atMs);
        },
        recordAlert(_key, priority = 0, atMs = now()) {
          const meta = applyRecordedAlert(conv, priority, atMs);
          mergeAlertMeta(recordedAlert, meta);
        }
      };
    }

    async flushPending(reason = "alarm", settingsOverride) {
      const conv = await this.loadConv();
      if (!conv) return null;
      const key = tenantScopeKey(conv.tenant, "conv", conv.accountId, conv.conversation?.id || "default");
      const prepared = prepareFlushTransition(conv, key, reason, config, now());
      if (!prepared) return null;
      if (typeof this.state.storage.deleteAlarm === "function") await this.state.storage.deleteAlarm();
      await this.saveConv(prepared.state);

      const settings = settingsOverride || await getSettings(this.env, conv.tenant);
      const recordedAlert = { lastAlertedAt: null, lastAlertPriority: null };
      let result;
      try {
        result = await triageFn(prepared.batch, this.env, {
          settings,
          tenant: conv.tenant,
          dedupeStore: resolveDedupe(this.env),
          cooldownTracker: this.buildCooldownTracker(conv, recordedAlert),
          dispatchNotifications: dispatchFn,
          now: new Date(prepared.currentMs)
        });
      } catch (err) {
        const latest = (await this.loadConv()) || conv;
        const retry = commitFlushFailure(latest, prepared.messages, prepared.prevFirstPendingAt, config, prepared.currentMs);
        mergeAlertMeta(latest, recordedAlert);
        await this.saveConv(latest);
        if (typeof this.state.storage.setAlarm === "function") await this.state.storage.setAlarm(retry.nextFlushAt);
        let handled = false;
        const isAiUnavailable = Boolean(err && typeof err === "object" && "code" in err && err.code === "ai_unavailable");
        try {
          const outcome = await reportDoFailure(this.env, dispatchFn, latest, latest.conversation?.name || "chat", reason, err, prepared.currentMs);
          handled = Boolean(outcome?.handled);
          if (outcome?.sent && !outcome?.state && isAiUnavailable) {
            const afterAlert = await this.loadConv();
            if (afterAlert) {
              afterAlert.aiMessageAlertSentAt = new Date(prepared.currentMs).toISOString();
              await this.saveConv(afterAlert);
            }
          }
        } catch (alertErr) {
          console.error("DO failure alert failed:", alertErr);
        }
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { alerted: handled });
      }
      const latest = (await this.loadConv()) || conv;
      mergeAlertMeta(latest, recordedAlert);
      commitFlushSuccess(latest, prepared.messages, config, prepared.currentMs);
      await this.saveConv(latest);
      return { batch: prepared.batch, result };
    }

    async handleIngest(request) {
      const body = await request.json();
      const tenant = resolveTenantContext(body?.tenant || body?.envelope?.tenant);
      const settings = body?.settings || await getSettings(this.env, tenant);
      const target = resolveIngestTarget(body?.envelope || body, { tenant, settings }, null);
      const existing = await this.loadConv();
      const transition = applyIngestTransition(existing, target, config, now());

      if (transition.kind === "bypass") {
        const result = await triageFn(transition.envelope, this.env, {
          settings,
          tenant: transition.tenant,
          dedupeStore: resolveDedupe(this.env),
          dispatchNotifications: dispatchFn
        });
        return jsonReply({ action: "bypass", key: transition.key, result });
      }
      if (transition.kind === "dropped") {
        if (transition.nextState) await this.saveConv(transition.nextState);
        return jsonReply({ action: "dropped", key: transition.key, reason: transition.reason });
      }
      if (transition.kind === "ignored") {
        return jsonReply({ action: "ignored", key: transition.key, reason: transition.reason, ruleVerdict: transition.ruleVerdict });
      }

      await this.saveConv(transition.nextState);
      if (transition.kind === "flush") {
        return jsonReply({
          action: "flushed",
          key: transition.key,
          reason: transition.reason,
          ...(await this.flushPending(transition.reason, settings))
        });
      }
      if (typeof this.state.storage.setAlarm === "function") await this.state.storage.setAlarm(transition.nextFlushAt);
      return jsonReply({
        action: "buffered",
        key: transition.key,
        pendingCount: transition.pendingCount,
        nextFlushAt: transition.nextFlushAt
      });
    }

    async alarm() { await this.flushPending("alarm"); }

    async fetch(request) {
      const url = new URL(request.url);
      try {
        if (url.pathname === "/ingest" && request.method === "POST") return await this.handleIngest(request);
        if (url.pathname === "/flush" && request.method === "POST") {
          const body = await request.json().catch(() => ({}));
          return jsonReply((await this.flushPending(body?.reason || "manual")) || { flushed: false });
        }
        if (url.pathname === "/state" && request.method === "GET") return jsonReply(await this.loadConv());
        if (url.pathname === "/state" && request.method === "DELETE") {
          await this.state.storage.delete("conv");
          if (typeof this.state.storage.deleteAlarm === "function") await this.state.storage.deleteAlarm();
          return jsonReply({ cleared: true });
        }
        return new Response("Not found", { status: 404 });
      } catch (err) {
        return jsonReply({ error: getErrorMessage(err), alerted: isAlertedError(err) }, 500);
      }
    }
  };
}

export const ConversationBufferDO = createDurableObjectBufferClass();

async function parseDoResponse(res) {
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { error: text }; }
  }
  if (!res.ok) {
    throw Object.assign(new Error(data?.error || `Durable Object error (${res.status})`), {
      status: res.status,
      alerted: Boolean(data?.alerted)
    });
  }
  return data;
}

export function createDurableObjectBufferClient(namespace, options = {}) {
  if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") {
    throw new Error("createDurableObjectBufferClient: Durable Object namespace is required");
  }
  const stubFor = (key) => namespace.get(namespace.idFromName(key));
  const keyFor = (envelope, tenant) => tenantScopeKey(resolveTenantContext(tenant || envelope?.tenant), "conv", envelope?.accountId || "default", envelope?.conversation?.id || "default");

  return {
    async ingest(envelope, ingestOptions = {}) {
      const key = keyFor(envelope, ingestOptions.tenant);
      return parseDoResponse(await stubFor(key).fetch(new Request("https://do.internal/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ envelope, tenant: ingestOptions.tenant || options.tenant, settings: ingestOptions.settings })
      })));
    },
    async flush(key, flushOptions = {}) {
      return parseDoResponse(await stubFor(key).fetch(new Request("https://do.internal/flush", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: flushOptions.reason || "manual" })
      })));
    },
    async getState(key) { return parseDoResponse(await stubFor(key).fetch(new Request("https://do.internal/state"))); },
    async clear(key) { await parseDoResponse(await stubFor(key).fetch(new Request("https://do.internal/state", { method: "DELETE" }))); }
  };
}

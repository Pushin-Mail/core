import {
  DEFAULT_BUFFER_CONFIG,
  applyIngestTransition,
  applyRecordedAlert,
  commitFlushFailure,
  commitFlushSuccess,
  evaluateAlertCooldown,
  isFlushDue,
  mergeAlertMeta,
  prepareFlushTransition,
  resolveBatchMode,
  resolveIngestTarget
} from "../conversation-buffer-state.js";

export function createPersistentConversationBuffer(stateStore, options = {}) {
  if (!stateStore) throw new Error("StateStore is required for createPersistentConversationBuffer");
  const config = { ...DEFAULT_BUFFER_CONFIG, ...options };
  const keyPrefix = String(options.keyPrefix || "buffer");
  const indexKey = `${keyPrefix}:index`;
  const stateKey = (key) => `${keyPrefix}:state:${key}`;
  const onFlush = typeof options.onFlush === "function" ? options.onFlush : null;
  const onFlushError = typeof options.onFlushError === "function" ? options.onFlushError : null;
  const onBypass = typeof options.onBypass === "function" ? options.onBypass : null;
  const defaultSettings = options.settings || null;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const schedule = typeof options.schedule === "function" ? options.schedule : (fn, ms) => setTimeout(fn, ms);
  const cancel = typeof options.cancel === "function" ? options.cancel : (id) => clearTimeout(id);
  const timers = new Map();
  const cache = new Map();
  const knownIndexKeys = new Set();
  const activeFlushes = new Map();
  const pendingAlerts = new Map();
  const locks = new Map();

  const clearTimer = (key) => {
    const id = timers.get(key);
    if (id !== undefined) {
      cancel(id);
      timers.delete(key);
    }
  };
  const withLock = (key, fn) => {
    const prev = locks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    locks.set(key, next.finally(() => { if (locks.get(key) === next) locks.delete(key); }));
    return next;
  };
  const readIndex = async () => {
    const list = await stateStore.getJson(indexKey);
    return Array.isArray(list) ? list : [];
  };
  const addToIndex = async (key) => {
    if (knownIndexKeys.has(key)) return;
    await withLock("__index__", async () => {
      const list = await readIndex();
      if (!list.includes(key)) {
        list.push(key);
        await stateStore.putJson(indexKey, list);
      }
      knownIndexKeys.add(key);
    });
  };
  const removeFromIndex = async (key) => {
    knownIndexKeys.delete(key);
    await withLock("__index__", async () => {
      const list = await readIndex();
      const next = list.filter((item) => item !== key);
      if (next.length !== list.length) await stateStore.putJson(indexKey, next);
    });
  };
  const loadState = async (key) => {
    const stored = await stateStore.getJson(stateKey(key));
    if (stored && typeof stored === "object") {
      cache.set(key, stored);
      return stored;
    }
    return cache.get(key) || null;
  };
  const saveState = async (key, state) => {
    mergeAlertMeta(state, pendingAlerts.get(key));
    cache.set(key, state);
    await stateStore.putJson(stateKey(key), state);
    await addToIndex(key);
  };
  const scheduleFlush = (key, flushReason, delayMs) => {
    if (config.autoSchedule === false) return;
    clearTimer(key);
    timers.set(key, schedule(() => {
      Promise.resolve(flush(key, { reason: flushReason })).catch((err) => {
        if (onFlushError) onFlushError(err, { key, reason: flushReason });
        else console.error("PersistentConversationBuffer auto-flush failed:", err);
      });
    }, Math.max(0, delayMs)));
  };

  const flush = async (key, { reason = "manual" } = {}) => {
    const prepared = await withLock(key, async () => {
      const state = await loadState(key);
      const next = prepareFlushTransition(state, key, reason, config, now());
      if (!next) return null;
      clearTimer(key);
      await saveState(key, next.state);
      return next;
    });
    if (!prepared) return null;
    activeFlushes.set(key, (activeFlushes.get(key) || 0) + 1);
    let result;
    try {
      result = onFlush ? await onFlush(prepared.batch) : undefined;
    } catch (err) {
      const retry = await withLock(key, async () => {
        const latest = (await loadState(key)) || prepared.state;
        const nextRetry = commitFlushFailure(latest, prepared.messages, prepared.prevFirstPendingAt, config, prepared.currentMs);
        mergeAlertMeta(latest, pendingAlerts.get(key));
        await saveState(key, latest);
        return nextRetry;
      });
      if (retry) scheduleFlush(key, "retry", retry.delayMs);
      throw err;
    } finally {
      const nextCount = (activeFlushes.get(key) || 1) - 1;
      if (nextCount <= 0) activeFlushes.delete(key);
      else activeFlushes.set(key, nextCount);
    }
    await withLock(key, async () => {
      const latest = (await loadState(key)) || prepared.state;
      mergeAlertMeta(latest, pendingAlerts.get(key));
      pendingAlerts.delete(key);
      commitFlushSuccess(latest, prepared.messages, config, prepared.currentMs);
      await saveState(key, latest);
    });
    return { batch: prepared.batch, result };
  };

  const ingest = async (rawEnvelope, ingestOptions = {}) => {
    const target = resolveIngestTarget(rawEnvelope, ingestOptions, defaultSettings);
    if (resolveBatchMode(target.envelope, config) === "immediate") {
      return {
        action: "bypass",
        key: target.key,
        envelope: target.envelope,
        result: onBypass ? await onBypass(target.envelope, { key: target.key, tenant: target.tenant }) : undefined
      };
    }

    const outcome = await withLock(target.key, async () => {
      const existing = await loadState(target.key);
      const transition = applyIngestTransition(existing, target, config, now());
      if (transition.kind === "dropped") {
        if (transition.nextState) await saveState(target.key, transition.nextState);
        return { action: "dropped", key: target.key, reason: transition.reason, envelope: transition.envelope };
      }
      if (transition.kind === "ignored") {
        return { action: "ignored", key: target.key, reason: transition.reason, ruleVerdict: transition.ruleVerdict, envelope: transition.envelope };
      }
      await saveState(target.key, transition.nextState);
      if (transition.kind === "flush") {
        return { flushReason: transition.reason, ruleVerdict: transition.ruleVerdict };
      }
      scheduleFlush(target.key, transition.flushReason, transition.delayMs);
      return {
        action: "buffered",
        key: target.key,
        pendingCount: transition.pendingCount,
        nextFlushAt: transition.nextFlushAt
      };
    });
    if (outcome.flushReason) {
      return {
        action: "flushed",
        key: target.key,
        reason: outcome.flushReason,
        ...(outcome.ruleVerdict ? { ruleVerdict: outcome.ruleVerdict } : {}),
        ...(await flush(target.key, { reason: outcome.flushReason }))
      };
    }
    return outcome;
  };

  return {
    ingest,
    flush,
    async flushDue(atMs = now()) {
      const out = [];
      for (const key of await readIndex()) {
        const state = await loadState(key);
        if (isFlushDue(state, atMs)) {
          const item = await flush(key, { reason: "due" });
          if (item) out.push(item);
        }
      }
      return out;
    },
    async restorePending(atMs = now()) {
      const flushed = [];
      const failed = [];
      let scheduled = 0;
      for (const key of await readIndex()) {
        try {
          const state = await loadState(key);
          if (!state || !Array.isArray(state.pending) || state.pending.length === 0) continue;
          if (state.nextFlushAt === null || state.nextFlushAt <= atMs) {
            const item = await flush(key, { reason: "startup" });
            if (item) flushed.push(item);
          } else if (config.autoSchedule !== false) {
            scheduleFlush(key, "startup", Math.max(0, state.nextFlushAt - atMs));
            scheduled++;
          }
        } catch (error) {
          failed.push({ key, error });
        }
      }
      return { flushed, scheduled, failed };
    },
    async flushAll(reason = "manual") {
      const out = [];
      for (const key of await readIndex()) {
        const state = await loadState(key);
        if (state && state.pending?.length > 0) {
          const item = await flush(key, { reason });
          if (item) out.push(item);
        }
      }
      return out;
    },
    shouldSuppressAlert(key, priority = 0, atMs = now()) {
      const state = cache.get(key);
      const pending = pendingAlerts.get(key);
      const meta = {
        lastAlertedAt: pending?.lastAlertedAt ?? state?.lastAlertedAt ?? null,
        lastAlertPriority: pending?.lastAlertPriority ?? state?.lastAlertPriority ?? null
      };
      return evaluateAlertCooldown(meta, priority, config, atMs);
    },
    recordAlert(key, priority = 0, atMs = now()) {
      const meta = applyRecordedAlert(cache.get(key), priority, atMs);
      pendingAlerts.set(key, meta);
      if (!activeFlushes.has(key)) {
        void withLock(key, async () => {
          const latest = await loadState(key);
          if (!latest) return;
          mergeAlertMeta(latest, pendingAlerts.get(key));
          pendingAlerts.delete(key);
          await saveState(key, latest);
        }).catch((err) => console.error("Failed to persist alert cooldown:", err));
      }
    },
    async getState(key) {
      const state = await loadState(key);
      return state ? structuredClone(state) : null;
    },
    async clear(key) {
      await withLock(key, async () => {
        clearTimer(key);
        cache.delete(key);
        pendingAlerts.delete(key);
        if (typeof stateStore.delete === "function") await stateStore.delete(stateKey(key));
      });
      await removeFromIndex(key);
    },
    dispose() {
      for (const key of timers.keys()) clearTimer(key);
      timers.clear();
    }
  };
}

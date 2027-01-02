import {
  DEFAULT_BUFFER_CONFIG,
  applyIngestTransition,
  applyRecordedAlert,
  commitFlushFailure,
  commitFlushSuccess,
  evaluateAlertCooldown,
  evaluateStructuralFilter,
  isFlushDue,
  prepareFlushTransition,
  resolveBatchMode,
  resolveIngestTarget
} from "./conversation-buffer-state.js";

export { DEFAULT_BUFFER_CONFIG, evaluateStructuralFilter, resolveBatchMode };

export function createConversationBuffer(options = {}) {
  const config = { ...DEFAULT_BUFFER_CONFIG, ...options };
  const onFlush = typeof options.onFlush === "function" ? options.onFlush : null;
  const onFlushError = typeof options.onFlushError === "function" ? options.onFlushError : null;
  const onBypass = typeof options.onBypass === "function" ? options.onBypass : null;
  const defaultSettings = options.settings || null;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const schedule = typeof options.schedule === "function" ? options.schedule : (fn, ms) => setTimeout(fn, ms);
  const cancel = typeof options.cancel === "function" ? options.cancel : (id) => clearTimeout(id);
  const states = new Map();
  const timers = new Map();

  const clearTimer = (key) => {
    const id = timers.get(key);
    if (id !== undefined) {
      cancel(id);
      timers.delete(key);
    }
  };

  const scheduleFlush = (key, flushReason, delayMs) => {
    if (config.autoSchedule === false) return;
    clearTimer(key);
    timers.set(key, schedule(() => {
      Promise.resolve(flush(key, { reason: flushReason })).catch((err) => {
        if (onFlushError) onFlushError(err, { key, reason: flushReason });
        else console.error("ConversationBuffer auto-flush failed:", err);
      });
    }, Math.max(0, delayMs)));
  };

  const flush = async (key, { reason = "manual" } = {}) => {
    const state = states.get(key);
    const prepared = prepareFlushTransition(state, key, reason, config, now());
    if (!prepared) return null;
    clearTimer(key);
    let result;
    try {
      result = onFlush ? await onFlush(prepared.batch) : undefined;
    } catch (err) {
      const retry = commitFlushFailure(state, prepared.messages, prepared.prevFirstPendingAt, config, prepared.currentMs);
      scheduleFlush(key, "retry", retry.delayMs);
      throw err;
    }
    commitFlushSuccess(state, prepared.messages, config, prepared.currentMs);
    return { batch: prepared.batch, result };
  };

  const ingest = async (rawEnvelope, ingestOptions = {}) => {
    const target = resolveIngestTarget(rawEnvelope, ingestOptions, defaultSettings);
    const existing = states.get(target.key) || null;
    const transition = applyIngestTransition(existing, target, config, now());

    if (transition.kind === "bypass") {
      const result = onBypass ? await onBypass(transition.envelope, { key: transition.key, tenant: transition.tenant }) : undefined;
      return { action: "bypass", key: transition.key, envelope: transition.envelope, result };
    }
    if (transition.kind === "dropped") {
      if (transition.nextState) states.set(transition.key, transition.nextState);
      return { action: "dropped", key: transition.key, reason: transition.reason, envelope: transition.envelope };
    }
    if (transition.kind === "ignored") {
      return { action: "ignored", key: transition.key, reason: transition.reason, ruleVerdict: transition.ruleVerdict, envelope: transition.envelope };
    }

    states.set(transition.key, transition.nextState);
    if (transition.kind === "flush") {
      return {
        action: "flushed",
        key: transition.key,
        reason: transition.reason,
        ...(transition.ruleVerdict ? { ruleVerdict: transition.ruleVerdict } : {}),
        ...(await flush(transition.key, { reason: transition.reason }))
      };
    }

    scheduleFlush(transition.key, transition.flushReason, transition.delayMs);
    return {
      action: "buffered",
      key: transition.key,
      pendingCount: transition.pendingCount,
      nextFlushAt: transition.nextFlushAt
    };
  };

  return {
    ingest,
    flush,
    async flushDue(atMs = now()) {
      const out = [];
      for (const [key, state] of states.entries()) {
        if (isFlushDue(state, atMs)) {
          const item = await flush(key, { reason: "due" });
          if (item) out.push(item);
        }
      }
      return out;
    },
    async flushAll(reason = "manual") {
      const out = [];
      for (const [key, state] of states.entries()) {
        if (state.pending.length > 0) {
          const item = await flush(key, { reason });
          if (item) out.push(item);
        }
      }
      return out;
    },
    shouldSuppressAlert(key, priority = 0, atMs = now()) {
      return evaluateAlertCooldown(states.get(key), priority, config, atMs);
    },
    recordAlert(key, priority = 0, atMs = now()) {
      const state = states.get(key);
      if (!state) return;
      applyRecordedAlert(state, priority, atMs);
    },
    getState(key) {
      const state = states.get(key);
      return state ? structuredClone(state) : null;
    },
    clear(key) {
      clearTimer(key);
      states.delete(key);
    },
    dispose() {
      for (const key of timers.keys()) clearTimer(key);
      states.clear();
    }
  };
}

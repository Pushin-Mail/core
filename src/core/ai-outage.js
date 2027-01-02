import { resolveTenantContext, tenantScopeKey } from "./context.js";
import { resolveStore } from "./store.js";
import { getErrorMessage } from "./errors.js";
import { classifyAiError, redactAiSecrets } from "../providers/errors.js";

export const AI_OUTAGE_KEY = "ai-outage";
const KV_WRITE_RETRY_MS = 1_100;
const outageLocks = new WeakMap();
const stringOutageLocks = new Map();

function resolveOutageLockTarget(env) {
  if (env?.SETTINGS_STORE && (typeof env.SETTINGS_STORE === "object" || typeof env.SETTINGS_STORE === "function")) {
    return env.SETTINGS_STORE;
  }
  if (env?.SETTINGS_KV && (typeof env.SETTINGS_KV === "object" || typeof env.SETTINGS_KV === "function")) {
    return env.SETTINGS_KV;
  }
  if (env?.SETTINGS_DB && (typeof env.SETTINGS_DB === "object" || typeof env.SETTINGS_DB === "function")) {
    return env.SETTINGS_DB;
  }
  if (env?.UPSTASH_REDIS_REST_URL) {
    return `upstash:${String(env.UPSTASH_REDIS_REST_URL)}:${String(env.UPSTASH_REDIS_PREFIX || "")}`;
  }
  return env && (typeof env === "object" || typeof env === "function") ? env : null;
}

function getLockBucket(target) {
  if (typeof target === "string") {
    let byKey = stringOutageLocks.get(target);
    if (!byKey) {
      byKey = new Map();
      stringOutageLocks.set(target, byKey);
    }
    return { map: byKey, cleanup: () => { if (byKey.size === 0) stringOutageLocks.delete(target); } };
  }
  let byKey = outageLocks.get(target);
  if (!byKey) {
    byKey = new Map();
    outageLocks.set(target, byKey);
  }
  return { map: byKey, cleanup: () => {} };
}

async function withOutageLock(target, key, fn) {
  if (!target) return fn();
  const { map: byKey, cleanup } = getLockBucket(target);
  const previous = byKey.get(key) || Promise.resolve();
  let release = () => {};
  const current = new Promise((resolve) => { release = () => resolve(undefined); });
  const chain = previous.then(() => current, () => current);
  byKey.set(key, chain);
  await previous.catch(() => void 0);
  try {
    return await fn();
  } finally {
    release();
    if (byKey.get(key) === chain) {
      byKey.delete(key);
      cleanup();
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function outageStorageKey(tenant) {
  return tenantScopeKey(resolveTenantContext(tenant), AI_OUTAGE_KEY);
}

function getProviderDisplayName(providerId) {
  const map = {
    cloudflare: "Cloudflare Workers AI",
    openai: "OpenAI-Compatible",
    anthropic: "Anthropic (Claude)",
    gemini: "Google Gemini",
    ollama: "Ollama (Self-Hosted / Local)",
    "ollama-cloud": "Ollama Cloud"
  };
  const key = String(providerId || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : (providerId || "AI Provider");
}

function modeOutcomeText(mode, willRetry) {
  if (mode === "rules_only") return "Meanwhile, only pre-triage rules run; unclassified messages are skipped.";
  if (mode === "low_priority") return "Meanwhile, unclassified messages are sent as low priority.";
  return willRetry ? "Unprocessed mail will be retried automatically." : "This message was not processed and may need to be resent.";
}

export function collectEnvAiSecrets(env, settings) {
  return [
    settings?.aiApiKey,
    env?.OPENAI_API_KEY,
    env?.ANTHROPIC_API_KEY,
    env?.GEMINI_API_KEY,
    env?.OLLAMA_API_KEY
  ].filter((value) => typeof value === "string" && value.trim().length > 0);
}

export async function getAiOutageState(env, tenant) {
  const store = resolveStore(env);
  if (!store) return null;
  const state = await store.getJson(outageStorageKey(tenant)).catch(() => null);
  return state && typeof state === "object" && state.active === true ? state : null;
}

export function normalizeAiFailure(err, settings, env) {
  const secrets = collectEnvAiSecrets(env, settings);
  const provider = String(
    (err && typeof err === "object" && "provider" in err && err.provider)
      ? err.provider
      : (settings?.aiProvider || env?.AI_PROVIDER || "cloudflare")
  );
  const providerLabel = getProviderDisplayName(provider);
  if (err && typeof err === "object" && "aiFailure" in err && err.aiFailure && typeof err.aiFailure === "object") {
    const existing = err.aiFailure;
    return {
      ...existing,
      provider: existing.provider || provider,
      summary: redactAiSecrets(existing.summary || "", secrets),
      detail: redactAiSecrets(existing.detail || "", secrets)
    };
  }
  return classifyAiError(err, { provider, providerLabel, secrets });
}

export async function recordAiFailure(env, err, settings, options = {}) {
  if (options.dryRun) return { transitioned: false, alerted: false, state: null };
  const store = resolveStore(env);
  const lockTarget = resolveOutageLockTarget(env);
  const key = outageStorageKey(options.tenant);
  const nowMs = typeof options.now === "number" ? options.now : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const failure = normalizeAiFailure(err, settings, env);
  const providerLabel = getProviderDisplayName(failure.provider);
  const mode = settings?.aiFailureMode || "retry";
  const isProviderWide = failure.providerWide !== false;

  const dispatchFailureAlert = async () => {
    const dispatch = options.dispatchNotifications;
    if (settings?.notifyOnError === false || typeof dispatch !== "function") return false;
    const sourceLabel = options.sourceLabel ? ` from ${options.sourceLabel}` : "";
    const subjectNote = options.subject ? ` ("${String(options.subject).slice(0, 40)}")` : "";
    const outcome = modeOutcomeText(mode, Boolean(options.willRetry));
    const lines = [
      `${failure.summary}${sourceLabel ? ` (while triaging${sourceLabel}${subjectNote})` : ""}`,
      outcome,
      "Check Settings -> AI Configuration."
    ];
    if (failure.hint) lines.push(failure.hint);
    if (failure.detail) lines.push(`Details: ${failure.detail}`);
    try {
      const result = await dispatch(env, {
        title: `AI Provider Error: ${providerLabel}`,
        message: lines.join("\n"),
        priority: 1,
        accountType: "AUTOMATED",
        groupKey: "ai-provider"
      }, { tenant: options.tenant });
      return result === undefined || result === null || result.sent !== 0;
    } catch (dispatchErr) {
      console.error("Failed to send AI outage alert:", getErrorMessage(dispatchErr));
      return false;
    }
  };

  if (!isProviderWide) {
    if (options.skipMessageAlert) {
      return { transitioned: false, alerted: false, state: null, failure };
    }
    const alerted = await dispatchFailureAlert();
    return { transitioned: false, alerted, state: null, failure };
  }

  const claim = await withOutageLock(lockTarget, key, async () => {
    let existing = null;
    if (store) {
      existing = await store.getJson(key).catch(() => null);
      if (existing && typeof existing === "object" && existing.active === true) {
        const retryDue = !existing.alertSentAt && !(nowMs - Date.parse(existing.lastAlertAttemptAt || "") < 60 * 60 * 1000);
        if (!retryDue) {
          return { shouldDispatch: false, existing, stagedState: null };
        }
      }
    }
    const stagedState = {
      active: true,
      provider: failure.provider,
      type: failure.type,
      summary: failure.summary,
      detail: failure.detail,
      retryable: Boolean(failure.retryable),
      startedAt: (existing && typeof existing === "object" && existing.startedAt) || nowIso,
      alertSentAt: null,
      lastAlertAttemptAt: nowIso,
      mode
    };
    if (store) {
      await store.putJson(key, stagedState).catch(() => void 0);
    }
    return { shouldDispatch: true, existing, stagedState };
  });

  if (!claim.shouldDispatch || !claim.stagedState) {
    return { transitioned: false, alerted: false, state: claim.existing, failure };
  }

  const alerted = await dispatchFailureAlert();
  const nextState = alerted ? { ...claim.stagedState, alertSentAt: nowIso } : claim.stagedState;
  if (alerted && store) {
    const writeIfStillActive = async () => withOutageLock(lockTarget, key, async () => {
      const latest = await store.getJson(key).catch(() => null);
      if (latest && typeof latest === "object" && latest.active === true) {
        await store.putJson(key, nextState);
      }
    });
    try {
      await writeIfStillActive();
    } catch {
      await delay(KV_WRITE_RETRY_MS);
      try {
        await writeIfStillActive();
      } catch {
        void 0;
      }
    }
  }

  return { transitioned: !(claim.existing && claim.existing.active === true), alerted, state: nextState, failure };
}

export async function recordAiRecovery(env, providerId, settings, options = {}) {
  if (options.dryRun) return { transitioned: false, alerted: false };
  const store = resolveStore(env);
  if (!store) return { transitioned: false, alerted: false };
  const lockTarget = resolveOutageLockTarget(env);
  const key = outageStorageKey(options.tenant);
  const preview = await store.getJson(key).catch(() => null);
  if (!preview || typeof preview !== "object" || preview.active !== true) {
    return { transitioned: false, alerted: false };
  }

  const cleared = await withOutageLock(lockTarget, key, async () => {
    const current = await store.getJson(key).catch(() => null);
    if (!current || typeof current !== "object" || current.active !== true) {
      return null;
    }
    if (typeof store.delete === "function") {
      await store.delete(key).catch(() => void 0);
    } else {
      await store.putJson(key, { active: false }).catch(() => void 0);
    }
    return current;
  });

  if (!cleared) return { transitioned: false, alerted: false };

  let alerted = false;
  const dispatch = options.dispatchNotifications;
  if (settings?.notifyOnError !== false && typeof dispatch === "function") {
    const provider = String(providerId || cleared.provider || "cloudflare");
    const providerLabel = getProviderDisplayName(provider);
    const sinceText = cleared.startedAt ? ` (down since ${cleared.startedAt})` : "";
    try {
      await dispatch(env, {
        title: `AI Provider Recovered: ${providerLabel}`,
        message: `${providerLabel} is working again${sinceText}. Normal AI triage has resumed.`,
        priority: 0,
        accountType: "AUTOMATED",
        groupKey: "ai-provider"
      }, { tenant: options.tenant });
      alerted = true;
    } catch (dispatchErr) {
      console.error("Failed to send AI recovery alert:", getErrorMessage(dispatchErr));
    }
  }

  return { transitioned: true, alerted };
}

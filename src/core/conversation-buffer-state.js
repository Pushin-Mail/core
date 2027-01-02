import { resolveTenantContext, tenantScopeKey } from "./context.js";
import { normalizeEnvelope } from "./envelope.js";
import { getErrorMessage } from "./errors.js";
import { evaluatePreRules, matchesConversationPattern, matchesSenderPattern } from "./rules.js";

export const DEFAULT_BUFFER_CONFIG = {
  debounceMs: 10000,
  maxWaitMs: 45000,
  maxBatchSize: 20,
  maxContextMessages: 15,
  contextTtlMs: 20 * 60 * 1000,
  alertCooldownMs: 0,
  bufferedKinds: ["chat"],
  dropSystemEvents: true,
  dropEmptyMessages: true,
  ignoreUnmentionedGroupMessages: false,
  allowMentionsInMuted: false,
  burstThreshold: 0,
  burstWindowMs: 60000,
  mutedConversationIds: [],
  autoSchedule: true
};

export function resolveBatchMode(envelope, config = DEFAULT_BUFFER_CONFIG) {
  if (envelope?.batchMode === "immediate" || envelope?.batchMode === "buffered") return envelope.batchMode;
  const kind = envelope?.source?.kind || "email";
  if (kind === "email") return "immediate";
  const bufferedKinds = Array.isArray(config?.bufferedKinds) ? config.bufferedKinds : DEFAULT_BUFFER_CONFIG.bufferedKinds;
  return bufferedKinds.includes(kind) ? "buffered" : "immediate";
}

function isEmptyContent(envelope) {
  return !String(envelope?.bodyText || "").trim()
    && !(Array.isArray(envelope?.attachmentsMeta) && envelope.attachmentsMeta.length > 0)
    && !(Array.isArray(envelope?.signals?.attachmentTypes) && envelope.signals.attachmentTypes.length > 0);
}

export function evaluateStructuralFilter(envelope, configInput = {}, settings, state, nowMs = Date.now()) {
  const config = { ...DEFAULT_BUFFER_CONFIG, ...configInput };
  if (config.dropSystemEvents !== false && envelope?.signals?.isSystemEvent) {
    return { drop: true, reason: "system_event", directTrigger: false };
  }
  if (config.dropEmptyMessages !== false && isEmptyContent(envelope)) {
    return { drop: true, reason: "empty_message", directTrigger: false };
  }

  const isVip = Boolean(matchesSenderPattern(envelope?.sender, settings?.rules?.alwaysUrgentSenders));
  const isDirectTrigger = Boolean(envelope?.signals?.mentionsMe || envelope?.signals?.isReplyToMe || isVip);
  const mutedPatterns = [
    ...(Array.isArray(config.mutedConversationIds) ? config.mutedConversationIds : []),
    ...(Array.isArray(settings?.rules?.ignoreConversations) ? settings.rules.ignoreConversations : [])
  ];
  if (matchesConversationPattern(envelope?.conversation, mutedPatterns) && !(config.allowMentionsInMuted && isDirectTrigger)) {
    return { drop: true, reason: "muted_conversation", directTrigger: isDirectTrigger };
  }

  const isGroupLike = envelope?.conversation?.type === "group" || envelope?.conversation?.type === "channel";
  const isAlwaysUrgentConv = Boolean(matchesConversationPattern(envelope?.conversation, settings?.rules?.alwaysUrgentConversations));
  if (config.ignoreUnmentionedGroupMessages && isGroupLike && !isDirectTrigger && !isAlwaysUrgentConv) {
    const threshold = Number(config.burstThreshold) || 0;
    const windowMs = Number(config.burstWindowMs) > 0 ? Number(config.burstWindowMs) : DEFAULT_BUFFER_CONFIG.burstWindowMs;
    const recentCount = threshold > 0 && Array.isArray(state?.recentArrivalTimes)
      ? state.recentArrivalTimes.filter((ts) => nowMs - ts <= windowMs).length
      : 0;
    if (threshold <= 0 || recentCount < threshold) {
      return { drop: true, reason: "unmentioned_group", directTrigger: false };
    }
  }
  return { drop: false, reason: null, directTrigger: isDirectTrigger };
}

export function createEmptyConversationState(tenant, envelope) {
  return {
    tenant,
    accountId: envelope.accountId,
    source: { ...envelope.source },
    conversation: { ...envelope.conversation },
    pending: [],
    context: [],
    recentArrivalTimes: [],
    firstPendingAt: null,
    nextFlushAt: null,
    lastAlertedAt: null,
    lastAlertPriority: null
  };
}

export function mergeAlertMeta(target, candidate) {
  if (!target || !candidate || candidate.lastAlertedAt === null || candidate.lastAlertedAt === undefined) return;
  if (target.lastAlertedAt === null || candidate.lastAlertedAt >= target.lastAlertedAt) {
    target.lastAlertedAt = candidate.lastAlertedAt;
    target.lastAlertPriority = candidate.lastAlertPriority;
  }
}

export function evaluateAlertCooldown(meta, priority = 0, config = DEFAULT_BUFFER_CONFIG, atMs = Date.now()) {
  const lastAlertedAt = meta?.lastAlertedAt ?? null;
  const lastAlertPriority = meta?.lastAlertPriority ?? null;
  const cooldownMs = Number(config?.alertCooldownMs) || 0;
  if (cooldownMs <= 0 || lastAlertedAt === null || atMs - lastAlertedAt >= cooldownMs) {
    return { suppressed: false, escalated: false, lastAlertedAt, lastAlertPriority };
  }
  const escalated = Number(priority) > Number(lastAlertPriority ?? -1);
  return { suppressed: !escalated, escalated, lastAlertedAt, lastAlertPriority };
}

export function applyRecordedAlert(state, priority = 0, atMs = Date.now()) {
  const meta = { lastAlertedAt: atMs, lastAlertPriority: Number(priority) || 0 };
  if (state) mergeAlertMeta(state, meta);
  return meta;
}

export function resolveIngestTarget(rawEnvelope, ingestOptions = {}, defaultSettings) {
  const effectiveSettings = ingestOptions.settings || defaultSettings || null;
  const tenant = resolveTenantContext(ingestOptions.tenant || rawEnvelope?.tenant);
  const envelope = normalizeEnvelope(rawEnvelope, { maxBodyLength: effectiveSettings?.maxBodyLength });
  const key = tenantScopeKey(tenant, "conv", envelope.accountId, envelope.conversation.id);
  return { effectiveSettings, tenant, envelope, key };
}

export function applyIngestTransition(existingState, target, configInput = {}, currentMs = Date.now()) {
  const config = { ...DEFAULT_BUFFER_CONFIG, ...configInput };
  const { effectiveSettings, tenant, envelope, key } = target;
  if (resolveBatchMode(envelope, config) === "immediate") {
    return { kind: "bypass", key, tenant, envelope };
  }

  const isCountable = config.burstThreshold > 0
    && (envelope.conversation.type === "group" || envelope.conversation.type === "channel")
    && !(config.dropSystemEvents !== false && envelope.signals?.isSystemEvent)
    && !(config.dropEmptyMessages !== false && isEmptyContent(envelope));
  const preWindowMs = Number(config.burstWindowMs) > 0 ? Number(config.burstWindowMs) : DEFAULT_BUFFER_CONFIG.burstWindowMs;
  const previewState = isCountable
    ? { recentArrivalTimes: [...(existingState?.recentArrivalTimes || []).filter((ts) => currentMs - ts <= preWindowMs), currentMs] }
    : existingState;

  const filter = evaluateStructuralFilter(envelope, config, effectiveSettings, previewState, currentMs);
  if (filter.drop) {
    let nextState = null;
    if (filter.reason === "unmentioned_group" && isCountable) {
      nextState = existingState || createEmptyConversationState(tenant, envelope);
      nextState.conversation = { ...nextState.conversation, ...envelope.conversation };
      nextState.recentArrivalTimes = previewState.recentArrivalTimes;
    }
    return { kind: "dropped", key, reason: filter.reason, envelope, nextState };
  }

  const isVip = Boolean(matchesSenderPattern(envelope.sender, effectiveSettings?.rules?.alwaysUrgentSenders));
  const isDirect = Boolean(
    filter.directTrigger
    || isVip
    || matchesConversationPattern(envelope.conversation, effectiveSettings?.rules?.alwaysUrgentConversations)
  );
  const ruleSettings = effectiveSettings && config.allowMentionsInMuted && isDirect
    ? { ...effectiveSettings, rules: { ...(effectiveSettings.rules || {}), ignoreConversations: [] } }
    : effectiveSettings;
  const ruleVerdict = evaluatePreRules(envelope, ruleSettings);
  if (ruleVerdict && ruleVerdict.is_urgent === false) {
    return { kind: "ignored", key, reason: ruleVerdict._ruleMatch?.rule || "rule", ruleVerdict, envelope };
  }

  const state = existingState || createEmptyConversationState(tenant, envelope);
  state.conversation = { ...state.conversation, ...envelope.conversation };
  if (isCountable) state.recentArrivalTimes = previewState.recentArrivalTimes;
  state.pending.push(envelope);
  if (state.firstPendingAt === null) state.firstPendingAt = currentMs;

  if (ruleVerdict?.is_urgent === true) {
    return { kind: "flush", key, reason: "urgent_fast_path", ruleVerdict, nextState: state };
  }
  if (state.pending.length >= Math.max(1, Number(config.maxBatchSize) || 1)) {
    return { kind: "flush", key, reason: "max_batch_size", ruleVerdict: null, nextState: state };
  }

  const maxWaitDeadline = state.firstPendingAt + Math.max(0, Number(config.maxWaitMs) || 0);
  const debounceDeadline = currentMs + Math.max(0, Number(config.debounceMs) || 0);
  state.nextFlushAt = Math.min(debounceDeadline, maxWaitDeadline);
  const flushReason = state.nextFlushAt === maxWaitDeadline ? "max_wait" : "debounce";
  return {
    kind: "buffered",
    key,
    nextState: state,
    pendingCount: state.pending.length,
    nextFlushAt: state.nextFlushAt,
    flushReason,
    delayMs: Math.max(0, state.nextFlushAt - currentMs)
  };
}

export function prepareFlushTransition(state, key, reason = "manual", configInput = {}, currentMs = Date.now()) {
  if (!state || !Array.isArray(state.pending) || state.pending.length === 0) return null;
  const config = { ...DEFAULT_BUFFER_CONFIG, ...configInput };
  const ttlMs = Number(config.contextTtlMs);
  if (Number.isFinite(ttlMs) && ttlMs > 0) {
    state.context = (state.context || []).filter((item) => currentMs - item.bufferedAt <= ttlMs);
  }
  const prevFirstPendingAt = state.firstPendingAt;
  const messages = state.pending.splice(0, state.pending.length);
  const contextMessages = (state.context || []).map(({ bufferedAt: _bufferedAt, ...msg }) => msg);
  state.firstPendingAt = null;
  state.nextFlushAt = null;
  const batch = {
    kind: "batch",
    key,
    tenant: { ...state.tenant },
    accountId: state.accountId,
    source: { ...state.source },
    conversation: { ...state.conversation },
    messages,
    contextMessages,
    reason,
    flushedAt: new Date(currentMs).toISOString()
  };
  return { batch, state, messages, prevFirstPendingAt, currentMs };
}

export function commitFlushSuccess(state, messages, configInput = {}, currentMs = Date.now()) {
  const config = { ...DEFAULT_BUFFER_CONFIG, ...configInput };
  state.context = [...(state.context || []), ...messages.map((msg) => ({ ...msg, bufferedAt: currentMs }))];
  const maxCtx = Math.max(0, Number(config.maxContextMessages) || 0);
  if (state.context.length > maxCtx) {
    state.context = maxCtx === 0 ? [] : state.context.slice(-maxCtx);
  }
  return state;
}

export function commitFlushFailure(state, messages, prevFirstPendingAt, configInput = {}, currentMs = Date.now()) {
  const config = { ...DEFAULT_BUFFER_CONFIG, ...configInput };
  state.pending = [...messages, ...(state.pending || [])];
  if (state.firstPendingAt === null) {
    state.firstPendingAt = prevFirstPendingAt ?? currentMs;
  }
  state.nextFlushAt = currentMs + Math.max(1000, Number(config.debounceMs) || 1000);
  return {
    nextFlushAt: state.nextFlushAt,
    delayMs: Math.max(0, state.nextFlushAt - currentMs)
  };
}

export async function flushEach(keys, flushKey) {
  const flushed = [];
  const errors = [];
  for (const key of keys) {
    try {
      const item = await flushKey(key);
      if (item) flushed.push(item);
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} conversations failed to flush; first: ${getErrorMessage(errors[0])}`);
  return flushed;
}

export function isFlushDue(state, atMs = Date.now()) {
  return Boolean(
    state
    && Array.isArray(state.pending)
    && state.pending.length > 0
    && state.nextFlushAt !== null
    && state.nextFlushAt <= atMs
  );
}

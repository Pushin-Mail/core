import { getConfiguredModels, VALID_ACCOUNT_TYPES } from "./config.js";
import { DEFAULT_SETTINGS, getNotificationTargets, getSettings } from "./settings.js";
import { evaluatePreRules, shouldSuppressForQuietHours } from "./rules.js";
import { emailToEnvelope, formatEnvelopeSender, isEnvelopeBatch, normalizeEnvelope, parseFiniteNumber } from "./envelope.js";
import { composePrompt, getActiveBoxCategories, isBoxProfile, normalizePromptProfile, renderLegacyPrompt } from "./prompt-profile.js";
import { normalizeHooks, resolveTenantContext, runLifecycleHook, tenantScopeKey } from "./context.js";
import { buildEmailTitle, buildFooterLines, buildMetadataLines, composeBoundedMessage, truncateText } from "./notification-format.js";
import { getErrorMessage } from "./errors.js";
import { collectEnvAiSecrets, isAiUnavailableError, recordAiFailure, reportTriageOutageOutcome } from "./ai-outage.js";
import { corePriorityToLevel, mapCorePriorityForChannel } from "../notifiers/priority.js";
import { isAiModelsOrgLocked } from "./org-policy.js";
import { getDecisionEscalationReason, normalizeDecisionOutput } from "../providers/decision.js";
import { classifyAiError, isUnusableModelOutput, redactAiSecrets } from "../providers/errors.js";
import { resolveActiveModels, resolveEffectiveBaseUrl } from "../providers/model-lifecycle.js";
import { clearRememberedModel, getRememberedModel, notifySwapOnceIfPending, selectLiveReplacement } from "../providers/live-model-swap.js";

const isValidTriage = (obj, requireSummary = true) => (
  obj !== null && obj !== undefined && typeof obj.is_urgent === "boolean" && typeof obj.account_type === "string"
  && typeof obj.reason === "string" && (requireSummary ? typeof obj.summary === "string" : (obj.summary === undefined || obj.summary === null || typeof obj.summary === "string"))
);

function extractTriagePayload(rawResult, requireSummary = true) {
  if (isValidTriage(rawResult, requireSummary)) return rawResult;
  const candidate = rawResult?.response ?? rawResult?.choices?.[0]?.message?.content;
  if (!candidate) return null;
  const parsed = typeof candidate === "string" ? JSON.parse(candidate) : candidate;
  return isValidTriage(parsed, requireSummary) ? parsed : null;
}

function normalizeInput(envelopeOrBatch, maxBodyLength) {
  if (!isEnvelopeBatch(envelopeOrBatch)) return normalizeEnvelope(envelopeOrBatch, { maxBodyLength });
  const messages = (envelopeOrBatch.messages || []).map((m) => normalizeEnvelope(m, { maxBodyLength }));
  const contextMessages = (envelopeOrBatch.contextMessages || []).map((m) => normalizeEnvelope(m, { maxBodyLength }));
  const first = messages[0] || {};
  return {
    ...envelopeOrBatch, kind: "batch", accountId: envelopeOrBatch.accountId || first.accountId || "default",
    source: envelopeOrBatch.source || first.source || { kind: "chat", provider: "chat" },
    conversation: envelopeOrBatch.conversation || first.conversation || { id: "default", type: "dm", name: "" },
    messages, contextMessages
  };
}

function shouldUsePromptProfile(input, settings) {
  const isDefaultPrompt = !settings?.urgencyPrompt || settings.urgencyPrompt === DEFAULT_SETTINGS.urgencyPrompt;
  if (settings?.promptProfile && (settings.preferPromptProfile === true || isDefaultPrompt)) return true;
  return Boolean((isEnvelopeBatch(input) || input?.source?.kind === "chat") && isDefaultPrompt);
}

function applyBoxCategoryPolicy(payload, profile, categoryId, confidence) {
  const { inclusions, exclusions } = getActiveBoxCategories(profile);
  const inclusionMap = new Map(inclusions.map((c) => [c.id, c]));
  const exclusionMap = new Map(exclusions.map((c) => [c.id, c]));
  const isKnownId = (id) => inclusionMap.has(id) || exclusionMap.has(id) || id === "dont_notify";
  const rawMatchedBoxes = Array.isArray(payload.matched_boxes)
    ? payload.matched_boxes.map((id) => String(id || "").trim()).filter(Boolean)
    : null;
  const matchedBoxes = rawMatchedBoxes !== null && (rawMatchedBoxes.length === 0 || rawMatchedBoxes.some(isKnownId))
    ? rawMatchedBoxes
    : null;
  const resolution = typeof payload.conflict_resolution === "string"
    ? payload.conflict_resolution.trim().toLowerCase()
    : "";
  const build = (matchedCategory, isUrgent, priority, resolvedId, unmatched) => ({
    matchedCategory,
    triage: {
      is_urgent: isUrgent,
      account_type: payload.account_type,
      reason: payload.reason,
      summary: typeof payload.summary === "string" ? payload.summary : "",
      priority,
      category_id: resolvedId,
      confidence
    },
    unmatched
  });
  const safeFallbackInclusion = () => {
    if (categoryId && inclusionMap.has(categoryId)) return inclusionMap.get(categoryId);
    const lowest = inclusions[inclusions.length - 1];
    return lowest ? { ...lowest, quietHoursOverride: false } : null;
  };
  const fallbackExclusion = exclusions.find((c) => c.locked !== true) || exclusions[0] || null;
  const lockedFromBoxes = matchedBoxes
    ? matchedBoxes.map((id) => exclusionMap.get(id)).find((cat) => cat && cat.locked === true)
    : null;
  const lockedFromCategory = categoryId && exclusionMap.get(categoryId)?.locked === true
    ? exclusionMap.get(categoryId)
    : null;
  const lockedExclusion = lockedFromBoxes || lockedFromCategory || null;
  if (lockedExclusion) {
    return build(lockedExclusion, false, 0, lockedExclusion.id, false);
  }

  if (matchedBoxes !== null) {
    if (matchedBoxes.length === 0) {
      if (payload.is_urgent === true && resolution !== "exclusion_more_specific" && categoryId && inclusionMap.has(categoryId)) {
        const matched = inclusionMap.get(categoryId);
        return build(matched, true, matched.priority, matched.id, false);
      }
      return build(fallbackExclusion, false, 0, "dont_notify", true);
    }
    const matchedInclusions = matchedBoxes
      .map((id) => inclusionMap.get(id))
      .filter(Boolean)
      .sort((a, b) => b.priority - a.priority);
    const matchedUserExclusion = matchedBoxes
      .map((id) => exclusionMap.get(id))
      .find((cat) => cat && cat.locked !== true) || (matchedBoxes.includes("dont_notify") ? (exclusionMap.get("dont_notify") || null) : null);
    const hasExclusionMatch = Boolean(matchedUserExclusion || matchedBoxes.includes("dont_notify"));
    if (matchedInclusions.length > 0 && hasExclusionMatch) {
      if (resolution === "exclusion_more_specific") {
        return build(matchedUserExclusion, false, 0, matchedUserExclusion?.id || "dont_notify", false);
      }
      const winner = matchedInclusions[0];
      return build(winner, true, winner.priority, winner.id, false);
    }
    if (matchedInclusions.length > 0) {
      const winner = matchedInclusions[0];
      return build(winner, true, winner.priority, winner.id, false);
    }
    if (hasExclusionMatch) {
      if (resolution === "inclusion_more_specific" || resolution === "unclear" || (payload.is_urgent === true && resolution !== "exclusion_more_specific" && categoryId && inclusionMap.has(categoryId))) {
        const winner = safeFallbackInclusion();
        return build(winner, true, winner ? winner.priority : 1, winner ? winner.id : "notify_me", false);
      }
      return build(matchedUserExclusion, false, 0, matchedUserExclusion?.id || "dont_notify", false);
    }
  }

  if (categoryId && inclusionMap.has(categoryId)) {
    const matched = inclusionMap.get(categoryId);
    return build(matched, true, matched.priority, matched.id, false);
  }
  const matchedExclusion = categoryId ? (exclusionMap.get(categoryId) || null) : null;
  if (matchedExclusion || categoryId === "dont_notify") {
    if (resolution !== "exclusion_more_specific" && (payload.is_urgent === true || resolution === "inclusion_more_specific" || resolution === "unclear")) {
      const winner = safeFallbackInclusion();
      return build(winner, true, winner ? winner.priority : 1, winner ? winner.id : "notify_me", false);
    }
    return build(matchedExclusion, false, 0, matchedExclusion?.id || "dont_notify", false);
  }
  if (categoryId === "none" || categoryId === "unmatched") {
    return build(fallbackExclusion, false, 0, "dont_notify", true);
  }
  if (payload.is_urgent === true) {
    const winner = safeFallbackInclusion();
    return build(winner, true, winner ? winner.priority : 1, winner ? winner.id : null, false);
  }
  return build(fallbackExclusion, false, 0, "dont_notify", true);
}

function applyCategoryPolicy(payload, profile, settings) {
  const settingsPriority = parseFiniteNumber(settings?.defaultPriority);
  const defaultPriority = payload.is_urgent ? (settingsPriority !== null ? settingsPriority : 1) : 0;
  const categoryId = typeof payload.category_id === "string" ? payload.category_id.trim() : "";
  const rawConfidence = parseFiniteNumber(payload.confidence);
  const confidence = rawConfidence !== null ? Math.max(0, Math.min(1, rawConfidence)) : null;
  if (isBoxProfile(profile)) {
    return applyBoxCategoryPolicy(payload, profile, categoryId, confidence);
  }
  const matchedCategory = profile && categoryId ? profile.categories.find((c) => c.enabled && c.id === categoryId) || null : null;
  const rawPriority = parseFiniteNumber(payload.priority);
  let isUrgent = payload.is_urgent;
  let priority = rawPriority !== null ? Math.max(0, Math.min(3, Math.round(rawPriority))) : (matchedCategory ? matchedCategory.priority : defaultPriority);
  if (matchedCategory?.notify === "never" || matchedCategory?.priority === 0) { isUrgent = false; priority = 0; }
  else if (matchedCategory?.notify === "always") { isUrgent = true; if (priority === 0) priority = matchedCategory.priority; }
  return {
    matchedCategory,
    triage: { is_urgent: isUrgent, account_type: payload.account_type, reason: payload.reason, summary: typeof payload.summary === "string" ? payload.summary : "", priority, category_id: categoryId || null, confidence },
    unmatched: undefined
  };
}

function formatNotificationPayload(triage, input, settings, shouldSummarize, matchedCategory, useCorePriority = false) {
  const includeReason = settings?.includeReason !== false;
  const includeAccountType = settings?.includeAccountType !== false;
  const footerLines = buildFooterLines({ reason: triage.reason, accountType: triage.account_type, includeReason, includeAccountType });
  const isBatch = isEnvelopeBatch(input);
  const sourceKind = input?.source?.kind || "email";
  const convId = input?.conversation?.id || "";
  const filter = matchedCategory?.targetFilter || null;
  const sound = filter?.sound || settings?.defaultSound || "siren";
  const filterPriority = parseFiniteNumber(filter?.priority);
  const settingsPriority = parseFiniteNumber(settings?.defaultPriority);
  const applyCoreScale = Boolean(useCorePriority && filterPriority === null);
  const priority = filterPriority !== null
    ? filterPriority
    : (applyCoreScale
      ? mapCorePriorityForChannel("pushover", triage.priority)
      : (settingsPriority !== null ? settingsPriority : 1));
  const common = {
    sound, priority, accountType: triage.account_type, reason: triage.reason, summary: triage.summary,
    summarized: shouldSummarize, includeReason, includeAccountType, categoryId: triage.category_id,
    triagePriority: triage.priority, groupKey: convId || undefined, conversationId: convId || undefined, sourceKind,
    ...(applyCoreScale ? { priorityScale: "core", priorityLevel: corePriorityToLevel(triage.priority) } : {})
  };

  if (!isBatch && sourceKind === "email") {
    const sender = formatEnvelopeSender(input.sender);
    const title = shouldSummarize ? (input.subject || "Email Alert").slice(0, 80) : buildEmailTitle({ sender, subject: input.subject }, 120);
    const message = shouldSummarize ? [triage.summary, ...footerLines].join("\n\n") : composeBoundedMessage({ header: buildMetadataLines({ sender, to: input.to }).join("\n"), body: input.bodyText, footer: footerLines.join("\n") });
    return { title, message, ...common, sender, to: input.to, subject: input.subject, body: input.bodyText, date: input.date };
  }

  const messages = isBatch ? input.messages : [input];
  const lastMsg = messages[messages.length - 1] || {};
  const convLabel = input.conversation?.name || input.subject || convId || "Message Alert";
  const body = isBatch || sourceKind === "chat"
    ? messages.map((m) => `${formatEnvelopeSender(m.sender)}:${m.quotedMessage?.text ? ` [replying to "${m.quotedMessage.text.slice(0, 80)}"]` : ""} ${m.bodyText || ""}`.trim()).join("\n")
    : (input.bodyText || "");
  const header = isBatch ? `${input.conversation?.type || "chat"}: ${convLabel}` : buildMetadataLines({ sender: formatEnvelopeSender(lastMsg.sender), to: input.to }).join("\n");
  return {
    title: truncateText(convLabel, shouldSummarize ? 80 : 120),
    message: shouldSummarize ? [triage.summary, ...footerLines].join("\n\n") : composeBoundedMessage({ header, body, footer: footerLines.join("\n") }),
    ...common, sender: formatEnvelopeSender(lastMsg.sender), to: lastMsg.to || "", subject: convLabel, body, date: lastMsg.date || ""
  };
}

async function applyDedupe(input, tenant, dedupeStore, dryRun) {
  if (!dedupeStore) return { skippedAll: false, input, markedScopes: [] };
  const markedScopes = [];
  const check = async (msg) => {
    if (!msg?.messageId) return false;
    const scope = { tenant, accountId: msg.accountId || input.accountId || "default", messageId: msg.messageId };
    const isDuplicate = dryRun ? await dedupeStore.has(scope) : await dedupeStore.checkAndMark(scope);
    if (!dryRun && !isDuplicate) markedScopes.push(scope);
    return isDuplicate;
  };
  if (!isEnvelopeBatch(input)) return { skippedAll: await check(input), input, markedScopes };
  const remaining = [];
  for (const msg of input.messages) { if (!(await check(msg))) remaining.push(msg); }
  return remaining.length === 0 ? { skippedAll: true, input, markedScopes } : { skippedAll: false, input: { ...input, messages: remaining }, markedScopes };
}

function buildResult(fields) {
  const { triage, usedModel, provider, source, matchedRule, matchedCategory, suppressed, suppressedByCooldown, deduplicated, shouldSummarize, errors, startedAt, tenant, cascade, fallbackMode, aiError, unmatched, modelSwap } = fields;
  const meta = {
    model: usedModel, provider, source, matchedRule,
    suppressedByQuietHours: suppressed, suppressedByCooldown, deduplicated,
    quietHoursOverride: Boolean(matchedCategory?.quietHoursOverride),
    categoryId: triage.category_id, priority: triage.priority,
    dispatched: false, summarized: shouldSummarize,
    fallbackAttempts: errors.length, durationMs: Date.now() - startedAt, tenant
  };
  if (unmatched !== undefined) meta.unmatched = Boolean(unmatched);
  if (cascade) meta.cascade = cascade;
  if (fallbackMode) meta.fallbackMode = fallbackMode;
  if (aiError) meta.aiError = aiError;
  if (modelSwap) meta.modelSwap = modelSwap;
  return { ...triage, _meta: meta };
}

function extractDecisionText(input) {
  if (isEnvelopeBatch(input)) {
    const msgs = (input.messages || []).map((m) => `${m.subject || ""} ${m.bodyText || ""}`.trim()).filter(Boolean).join("\n");
    const sigs = (input.messages || []).flatMap((m) => [m.signals?.mentionsMe ? "mentions_me" : "", m.signals?.isReplyToMe ? "reply_to_me" : ""]).filter(Boolean).join(" ");
    return `${input.conversation?.name || ""}\n${msgs}\n${sigs}`.trim();
  }
  const sigs = [input?.signals?.mentionsMe ? "mentions_me" : "", input?.signals?.isReplyToMe ? "reply_to_me" : ""].filter(Boolean).join(" ");
  return `${input?.subject || ""}\n${input?.bodyText || ""}\n${sigs}`.trim();
}

async function runDecisionStage(env, settings, input, decisionText, activeProfile, options) {
  const cascadeCfg = settings?.cascade || {};
  const enabled = Boolean(options.decisionInvoker || cascadeCfg.enabled);
  if (!enabled) return { resolved: null, cascadeMeta: null };
  const decisionProvider = cascadeCfg.decisionProvider || "local-decision";
  const decisionModel = cascadeCfg.decisionModel || "heuristic-v1";
  const lowThreshold = Number.isFinite(Number(cascadeCfg.lowThreshold)) ? Number(cascadeCfg.lowThreshold) : 0.3;
  const highThreshold = Number.isFinite(Number(cascadeCfg.highThreshold)) ? Number(cascadeCfg.highThreshold) : 0.75;
  const escalatedSet = new Set(Array.isArray(cascadeCfg.escalateCategories) ? cascadeCfg.escalateCategories : []);
  const secrets = [...collectEnvAiSecrets(env, settings)];
  if (typeof cascadeCfg.decisionApiKey === "string" && cascadeCfg.decisionApiKey.trim()) {
    secrets.push(cascadeCfg.decisionApiKey);
  }
  let decisionInvoker = options.decisionInvoker;
  try {
    if (!decisionInvoker) {
      const { getProvider } = await import("../providers/index.js");
      const prov = getProvider(decisionProvider);
      decisionInvoker = (runtimeEnv, model, text, opts) => prov.invoke(runtimeEnv, model, text, opts);
    }
    const raw = await decisionInvoker(env, decisionModel, decisionText, {
      input,
      profile: activeProfile,
      threshold: highThreshold,
      clefThreshold: highThreshold,
      aiGatewayId: settings.aiGatewayId,
      baseUrl: cascadeCfg.decisionBaseUrl,
      apiKey: cascadeCfg.decisionApiKey,
      apiKeyOrigin: cascadeCfg.decisionApiKeyOrigin,
      timeoutMs: options.decisionTimeoutMs
    });
    const normalized = normalizeDecisionOutput(raw, activeProfile, { threshold: highThreshold });
    const score = parseFiniteNumber(normalized?.score ?? normalized?.confidence);
    const label = normalized?.label ?? normalized?.category_id ?? null;
    const catId = typeof normalized?.category_id === "string" ? normalized.category_id : null;
    const isSystemOne = parseFiniteNumber(normalized?.urgent_score) !== null;
    const escalationReason = getDecisionEscalationReason(normalized, activeProfile, lowThreshold, highThreshold, escalatedSet);
    if (escalationReason || !normalized || score === null) {
      return {
        resolved: null,
        cascadeMeta: {
          stage: "llm",
          escalated: true,
          decisionScore: score,
          decisionLabel: label,
          escalationReason: escalationReason || "invalid_decision_output"
        }
      };
    }
    if (!isSystemOne && isBoxProfile(activeProfile) && score <= lowThreshold && catId) {
      const { inclusions, exclusions } = getActiveBoxCategories(activeProfile);
      const isKnownBox = inclusions.some((c) => c.id === catId) || exclusions.some((c) => c.id === catId) || catId === "dont_notify";
      if (isKnownBox) {
        return {
          resolved: null,
          cascadeMeta: {
            stage: "llm",
            escalated: true,
            decisionScore: score,
            decisionLabel: label,
            escalationReason: "box_low_confidence"
          }
        };
      }
    }
    const forceSilent = !isSystemOne && score <= lowThreshold;
    const candidate = {
      is_urgent: forceSilent ? false : Boolean(normalized.is_urgent),
      account_type: VALID_ACCOUNT_TYPES.has(normalized.account_type) ? normalized.account_type : "OTHER",
      reason: typeof normalized.reason === "string" ? normalized.reason : `Decision model (${label || "unknown"}, score: ${score.toFixed(2)})`,
      summary: typeof normalized.summary === "string" ? normalized.summary : "",
      priority: forceSilent ? 0 : (parseFiniteNumber(normalized.priority) ?? undefined),
      category_id: catId,
      confidence: score
    };
    return {
      resolved: { ...applyCategoryPolicy(candidate, activeProfile, settings), usedModel: decisionModel, provider: decisionProvider },
      cascadeMeta: { stage: "decision", escalated: false, decisionScore: score, decisionLabel: label }
    };
  } catch (err) {
    return { resolved: null, cascadeMeta: { stage: "llm", escalated: true, decisionScore: null, decisionLabel: null, escalationReason: `decision_error:${redactAiSecrets(getErrorMessage(err), secrets)}` } };
  }
}

async function tryInvokeModel(invokeModel, env, model, prompt, callOptions, summarizeEnabled, activeProfile, settings, providerId, secrets, errors, aiFailures) {
  try {
    const parsed = await invokeModel(env, model, prompt, callOptions);
    const payload = extractTriagePayload(parsed, summarizeEnabled);
    if (!payload) throw new Error(`Output violated schema: ${JSON.stringify(parsed)}`);
    if (!VALID_ACCOUNT_TYPES.has(payload.account_type)) throw new Error(`Invalid account_type: ${payload.account_type}`);
    return {
      ok: true,
      result: { ...applyCategoryPolicy(payload, activeProfile, settings), usedModel: model },
      classified: null,
      unusable: false,
      providerWide: false
    };
  } catch (err) {
    const safeMsg = redactAiSecrets(getErrorMessage(err), secrets);
    const classified = classifyAiError(err, { provider: providerId, model, secrets });
    aiFailures.push(classified);
    errors.push(`${model}: ${safeMsg}`);
    return {
      ok: false,
      result: null,
      classified,
      unusable: isUnusableModelOutput(err),
      providerWide: !/error \((400|413|422)\)/.test(safeMsg)
    };
  }
}

async function runModelFallback(env, settings, prompt, useProfile, summarizeEnabled, activeProfile, customInvoker, errors, input, options = {}) {
  let invokeModel = customInvoker;
  if (!invokeModel) {
    const { createModelInvoker } = await import("../providers/index.js");
    invokeModel = createModelInvoker({ ...settings, categorized: useProfile }, env);
  }
  const providerId = settings?.aiProvider || env?.AI_PROVIDER || "cloudflare";
  const secrets = collectEnvAiSecrets(env, settings);
  const nowDate = options.now instanceof Date ? options.now : new Date();
  const baseUrl = resolveEffectiveBaseUrl(providerId, settings, env);
  const configuredModels = getConfiguredModels(env, settings);
  const lifecycle = resolveActiveModels(providerId, configuredModels, { baseUrl, env, now: nowDate });
  const liveListEnabled = settings?.aiAutoSelectModel === true;
  const orgLocked = liveListEnabled ? await isAiModelsOrgLocked(env, options.tenant) : false;
  const allowLiveList = liveListEnabled && !orgLocked;
  const aiFailures = [];
  let retryable = false;
  let providerWide = false;
  const callOptions = { input, profile: activeProfile };
  const recordAttemptFailure = (attempt) => {
    if (attempt.unusable) return;
    retryable = true;
    providerWide ||= attempt.providerWide;
  };

  let excludedLive = [];
  const listedReplacements = lifecycle.skippedReplacements || [];
  const systemDispatch = options.dispatchSystemNotifications || options.dispatchNotifications;
  if (allowLiveList) {
    const remembered = await getRememberedModel(env, options.tenant, {
      provider: providerId,
      baseUrl,
      configuredModels,
      listedReplacements,
      now: nowDate
    });
    if (remembered) {
      const attempt = await tryInvokeModel(invokeModel, env, remembered.chosenModel, prompt, callOptions, summarizeEnabled, activeProfile, settings, providerId, secrets, errors, aiFailures);
      if (attempt.ok && attempt.result) {
        if (!options.dryRun && !remembered.notifiedAt) {
          await notifySwapOnceIfPending(env, options.tenant, settings, remembered, systemDispatch).catch(() => void 0);
        }
        return {
          ...attempt.result,
          modelSwap: {
            kind: "live_list",
            configuredModels,
            usedModel: remembered.chosenModel,
            chosenAt: remembered.chosenAt
          }
        };
      }
      recordAttemptFailure(attempt);
      if (options.skipLiveSelection === true || attempt.classified?.type !== "unknown_model") {
        const lastFailure = aiFailures.at(-1) || classifyAiError(new Error("All models failed"), { provider: providerId, secrets });
        throw Object.assign(new Error(`All models failed. Details: ${errors.join(" | ")}`), {
          code: "ai_unavailable", provider: providerId, retryable, providerWide, aiFailure: lastFailure, aiFailures
        });
      }
      excludedLive.push(remembered.chosenModel);
      if (!options.dryRun) await clearRememberedModel(env, options.tenant);
    }
  }

  let allNotFound = true;
  for (const model of lifecycle.models) {
    const attempt = await tryInvokeModel(invokeModel, env, model, prompt, callOptions, summarizeEnabled, activeProfile, settings, providerId, secrets, errors, aiFailures);
    if (attempt.ok && attempt.result) {
      const modelSwap = lifecycle.swapped
        ? { kind: "listed_replacement", configuredModels, usedModel: model, skippedModels: lifecycle.skippedRetired }
        : (lifecycle.skippedRetired.length > 0
          ? { kind: "skipped_retired", configuredModels, usedModel: model, skippedModels: lifecycle.skippedRetired }
          : undefined);
      return { ...attempt.result, ...(modelSwap ? { modelSwap } : {}) };
    }
    recordAttemptFailure(attempt);
    if (attempt.classified?.type !== "unknown_model") allNotFound = false;
  }

  if (!lifecycle.swapped && lifecycle.skippedRetired.length > 0 && allNotFound && listedReplacements.length > 0) {
    for (const model of listedReplacements) {
      const attempt = await tryInvokeModel(invokeModel, env, model, prompt, callOptions, summarizeEnabled, activeProfile, settings, providerId, secrets, errors, aiFailures);
      if (attempt.ok && attempt.result) {
        return {
          ...attempt.result,
          modelSwap: {
            kind: "listed_replacement",
            configuredModels,
            usedModel: model,
            skippedModels: lifecycle.skippedRetired
          }
        };
      }
      recordAttemptFailure(attempt);
      if (attempt.classified?.type !== "unknown_model") allNotFound = false;
    }
  }

  const savedAiFailure = aiFailures.at(-1) || null;
  const eligibleForLiveList = allowLiveList && options.skipLiveSelection !== true && (lifecycle.allRetired ? (lifecycle.models.length === 0 || allNotFound) : (lifecycle.models.length > 0 && allNotFound));
  if (eligibleForLiveList) {
    try {
      const chosen = await selectLiveReplacement({
        env, settings, tenant: options.tenant, configuredModels, baseUrl,
        listedReplacements,
        reason: lifecycle.allRetired ? "retired" : "unknown_model",
        now: nowDate, invokeModel, dispatchNotifications: systemDispatch,
        dryRun: Boolean(options.dryRun), excludeModels: [...lifecycle.models, ...listedReplacements, ...excludedLive],
        listModels: options.listModels, secrets
      });
      const attempt = await tryInvokeModel(invokeModel, env, chosen.chosenModel, prompt, callOptions, summarizeEnabled, activeProfile, settings, providerId, secrets, errors, aiFailures);
      if (attempt.ok && attempt.result) {
        return {
          ...attempt.result,
          modelSwap: {
            kind: "live_list",
            configuredModels,
            usedModel: chosen.chosenModel,
            chosenAt: chosen.chosenAt
          }
        };
      }
      recordAttemptFailure(attempt);
    } catch (liveErr) {
      const safeLiveMsg = redactAiSecrets(getErrorMessage(liveErr), secrets);
      const listFailure = liveErr && typeof liveErr === "object" && "aiFailure" in liveErr && liveErr.aiFailure && typeof liveErr.aiFailure === "object"
        ? liveErr.aiFailure
        : null;
      errors.push(`live-list: ${safeLiveMsg}`);
      if (listFailure) {
        aiFailures.push(listFailure);
        retryable = true;
        providerWide ||= Boolean(Object(listFailure).providerWide);
      } else {
        retryable = true;
      }
    }
  }

  const lastFailure = savedAiFailure || aiFailures.at(-1) || classifyAiError(new Error("All models failed"), { provider: providerId, secrets });
  throw Object.assign(new Error(`All models failed. Details: ${errors.join(" | ")}`), {
    code: "ai_unavailable",
    provider: providerId,
    retryable,
    providerWide,
    aiFailure: lastFailure,
    aiFailures
  });
}

async function dispatchWithHooks(env, options, ctx, input, result, settings, shouldSummarize, matchedCategory, hooks, conversationKey, nowMs, useCorePriority) {
  let payload = formatNotificationPayload(result, input, settings, shouldSummarize, matchedCategory, useCorePriority);
  const targetIds = Array.isArray(matchedCategory?.targetFilter?.targetIds) && matchedCategory.targetFilter.targetIds.length > 0 ? matchedCategory.targetFilter.targetIds : null;
  const hasBeforeNotify = hooks.some((h) => typeof h.beforeNotify === "function");
  let targets = targetIds || hasBeforeNotify ? await getNotificationTargets(env, ctx.tenant) : undefined;
  if (targetIds && targets) targets = targets.filter((t) => targetIds.includes(t.id) || targetIds.includes(t.type));
  let suppressNotify = false;
  for (const hook of hooks) {
    if (typeof hook.beforeNotify !== "function") continue;
    const decision = await hook.beforeNotify(ctx, input, result, targets, payload);
    if (decision === false) suppressNotify = true;
    else if (Array.isArray(decision)) targets = decision;
    else if (decision && typeof decision === "object") {
      if (decision.suppress === true) suppressNotify = true;
      if (Array.isArray(decision.targets)) targets = decision.targets;
      if (decision.payload && typeof decision.payload === "object") payload = decision.payload;
    }
  }
  if (suppressNotify) return;
  result._meta.dispatch = await options.dispatchNotifications(env, payload, { tenant: ctx.tenant, ...(Array.isArray(targets) ? { targets } : {}) });
  result._meta.dispatched = true;
  const tracker = options.cooldownTracker || options.conversationBuffer;
  if (typeof tracker?.recordAlert === "function" && result._meta.dispatch?.sent !== 0) tracker.recordAlert(conversationKey, result.priority, nowMs);
}

export async function triageEnvelope(envelopeOrBatch, env, options = {}) {
  const startedAt = Date.now();
  const dryRun = Boolean(options.dryRun);
  const hooks = normalizeHooks(options.hooks);
  const tenant = resolveTenantContext(options.tenant || envelopeOrBatch?.tenant);
  const settings = options.settings || await getSettings(env, tenant);
  let input = normalizeInput(envelopeOrBatch, settings.maxBodyLength || 2000);
  const conversationKey = tenantScopeKey(tenant, "conv", input.accountId, input.conversation?.id || "default");
  const ctx = { tenant, settings, dryRun, env, conversationKey, sourceKind: input.source?.kind || "email", startedAt };
  const summarizeEnabled = settings.summarize !== false;
  const nowDate = options.now instanceof Date ? options.now : new Date();
  const nowMs = nowDate.getTime();
  const errors = [];
  let markedScopes = [];

  try {
    const deduped = await applyDedupe(input, tenant, options.dedupeStore, dryRun);
    input = deduped.input;
    markedScopes = deduped.markedScopes;
    if (deduped.skippedAll) {
      const result = buildResult({
        triage: { is_urgent: false, account_type: "OTHER", reason: "Duplicate message skipped", summary: "", priority: 0, category_id: null, confidence: 1 },
        usedModel: "dedupe", provider: "dedupe", source: "dedupe", matchedRule: null, matchedCategory: null,
        suppressed: false, suppressedByCooldown: false, deduplicated: true, shouldSummarize: false, errors, startedAt, tenant
      });
      const hookAfter = await runLifecycleHook(hooks, "afterTriage", [ctx, input, result]);
      return hookAfter && typeof hookAfter === "object" ? hookAfter : result;
    }

    const hookInput = await runLifecycleHook(hooks, "beforeRules", [ctx, input]);
    if (hookInput && typeof hookInput === "object") input = hookInput;

    let triage = null;
    let usedModel = null;
    let providerOverride = null;
    let cascadeMeta = null;
    let source = "ai";
    let matchedRule = null;
    let matchedCategory = null;
    let activeProfile = null;
    let unmatched;
    let fallbackMode = "";
    let aiError = null;
    let modelSwap = null;
    const ruleVerdict = evaluatePreRules(input, settings);
    if (ruleVerdict) {
      matchedRule = ruleVerdict._ruleMatch;
      source = "rule";
      usedModel = `rule:${matchedRule.rule}`;
      triage = { is_urgent: ruleVerdict.is_urgent, account_type: ruleVerdict.account_type, reason: ruleVerdict.reason, summary: ruleVerdict.summary, priority: ruleVerdict.priority, category_id: null, confidence: 1 };
    } else {
      const useProfile = shouldUsePromptProfile(input, settings);
      activeProfile = useProfile ? normalizePromptProfile(settings.promptProfile) : null;
      let prompt = useProfile ? composePrompt(activeProfile, input, settings) : renderLegacyPrompt(settings.urgencyPrompt, input, settings);
      const hookModel = await runLifecycleHook(hooks, "beforeModel", [ctx, input, prompt]);
      if (typeof hookModel === "string") prompt = hookModel;
      if (hookModel && typeof hookModel === "object" && typeof hookModel.prompt === "string") prompt = hookModel.prompt;
      if (hookModel && typeof hookModel === "object" && hookModel.verdict) {
        ({ triage, matchedCategory, unmatched } = applyCategoryPolicy(hookModel.verdict, activeProfile, settings));
        source = "hook";
        usedModel = hookModel.model || "hook:beforeModel";
      } else {
        const decisionStage = await runDecisionStage(env, settings, input, extractDecisionText(input), activeProfile, options);
        cascadeMeta = decisionStage.cascadeMeta;
        if (decisionStage.resolved) {
          ({ triage, matchedCategory, usedModel, unmatched } = decisionStage.resolved);
          providerOverride = decisionStage.resolved.provider;
          source = "decision";
        } else {
          try {
            const fallbackResult = await runModelFallback(env, settings, prompt, useProfile, summarizeEnabled, activeProfile, options.invokeModel, errors, input, { tenant, now: nowDate, dryRun, dispatchNotifications: options.dispatchNotifications, dispatchSystemNotifications: options.dispatchSystemNotifications, listModels: options.listModels, skipLiveSelection: options.skipLiveSelection });
            triage = fallbackResult.triage;
            matchedCategory = fallbackResult.matchedCategory;
            usedModel = fallbackResult.usedModel;
            unmatched = fallbackResult.unmatched;
            modelSwap = fallbackResult.modelSwap || null;
          } catch (modelErr) {
            const failureMode = settings.aiFailureMode || "retry";
            if (dryRun || !isAiUnavailableError(modelErr) || (failureMode !== "rules_only" && failureMode !== "low_priority")) {
              throw modelErr;
            }
            if (options.trackOutage !== false) {
              try {
                await recordAiFailure(env, modelErr, settings, {
                  tenant,
                  now: nowMs,
                  willRetry: false,
                  dispatchNotifications: options.dispatchNotifications
                });
              } catch {
                void 0;
              }
            }
            fallbackMode = failureMode;
            aiError = Object(modelErr).aiFailure || null;
            source = "fallback";
            providerOverride = String(Object(modelErr).provider || settings.aiProvider || "cloudflare");
            usedModel = `fallback:${failureMode}`;
            if (failureMode === "low_priority") {
              triage = {
                is_urgent: true,
                account_type: "OTHER",
                reason: "AI unavailable; sent as low priority.",
                summary: "",
                priority: 1,
                category_id: null,
                confidence: null
              };
            } else {
              triage = {
                is_urgent: false,
                account_type: "OTHER",
                reason: "AI unavailable; rules-only fallback skipped unclassified message.",
                summary: "",
                priority: 0,
                category_id: null,
                confidence: null
              };
            }
          }
        }
      }
    }

    if (source === "ai" && !dryRun && options.trackOutage !== false) {
      try {
        await reportTriageOutageOutcome(env, { _meta: { source, provider: settings.aiProvider || env?.AI_PROVIDER || "cloudflare" } }, settings, {
          tenant,
          now: nowMs,
          dryRun,
          trackOutage: options.trackOutage,
          dispatchNotifications: options.dispatchNotifications
        });
      } catch {
        void 0;
      }
    }

    const shouldSummarize = source !== "fallback" && summarizeEnabled && Boolean(triage.summary && triage.summary.trim());
    const result = buildResult({
      triage, usedModel, provider: providerOverride || (source === "ai" ? (settings.aiProvider || "cloudflare") : source),
      source, matchedRule, matchedCategory, suppressed: false, suppressedByCooldown: false,
      deduplicated: false, shouldSummarize, errors, startedAt, tenant, cascade: cascadeMeta,
      fallbackMode: fallbackMode || undefined,
      aiError: aiError || undefined,
      unmatched,
      modelSwap: modelSwap || undefined
    });
    result._meta.suppressedByQuietHours = shouldSuppressForQuietHours(result, settings, nowDate);
    const tracker = options.cooldownTracker || options.conversationBuffer;
    if (result.is_urgent && !result._meta.suppressedByQuietHours && typeof tracker?.shouldSuppressAlert === "function") {
      result._meta.suppressedByCooldown = Boolean(tracker.shouldSuppressAlert(conversationKey, result.priority, nowMs)?.suppressed);
    }
    if (result.is_urgent && !dryRun && !result._meta.suppressedByQuietHours && !result._meta.suppressedByCooldown && options.dispatchNotifications) {
      const useCorePriority = Boolean(activeProfile && isBoxProfile(activeProfile) && activeProfile.priorityMode && source !== "rule" && source !== "fallback");
      const dispatchSettings = fallbackMode === "low_priority" ? { ...settings, defaultPriority: -1, defaultSound: "none" } : settings;
      await dispatchWithHooks(env, options, ctx, input, result, dispatchSettings, shouldSummarize, matchedCategory, hooks, conversationKey, nowMs, useCorePriority);
    }
    const hookAfter = await runLifecycleHook(hooks, "afterTriage", [ctx, input, result]);
    return hookAfter && typeof hookAfter === "object" ? hookAfter : result;
  } catch (err) {
    if (typeof options.dedupeStore?.delete === "function") {
      for (const scope of markedScopes) { try { await options.dedupeStore.delete(scope); } catch { continue; } }
    }
    await runLifecycleHook(hooks, "onError", [ctx, input, err]);
    throw err;
  }
}

export async function runTriage(sender, subject, body, env, options = {}) {
  return triageEnvelope(emailToEnvelope({
    from: sender || "Unknown Sender", subject: subject || "(No Subject)",
    body: String(body || ""), to: options.to || "", date: options.date || "", messageId: options.messageId || ""
  }), env, options);
}

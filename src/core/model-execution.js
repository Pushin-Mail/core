import { getConfiguredModels, VALID_ACCOUNT_TYPES } from "./config.js";
import { getErrorMessage } from "./errors.js";
import { collectEnvAiSecrets } from "./ai-outage.js";
import { isAiModelsOrgLocked } from "./org-policy.js";
import { resolveProviderId } from "../providers/connection.js";
import { classifyAiError, isUnusableModelOutput, redactAiSecrets } from "../providers/errors.js";
import { resolveActiveModels, resolveEffectiveBaseUrl } from "../providers/model-lifecycle.js";
import {
  clearRememberedModel,
  getRememberedModel,
  notifySwapOnceIfPending,
  selectLiveReplacement
} from "../providers/live-model-swap.js";
import { extractTriagePayload } from "../providers/utils.js";

async function attemptModelInvocation(ctx, model) {
  try {
    const parsed = await ctx.invokeModel(ctx.env, model, ctx.prompt, ctx.callOptions);
    const payload = extractTriagePayload(parsed, { requireSummary: ctx.summarizeEnabled });
    if (!payload) throw new Error(`Output violated schema: ${JSON.stringify(parsed)}`);
    if (!VALID_ACCOUNT_TYPES.has(payload.account_type)) {
      throw new Error(`Invalid account_type: ${payload.account_type}`);
    }
    return {
      ok: true,
      payload,
      usedModel: model,
      classified: null,
      unusable: false,
      providerWide: false
    };
  } catch (err) {
    const safeMsg = redactAiSecrets(getErrorMessage(err), ctx.secrets);
    const classified = classifyAiError(err, { provider: ctx.providerId, model, secrets: ctx.secrets });
    ctx.aiFailures.push(classified);
    ctx.errors.push(`${model}: ${safeMsg}`);
    return {
      ok: false,
      payload: null,
      usedModel: model,
      classified,
      unusable: isUnusableModelOutput(err),
      providerWide: !/error \((400|413|422)\)/.test(safeMsg)
    };
  }
}

async function resolveExecutionPlan(env, settings, options = {}) {
  const provider = resolveProviderId(settings, env);
  const baseUrl = resolveEffectiveBaseUrl(provider, settings, env);
  const nowDate = options.now instanceof Date ? options.now : new Date();
  const liveListAllowed = !(await isAiModelsOrgLocked(env, options.tenant));
  const configuredModels = getConfiguredModels(env, settings);
  const lifecycle = resolveActiveModels(provider, configuredModels, { baseUrl, env, now: nowDate });
  const listedReplacements = lifecycle.skippedReplacements || [];
  const allowLiveList = settings?.aiAutoSelectModel === true && liveListAllowed;
  const remembered = allowLiveList
    ? await getRememberedModel(env, options.tenant, {
      provider,
      baseUrl,
      configuredModels,
      listedReplacements,
      now: nowDate
    })
    : null;
  return {
    provider,
    baseUrl,
    nowDate,
    configuredModels,
    lifecycle,
    listedReplacements,
    liveListAllowed,
    allowLiveList,
    remembered
  };
}

export async function explainActiveModelStatus(env, settings, tenant) {
  const provider = resolveProviderId(settings, env);
  const liveListAllowed = !(await isAiModelsOrgLocked(env, tenant));
  let plan;
  try {
    plan = await resolveExecutionPlan(env, settings, { tenant });
  } catch {
    return {
      provider,
      configuredModels: [],
      activeModels: [],
      activeModel: "",
      swap: null,
      upcomingRetirements: [],
      liveListAllowed
    };
  }

  const { configuredModels, lifecycle, remembered } = plan;
  if (remembered) {
    return {
      provider,
      configuredModels,
      activeModels: [remembered.chosenModel],
      activeModel: remembered.chosenModel,
      swap: {
        kind: "live_list",
        from: configuredModels,
        to: remembered.chosenModel,
        chosenAt: remembered.chosenAt,
        summary: `Using ${remembered.chosenModel} from the provider's live list because ${configuredModels.join(", ")} ${remembered.reason === "retired" ? "retired" : "was not found"}. Your saved list is unchanged.`
      },
      upcomingRetirements: lifecycle.upcomingRetirements,
      liveListAllowed: plan.liveListAllowed
    };
  }

  let swap = null;
  if (lifecycle.swapped) {
    swap = {
      kind: "listed_replacement",
      from: configuredModels,
      to: lifecycle.models[0] || "",
      skipped: lifecycle.skippedRetired,
      summary: `Using listed replacement ${lifecycle.models[0]} because ${configuredModels.join(", ")} passed its shutdown date. Your saved list is unchanged.`
    };
  } else if (lifecycle.skippedRetired.length > 0 && lifecycle.models.length > 0) {
    swap = {
      kind: "skipped_retired",
      from: lifecycle.skippedRetired.map((s) => s.model),
      to: lifecycle.models[0],
      skipped: lifecycle.skippedRetired,
      summary: `Skipping retired model(s) (${lifecycle.skippedRetired.map((s) => s.model).join(", ")}) and using ${lifecycle.models[0]}. Your saved list is unchanged.`
    };
  }

  return {
    provider,
    configuredModels,
    activeModels: lifecycle.models,
    activeModel: lifecycle.models[0] || "",
    swap,
    upcomingRetirements: lifecycle.upcomingRetirements,
    liveListAllowed: plan.liveListAllowed
  };
}

export async function executeModelWithFallback(request) {
  const {
    env,
    settings,
    prompt,
    useProfile,
    summarizeEnabled,
    activeProfile,
    input,
    tenant,
    dryRun,
    dispatchNotifications,
    dispatchSystemNotifications,
    listModels,
    skipLiveSelection
  } = request;
  const errors = Array.isArray(request.errors) ? request.errors : [];
  let invokeModel = request.invokeModel;
  if (!invokeModel) {
    const { createModelInvoker } = await import("../providers/index.js");
    invokeModel = createModelInvoker({ ...settings, categorized: useProfile }, env);
  }

  const plan = await resolveExecutionPlan(env, settings, { tenant, now: request.now });
  const { provider: providerId, baseUrl, nowDate, configuredModels, lifecycle, listedReplacements, allowLiveList, remembered } = plan;
  const secrets = collectEnvAiSecrets(env, settings);
  const aiFailures = [];
  const ctx = {
    invokeModel,
    env,
    prompt,
    callOptions: { input, profile: activeProfile },
    summarizeEnabled: summarizeEnabled !== false,
    providerId,
    secrets,
    errors,
    aiFailures
  };

  let retryable = false;
  let providerWide = false;
  const recordAttemptFailure = (attempt) => {
    if (attempt.unusable) return;
    retryable = true;
    providerWide ||= attempt.providerWide;
  };

  const excludedLive = [];
  const systemDispatch = dispatchSystemNotifications || dispatchNotifications;
  if (remembered) {
    const attempt = await attemptModelInvocation(ctx, remembered.chosenModel);
    if (attempt.ok && attempt.payload) {
      if (!dryRun && !remembered.notifiedAt) {
        await notifySwapOnceIfPending(env, tenant, settings, remembered, systemDispatch).catch(() => void 0);
      }
      return {
        payload: attempt.payload,
        usedModel: remembered.chosenModel,
        modelSwap: {
          kind: "live_list",
          configuredModels,
          usedModel: remembered.chosenModel,
          chosenAt: remembered.chosenAt
        }
      };
    }
    recordAttemptFailure(attempt);
    if (skipLiveSelection === true || attempt.classified?.type !== "unknown_model") {
      const lastFailure = aiFailures.at(-1) || classifyAiError(new Error("All models failed"), { provider: providerId, secrets });
      throw Object.assign(new Error(`All models failed. Details: ${errors.join(" | ")}`), {
        code: "ai_unavailable",
        provider: providerId,
        retryable,
        providerWide,
        aiFailure: lastFailure,
        aiFailures
      });
    }
    excludedLive.push(remembered.chosenModel);
    if (!dryRun) await clearRememberedModel(env, tenant);
  }

  let allNotFound = true;
  for (const model of lifecycle.models) {
    const attempt = await attemptModelInvocation(ctx, model);
    if (attempt.ok && attempt.payload) {
      const modelSwap = lifecycle.swapped
        ? { kind: "listed_replacement", configuredModels, usedModel: model, skippedModels: lifecycle.skippedRetired }
        : (lifecycle.skippedRetired.length > 0
          ? { kind: "skipped_retired", configuredModels, usedModel: model, skippedModels: lifecycle.skippedRetired }
          : undefined);
      return { payload: attempt.payload, usedModel: model, ...(modelSwap ? { modelSwap } : {}) };
    }
    recordAttemptFailure(attempt);
    if (attempt.classified?.type !== "unknown_model") allNotFound = false;
  }

  if (!lifecycle.swapped && lifecycle.skippedRetired.length > 0 && allNotFound && listedReplacements.length > 0) {
    for (const model of listedReplacements) {
      const attempt = await attemptModelInvocation(ctx, model);
      if (attempt.ok && attempt.payload) {
        return {
          payload: attempt.payload,
          usedModel: model,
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
  const eligibleForLiveList = allowLiveList
    && skipLiveSelection !== true
    && (lifecycle.allRetired ? (lifecycle.models.length === 0 || allNotFound) : (lifecycle.models.length > 0 && allNotFound));
  if (eligibleForLiveList) {
    try {
      const chosen = await selectLiveReplacement({
        env,
        settings,
        tenant,
        configuredModels,
        baseUrl,
        listedReplacements,
        reason: lifecycle.allRetired ? "retired" : "unknown_model",
        now: nowDate,
        invokeModel,
        dispatchNotifications: systemDispatch,
        dryRun: Boolean(dryRun),
        excludeModels: [...lifecycle.models, ...listedReplacements, ...excludedLive],
        listModels,
        secrets
      });
      const attempt = await attemptModelInvocation(ctx, chosen.chosenModel);
      if (attempt.ok && attempt.payload) {
        return {
          payload: attempt.payload,
          usedModel: chosen.chosenModel,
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

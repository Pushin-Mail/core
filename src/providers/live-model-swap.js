import { resolveTenantContext, tenantScopeKey } from "../core/context.js";
import { resolveStore } from "../core/store.js";
import { VALID_ACCOUNT_TYPES } from "../core/config.js";
import { getErrorMessage } from "../core/errors.js";
import { getProviderLabel, listProviderModels, resolveUnsavedAiConfig } from "./probe.js";
import { getRetiredModelEntry, isPastShutdownDate, normalizeModelKey, resolveEffectiveBaseUrl, resolveProviderOrigin } from "./model-lifecycle.js";
import { classifyAiError, redactAiSecrets } from "./errors.js";

export const AI_MODEL_SWAP_KEY = "ai-model-swap";
const MAX_CANDIDATE_PROBES = 5;
const OPENROUTER_MODEL_LIST_MAX_BYTES = 1_572_864;

const SYNTHETIC_TRIAGE_PROMPT = `Evaluate this synthetic health-check email and return ONLY valid JSON with keys is_urgent (boolean), account_type ("PERSONAL"|"WORK"|"AUTOMATED"|"OTHER"), reason (string), summary (string).
- SENDER: notifications@example.com
- SUBJECT: Weekly service digest
- BODY: Your routine weekly summary is ready. No action is needed.`;

const NON_TEXT_MODEL_RE = /(?:^|[-/_])(dall-e|gpt-image|image|imagen|veo|sora|video|whisper|transcribe|tts|speech|audio|realtime|live|embed|embedding|rerank|moderation|guard|shield|safeguard|flux|sdxl|stable-diffusion|aura|nova|smart-turn|bart-large|melotts|sqlcoder|computer-use|codex|deep-research|babbage|davinci)(?:$|[-/_:\d])/i;

function swapStorageKey(tenant) {
  return tenantScopeKey(resolveTenantContext(tenant), AI_MODEL_SWAP_KEY);
}

function configuredListKey(models) {
  return Array.isArray(models)
    ? models.map((m) => String(m || "").trim()).filter(Boolean).join(",")
    : String(models || "").trim();
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isTextCapableCandidate(item) {
  const id = typeof item === "string" ? item : String(item?.id || "");
  if (!id.trim()) return false;
  if (NON_TEXT_MODEL_RE.test(id)) return false;
  const modality = typeof item?.architecture?.modality === "string" ? item.architecture.modality.toLowerCase() : "";
  if (modality) {
    const [inputPart = "", outputPart = ""] = modality.split("->");
    if (!inputPart.includes("text") || outputPart.trim() !== "text") return false;
  }
  return true;
}

function parseCombinedPrice(item) {
  const prompt = Number(item?.pricing?.prompt);
  const completion = Number(item?.pricing?.completion);
  const hasPrompt = Number.isFinite(prompt) && prompt >= 0 && item?.pricing?.prompt !== "";
  const hasCompletion = Number.isFinite(completion) && completion >= 0 && item?.pricing?.completion !== "";
  if (!hasPrompt && !hasCompletion) return null;
  return (hasPrompt ? prompt : 0) + (hasCompletion ? completion : 0);
}

function extractFamilyPrefix(modelId) {
  const bare = String(modelId || "").toLowerCase().split("/").pop() || "";
  const parts = bare.split("-").filter(Boolean);
  if (parts.length === 0) return "";
  if ((parts[0] === "claude" || parts[0] === "gemini") && parts.length >= 2) {
    if (parts[1] === "haiku" || parts[1] === "sonnet" || parts[1] === "opus" || parts[1] === "flash") return `${parts[0]}-${parts[1]}`;
  }
  return parts[0];
}

function familyScore(candidateId, referenceModel) {
  const candBare = String(candidateId || "").toLowerCase().split("/").pop() || "";
  const refBare = String(referenceModel || "").toLowerCase().split("/").pop() || "";
  const refFamily = extractFamilyPrefix(refBare);
  const candFamily = extractFamilyPrefix(candBare);
  if (refFamily && candFamily === refFamily) return 3;
  const refVendor = refBare.split("-")[0] || "";
  const candVendor = candBare.split("-")[0] || "";
  if (refVendor && candVendor === refVendor) return 2;
  return 0;
}

function isPreviewOrDated(modelId) {
  return /(?:preview|alpha|beta|exp|experimental|-\d{4}-\d{2}-\d{2}|-\d{8})/i.test(String(modelId || ""));
}

export function rankLiveCandidates(items, options = {}) {
  const provider = String(options.provider || "").trim().toLowerCase();
  const baseUrl = String(options.baseUrl || "");
  const env = options.env || {};
  const nowDate = options.now instanceof Date ? options.now : new Date();
  const configuredModels = Array.isArray(options.configuredModels) ? options.configuredModels : [];
  const excluded = new Set([
    ...configuredModels.map((m) => normalizeModelKey(provider, m)),
    ...(Array.isArray(options.excludeModels) ? options.excludeModels.map((m) => normalizeModelKey(provider, m)) : [])
  ]);
  const referenceModel = configuredModels[0] || "";
  const refItem = (Array.isArray(items) ? items : []).find(
    (entry) => normalizeModelKey(provider, typeof entry === "string" ? entry : entry?.id) === normalizeModelKey(provider, referenceModel)
  );
  const refPrice = refItem ? parseCombinedPrice(refItem) : null;

  const filtered = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const item = typeof raw === "string" ? { id: raw } : raw;
    if (!isTextCapableCandidate(item)) continue;
    const id = normalizeModelKey(provider, item.id);
    if (!id || seen.has(id) || excluded.has(id)) continue;
    const retired = getRetiredModelEntry(provider, id, baseUrl, env);
    if (retired && (retired.shutdownDate === null || isPastShutdownDate(retired, nowDate))) continue;
    seen.add(id);
    const price = parseCombinedPrice(item);
    const withinPrice = refPrice !== null && price !== null ? (price <= refPrice ? 1 : 0) : 0;
    filtered.push({
      id,
      price,
      family: familyScore(id, referenceModel),
      withinPrice,
      stable: isPreviewOrDated(id) ? 0 : 1
    });
  }

  return filtered.sort((a, b) => {
    if (b.family !== a.family) return b.family - a.family;
    if (b.withinPrice !== a.withinPrice) return b.withinPrice - a.withinPrice;
    if (a.price !== null && b.price !== null && a.price !== b.price) return a.price - b.price;
    if (b.stable !== a.stable) return b.stable - a.stable;
    return a.id.localeCompare(b.id);
  });
}

function isValidSyntheticTriage(raw) {
  let obj = raw;
  if (!isPlainObject(obj) || typeof obj.is_urgent !== "boolean") {
    const candidate = raw?.response ?? raw?.choices?.[0]?.message?.content;
    if (!candidate) return false;
    try {
      obj = typeof candidate === "string" ? JSON.parse(candidate) : candidate;
    } catch {
      return false;
    }
  }
  return Boolean(
    isPlainObject(obj)
    && typeof obj.is_urgent === "boolean"
    && typeof obj.account_type === "string"
    && VALID_ACCOUNT_TYPES.has(obj.account_type)
    && typeof obj.reason === "string"
    && typeof obj.summary === "string"
  );
}

export async function getRememberedModel(env, tenant, match = {}) {
  const store = resolveStore(env);
  if (!store) return null;
  const record = await store.getJson(swapStorageKey(tenant)).catch(() => null);
  if (!isPlainObject(record) || typeof record.chosenModel !== "string" || !record.chosenModel.trim()) return null;
  const provider = String(match.provider || "").trim().toLowerCase();
  const origin = resolveProviderOrigin(provider, match.baseUrl || "", env);
  const modelsKey = configuredListKey(match.configuredModels);
  if (record.provider !== provider || record.origin !== origin || record.configuredModels !== modelsKey) return null;
  const retired = getRetiredModelEntry(provider, record.chosenModel, match.baseUrl || "", env);
  if (retired && isPastShutdownDate(retired, match.now || new Date())) return null;
  return record;
}

export async function saveRememberedModel(env, tenant, record) {
  const store = resolveStore(env);
  if (!store) return record;
  await store.putJson(swapStorageKey(tenant), record);
  return record;
}

export async function clearRememberedModel(env, tenant) {
  const store = resolveStore(env);
  if (!store || typeof store.delete !== "function") return;
  await store.delete(swapStorageKey(tenant)).catch(() => void 0);
}

async function notifySwapOnce(env, tenant, settings, record, dispatchNotifications) {
  if (record.notifiedAt || settings?.notifyOnError === false || typeof dispatchNotifications !== "function") {
    return record;
  }
  const label = getProviderLabel(record.provider);
  const next = { ...record, notifiedAt: new Date().toISOString() };
  try {
    const result = await dispatchNotifications(env, {
      title: `AI Model Switched: ${label}`,
      message: `Switched from ${record.configuredModels} to ${record.chosenModel} because the configured model(s) were ${record.reason === "retired" ? "retired" : "not found"}. Cost and alert quality may change. Review Settings -> AI Configuration.`,
      priority: 1,
      accountType: "AUTOMATED",
      groupKey: "ai-provider"
    }, { tenant });
    if (result && result.sent === 0) return record;
  } catch (err) {
    console.error("Failed to send AI model swap notification:", getErrorMessage(err));
    return record;
  }
  return next;
}

export async function selectLiveReplacement(params) {
  const { env, settings, tenant, configuredModels, reason, now, invokeModel, dispatchNotifications, dryRun, excludeModels, secrets } = params;
  const provider = String(settings?.aiProvider || env?.AI_PROVIDER || "cloudflare").trim().toLowerCase();
  const baseUrl = params.baseUrl || resolveEffectiveBaseUrl(provider, settings, env);
  const origin = resolveProviderOrigin(provider, baseUrl, env);
  const resolved = resolveUnsavedAiConfig({ aiProvider: provider, aiBaseUrl: baseUrl }, settings, env);
  if ("error" in resolved) {
    throw new Error(resolved.error);
  }
  const listConfig = {
    ...resolved,
    secrets: Array.isArray(secrets) && secrets.length > 0 ? secrets : resolved.secrets
  };
  const listFn = typeof params.listModels === "function"
    ? params.listModels
    : (cfg) => listProviderModels(cfg, {
      ...(origin === "https://openrouter.ai" ? { maxBytes: OPENROUTER_MODEL_LIST_MAX_BYTES } : {})
    });
  const listRes = await listFn(listConfig);
  if (!listRes?.ok || !listRes?.supported || !Array.isArray(listRes.models)) {
    throw new Error("Provider live model list is unavailable.");
  }
  const candidates = rankLiveCandidates(listRes.models, {
    provider,
    baseUrl,
    env,
    now,
    configuredModels,
    excludeModels
  }).slice(0, MAX_CANDIDATE_PROBES);

  const probeErrors = [];
  for (const candidate of candidates) {
    try {
      const raw = await invokeModel(env, candidate.id, SYNTHETIC_TRIAGE_PROMPT, { syntheticProbe: true });
      if (!isValidSyntheticTriage(raw)) {
        probeErrors.push(`${candidate.id}: invalid triage JSON`);
        continue;
      }
      const record = {
        provider,
        origin,
        configuredModels: configuredListKey(configuredModels),
        chosenModel: candidate.id,
        reason: reason === "retired" ? "retired" : "unknown_model",
        chosenAt: (now instanceof Date ? now : new Date()).toISOString(),
        notifiedAt: null
      };
      if (!dryRun) {
        const notified = await notifySwapOnce(env, tenant, settings, record, dispatchNotifications);
        await saveRememberedModel(env, tenant, notified);
        return notified;
      }
      return record;
    } catch (err) {
      const classified = classifyAiError(err, { provider, model: candidate.id, secrets: listConfig.secrets });
      probeErrors.push(`${candidate.id}: ${redactAiSecrets(getErrorMessage(err), listConfig.secrets)}`);
      if (
        classified.type === "invalid_key"
        || classified.type === "no_credit"
        || classified.type === "rate_limited"
        || classified.type === "unreachable"
        || classified.type === "timed_out"
      ) {
        throw err;
      }
    }
  }
  throw new Error(`No valid candidate passed synthetic triage check (${probeErrors.join(" | ") || "no eligible candidates"}).`);
}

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
const FAILED_SELECTION_COOLDOWN_MS = 60 * 60 * 1000;
const swapLocks = new WeakMap();

async function withSwapLock(env, key, fn) {
  const target = env?.SETTINGS_STORE || env?.SETTINGS_KV || env?.SETTINGS_DB || env;
  if (!target || (typeof target !== "object" && typeof target !== "function")) return fn();
  let byKey = swapLocks.get(target);
  if (!byKey) {
    byKey = new Map();
    swapLocks.set(target, byKey);
  }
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
    if (byKey.get(key) === chain) byKey.delete(key);
  }
}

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

const TIER_GROUP = {
  "flash-lite": { tier: "flash-lite", class: "light" },
  haiku: { tier: "haiku", class: "light" },
  nano: { tier: "nano", class: "light" },
  mini: { tier: "mini", class: "light" },
  luna: { tier: "luna", class: "light" },
  lite: { tier: "lite", class: "light" },
  micro: { tier: "micro", class: "light" },
  small: { tier: "small", class: "light" },
  instant: { tier: "instant", class: "light" },
  flash: { tier: "flash", class: "fast" },
  sonnet: { tier: "sonnet", class: "mid" },
  terra: { tier: "terra", class: "mid" },
  opus: { tier: "opus", class: "high" },
  sol: { tier: "sol", class: "high" },
  pro: { tier: "pro", class: "high" }
};

function extractVendorAndTier(modelId) {
  const bare = String(modelId || "").toLowerCase().split("/").pop() || "";
  const vendor = bare.split("-")[0] || "";
  const tierMatch = bare.match(/(?:^|[-_])(flash-lite|haiku|sonnet|opus|flash|mini|nano|luna|terra|sol|pro|lite|micro|small|instant)(?:$|[-_:\d])/);
  const tierInfo = tierMatch && tierMatch[1] ? TIER_GROUP[tierMatch[1]] : null;
  return { vendor, tier: tierInfo?.tier || "", tierClass: tierInfo?.class || "" };
}

function extractVersionTuple(modelId) {
  const bare = String(modelId || "").toLowerCase().split("/").pop() || "";
  const stripped = bare.replace(/-\d{8}\b/g, "").replace(/-\d{4}-\d{2}-\d{2}\b/g, "");
  const dotted = stripped.match(/(?:^|[-_])(\d+)\.(\d+)(?:$|[-_])/);
  if (dotted) return [Number(dotted[1]), Number(dotted[2])];
  const hyphenPair = stripped.match(/(?:^|[-_])(\d+)-(\d{1,2})(?:$|[-_])/);
  if (hyphenPair) return [Number(hyphenPair[1]), Number(hyphenPair[2])];
  const single = stripped.match(/(?:^|[-_])(\d{1,2})(?:$|[-_])/);
  if (single) return [Number(single[1]), 0];
  return [0, 0];
}

function familyScore(candidateId, referenceModel) {
  const ref = extractVendorAndTier(referenceModel);
  const cand = extractVendorAndTier(candidateId);
  if (!ref.vendor || cand.vendor !== ref.vendor) return 0;
  if (ref.tier && cand.tier === ref.tier) return 4;
  if (ref.tierClass && cand.tierClass === ref.tierClass) return 3;
  return 2;
}

function compareVersionsDesc(a, b) {
  if (b[0] !== a[0]) return b[0] - a[0];
  return b[1] - a[1];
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
      stable: isPreviewOrDated(id) ? 0 : 1,
      version: extractVersionTuple(id)
    });
  }

  return filtered.sort((a, b) => {
    if (b.family !== a.family) return b.family - a.family;
    if (b.withinPrice !== a.withinPrice) return b.withinPrice - a.withinPrice;
    if (a.price !== null && b.price !== null && a.price !== b.price) return a.price - b.price;
    if (b.stable !== a.stable) return b.stable - a.stable;
    const verCmp = compareVersionsDesc(a.version, b.version);
    if (verCmp !== 0) return verCmp;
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

function matchesSwapContext(record, env, match = {}) {
  if (!isPlainObject(record)) return false;
  const provider = String(match.provider || "").trim().toLowerCase();
  const origin = resolveProviderOrigin(provider, match.baseUrl || "", env);
  const modelsKey = configuredListKey(match.configuredModels);
  if (record.provider !== provider || record.origin !== origin || record.configuredModels !== modelsKey) return false;
  if (Array.isArray(match.listedReplacements) && Array.isArray(record.listedReplacements)) {
    const expected = configuredListKey([...match.listedReplacements].sort());
    const stored = configuredListKey([...record.listedReplacements].sort());
    if (expected !== stored) return false;
  }
  return true;
}

export async function getRememberedModel(env, tenant, match = {}) {
  const store = resolveStore(env);
  if (!store) return null;
  const record = await store.getJson(swapStorageKey(tenant)).catch(() => null);
  if (!matchesSwapContext(record, env, match)) return null;
  if (typeof record.chosenModel !== "string" || !record.chosenModel.trim()) return null;
  const provider = String(match.provider || "").trim().toLowerCase();
  const retired = getRetiredModelEntry(provider, record.chosenModel, match.baseUrl || "", env);
  if (retired && isPastShutdownDate(retired, match.now || new Date())) return null;
  return record;
}

async function isSelectionCoolingDown(env, tenant, match) {
  const store = resolveStore(env);
  if (!store) return false;
  const record = await store.getJson(swapStorageKey(tenant)).catch(() => null);
  if (!matchesSwapContext(record, env, match)) return false;
  if (!record.failedAt) return false;
  const nowMs = (match.now instanceof Date ? match.now : new Date()).getTime();
  return nowMs - Date.parse(record.failedAt) < FAILED_SELECTION_COOLDOWN_MS;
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

async function sendSwapNoticeUnlocked(env, tenant, settings, record, dispatchNotifications) {
  if (!isPlainObject(record) || !record.chosenModel || record.notifiedAt) return record;
  if (settings?.notifyOnError === false || typeof dispatchNotifications !== "function") return record;
  const key = swapStorageKey(tenant);
  const store = resolveStore(env);
  const current = store ? await store.getJson(key).catch(() => null) : record;
  const active = isPlainObject(current) && current.chosenModel === record.chosenModel ? current : record;
  if (active.notifiedAt) return active;
  const label = getProviderLabel(active.provider);
  try {
    const result = await dispatchNotifications(env, {
      title: `AI Model Switched: ${label}`,
      message: `Switched from ${active.configuredModels} to ${active.chosenModel} because the configured model(s) were ${active.reason === "retired" ? "retired" : "not found"}. Cost and alert quality may change. Review Settings -> AI Configuration.`,
      priority: 1,
      accountType: "AUTOMATED",
      groupKey: "ai-provider"
    }, { tenant });
    if (result && result.sent === 0) return active;
  } catch (err) {
    console.error("Failed to send AI model swap notification:", getErrorMessage(err));
    return active;
  }
  const next = { ...active, notifiedAt: new Date().toISOString() };
  await saveRememberedModel(env, tenant, next).catch(() => void 0);
  return next;
}

export async function notifySwapOnceIfPending(env, tenant, settings, record, dispatchNotifications) {
  if (!isPlainObject(record) || !record.chosenModel || record.notifiedAt) return record;
  if (settings?.notifyOnError === false || typeof dispatchNotifications !== "function") return record;
  return withSwapLock(env, swapStorageKey(tenant), () => sendSwapNoticeUnlocked(env, tenant, settings, record, dispatchNotifications));
}

export async function selectLiveReplacement(params) {
  const { env, settings, tenant, configuredModels, listedReplacements, reason, now, invokeModel, dispatchNotifications, dryRun, excludeModels, secrets } = params;
  const provider = String(settings?.aiProvider || env?.AI_PROVIDER || "cloudflare").trim().toLowerCase();
  const baseUrl = params.baseUrl || resolveEffectiveBaseUrl(provider, settings, env);
  const origin = resolveProviderOrigin(provider, baseUrl, env);
  const nowDate = now instanceof Date ? now : new Date();
  const replList = Array.isArray(listedReplacements) ? [...listedReplacements].sort() : [];
  const match = { provider, baseUrl, configuredModels, listedReplacements: replList, now: nowDate };
  const runSelection = async () => {
    if (!dryRun) {
      const existing = await getRememberedModel(env, tenant, match);
      if (existing) {
        return sendSwapNoticeUnlocked(env, tenant, settings, existing, dispatchNotifications);
      }
      if (await isSelectionCoolingDown(env, tenant, match)) {
        throw Object.assign(new Error("Live-list model selection is cooling down after a recent failed attempt."), { code: "live_list_cooldown" });
      }
    }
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
      throw Object.assign(
        new Error(listRes?.aiError?.summary || listRes?.message || "Provider live model list is unavailable."),
        { ...(listRes?.aiError ? { aiFailure: listRes.aiError } : {}) }
      );
    }
    const candidates = rankLiveCandidates(listRes.models, {
      provider,
      baseUrl,
      env,
      now: nowDate,
      configuredModels,
      excludeModels
    }).slice(0, MAX_CANDIDATE_PROBES);

    const probeErrors = [];
    let chosenId = "";
    for (const candidate of candidates) {
      try {
        const raw = await invokeModel(env, candidate.id, SYNTHETIC_TRIAGE_PROMPT, { syntheticProbe: true });
        if (!isValidSyntheticTriage(raw)) {
          probeErrors.push(`${candidate.id}: invalid triage JSON`);
          continue;
        }
        chosenId = candidate.id;
        break;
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

    if (!chosenId) {
      if (!dryRun) {
        await saveRememberedModel(env, tenant, {
          provider,
          origin,
          configuredModels: configuredListKey(configuredModels),
          listedReplacements: replList,
          chosenModel: "",
          failedAt: nowDate.toISOString(),
          reason: reason === "retired" ? "retired" : "unknown_model",
          notifiedAt: null
        }).catch(() => void 0);
      }
      throw new Error(`No valid candidate passed synthetic triage check (${probeErrors.join(" | ") || "no eligible candidates"}).`);
    }

    const record = {
      provider,
      origin,
      configuredModels: configuredListKey(configuredModels),
      listedReplacements: replList,
      chosenModel: chosenId,
      reason: reason === "retired" ? "retired" : "unknown_model",
      chosenAt: nowDate.toISOString(),
      notifiedAt: null
    };
    if (dryRun) return record;
    await saveRememberedModel(env, tenant, record);
    return sendSwapNoticeUnlocked(env, tenant, settings, record, dispatchNotifications);
  };
  return dryRun ? runSelection() : withSwapLock(env, swapStorageKey(tenant), runSelection);
}

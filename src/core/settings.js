import { resolveStore } from "./store.js";
import { parseModelList } from "./config.js";
import { normalizeRuleList } from "./rules.js";
import { isDefaultTenant, tenantScopeKey } from "./context.js";
import { applyOrgPolicyIfPresent, getOrgPolicy } from "./org-policy.js";
import { isOtherProviderBaseUrl } from "../providers/models.js";
import { detectDefaultProviderSync } from "./ai-detect.js";
import { UNKNOWN_KEY_ORIGIN, httpUrlOrigin, isKeylessBaseUrl, openAIKeyOrigin } from "../providers/hosts.js";
import { ollamaKeyOrigin, ollamaCloudKeyOrigin } from "../providers/ollama.js";

export const DEFAULT_RULES = {
  alwaysUrgentSenders: [],
  neverUrgentSenders: [],
  alwaysUrgentConversations: [],
  ignoreConversations: [],
  urgentKeywords: [],
  ignoreKeywords: [],
  quietHours: {
    enabled: false,
    start: "22:00",
    end: "07:00",
    timezoneOffsetMinutes: 0,
    allowPriorityRules: true
  }
};

export const DEFAULT_SETTINGS = {
  urgencyPrompt: `You are an executive priority triage assistant. Evaluate this incoming email to determine if the user needs an immediate mobile push notification.

INCOMING EMAIL:
- SENDER: {{sender}}
- SUBJECT: {{subject}}
- BODY: {{body}}

CRITICAL CLASSIFICATION RULES:
1. STRICT NEGATIVES (Always "is_urgent": false):
   - Promotional emails, automated newsletters, discounts, receipts, and order shipping notifications.
   - Standard calendar invitations, acceptances, and automatic reminders (UNLESS it explicitly mentions a last-minute same-day cancellation or reschedule).
   - Routine automated system notifications, summaries, or digests (e.g., Jira updates, social media pings, LinkedIn).
   - Social media pings include replies from sites like Reddit.

2. POSITIVE URGENCY TRIGGERS (Mark "is_urgent": true):
   - REPLIES: Any incoming email that is a direct response to a thread initiated by the user (look for "Re:", quoted previous threads, or direct conversational context).
   - HIGH-IMPACT / NON-ROUTINE: Out-of-the-ordinary events requiring attention (e.g., job/school offer or acceptance letters, formal contracts, regulatory notices, high-priority approvals, or direct personal/business requests requiring timely action).
   - BLOCKERS: Any person explicitly waiting on the user's action or response.

OUTPUT SPECIFICATION:
Return ONLY a valid, parseable JSON object (no markdown backticks) with these exact keys:
{
  "is_urgent": true,
  "account_type": "PERSONAL",
  "reason": "1-sentence specific reason why this was flagged as urgent or non-urgent.",
  "summary": "1-2 sentence concise summary detailing what the sender wants or what happened."
}`,
  aiProvider: "cloudflare",
  aiModels: "",
  aiGatewayId: "",
  aiBaseUrl: "",
  aiApiKey: "",
  aiApiKeyProvider: "",
  aiApiKeyOrigin: "",
  aiTemperature: 0.1,
  aiFailureMode: "retry",
  aiAutoSelectModel: false,
  sensitivity: "balanced",
  maxBodyLength: 2000,
  notifyOnError: true,
  summarize: true,
  includeReason: true,
  includeAccountType: true,
  defaultPriority: 1,
  defaultSound: "siren",
  promptProfile: null,
  cascade: {
    enabled: false,
    lowThreshold: 0.3,
    highThreshold: 0.75,
    escalateCategories: [],
    decisionProvider: "local-decision",
    decisionModel: "heuristic-v1",
    decisionBaseUrl: "",
    decisionApiKey: "",
    decisionApiKeyOrigin: ""
  },
  rules: DEFAULT_RULES,
  notificationTargets: []
};

function settingsStorageKey(tenant) {
  return !tenant || isDefaultTenant(tenant) ? "settings" : tenantScopeKey(tenant, "settings");
}

function mergeRules(storedRules = {}) {
  const quiet = storedRules?.quietHours || {};
  return {
    alwaysUrgentSenders: normalizeRuleList(storedRules?.alwaysUrgentSenders),
    neverUrgentSenders: normalizeRuleList(storedRules?.neverUrgentSenders),
    alwaysUrgentConversations: normalizeRuleList(storedRules?.alwaysUrgentConversations),
    ignoreConversations: normalizeRuleList(storedRules?.ignoreConversations),
    urgentKeywords: normalizeRuleList(storedRules?.urgentKeywords),
    ignoreKeywords: normalizeRuleList(storedRules?.ignoreKeywords),
    quietHours: {
      ...DEFAULT_RULES.quietHours,
      ...quiet,
      enabled: Boolean(quiet.enabled),
      timezoneOffsetMinutes: Number.isFinite(Number(quiet.timezoneOffsetMinutes)) ? Number(quiet.timezoneOffsetMinutes) : 0,
      allowPriorityRules: quiet.allowPriorityRules !== false
    }
  };
}

function normalizeCascade(raw) {
  const def = DEFAULT_SETTINGS.cascade;
  if (!raw || typeof raw !== "object") return { ...def, escalateCategories: [] };
  const low = Number(raw.lowThreshold);
  const high = Number(raw.highThreshold);
  const decisionBaseUrl = typeof raw.decisionBaseUrl === "string" ? raw.decisionBaseUrl.trim() : "";
  const decisionApiKey = typeof raw.decisionApiKey === "string" ? raw.decisionApiKey : "";
  const storedOrigin = typeof raw.decisionApiKeyOrigin === "string" ? raw.decisionApiKeyOrigin.trim() : "";
  const derivedDecisionOrigin = decisionApiKey ? (storedOrigin || httpUrlOrigin(decisionBaseUrl)) : "";
  return {
    enabled: Boolean(raw.enabled),
    lowThreshold: Number.isFinite(low) ? Math.max(0, Math.min(1, low)) : def.lowThreshold,
    highThreshold: Number.isFinite(high) ? Math.max(0, Math.min(1, high)) : def.highThreshold,
    escalateCategories: normalizeRuleList(raw.escalateCategories),
    decisionProvider: String(raw.decisionProvider || def.decisionProvider).trim() || def.decisionProvider,
    decisionModel: String(raw.decisionModel || def.decisionModel).trim() || def.decisionModel,
    decisionBaseUrl,
    decisionApiKey,
    decisionApiKeyOrigin: derivedDecisionOrigin
  };
}

function applyDecisionKeyHostBinding(existingCascade, incomingCascade, nextCascade) {
  if (!nextCascade.decisionApiKey) {
    return { ...nextCascade, decisionApiKey: "", decisionApiKeyOrigin: "" };
  }
  const incomingObj = isPlainObject(incomingCascade) ? incomingCascade : {};
  const replacesDecisionKey = incomingObj.decisionApiKey !== undefined && incomingObj.decisionApiKey !== existingCascade.decisionApiKey;
  const targetOrigin = httpUrlOrigin(nextCascade.decisionBaseUrl);
  const claimedOrigin = typeof incomingObj.decisionApiKeyOrigin === "string" ? incomingObj.decisionApiKeyOrigin.trim() : "";
  const resolvedOrigin = replacesDecisionKey
    ? (claimedOrigin && claimedOrigin !== existingCascade.decisionApiKeyOrigin ? claimedOrigin : targetOrigin)
    : (existingCascade.decisionApiKeyOrigin || UNKNOWN_KEY_ORIGIN);
  if (!resolvedOrigin || resolvedOrigin === UNKNOWN_KEY_ORIGIN || resolvedOrigin !== targetOrigin) {
    return { ...nextCascade, decisionApiKey: "", decisionApiKeyOrigin: "" };
  }
  return { ...nextCascade, decisionApiKeyOrigin: resolvedOrigin };
}

function buildBaseDefaults(env) {
  const envGateway = typeof env?.AI_GATEWAY_ID === "string" && env.AI_GATEWAY_ID.trim() ? env.AI_GATEWAY_ID.trim() : null;
  return {
    ...DEFAULT_SETTINGS,
    aiProvider: detectDefaultProviderSync(env),
    aiGatewayId: envGateway || DEFAULT_SETTINGS.aiGatewayId,
    cascade: normalizeCascade(),
    rules: mergeRules()
  };
}

const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));
const VALID_AI_FAILURE_MODES = new Set(["retry", "rules_only", "low_priority"]);
const normalizeAiFailureMode = (value) => (VALID_AI_FAILURE_MODES.has(String(value || "")) ? String(value) : "retry");
const filterTargets = (list) => list.filter(isPlainObject);
const hasNonEmptyString = (value) => typeof value === "string" && Boolean(value.trim());

const ORIGIN_BOUND_PROVIDERS = new Set(["openai", "ollama", "ollama-cloud"]);
const isOriginBoundProvider = (provider) => ORIGIN_BOUND_PROVIDERS.has(String(provider || "").toLowerCase());

function keyOriginForProvider(env, provider, baseUrl) {
  const id = String(provider || "").toLowerCase();
  if (id === "ollama") return ollamaKeyOrigin(env, baseUrl);
  if (id === "ollama-cloud") return ollamaCloudKeyOrigin(baseUrl);
  return openAIKeyOrigin(env, baseUrl);
}

function originForSavedKey(env, settings) {
  if (!settings.aiApiKey || !isOriginBoundProvider(settings.aiApiKeyProvider)) return "";
  const owner = String(settings.aiApiKeyProvider || "").toLowerCase();
  return String(settings.aiProvider || "").toLowerCase() === owner
    ? keyOriginForProvider(env, owner, settings.aiBaseUrl)
    : UNKNOWN_KEY_ORIGIN;
}

function normalizeStoredSettings(env, stored, baseDefaults) {
  const envGateway = typeof env?.AI_GATEWAY_ID === "string" && env.AI_GATEWAY_ID.trim() ? env.AI_GATEWAY_ID.trim() : null;
  if (!isPlainObject(stored)) return baseDefaults;
  const aiProvider = hasNonEmptyString(stored.aiProvider) ? stored.aiProvider.trim() : baseDefaults.aiProvider;
  const aiApiKeyProvider = stored.aiApiKey ? String(stored.aiApiKeyProvider || stored.aiProvider || baseDefaults.aiProvider || "") : "";
  const derivedOrigin = originForSavedKey(env, { ...stored, aiProvider, aiApiKeyProvider });
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    aiProvider,
    aiApiKeyProvider,
    aiApiKeyOrigin: derivedOrigin ? String(stored.aiApiKeyOrigin || derivedOrigin) : "",
    aiModels: parseModelList(stored.aiModels).join(","),
    aiGatewayId: stored.aiGatewayId !== undefined ? stored.aiGatewayId : (envGateway || DEFAULT_SETTINGS.aiGatewayId),
    maxBodyLength: Number(stored.maxBodyLength) > 0 ? Number(stored.maxBodyLength) : DEFAULT_SETTINGS.maxBodyLength,
    aiTemperature: Number.isFinite(Number(stored.aiTemperature)) ? Number(stored.aiTemperature) : DEFAULT_SETTINGS.aiTemperature,
    aiFailureMode: normalizeAiFailureMode(stored.aiFailureMode),
    aiAutoSelectModel: stored.aiAutoSelectModel === true,
    defaultPriority: Number.isFinite(Number(stored.defaultPriority)) ? Number(stored.defaultPriority) : DEFAULT_SETTINGS.defaultPriority,
    notifyOnError: stored.notifyOnError !== false,
    summarize: stored.summarize !== false,
    includeReason: stored.includeReason !== false,
    includeAccountType: stored.includeAccountType !== false,
    promptProfile: isPlainObject(stored.promptProfile) ? stored.promptProfile : null,
    cascade: normalizeCascade(stored.cascade),
    rules: mergeRules(stored.rules),
    notificationTargets: Array.isArray(stored.notificationTargets) ? filterTargets(stored.notificationTargets) : []
  };
}

export async function hasStoredAiProvider(env, tenant) {
  const store = resolveStore(env);
  if (!store) return false;
  const stored = await store.getJson(settingsStorageKey(tenant));
  if (isPlainObject(stored) && hasNonEmptyString(stored.aiProvider)) return true;
  const orgId = typeof tenant === "object" && tenant?.orgId ? tenant.orgId : "default";
  const orgPolicy = await getOrgPolicy(env, orgId).catch(() => null);
  return Boolean(isPlainObject(orgPolicy?.orgLockedPolicies) && hasNonEmptyString(orgPolicy.orgLockedPolicies.aiProvider));
}

export async function getSettings(env, tenant) {
  const store = resolveStore(env);
  const baseDefaults = buildBaseDefaults(env);
  if (!store) return baseDefaults;
  const stored = await store.getJson(settingsStorageKey(tenant));
  const normalized = normalizeStoredSettings(env, stored, baseDefaults);
  return applyOrgPolicyIfPresent(env, tenant, baseDefaults, normalized);
}

const replacesKey = (existing, incoming) => incoming.aiApiKey !== undefined && incoming.aiApiKey !== existing.aiApiKey;

function resolveKeyOwner(existing, incoming, merged) {
  if (!merged.aiApiKey) return "";
  const replaced = replacesKey(existing, incoming);
  const claimed = typeof incoming.aiApiKeyProvider === "string" ? incoming.aiApiKeyProvider : "";
  if (claimed && !(replaced && claimed === existing.aiApiKeyProvider)) return claimed;
  return replaced ? merged.aiProvider : existing.aiApiKeyProvider || merged.aiProvider;
}

function resolveKeyOrigin(env, existing, incoming, merged) {
  const current = originForSavedKey(env, merged);
  if (!current) return "";
  if (!replacesKey(existing, incoming)) return existing.aiApiKeyOrigin || UNKNOWN_KEY_ORIGIN;
  const claimed = typeof incoming.aiApiKeyOrigin === "string" ? incoming.aiApiKeyOrigin : "";
  return claimed && claimed !== existing.aiApiKeyOrigin ? claimed : current;
}

function dropKeySavedForAnotherHost(env, settings) {
  if (!isOriginBoundProvider(settings.aiProvider) || settings.aiApiKeyOrigin === originForSavedKey(env, settings)) return settings;
  return { ...settings, aiApiKey: "", aiApiKeyProvider: "", aiApiKeyOrigin: "" };
}

export async function saveSettings(env, incoming, tenant) {
  if (!isPlainObject(incoming)) throw new TypeError("Settings payload must be a plain object");
  const store = resolveStore(env);
  if (!store) throw new Error("SETTINGS_KV binding not configured");

  const rawExisting = await store.getJson(settingsStorageKey(tenant));
  const hasStoredProvider = isPlainObject(rawExisting) && hasNonEmptyString(rawExisting.aiProvider);
  const baseDefaults = buildBaseDefaults(env);
  const existing = normalizeStoredSettings(env, rawExisting, baseDefaults);
  const merged = {
    ...existing,
    ...incoming,
    aiModels: incoming.aiModels !== undefined
      ? parseModelList(incoming.aiModels).join(",")
      : existing.aiModels,
    aiFailureMode: incoming.aiFailureMode !== undefined
      ? normalizeAiFailureMode(incoming.aiFailureMode)
      : existing.aiFailureMode,
    aiAutoSelectModel: incoming.aiAutoSelectModel !== undefined
      ? incoming.aiAutoSelectModel === true
      : existing.aiAutoSelectModel,
    cascade: incoming.cascade !== undefined
      ? applyDecisionKeyHostBinding(
        existing.cascade,
        incoming.cascade,
        normalizeCascade({ ...existing.cascade, ...(isPlainObject(incoming.cascade) ? incoming.cascade : {}) })
      )
      : existing.cascade,
    rules: incoming.rules !== undefined ? mergeRules({ ...existing.rules, ...incoming.rules }) : existing.rules,
    notificationTargets: incoming.notificationTargets !== undefined
      ? (Array.isArray(incoming.notificationTargets) ? filterTargets(incoming.notificationTargets) : existing.notificationTargets)
      : existing.notificationTargets
  };

  const effectiveForKey = await applyOrgPolicyIfPresent(env, tenant, baseDefaults, merged);
  const keyContextProvider = hasNonEmptyString(incoming.aiProvider) ? incoming.aiProvider.trim() : effectiveForKey.aiProvider;
  const forKeyChecks = { ...merged, aiProvider: keyContextProvider };
  forKeyChecks.aiApiKeyProvider = resolveKeyOwner(existing, incoming, forKeyChecks);
  const switchingOllamaToCloud = merged.aiProvider === "ollama-cloud" && existing.aiProvider === "ollama" && isKeylessBaseUrl(existing.aiBaseUrl);
  if (incoming.aiBaseUrl === undefined && merged.aiProvider !== existing.aiProvider && (isOtherProviderBaseUrl(merged.aiProvider, existing.aiBaseUrl) || switchingOllamaToCloud)) {
    merged.aiBaseUrl = "";
    forKeyChecks.aiBaseUrl = "";
  }
  forKeyChecks.aiApiKeyOrigin = resolveKeyOrigin(env, existing, incoming, forKeyChecks);
  const checked = dropKeySavedForAnotherHost(env, forKeyChecks);
  const next = {
    ...merged,
    aiApiKey: checked.aiApiKey,
    aiApiKeyProvider: checked.aiApiKeyProvider,
    aiApiKeyOrigin: checked.aiApiKeyOrigin
  };

  const keepProvider = hasStoredProvider || incoming.aiProvider !== undefined || hasNonEmptyString(incoming.aiBaseUrl);
  const toStore = !keepProvider ? { ...next, aiProvider: "" } : next;
  await store.putJson(settingsStorageKey(tenant), toStore);
  return applyOrgPolicyIfPresent(env, tenant, baseDefaults, next);
}

export async function resetSettings(env, options = {}) {
  const { keepTargets = false, tenant } = options;
  const store = resolveStore(env);
  if (!store) throw new Error("SETTINGS_KV binding not configured");
  const baseDefaults = buildBaseDefaults(env);
  const rawExisting = await store.getJson(settingsStorageKey(tenant));
  const existing = normalizeStoredSettings(env, rawExisting, baseDefaults);
  const next = {
    ...DEFAULT_SETTINGS,
    aiProvider: "",
    promptProfile: null,
    cascade: normalizeCascade(),
    rules: mergeRules(),
    notificationTargets: keepTargets ? existing.notificationTargets : []
  };
  await store.putJson(settingsStorageKey(tenant), next);
  return applyOrgPolicyIfPresent(env, tenant, baseDefaults, { ...next, aiProvider: baseDefaults.aiProvider });
}

export async function getNotificationTargets(env, tenant) {
  const settings = await getSettings(env, tenant);
  if (settings.notificationTargets.length > 0) {
    return settings.notificationTargets;
  }
  if (env?.PUSHOVER_APP_TOKEN && env?.PUSHOVER_USER_KEY) {
    return [{ id: "env-pushover", type: "pushover", token: env.PUSHOVER_APP_TOKEN, user: env.PUSHOVER_USER_KEY, enabled: true }];
  }
  return [];
}

function shouldSendToTarget(target, payload) {
  if (target.enabled === false) return false;
  if (Array.isArray(target.accountTypes) && target.accountTypes.length > 0 && payload?.accountType) {
    if (!target.accountTypes.includes(payload.accountType)) return false;
  }
  if (Array.isArray(target.categories) && target.categories.length > 0 && payload?.categoryId) {
    if (!target.categories.includes(payload.categoryId)) return false;
  }
  return true;
}

export async function dispatchNotifications(env, payload, options = {}) {
  const targets = Array.isArray(options.targets)
    ? options.targets
    : await getNotificationTargets(env, options.tenant);
  if (!targets || targets.length === 0) {
    console.log("No notification targets configured");
    return { total: 0, sent: 0, failed: 0, skipped: 0, results: [] };
  }

  const { sendToTarget } = await import("../notifiers/index.js");
  let skipped = 0;
  const activeTargets = targets.filter((target) => {
    const ok = shouldSendToTarget(target, payload);
    if (!ok) skipped++;
    return ok;
  });

  const settled = await Promise.allSettled(
    activeTargets.map((target) => sendToTarget(target, payload))
  );

  let sent = 0;
  let failed = 0;
  const results = settled.map((result, i) => {
    const target = activeTargets[i];
    if (result.status === "fulfilled") {
      sent++;
      return { id: target.id || String(i), type: target.type, status: "sent" };
    }
    failed++;
    console.error(`Notification target ${i} failed:`, result.reason);
    return { id: target.id || String(i), type: target.type, status: "failed", error: result.reason?.message || String(result.reason) };
  });

  return { total: targets.length, sent, failed, skipped, results };
}

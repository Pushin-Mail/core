import {
  DEFAULT_BASE_URLS,
  DEFAULT_LLM_PROVIDER,
  isForeignDefaultBaseUrl,
  isOtherProviderBaseUrl
} from "./models.js";
import {
  UNKNOWN_KEY_ORIGIN,
  httpUrlOrigin,
  isKeylessBaseUrl,
  openAIKeyOrigin,
  resolveOpenAIBaseUrl
} from "./hosts.js";
import { ollamaCloudKeyOrigin, ollamaKeyOrigin, resolveOllamaBaseUrl } from "./ollama.js";

export const KEYED_LLM_PROVIDERS = new Set(["openai", "ollama", "ollama-cloud", "anthropic", "gemini"]);

export const PROVIDER_LABELS = {
  cloudflare: "Cloudflare Workers AI",
  openai: "OpenAI-Compatible",
  anthropic: "Anthropic (Claude)",
  gemini: "Google Gemini",
  ollama: "Ollama (Self-Hosted / Local)",
  "ollama-cloud": "Ollama Cloud"
};

const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

export function isValidHttpUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    return /^https?:$/.test(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

export function getProviderLabel(providerId) {
  const key = String(providerId || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, key) ? PROVIDER_LABELS[key] : (providerId || "AI provider");
}

export function isOriginBoundProvider(provider) {
  return KEYED_LLM_PROVIDERS.has(String(provider || "").trim().toLowerCase());
}

export function resolveProviderId(settings, env) {
  return String(settings?.aiProvider || env?.AI_PROVIDER || DEFAULT_LLM_PROVIDER).trim().toLowerCase();
}

export function resolveProviderBaseUrl(provider, env, rawBaseUrl = "") {
  const id = String(provider || DEFAULT_LLM_PROVIDER).trim().toLowerCase();
  const explicit = String(rawBaseUrl || "").trim();
  if (id === "openai") return resolveOpenAIBaseUrl(env, explicit);
  if (id === "ollama") return resolveOllamaBaseUrl(env, explicit);
  if (id === "cloudflare") return "";
  if (explicit) return explicit;
  return Object.prototype.hasOwnProperty.call(DEFAULT_BASE_URLS, id) ? DEFAULT_BASE_URLS[id] : "";
}

export function resolveProviderKeyOrigin(provider, env, rawBaseUrl = "") {
  const id = String(provider || "").trim().toLowerCase();
  if (id === "openai") return openAIKeyOrigin(env, rawBaseUrl);
  if (id === "ollama") return ollamaKeyOrigin(env, rawBaseUrl);
  if (id === "ollama-cloud") return ollamaCloudKeyOrigin(rawBaseUrl);
  if (id === "anthropic" || id === "gemini") {
    return httpUrlOrigin(resolveProviderBaseUrl(id, env, rawBaseUrl));
  }
  return "";
}

export function isDefaultOriginForProvider(provider, rawBaseUrl, env) {
  const id = String(provider || "").trim().toLowerCase();
  const explicit = String(rawBaseUrl || "").trim();
  if (!explicit) return true;
  if (!isOriginBoundProvider(id)) return true;
  const targetOrigin = resolveProviderKeyOrigin(id, env, explicit);
  const defaultOrigin = resolveProviderKeyOrigin(id, env, "");
  return Boolean(targetOrigin && targetOrigin !== UNKNOWN_KEY_ORIGIN && targetOrigin === defaultOrigin);
}

export function resolveEnvApiKey(provider, env, rawBaseUrl = "") {
  const id = String(provider || "").trim().toLowerCase();
  if (!isDefaultOriginForProvider(id, rawBaseUrl, env)) return "";
  if (id === "openai" && env?.OPENAI_API_KEY) return String(env.OPENAI_API_KEY);
  if (id === "anthropic" && env?.ANTHROPIC_API_KEY) return String(env.ANTHROPIC_API_KEY);
  if (id === "gemini" && env?.GEMINI_API_KEY) return String(env.GEMINI_API_KEY);
  if (id === "ollama-cloud" && env?.OLLAMA_API_KEY) return String(env.OLLAMA_API_KEY);
  return "";
}

export function deriveSavedKeyOrigin(env, settings) {
  if (!settings?.aiApiKey || !isOriginBoundProvider(settings?.aiApiKeyProvider)) return "";
  const owner = String(settings.aiApiKeyProvider || "").trim().toLowerCase();
  return String(settings.aiProvider || "").trim().toLowerCase() === owner
    ? resolveProviderKeyOrigin(owner, env, settings.aiBaseUrl)
    : UNKNOWN_KEY_ORIGIN;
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
  const current = deriveSavedKeyOrigin(env, merged);
  if (!current) return "";
  if (!replacesKey(existing, incoming)) return existing.aiApiKeyOrigin || UNKNOWN_KEY_ORIGIN;
  const claimed = typeof incoming.aiApiKeyOrigin === "string" ? incoming.aiApiKeyOrigin : "";
  return claimed && claimed !== existing.aiApiKeyOrigin ? claimed : current;
}

function dropKeySavedForAnotherHost(env, settings) {
  const provider = String(settings.aiProvider || "").trim().toLowerCase();
  const owner = String(settings.aiApiKeyProvider || "").trim().toLowerCase();
  if (!isOriginBoundProvider(provider) || !owner || owner !== provider) return settings;
  if (settings.aiApiKeyOrigin === deriveSavedKeyOrigin(env, settings)) {
    return settings;
  }
  return { ...settings, aiApiKey: "", aiApiKeyProvider: "", aiApiKeyOrigin: "" };
}

export function reconcileSavedAiCredentials(env, existing, incoming, merged, keyContextProvider) {
  const nextBaseUrl = (() => {
    const switchingOllamaToCloud = merged.aiProvider === "ollama-cloud"
      && existing.aiProvider === "ollama"
      && isKeylessBaseUrl(existing.aiBaseUrl);
    if (
      incoming.aiBaseUrl === undefined
      && merged.aiProvider !== existing.aiProvider
      && (isOtherProviderBaseUrl(merged.aiProvider, existing.aiBaseUrl) || switchingOllamaToCloud)
    ) {
      return "";
    }
    return merged.aiBaseUrl;
  })();

  const forKeyChecks = { ...merged, aiProvider: keyContextProvider, aiBaseUrl: nextBaseUrl };
  forKeyChecks.aiApiKeyProvider = resolveKeyOwner(existing, incoming, forKeyChecks);
  forKeyChecks.aiApiKeyOrigin = resolveKeyOrigin(env, existing, incoming, forKeyChecks);
  const checked = dropKeySavedForAnotherHost(env, forKeyChecks);
  return {
    aiBaseUrl: nextBaseUrl,
    aiApiKey: checked.aiApiKey,
    aiApiKeyProvider: checked.aiApiKeyProvider,
    aiApiKeyOrigin: checked.aiApiKeyOrigin
  };
}

export function reconcileDecisionKeyBinding(existingCascade, incomingCascade, nextCascade) {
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

export function resolveSavedAiConnection(settings = {}, env = {}) {
  const provider = resolveProviderId(settings, env);
  const keyOwner = String(settings.aiApiKeyProvider || "").trim().toLowerCase();
  const ownsCredentials = !keyOwner || keyOwner === provider;
  const rawBaseUrl = ownsCredentials ? String(settings.aiBaseUrl || "").trim() : "";
  const baseUrl = resolveProviderBaseUrl(provider, env, rawBaseUrl);
  const origin = resolveProviderKeyOrigin(provider, env, rawBaseUrl);
  const keyLeftHost = Boolean(origin && settings.aiApiKeyOrigin && settings.aiApiKeyOrigin !== origin);
  const apiKey = ownsCredentials && !keyLeftHost ? String(settings.aiApiKey || "") : "";
  return {
    provider,
    providerLabel: getProviderLabel(provider),
    rawBaseUrl,
    baseUrl,
    origin,
    apiKey,
    keyLeftHost,
    ownsCredentials
  };
}

export function resolveUnsavedAiConnection(body, savedSettings, env) {
  const input = isPlainObject(body) ? body : {};
  const saved = isPlainObject(savedSettings) ? savedSettings : {};
  const rawProvider = typeof input.aiProvider === "string" && input.aiProvider.trim()
    ? input.aiProvider.trim().toLowerCase()
    : resolveProviderId(saved, env);

  if (rawProvider === "local-decision" || rawProvider === "system-one") {
    return { error: `Provider '${rawProvider}' is a decision classifier, not an LLM provider.`, status: 400 };
  }
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, rawProvider)) {
    return { error: `Unknown AI provider: ${rawProvider}`, status: 400 };
  }

  const savedOwner = String(saved.aiApiKeyProvider || saved.aiProvider || "").trim().toLowerCase();
  const hasExplicitBaseUrl = typeof input.aiBaseUrl === "string";
  const rawBaseUrl = hasExplicitBaseUrl
    ? input.aiBaseUrl.trim()
    : (savedOwner === rawProvider ? String(saved.aiBaseUrl || "").trim() : "");

  if (rawProvider !== "cloudflare" && rawBaseUrl && !isValidHttpUrl(rawBaseUrl)) {
    return { error: "API Base URL must be a valid http:// or https:// address.", status: 400 };
  }
  if (rawBaseUrl && isForeignDefaultBaseUrl(rawProvider, rawBaseUrl)) {
    return { error: `Base URL belongs to another provider, not ${getProviderLabel(rawProvider)}.`, status: 400 };
  }

  const effectiveBaseUrl = resolveProviderBaseUrl(rawProvider, env, rawBaseUrl);
  const savedKey = typeof saved.aiApiKey === "string" ? saved.aiApiKey : "";
  const hasIncomingKey = typeof input.aiApiKey === "string" && input.aiApiKey.trim().length > 0;
  const incomingKey = hasIncomingKey ? input.aiApiKey.trim() : "";
  const incomingOwner = typeof input.aiApiKeyProvider === "string" ? input.aiApiKeyProvider.trim().toLowerCase() : "";
  const savedOrigin = String(
    saved.aiApiKeyOrigin || (savedKey && savedOwner === rawProvider ? resolveProviderKeyOrigin(rawProvider, env, saved.aiBaseUrl) : "")
  ).trim();
  const targetOrigin = resolveProviderKeyOrigin(rawProvider, env, rawBaseUrl);

  const savedKeyMatches = Boolean(
    savedKey
    && savedOwner === rawProvider
    && savedOrigin
    && savedOrigin !== UNKNOWN_KEY_ORIGIN
    && savedOrigin === targetOrigin
  );

  let apiKey = "";
  let keySource = "none";
  if (hasIncomingKey) {
    if (incomingKey === savedKey) {
      if (savedKeyMatches) {
        apiKey = savedKey;
        keySource = "saved";
      }
    } else if (!incomingOwner || incomingOwner === rawProvider) {
      apiKey = incomingKey;
      keySource = "unsaved";
    }
  } else if (savedKeyMatches) {
    apiKey = savedKey;
    keySource = "saved";
  }

  if (!apiKey && rawProvider !== "cloudflare") {
    const envKey = resolveEnvApiKey(rawProvider, env, rawBaseUrl);
    if (envKey) {
      apiKey = envKey;
      keySource = "env";
    }
  }

  const secrets = [apiKey, savedKey, env?.OPENAI_API_KEY, env?.ANTHROPIC_API_KEY, env?.GEMINI_API_KEY, env?.OLLAMA_API_KEY]
    .filter((v) => typeof v === "string" && v.trim().length > 0);

  return {
    provider: rawProvider,
    providerLabel: getProviderLabel(rawProvider),
    baseUrl: effectiveBaseUrl.replace(/\/+$/, ""),
    rawBaseUrl,
    origin: targetOrigin,
    apiKey,
    keySource,
    secrets
  };
}

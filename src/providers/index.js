import { invokeModel as invokeCloudflare } from "./cloudflare.js";
import { invokeOpenAI } from "./openai.js";
import { invokeAnthropic } from "./anthropic.js";
import { invokeGemini } from "./gemini.js";
import { invokeOllama, invokeOllamaCloud, ollamaKeyOrigin, ollamaCloudKeyOrigin } from "./ollama.js";
import { CASCADE_PRESETS, createLocalDecisionProvider, normalizeDecisionOutput, createModelCascade } from "./decision.js";
import { DEFAULT_BASE_URLS, DEFAULT_PROVIDER_MODELS, RETIRED_MODELS, isForeignDefaultBaseUrl } from "./models.js";
import { buildSystemOneRequest, isClefModel, parseSystemOneResponse, resolveSystemOneModel } from "./system-one.js";
import { invokeSystemOneServer, normalizeSystemOneEndpoint } from "./system-one-server.js";
import { openAIKeyOrigin } from "./hosts.js";

const defaultDecisionProvider = createLocalDecisionProvider();

export const PROVIDER_CATALOG = {
  cloudflare: {
    id: "cloudflare",
    kind: "llm",
    label: "Cloudflare Workers AI",
    defaultModels: DEFAULT_PROVIDER_MODELS.cloudflare,
    retiredModels: RETIRED_MODELS.cloudflare,
    requiresApiKey: false,
    supportsBaseUrl: false,
    supportsGateway: true,
    invoke: invokeCloudflare
  },
  openai: {
    id: "openai",
    kind: "llm",
    label: "OpenAI-Compatible (OpenAI / OpenRouter / Groq / Ollama)",
    defaultModels: DEFAULT_PROVIDER_MODELS.openai,
    retiredModels: RETIRED_MODELS.openai,
    defaultBaseUrl: DEFAULT_BASE_URLS.openai,
    requiresApiKey: true,
    supportsBaseUrl: true,
    supportsGateway: false,
    invoke: invokeOpenAI
  },
  anthropic: {
    id: "anthropic",
    kind: "llm",
    label: "Anthropic (Claude)",
    defaultModels: DEFAULT_PROVIDER_MODELS.anthropic,
    retiredModels: RETIRED_MODELS.anthropic,
    defaultBaseUrl: DEFAULT_BASE_URLS.anthropic,
    requiresApiKey: true,
    supportsBaseUrl: true,
    supportsGateway: false,
    invoke: invokeAnthropic
  },
  gemini: {
    id: "gemini",
    kind: "llm",
    label: "Google Gemini",
    defaultModels: DEFAULT_PROVIDER_MODELS.gemini,
    retiredModels: RETIRED_MODELS.gemini,
    defaultBaseUrl: DEFAULT_BASE_URLS.gemini,
    requiresApiKey: true,
    supportsBaseUrl: true,
    supportsGateway: false,
    invoke: invokeGemini
  },
  ollama: {
    id: "ollama",
    kind: "llm",
    label: "Ollama (Self-Hosted / Local)",
    defaultModels: DEFAULT_PROVIDER_MODELS.ollama,
    defaultBaseUrl: DEFAULT_BASE_URLS.ollama,
    requiresApiKey: false,
    supportsApiKey: true,
    supportsBaseUrl: true,
    supportsGateway: false,
    invoke: invokeOllama
  },
  "ollama-cloud": {
    id: "ollama-cloud",
    kind: "llm",
    label: "Ollama Cloud (Cloud)",
    defaultModels: DEFAULT_PROVIDER_MODELS["ollama-cloud"],
    defaultBaseUrl: DEFAULT_BASE_URLS["ollama-cloud"],
    requiresApiKey: true,
    supportsApiKey: true,
    supportsBaseUrl: true,
    supportsGateway: false,
    invoke: invokeOllamaCloud
  },
  "local-decision": {
    id: "local-decision",
    kind: "decision",
    label: "Local Decision Classifier",
    defaultModels: DEFAULT_PROVIDER_MODELS["local-decision"],
    requiresApiKey: false,
    supportsBaseUrl: false,
    supportsGateway: false,
    invoke: defaultDecisionProvider.invoke
  },
  "system-one": {
    id: "system-one",
    kind: "decision",
    label: "Self-Hosted System One Server (/v1/systemone)",
    defaultModels: DEFAULT_PROVIDER_MODELS["system-one"],
    requiresApiKey: false,
    supportsApiKey: true,
    supportsBaseUrl: true,
    supportsGateway: false,
    invoke: invokeSystemOneServer
  }
};

export function getProvider(name = "cloudflare") {
  const key = String(name || "cloudflare").trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_CATALOG, key)) {
    throw new Error(`Unknown AI provider: ${name}`);
  }
  return PROVIDER_CATALOG[key];
}

export function listProviders() {
  return Object.values(PROVIDER_CATALOG).map(({ invoke: _invoke, ...meta }) => meta);
}

export function createModelInvoker(settings = {}, env = {}) {
  const providerName = settings.aiProvider || env?.AI_PROVIDER || "cloudflare";
  const provider = getProvider(providerName);
  if (provider.kind === "decision") {
    throw new Error(`Provider '${providerName}' is a decision classifier; configure it via cascade.decisionProvider instead of aiProvider`);
  }
  const keyOwner = String(settings.aiApiKeyProvider || "").toLowerCase();
  const ownsCredentials = !keyOwner || keyOwner === provider.id;
  const options = {
    aiGatewayId: settings.aiGatewayId ?? env?.AI_GATEWAY_ID,
    apiKey: ownsCredentials ? settings.aiApiKey : "",
    baseUrl: ownsCredentials ? settings.aiBaseUrl : "",
    temperature: settings.aiTemperature,
    maxTokens: settings.aiMaxTokens,
    summarize: settings.summarize !== false,
    categorized: Boolean(settings.categorized)
  };

  return (runtimeEnv, model, prompt, callOptions = {}) => {
    const activeEnv = runtimeEnv || env;
    if (isForeignDefaultBaseUrl(provider.id, options.baseUrl)) {
      throw new Error(`Base URL ${options.baseUrl} belongs to another provider, not ${provider.label}. Update it in Settings -> AI Configuration.`);
    }
    const originForProvider = provider.id === "openai"
      ? openAIKeyOrigin(activeEnv, options.baseUrl)
      : provider.id === "ollama"
        ? ollamaKeyOrigin(activeEnv, options.baseUrl)
        : provider.id === "ollama-cloud"
          ? ollamaCloudKeyOrigin(options.baseUrl)
          : "";
    const keyLeftHost = Boolean(originForProvider && settings.aiApiKeyOrigin && settings.aiApiKeyOrigin !== originForProvider);
    const callContext = {
      ...options,
      ...(keyLeftHost ? { apiKey: "" } : {}),
      ...(callOptions?.input !== undefined ? { input: callOptions.input } : {}),
      ...(callOptions?.profile !== undefined ? { profile: callOptions.profile } : {}),
      ...(callOptions?.clefThreshold !== undefined ? { clefThreshold: callOptions.clefThreshold } : {})
    };
    return provider.invoke(activeEnv, model, prompt, callContext);
  };
}

export { invokeCloudflare, invokeOpenAI, invokeAnthropic, invokeGemini, invokeOllama, invokeOllamaCloud, CASCADE_PRESETS, createLocalDecisionProvider, normalizeDecisionOutput, createModelCascade, buildSystemOneRequest, isClefModel, parseSystemOneResponse, resolveSystemOneModel, invokeSystemOneServer, normalizeSystemOneEndpoint };
export { AI_FAILURE_TYPES, classifyAiError, redactAiSecrets, isUnusableModelOutput, buildProviderHttpError, extractSafeErrorDetail, formatAiFailureText } from "./errors.js";
export { resolveUnsavedAiConfig, listProviderModels, testProviderConnection, fetchBoundedText, MODEL_LIST_TIMEOUT_MS, MAX_PROBE_RESPONSE_BYTES } from "./probe.js";

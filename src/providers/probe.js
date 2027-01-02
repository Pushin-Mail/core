import { DEFAULT_BASE_URLS, DEFAULT_PROVIDER_MODELS, isForeignDefaultBaseUrl } from "./models.js";
import { UNKNOWN_KEY_ORIGIN, isKeylessBaseUrl, openAIKeyOrigin, resolveOpenAIBaseUrl } from "./hosts.js";
import { classifyAiError, extractSafeErrorDetail, isUnusableModelOutput, redactAiSecrets } from "./errors.js";
import { withAiTimeout, DEFAULT_AI_TIMEOUT_MS } from "./utils.js";
import { invokeModel as invokeCloudflare } from "./cloudflare.js";
import { invokeOpenAI } from "./openai.js";
import { invokeAnthropic } from "./anthropic.js";
import { invokeGemini } from "./gemini.js";
import { formatOllamaPullCommand, invokeOllama, invokeOllamaCloud, normalizeOllamaRootUrl, resolveOllamaBaseUrl } from "./ollama.js";
import { VALID_ACCOUNT_TYPES } from "../core/config.js";
import { getErrorMessage } from "../core/errors.js";

export const MODEL_LIST_TIMEOUT_MS = 10_000;
export const TEST_CONNECTION_TIMEOUT_MS = DEFAULT_AI_TIMEOUT_MS;
export const MAX_PROBE_RESPONSE_BYTES = 262_144;

const TEST_TRIAGE_PROMPT = `Return ONLY valid JSON with keys is_urgent (boolean), account_type ("PERSONAL"|"WORK"|"AUTOMATED"|"OTHER"), reason (string), summary (string). Example: {"is_urgent":false,"account_type":"OTHER","reason":"Connection test","summary":"Connection check succeeded."}`;

const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

const isValidHttpUrl = (value) => {
  try {
    const parsed = new URL(String(value || "").trim());
    return /^https?:$/.test(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
};

function getUrlOrigin(value) {
  return isValidHttpUrl(value)?.origin || UNKNOWN_KEY_ORIGIN;
}

const PROVIDER_LABELS = {
  cloudflare: "Cloudflare Workers AI",
  openai: "OpenAI-Compatible",
  anthropic: "Anthropic (Claude)",
  gemini: "Google Gemini",
  ollama: "Ollama (Self-Hosted / Local)",
  "ollama-cloud": "Ollama Cloud"
};

export function getProviderLabel(providerId) {
  const key = String(providerId || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, key) ? PROVIDER_LABELS[key] : (providerId || "AI provider");
}

function isOriginBound(providerId) {
  return providerId === "openai" || providerId === "ollama" || providerId === "ollama-cloud";
}

function normalizeDefaultModel(providerId, body, savedSettings, env) {
  const explicit = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "";
  if (explicit) return explicit;
  const fromBodyList = Array.isArray(body.aiModels)
    ? body.aiModels.map((m) => String(m || "").trim()).filter(Boolean)
    : typeof body.aiModels === "string"
      ? body.aiModels.split(",").map((m) => m.trim()).filter(Boolean)
      : [];
  if (fromBodyList.length > 0) return fromBodyList[0];
  const fromSaved = typeof savedSettings?.aiModels === "string"
    ? savedSettings.aiModels.split(",").map((m) => m.trim()).filter(Boolean)
    : [];
  if (fromSaved.length > 0 && (!body.aiProvider || body.aiProvider === savedSettings?.aiProvider)) {
    return fromSaved[0];
  }
  const fromEnv = typeof env?.AI_MODELS === "string"
    ? env.AI_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    : [];
  if (fromEnv.length > 0 && (!body.aiProvider || body.aiProvider === env?.AI_PROVIDER)) {
    return fromEnv[0];
  }
  const defaults = Object.prototype.hasOwnProperty.call(DEFAULT_PROVIDER_MODELS, providerId)
    ? DEFAULT_PROVIDER_MODELS[providerId]
    : [];
  return defaults[0] || "";
}

function isDefaultOriginForProvider(providerId, baseUrl, env) {
  if (!baseUrl) return true;
  if (providerId === "openai") {
    return openAIKeyOrigin(env, baseUrl) === openAIKeyOrigin(env, "");
  }
  const def = Object.prototype.hasOwnProperty.call(DEFAULT_BASE_URLS, providerId) ? DEFAULT_BASE_URLS[providerId] : "";
  return Boolean(def && getUrlOrigin(baseUrl) === getUrlOrigin(def));
}

export function resolveUnsavedAiConfig(body, savedSettings, env) {
  const input = isPlainObject(body) ? body : {};
  const saved = isPlainObject(savedSettings) ? savedSettings : {};
  const rawProvider = typeof input.aiProvider === "string" && input.aiProvider.trim()
    ? input.aiProvider.trim().toLowerCase()
    : String(saved.aiProvider || env?.AI_PROVIDER || "cloudflare").trim().toLowerCase();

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

  const effectiveBaseUrl = rawProvider === "openai"
    ? resolveOpenAIBaseUrl(env, rawBaseUrl)
    : rawProvider === "ollama"
      ? resolveOllamaBaseUrl(env, rawBaseUrl)
      : rawBaseUrl || (Object.prototype.hasOwnProperty.call(DEFAULT_BASE_URLS, rawProvider) ? DEFAULT_BASE_URLS[rawProvider] : "");

  const savedKey = typeof saved.aiApiKey === "string" ? saved.aiApiKey : "";
  const hasIncomingKey = typeof input.aiApiKey === "string" && input.aiApiKey.trim().length > 0;
  const incomingKey = hasIncomingKey ? input.aiApiKey.trim() : "";
  const incomingOwner = typeof input.aiApiKeyProvider === "string" ? input.aiApiKeyProvider.trim().toLowerCase() : "";
  const savedOrigin = isOriginBound(rawProvider)
    ? String(saved.aiApiKeyOrigin || (savedKey && savedOwner === "openai" ? openAIKeyOrigin(env, saved.aiBaseUrl) : "")).trim()
    : (savedKey && savedOwner === rawProvider
      ? getUrlOrigin(saved.aiBaseUrl || (Object.prototype.hasOwnProperty.call(DEFAULT_BASE_URLS, rawProvider) ? DEFAULT_BASE_URLS[rawProvider] : ""))
      : "");
  const targetOrigin = getUrlOrigin(effectiveBaseUrl);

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

  if (!apiKey && rawProvider !== "cloudflare" && isDefaultOriginForProvider(rawProvider, rawBaseUrl, env)) {
    if (rawProvider === "openai" && env?.OPENAI_API_KEY) {
      apiKey = String(env.OPENAI_API_KEY);
      keySource = "env";
    } else if (rawProvider === "anthropic" && env?.ANTHROPIC_API_KEY) {
      apiKey = String(env.ANTHROPIC_API_KEY);
      keySource = "env";
    } else if (rawProvider === "gemini" && env?.GEMINI_API_KEY) {
      apiKey = String(env.GEMINI_API_KEY);
      keySource = "env";
    } else if (rawProvider === "ollama-cloud" && env?.OLLAMA_API_KEY) {
      apiKey = String(env.OLLAMA_API_KEY);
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
    apiKey,
    keySource,
    model: normalizeDefaultModel(rawProvider, input, saved, env),
    aiGatewayId: input.aiGatewayId !== undefined ? input.aiGatewayId : (saved.aiGatewayId ?? env?.AI_GATEWAY_ID),
    temperature: input.aiTemperature !== undefined ? Number(input.aiTemperature) : saved.aiTemperature,
    secrets
  };
}

async function readBoundedStream(res, maxBytes) {
  let text;
  let truncated = false;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) continue;
        const remaining = maxBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, Math.max(0, remaining)));
          total += Math.max(0, remaining);
          truncated = value.byteLength > remaining;
          await reader.cancel().catch(() => void 0);
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock?.();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    const raw = await res.text();
    const encoded = new TextEncoder().encode(raw);
    if (encoded.byteLength > maxBytes) {
      truncated = true;
      text = new TextDecoder().decode(encoded.subarray(0, maxBytes));
    } else {
      text = raw;
    }
  }
  return { text, truncated };
}

function createBoundedFetch(baseFetch, maxBytes) {
  return async (url, init) => {
    const res = await baseFetch(url, init);
    const bounded = await readBoundedStream(res, maxBytes);
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText || "",
      headers: res.headers,
      text: async () => bounded.text,
      json: async () => {
        if (bounded.truncated) throw new Error("Response exceeded maximum probe size limit");
        return JSON.parse(bounded.text);
      }
    };
  };
}

export async function fetchBoundedText(url, init = {}, options = {}) {
  const parsed = isValidHttpUrl(url);
  if (!parsed) {
    throw Object.assign(new Error("Target URL must be a valid http:// or https:// address."), { statusCode: 400 });
  }
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : MODEL_LIST_TIMEOUT_MS;
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_PROBE_RESPONSE_BYTES;
  const fetchFn = typeof options.fetch === "function" ? options.fetch : globalThis.fetch;

  return withAiTimeout(timeoutMs, async (signal) => {
    const res = await fetchFn(parsed.toString(), { ...init, signal });
    const { text, truncated } = await readBoundedStream(res, maxBytes);
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText || "",
      headers: res.headers,
      text,
      truncated
    };
  });
}

function isValidTriageShape(obj) {
  return Boolean(
    obj
    && typeof obj === "object"
    && typeof obj.is_urgent === "boolean"
    && typeof obj.account_type === "string"
    && VALID_ACCOUNT_TYPES.has(obj.account_type)
    && typeof obj.reason === "string"
  );
}

function buildProbeError(config, status, rawText, fallbackErr) {
  const safeDetail = fallbackErr
    ? redactAiSecrets(getErrorMessage(fallbackErr), config.secrets).slice(0, 260)
    : extractSafeErrorDetail(rawText, status, config.secrets);
  const err = fallbackErr || Object.assign(new Error(safeDetail || `HTTP ${status}`), { statusCode: status });
  const info = classifyAiError(err, {
    provider: config.provider,
    providerLabel: config.providerLabel,
    model: config.model,
    status: status ?? undefined,
    secrets: config.secrets
  });
  const command = config.provider === "ollama" && info.type === "unknown_model"
    ? formatOllamaPullCommand(config.model)
    : "";
  return {
    ...info,
    detail: safeDetail || info.detail,
    ...(command ? { command, hint: "Pull this model on your Ollama server first." } : {})
  };
}

function normalizeModelList(rawData, providerId) {
  const items = [];
  const seen = new Set();
  const push = (id, label, extra = {}) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    const meta = {};
    if (extra.pricing && typeof extra.pricing === "object") meta.pricing = extra.pricing;
    if (extra.architecture && typeof extra.architecture === "object") meta.architecture = extra.architecture;
    items.push({ id: clean, label: String(label || clean).trim(), ...meta });
  };
  if (Array.isArray(rawData?.data)) {
    for (const entry of rawData.data) {
      if (!entry || typeof entry !== "object") continue;
      push(entry.id, entry.display_name || entry.name || entry.id, {
        pricing: entry.pricing,
        architecture: entry.architecture
      });
    }
  } else if (Array.isArray(rawData?.models)) {
    for (const entry of rawData.models) {
      if (!entry || typeof entry !== "object") continue;
      if (providerId === "gemini" && Array.isArray(entry.supportedGenerationMethods) && !entry.supportedGenerationMethods.includes("generateContent")) {
        continue;
      }
      const rawName = String(entry.name || entry.id || "");
      const id = providerId === "gemini" ? rawName.replace(/^models\//, "") : rawName;
      push(id, entry.displayName || entry.model || id);
    }
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

function stripOpenAISuffix(baseUrl) {
  return String(baseUrl || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/v1$/i, "");
}

export async function listProviderModels(config, options = {}) {
  const provider = config.provider;
  if (provider === "cloudflare") {
    return {
      ok: true,
      supported: false,
      provider,
      models: [],
      fallbackModels: [...DEFAULT_PROVIDER_MODELS.cloudflare],
      message: "Workers AI does not expose a live model list. Pick a recommended model or enter one manually."
    };
  }

  const headers = { Accept: "application/json" };
  let url;
  let fallbackUrl = "";
  if (provider === "anthropic") {
    if (!config.apiKey) {
      return { ok: false, status: 502, provider, aiError: buildProbeError(config, 401, "", new Error("Anthropic API key is required")) };
    }
    headers["x-api-key"] = config.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    url = `${config.baseUrl}/models`;
  } else if (provider === "gemini") {
    if (!config.apiKey) {
      return { ok: false, status: 502, provider, aiError: buildProbeError(config, 401, "", new Error("Gemini API key is required")) };
    }
    url = `${config.baseUrl}/models?key=${encodeURIComponent(config.apiKey)}`;
  } else if (provider === "ollama") {
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    url = `${normalizeOllamaRootUrl(config.baseUrl)}/api/tags`;
    fallbackUrl = `${normalizeOllamaRootUrl(config.baseUrl)}/v1/models`;
  } else {
    if (!config.apiKey && !isKeylessBaseUrl(config.baseUrl)) {
      return { ok: false, status: 502, provider, aiError: buildProbeError(config, 401, "", new Error(`${config.providerLabel} API key is required.`)) };
    }
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    url = `${config.baseUrl.replace(/\/chat\/completions$/i, "")}/models`;
    if (provider === "openai" && isKeylessBaseUrl(config.baseUrl)) {
      fallbackUrl = `${stripOpenAISuffix(config.baseUrl)}/api/tags`;
    }
  }

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : MODEL_LIST_TIMEOUT_MS;
  const maxBytes = Number(options.maxBytes) > 0
    ? Math.min(Number(options.maxBytes), 2_097_152)
    : MAX_PROBE_RESPONSE_BYTES;
  try {
    let res = await fetchBoundedText(url, { method: "GET", headers }, { timeoutMs, maxBytes, fetch: options.fetch });
    if (!res.ok && fallbackUrl && (res.status === 404 || res.status === 405)) {
      res = await fetchBoundedText(fallbackUrl, { method: "GET", headers }, { timeoutMs, maxBytes, fetch: options.fetch });
    }
    if (!res.ok) {
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        return {
          ok: true,
          supported: false,
          provider,
          models: [],
          message: "This endpoint does not expose a model list. You can enter a model name manually."
        };
      }
      return { ok: false, status: 502, provider, aiError: buildProbeError(config, res.status, res.text) };
    }
    if (res.truncated) {
      return {
        ok: true,
        supported: false,
        provider,
        models: [],
        message: "The model list response exceeded the size limit. Enter a model name manually."
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      return {
        ok: true,
        supported: false,
        provider,
        models: [],
        message: "The endpoint did not return a JSON model list. Enter a model name manually."
      };
    }
    return { ok: true, supported: true, provider, models: normalizeModelList(parsed, provider) };
  } catch (err) {
    return { ok: false, status: 502, provider, aiError: buildProbeError(config, null, "", err) };
  }
}

export async function testProviderConnection(config, env, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = Number(options.timeoutMs) > 0
    ? Math.min(Number(options.timeoutMs), TEST_CONNECTION_TIMEOUT_MS)
    : TEST_CONNECTION_TIMEOUT_MS;
  const model = config.model;
  if (!model) {
    return {
      ok: false,
      status: 400,
      provider: config.provider,
      model: "",
      durationMs: 0,
      validTriageJson: false,
      aiError: buildProbeError(config, 400, "", new Error("Please select or enter a model name."))
    };
  }
  const boundedFetch = createBoundedFetch(typeof options.fetch === "function" ? options.fetch : globalThis.fetch, MAX_PROBE_RESPONSE_BYTES);
  const invokeOptions = {
    apiKey: config.apiKey,
    baseUrl: config.provider === "openai"
      ? config.baseUrl
      : config.rawBaseUrl || config.baseUrl,
    aiGatewayId: config.aiGatewayId,
    temperature: config.temperature,
    timeoutMs,
    summarize: true,
    fetch: boundedFetch
  };
  const safeEnv = config.keySource === "env" ? env : {
    ...env,
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    GEMINI_API_KEY: "",
    OLLAMA_API_KEY: ""
  };

  try {
    let raw;
    if (config.provider === "cloudflare") raw = await invokeCloudflare(safeEnv, model, TEST_TRIAGE_PROMPT, invokeOptions);
    else if (config.provider === "anthropic") raw = await invokeAnthropic(safeEnv, model, TEST_TRIAGE_PROMPT, invokeOptions);
    else if (config.provider === "gemini") raw = await invokeGemini(safeEnv, model, TEST_TRIAGE_PROMPT, invokeOptions);
    else if (config.provider === "ollama") raw = await invokeOllama(safeEnv, model, TEST_TRIAGE_PROMPT, invokeOptions);
    else if (config.provider === "ollama-cloud") raw = await invokeOllamaCloud(safeEnv, model, TEST_TRIAGE_PROMPT, invokeOptions);
    else raw = await invokeOpenAI(safeEnv, model, TEST_TRIAGE_PROMPT, invokeOptions);

    const durationMs = Date.now() - startedAt;
    if (!isValidTriageShape(raw)) {
      const err = new Error("Model did not return valid triage JSON.");
      return {
        ok: false,
        status: 200,
        provider: config.provider,
        model,
        durationMs,
        validTriageJson: false,
        aiError: buildProbeError(config, 200, "", err)
      };
    }
    return {
      ok: true,
      status: 200,
      provider: config.provider,
      model,
      durationMs,
      validTriageJson: true,
      sample: {
        is_urgent: raw.is_urgent,
        account_type: raw.account_type,
        reason: String(raw.reason).slice(0, 140),
        summary: typeof raw.summary === "string" ? raw.summary.slice(0, 200) : ""
      }
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const isBadOutput = isUnusableModelOutput(err);
    return {
      ok: false,
      status: isBadOutput ? 200 : 502,
      provider: config.provider,
      model,
      durationMs,
      validTriageJson: false,
      aiError: buildProbeError(config, null, "", err)
    };
  }
}

export async function probeOllamaServer(baseUrl, options = {}) {
  const rootUrl = normalizeOllamaRootUrl(baseUrl);
  const tagsUrl = `${rootUrl}/api/tags`;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : MODEL_LIST_TIMEOUT_MS;
  try {
    const res = await fetchBoundedText(tagsUrl, { method: "GET", headers: { Accept: "application/json" } }, { timeoutMs, fetch: options.fetch });
    if (!res.ok || res.truncated) return { reachable: false, baseUrl: rootUrl, models: [] };
    const data = JSON.parse(res.text);
    const models = Array.isArray(data?.models)
      ? data.models.map((m) => String(m?.name || m?.model || "").trim()).filter(Boolean)
      : [];
    return { reachable: true, baseUrl: rootUrl, models };
  } catch {
    return { reachable: false, baseUrl: rootUrl, models: [] };
  }
}

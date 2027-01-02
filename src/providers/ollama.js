import { DEFAULT_BASE_URLS } from "./models.js";
import { UNKNOWN_KEY_ORIGIN, isKeylessBaseUrl, openAIKeyOrigin } from "./hosts.js";
import { invokeOpenAI } from "./openai.js";

const SAFE_MODEL_NAME_RE = /^[A-Za-z0-9._:/-]+$/;
const SERVERLESS_RUNTIMES = new Set(["cloudflare", "vercel", "deno"]);

export function isServerlessRuntime(runtime) {
  return SERVERLESS_RUNTIMES.has(String(runtime || "").trim().toLowerCase());
}

export function normalizeOllamaRootUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return DEFAULT_BASE_URLS.ollama;
  return trimmed
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/v1$/i, "");
}

export function normalizeOllamaOpenAIBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return `${DEFAULT_BASE_URLS.ollama}/v1`;
  const clean = trimmed.replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(clean) || /\/v1$/i.test(clean)) return clean;
  return `${clean}/v1`;
}

export function resolveOllamaBaseUrl(env, baseUrl) {
  const explicit = String(baseUrl || "").trim();
  if (explicit) return explicit;
  const fromEnvUrl = String(env?.OLLAMA_BASE_URL || "").trim();
  if (fromEnvUrl) return fromEnvUrl;
  const fromEnvHost = String(env?.OLLAMA_HOST || "").trim();
  if (fromEnvHost) {
    if (/^https?:\/\//i.test(fromEnvHost)) return fromEnvHost.replace(/\/+$/, "");
    const withScheme = `http://${fromEnvHost}`;
    try {
      const parsed = new URL(withScheme);
      if (parsed.port || /:\d+(?:\/|$)/.test(fromEnvHost)) return withScheme.replace(/\/+$/, "");
      parsed.port = "11434";
      return parsed.toString().replace(/\/+$/, "");
    } catch {
      return withScheme;
    }
  }
  return DEFAULT_BASE_URLS.ollama;
}

export function ollamaKeyOrigin(env, baseUrl) {
  const resolved = resolveOllamaBaseUrl(env, baseUrl);
  try {
    const parsed = new URL(resolved);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : UNKNOWN_KEY_ORIGIN;
  } catch {
    return UNKNOWN_KEY_ORIGIN;
  }
}

export function ollamaCloudKeyOrigin(baseUrl) {
  const resolved = String(baseUrl || "").trim() || DEFAULT_BASE_URLS["ollama-cloud"];
  return openAIKeyOrigin({}, resolved);
}

export function formatOllamaPullCommand(model) {
  const clean = String(model || "").trim();
  if (!clean || !SAFE_MODEL_NAME_RE.test(clean)) return "";
  return `ollama pull ${clean}`;
}

export function getOllamaRuntimeGuidance(runtime, baseUrl = "") {
  const rt = String(runtime || "cloudflare").trim().toLowerCase();
  const serverless = isServerlessRuntime(rt);
  const presets = serverless
    ? []
    : [
      { label: "Local (Node)", baseUrl: "http://localhost:11434" },
      { label: "Docker Compose", baseUrl: "http://ollama:11434" }
    ];
  const suggestion = serverless
    ? "Serverless hosts cannot reach localhost or your LAN. Expose Ollama via a public HTTPS tunnel (such as Cloudflare Tunnel) with authentication, or select Ollama Cloud."
    : "Use http://localhost:11434 when running on Node, or http://ollama:11434 with the Docker Compose ollama profile.";
  const targetUrl = String(baseUrl || "").trim();
  const warning = serverless && targetUrl && isKeylessBaseUrl(targetUrl)
    ? {
      level: "warn",
      code: "serverless_private_url",
      message: "This address is localhost or a private network address, which cannot be reached from serverless hosts. Use a public HTTPS tunnel or choose Ollama Cloud."
    }
    : null;
  return { runtime: rt, serverless, suggestedBaseUrl: serverless ? "" : "http://localhost:11434", presets, suggestion, warning };
}

export async function invokeOllama(env, model, prompt, options = {}) {
  const rawBaseUrl = resolveOllamaBaseUrl(env, options.baseUrl);
  const origin = ollamaKeyOrigin(env, rawBaseUrl);
  if (origin === UNKNOWN_KEY_ORIGIN) {
    throw new Error("Ollama base URL must be a valid http:// or https:// address. Update it in Settings -> AI Configuration.");
  }
  const safeEnv = { ...env, OPENAI_API_KEY: "", OPENAI_BASE_URL: "" };
  const apiKey = options.apiKey || "";
  return invokeOpenAI(safeEnv, model, prompt, {
    ...options,
    apiKey,
    baseUrl: normalizeOllamaOpenAIBaseUrl(rawBaseUrl)
  });
}

export async function invokeOllamaCloud(env, model, prompt, options = {}) {
  const baseUrl = String(options.baseUrl || "").trim() || DEFAULT_BASE_URLS["ollama-cloud"];
  const ownsEnvKey = ollamaCloudKeyOrigin(baseUrl) === ollamaCloudKeyOrigin("");
  const apiKey = options.apiKey || (ownsEnvKey && env?.OLLAMA_API_KEY) || "";
  const safeEnv = { ...env, OPENAI_API_KEY: "", OPENAI_BASE_URL: "" };
  return invokeOpenAI(safeEnv, model, prompt, {
    ...options,
    apiKey,
    baseUrl: normalizeOllamaOpenAIBaseUrl(baseUrl)
  });
}

import { DEFAULT_BASE_URLS } from "./models.js";

export const UNKNOWN_KEY_ORIGIN = "unknown";

const KEYLESS_HOSTNAMES = [
  /^(localhost|ollama|\[::1\])$/,
  /^(127|10)\.\d+\.\d+\.\d+$/,
  /^192\.168\.\d+\.\d+$/,
  /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/,
  /^\[f[cd][0-9a-f]{2}:/
];

function parseHttpUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    return /^https?:$/.test(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

export function isKeylessBaseUrl(url) {
  const hostname = parseHttpUrl(url)?.hostname || "";
  return KEYLESS_HOSTNAMES.some((pattern) => pattern.test(hostname));
}

export function resolveOpenAIBaseUrl(env, baseUrl) {
  return String(baseUrl || "").trim() || String(env?.OPENAI_BASE_URL || "").trim() || DEFAULT_BASE_URLS.openai;
}

export function httpUrlOrigin(url) {
  return parseHttpUrl(url)?.origin || UNKNOWN_KEY_ORIGIN;
}

export function openAIKeyOrigin(env, baseUrl) {
  return httpUrlOrigin(resolveOpenAIBaseUrl(env, baseUrl));
}

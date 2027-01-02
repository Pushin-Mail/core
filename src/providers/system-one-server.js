import { buildProviderHttpError } from "./errors.js";
import { UNKNOWN_KEY_ORIGIN, httpUrlOrigin, isKeylessBaseUrl } from "./hosts.js";
import { buildSystemOneRequest, parseSystemOneResponse } from "./system-one.js";
import { resolveAiTimeoutMs, withAiTimeout } from "./utils.js";

export const DEFAULT_DECISION_TIMEOUT_MS = 30_000;

export function normalizeSystemOneEndpoint(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/\/v1\/systemone$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/systemone`;
  return `${trimmed}/v1/systemone`;
}

export async function invokeSystemOneServer(_env, model, prompt, options = {}) {
  const rawBaseUrl = String(options.baseUrl || "").trim();
  const origin = httpUrlOrigin(rawBaseUrl);
  if (origin === UNKNOWN_KEY_ORIGIN) {
    throw new Error("Decision server URL must be a valid http:// or https:// address. Update it in Skip the LLM for clear emails.");
  }
  const declaredOrigin = typeof options.apiKeyOrigin === "string" ? options.apiKeyOrigin.trim() : "";
  const keyMatchesOrigin = Boolean(declaredOrigin && declaredOrigin !== UNKNOWN_KEY_ORIGIN && declaredOrigin === origin);
  const apiKey = keyMatchesOrigin && typeof options.apiKey === "string" ? options.apiKey.trim() : "";

  if (!apiKey && !isKeylessBaseUrl(rawBaseUrl)) {
    throw new Error("Decision server API key is required for non-local hosts. Save a key for this host in Skip the LLM for clear emails.");
  }

  const endpoint = normalizeSystemOneEndpoint(rawBaseUrl);
  const request = buildSystemOneRequest(
    options.input !== undefined ? options.input : prompt,
    { model: model || "opendecider-nano", profile: options.profile }
  );
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const fetchFn = typeof options.fetch === "function" ? options.fetch : globalThis.fetch;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_DECISION_TIMEOUT_MS;

  return withAiTimeout(resolveAiTimeoutMs(timeoutMs, rawBaseUrl), async (signal) => {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
      signal
    });
    if (!res.ok) {
      throw buildProviderHttpError("System One server", res.status, await res.text(), apiKey ? [apiKey] : []);
    }
    const data = await res.json();
    if (signal.aborted) throw new Error("Request aborted");
    return parseSystemOneResponse(data, request, { threshold: options.clefThreshold ?? options.threshold });
  });
}

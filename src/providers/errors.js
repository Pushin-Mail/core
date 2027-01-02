import { getErrorMessage } from "../core/errors.js";

export const AI_FAILURE_TYPES = Object.freeze([
  "invalid_key",
  "no_credit",
  "rate_limited",
  "unknown_model",
  "unreachable",
  "timed_out",
  "invalid_output",
  "unknown"
]);

const FIX_MAP = {
  invalid_key: { fixField: "aiApiKey", fixLabel: "Update API key" },
  no_credit: { fixField: "aiProvider", fixLabel: "Check provider billing" },
  rate_limited: { fixField: "aiModels", fixLabel: "Add a fallback model" },
  unknown_model: { fixField: "aiModels", fixLabel: "Change model" },
  unreachable: { fixField: "aiBaseUrl", fixLabel: "Check base URL" },
  timed_out: { fixField: "aiModels", fixLabel: "Try a faster model" },
  invalid_output: { fixField: "aiModels", fixLabel: "Change model" },
  unknown: { fixField: "aiProvider", fixLabel: "Open AI settings" }
};

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactAiSecrets(raw, extraSecrets = []) {
  let text = String(raw || "");
  if (Array.isArray(extraSecrets)) {
    for (const secret of extraSecrets) {
      const value = typeof secret === "string" ? secret.trim() : "";
      if (value.length >= 4) {
        text = text.replace(new RegExp(escapeRegExp(value), "g"), "[redacted]");
      }
    }
  }
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/([?&](?:key|api_key|apiKey|access_token|token)=)[^&\s"'<>]+/gi, "$1[redacted]")
    .replace(/("(?:api_key|apiKey|x-api-key|authorization|access_token|accessToken|refresh_token|refreshToken|secret|token)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/\b(x-api-key|api[_-]?key|authorization|access_token|accessToken|refresh_token|refreshToken|secret|token)\s*([=:])\s*([^\s&,"'<>]+)/gi, "$1$2[redacted]")
    .replace(/\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bgsk_[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, "[redacted]");
}

function extractStatusCode(err, message) {
  if (err && typeof err === "object") {
    const direct = Number(err.statusCode ?? err.status);
    if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct;
  }
  const match = message.match(/\berror\s*\((\d{3})\)|\bHTTP\s+(\d{3})\b/i);
  if (match) {
    const parsed = Number(match[1] || match[2]);
    if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) return parsed;
  }
  return null;
}

export function isUnusableModelOutput(err) {
  if (err instanceof SyntaxError) return true;
  const msg = getErrorMessage(err);
  return /^(Empty response|Invalid JSON output|Unsupported response type|Output violated schema|Invalid account_type|Malformed System One|Model did not return valid triage JSON)/i.test(msg);
}

function detectFailureType(err, message, status, provider) {
  const name = err && typeof err === "object" && "name" in err ? String(err.name || "") : "";
  const lower = message.toLowerCase();
  const isCloudflare = provider === "cloudflare" || /\baierror\b/.test(lower);

  if (name === "TimeoutError" || name === "AbortError" || /timed out|timeout|aborted/i.test(message)) {
    return "timed_out";
  }

  if (isUnusableModelOutput(err) || /did not return valid.*json|invalid json|empty response|output violated schema/i.test(message)) {
    return "invalid_output";
  }

  if (
    status === 402
    || /insufficient[_\s]quota|credit balance is too low|no credit|out of credits|unified billing|payment required|insufficient funds|cannot afford|balance.*low/i.test(lower)
    || (status === 429 && provider !== "gemini" && /exceeded your current quota/i.test(lower) && !/resource_exhausted|quota exceeded for (?:quota )?metric/i.test(lower))
    || (status !== 429 && /\bbilling\b/i.test(lower))
  ) {
    return "no_credit";
  }

  if (
    status === 401
    || /api key is required|invalid[_\s]?api[_\s]?key|api_key_invalid|api key not valid|invalid x-api-key|authentication_error|authentication error|invalid authentication|incorrect api key|unauthorized|invalid token/i.test(lower)
    || (isCloudflare && /\b10000\b/.test(lower))
  ) {
    return "invalid_key";
  }

  if (
    status === 429
    || status === 529
    || /rate[_\s]?limit|too many requests|resource_exhausted|overloaded_error|capacity|requests per minute|tokens per minute|daily free allocation/i.test(lower)
    || (isCloudflare && /\b(3036|3040|4006)\b/.test(lower))
  ) {
    return "rate_limited";
  }

  if (
    status === 404
    || /model[_\s]?not[_\s]?found|no such model|unknown model|does not exist|not found.*model|model.*not found|decommissioned|not_found_error|try pulling it first/i.test(lower)
    || (isCloudflare && /\b(5007|7000)\b/.test(lower))
  ) {
    return "unknown_model";
  }

  if (
    status === 403
    || /permission_denied|forbidden|access denied/i.test(lower)
  ) {
    return "invalid_key";
  }

  if (
    /workers ai binding.*not configured/i.test(lower)
    || /fetch failed|network error|connection refused|econnrefused|enotfound|eai_again|econnreset|ehostunreach|enetunreach|socket hang up|dns|bad gateway|service unavailable|gateway timeout|unable to connect/i.test(lower)
    || err instanceof TypeError
    || status === 502
    || status === 503
    || status === 504
    || (status >= 521 && status <= 523)
    || status === 530
  ) {
    return "unreachable";
  }

  return "unknown";
}

function summarizeFailure(type, provider, model, status) {
  const target = provider ? `${provider}` : "the AI provider";
  const modelLabel = model ? ` "${model}"` : "";
  switch (type) {
    case "invalid_key":
      return `The API key for ${target} was rejected or is missing.`;
    case "no_credit":
      return `Your ${target} account is out of credit or billing is not active.`;
    case "rate_limited":
      return `${target} is rate limiting requests right now. Try again shortly or add a fallback model.`;
    case "unknown_model":
      return `Model${modelLabel} was not found on ${target}.`;
    case "unreachable":
      return `Could not reach ${target}. Check the address and make sure the service is running.`;
    case "timed_out":
      return `${target} took too long to respond and timed out.`;
    case "invalid_output":
      return `Model${modelLabel} did not return valid triage JSON.`;
    default:
      return status
        ? `${target} returned an error (HTTP ${status}).`
        : `${target} failed to process the request.`;
  }
}

export function buildProviderHttpError(providerLabel, status, rawText, secrets = []) {
  const safeDetail = extractSafeErrorDetail(rawText, status, secrets, 400);
  const err = new Error(`${providerLabel} error (${status}): ${safeDetail}`);
  return Object.assign(err, { statusCode: status });
}

export function extractSafeErrorDetail(rawText, status, secrets = [], maxLength = 260) {
  const text = String(rawText || "").trim();
  if (!text) return status ? `HTTP ${status}` : "";
  let candidate = "";
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error?.message ?? parsed?.message ?? (typeof parsed?.error === "string" ? parsed.error : "");
    const statusCodeText = typeof parsed?.error?.status === "string" ? parsed.error.status.trim() : "";
    if (typeof msg === "string" && msg.trim()) {
      candidate = statusCodeText && !msg.includes(statusCodeText) ? `${statusCodeText}: ${msg.trim()}` : msg.trim();
    } else if (statusCodeText) {
      candidate = statusCodeText;
    }
  } catch {
    if (!/<(!doctype|html|head|body|script)/i.test(text)) {
      candidate = text;
    }
  }
  if (!candidate) return status ? `HTTP ${status}` : "Request failed";
  return redactAiSecrets(candidate.replace(/\s+/g, " "), secrets).slice(0, maxLength);
}

export function classifyAiError(err, context = {}) {
  const provider = String(context.provider || (err && typeof err === "object" && "provider" in err ? err.provider : "") || "").trim();
  const providerLabel = String(context.providerLabel || provider || "the AI provider").trim();
  const model = String(context.model || "").trim();
  const secrets = Array.isArray(context.secrets) ? context.secrets : [];
  const rawMessage = getErrorMessage(err);
  const safeMessage = redactAiSecrets(rawMessage, secrets);
  const status = context.status ?? extractStatusCode(err, rawMessage);
  const type = detectFailureType(err, safeMessage, status, provider);
  const fix = type === "unreachable" && provider === "cloudflare"
    ? { fixField: "aiProvider", fixLabel: "Choose another provider" }
    : FIX_MAP[type];
  const retryable = type !== "invalid_output";
  const providerWide = type === "invalid_key"
    || type === "no_credit"
    || type === "rate_limited"
    || type === "unreachable"
    || type === "timed_out"
    || (type === "unknown" && !(status === 400 || status === 413 || status === 422));
  const detail = safeMessage.slice(0, 260);
  const summary = summarizeFailure(type, providerLabel, model, status);
  const hint = context.hint ? String(context.hint) : "";

  return {
    type,
    provider,
    model,
    status: status ?? null,
    retryable,
    providerWide,
    summary,
    fixField: fix.fixField,
    fixLabel: fix.fixLabel,
    detail,
    ...(hint ? { hint } : {})
  };
}

export function formatAiFailureText(classified) {
  if (!classified || typeof classified !== "object") return "AI triage failed.";
  const parts = [classified.summary || "AI triage failed."];
  if (classified.hint) parts.push(classified.hint);
  return parts.join(" ");
}

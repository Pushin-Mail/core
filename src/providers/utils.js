import { isKeylessBaseUrl } from "./hosts.js";

export const DEFAULT_AI_TIMEOUT_MS = 60_000;
export const LOCAL_AI_TIMEOUT_MS = 300_000;

export function resolveAiTimeoutMs(timeoutMs, baseUrl = "") {
  const parsed = Number(timeoutMs);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : isKeylessBaseUrl(baseUrl) ? LOCAL_AI_TIMEOUT_MS : DEFAULT_AI_TIMEOUT_MS;
}

function createAiTimeoutError(timeoutMs) {
  const err = new Error(`Model timed out after ${timeoutMs}ms`);
  err.name = "TimeoutError";
  return err;
}

export async function withAiTimeout(timeoutMs, operation) {
  const limitMs = resolveAiTimeoutMs(timeoutMs);
  const controller = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = createAiTimeoutError(limitMs);
      controller.abort(err);
      reject(err);
    }, limitMs);
  });
  try {
    const run = Promise.resolve(operation(controller.signal));
    run.catch(() => void 0);
    return await Promise.race([run, timeoutPromise]);
  } catch (err) {
    if (controller.signal.aborted) {
      throw createAiTimeoutError(limitMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function parseModelJson(raw) {
  if (raw === null || raw === undefined) {
    throw new Error("Empty response");
  }
  if (typeof raw === "object") {
    return raw;
  }
  if (typeof raw !== "string") {
    throw new Error("Unsupported response type");
  }
  const cleaned = raw
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();
  if (!cleaned) {
    throw new Error("Empty response");
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error(`Invalid JSON output: ${cleaned.slice(0, 120)}`);
  }
}

export function isValidTriagePayload(obj, options = {}) {
  const requireSummary = options.requireSummary !== false;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  if (typeof obj.is_urgent !== "boolean" || typeof obj.account_type !== "string" || typeof obj.reason !== "string") {
    return false;
  }
  if (options.validAccountTypes && !options.validAccountTypes.has(obj.account_type)) {
    return false;
  }
  if (requireSummary) return typeof obj.summary === "string";
  return obj.summary === undefined || obj.summary === null || typeof obj.summary === "string";
}

export function extractTriagePayload(rawResult, options = {}) {
  if (isValidTriagePayload(rawResult, options)) return rawResult;
  const candidate = rawResult?.response ?? rawResult?.choices?.[0]?.message?.content;
  if (!candidate) return null;
  let parsed;
  if (typeof candidate === "string") {
    if (options.catchJsonError) {
      try {
        parsed = JSON.parse(candidate);
      } catch {
        return null;
      }
    } else {
      parsed = JSON.parse(candidate);
    }
  } else {
    parsed = candidate;
  }
  return isValidTriagePayload(parsed, options) ? parsed : null;
}

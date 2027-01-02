import { DEFAULT_BASE_URLS, RETIRED_MODEL_ENTRIES } from "./models.js";
import { UNKNOWN_KEY_ORIGIN, openAIKeyOrigin, resolveOpenAIBaseUrl } from "./hosts.js";
import { ollamaCloudKeyOrigin, ollamaKeyOrigin, resolveOllamaBaseUrl } from "./ollama.js";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseHttpUrl(url) {
  try {
    const parsed = new URL(String(url || "").trim());
    return /^https?:$/.test(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeModelKey(provider, model) {
  const clean = String(model || "").trim();
  if (String(provider || "").trim().toLowerCase() === "gemini") {
    return clean.replace(/^models\//, "");
  }
  return clean;
}

export function resolveEffectiveBaseUrl(provider, settings, env) {
  const id = String(provider || "cloudflare").trim().toLowerCase();
  const keyOwner = String(settings?.aiApiKeyProvider || "").trim().toLowerCase();
  const ownedBaseUrl = !keyOwner || keyOwner === id ? String(settings?.aiBaseUrl || "").trim() : "";
  if (id === "openai") return resolveOpenAIBaseUrl(env, ownedBaseUrl);
  if (id === "ollama") return resolveOllamaBaseUrl(env, ownedBaseUrl);
  if (ownedBaseUrl) return ownedBaseUrl;
  return Object.prototype.hasOwnProperty.call(DEFAULT_BASE_URLS, id) ? DEFAULT_BASE_URLS[id] : "";
}

export function resolveProviderOrigin(provider, baseUrl, env) {
  const id = String(provider || "cloudflare").trim().toLowerCase();
  if (id === "cloudflare") return "cloudflare";
  if (id === "openai") return openAIKeyOrigin(env, baseUrl);
  if (id === "ollama") return ollamaKeyOrigin(env, baseUrl);
  if (id === "ollama-cloud") return ollamaCloudKeyOrigin(baseUrl);
  const parsed = parseHttpUrl(baseUrl || (Object.prototype.hasOwnProperty.call(DEFAULT_BASE_URLS, id) ? DEFAULT_BASE_URLS[id] : ""));
  return parsed?.origin || UNKNOWN_KEY_ORIGIN;
}

export function isPastShutdownDate(entry, nowDate = new Date()) {
  const raw = typeof entry?.shutdownDate === "string" ? entry.shutdownDate.trim() : "";
  if (!ISO_DATE_RE.test(raw)) return false;
  const dt = nowDate instanceof Date ? nowDate : new Date(nowDate);
  if (Number.isNaN(dt.getTime())) return false;
  const todayUtc = dt.toISOString().slice(0, 10);
  return todayUtc >= raw;
}

function hostMatchesEntry(entry, provider, baseUrl, env) {
  if (!Array.isArray(entry?.hosts) || entry.hosts.length === 0) return true;
  const effectiveUrl = baseUrl || resolveEffectiveBaseUrl(provider, {}, env);
  const hostname = parseHttpUrl(effectiveUrl)?.hostname?.toLowerCase() || "";
  if (!hostname) return false;
  return entry.hosts.some((allowed) => String(allowed || "").trim().toLowerCase() === hostname);
}

export function getRetiredModelEntry(provider, model, baseUrl = "", env = {}) {
  const id = String(provider || "").trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(RETIRED_MODEL_ENTRIES, id)) return null;
  const table = RETIRED_MODEL_ENTRIES[id];
  const key = normalizeModelKey(id, model);
  if (!Object.prototype.hasOwnProperty.call(table, key)) return null;
  const entry = table[key];
  if (!hostMatchesEntry(entry, id, baseUrl, env)) return null;
  return { ...entry, model: key };
}

function resolveNonRetiredReplacement(provider, startModel, baseUrl, env, nowDate) {
  const visited = new Set([normalizeModelKey(provider, startModel)]);
  let current = startModel;
  for (let depth = 0; depth < 8; depth++) {
    const entry = getRetiredModelEntry(provider, current, baseUrl, env);
    if (!entry) return current;
    if (!isPastShutdownDate(entry, nowDate)) return current;
    const next = typeof entry.replacement === "string" ? entry.replacement.trim() : "";
    const nextKey = normalizeModelKey(provider, next);
    if (!next || visited.has(nextKey)) return null;
    visited.add(nextKey);
    current = next;
  }
  return null;
}

export function resolveActiveModels(provider, configuredModels, options = {}) {
  const id = String(provider || "").trim().toLowerCase();
  const list = Array.isArray(configuredModels)
    ? configuredModels.map((m) => String(m || "").trim()).filter(Boolean)
    : [];
  const baseUrl = String(options.baseUrl || "");
  const env = options.env || {};
  const nowDate = options.now instanceof Date ? options.now : new Date();

  const active = [];
  const skippedRetired = [];
  const upcomingRetirements = [];

  for (const model of list) {
    const entry = getRetiredModelEntry(id, model, baseUrl, env);
    if (entry && isPastShutdownDate(entry, nowDate)) {
      skippedRetired.push({
        model,
        shutdownDate: entry.shutdownDate,
        replacement: entry.replacement || null,
        source: entry.source || ""
      });
      continue;
    }
    if (entry) {
      upcomingRetirements.push({
        model,
        shutdownDate: entry.shutdownDate,
        replacement: entry.replacement || null,
        source: entry.source || ""
      });
    }
    active.push(model);
  }

  const activeKeys = new Set(active.map((m) => normalizeModelKey(id, m)));
  const replacements = [];
  const seen = new Set();
  for (const skipped of skippedRetired) {
    const candidate = resolveNonRetiredReplacement(id, skipped.model, baseUrl, env, nowDate);
    if (!candidate) continue;
    const key = normalizeModelKey(id, candidate);
    if (seen.has(key) || activeKeys.has(key)) continue;
    seen.add(key);
    replacements.push(candidate);
  }

  if (active.length > 0 || list.length === 0) {
    return {
      models: active,
      swapped: false,
      allRetired: false,
      skippedRetired,
      skippedReplacements: replacements,
      upcomingRetirements
    };
  }

  return {
    models: replacements,
    swapped: replacements.length > 0,
    allRetired: true,
    skippedRetired,
    skippedReplacements: replacements,
    upcomingRetirements
  };
}

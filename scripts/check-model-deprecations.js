import { pathToFileURL } from "node:url";
import { DEFAULT_PROVIDER_MODELS, OPENAI_HOST_PRESETS } from "../src/providers/models.js";
import {
  parseAnthropicDeprecations,
  parseCloudflareChangelog,
  parseGeminiDeprecations,
  parseGroqDeprecations,
  parseOpenAIDeprecations,
  parseOpenRouterModels,
  validateDateIso,
  validateModelId
} from "./deprecation-parsers.js";

const FETCH_TIMEOUT_MS = 20_000;
const MAX_GITHUB_PAGES = 50;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const GITHUB_API_BASE = "https://api.github.com";

export const SOURCES = Object.freeze({
  openai: {
    fetchUrl: "https://developers.openai.com/api/docs/deprecations.md",
    issueUrl: "https://developers.openai.com/api/docs/deprecations",
    parse: parseOpenAIDeprecations
  },
  anthropic: {
    fetchUrl: "https://platform.claude.com/docs/en/about-claude/model-deprecations.md",
    issueUrl: "https://platform.claude.com/docs/en/about-claude/model-deprecations",
    parse: parseAnthropicDeprecations
  },
  gemini: {
    fetchUrl: "https://ai.google.dev/gemini-api/docs/deprecations.md.txt",
    issueUrl: "https://ai.google.dev/gemini-api/docs/deprecations",
    parse: parseGeminiDeprecations
  },
  groq: {
    fetchUrl: "https://console.groq.com/docs/deprecations.md",
    issueUrl: "https://console.groq.com/docs/deprecations",
    parse: parseGroqDeprecations
  },
  cloudflare: {
    fetchUrl: "https://developers.cloudflare.com/workers-ai/changelog/index.md",
    issueUrl: "https://developers.cloudflare.com/workers-ai/changelog/",
    parse: parseCloudflareChangelog
  },
  openrouter: {
    fetchUrl: "https://openrouter.ai/api/v1/models",
    issueUrl: "https://openrouter.ai/api/v1/models",
    parse: parseOpenRouterModels
  }
});

function trackedModelsBySource() {
  const groqPreset = OPENAI_HOST_PRESETS.find((p) => p.label === "Groq")?.model;
  const openRouterPreset = OPENAI_HOST_PRESETS.find((p) => p.label === "OpenRouter")?.model;
  const openaiPreset = OPENAI_HOST_PRESETS.find((p) => p.label === "OpenAI")?.model;
  const dedupe = (list) => Array.from(new Set(list.filter(Boolean)));
  return {
    openai: dedupe([...DEFAULT_PROVIDER_MODELS.openai, openaiPreset]),
    anthropic: dedupe([...DEFAULT_PROVIDER_MODELS.anthropic]),
    gemini: dedupe([...DEFAULT_PROVIDER_MODELS.gemini]),
    groq: dedupe([groqPreset]),
    cloudflare: dedupe([...DEFAULT_PROVIDER_MODELS.cloudflare]),
    openrouter: dedupe([openRouterPreset])
  };
}

export function findAffectedModels(parsedBySource) {
  const tracked = trackedModelsBySource();
  const affected = [];
  for (const [provider, models] of Object.entries(tracked)) {
    const sourceData = parsedBySource[provider];
    if (!sourceData) continue;
    if (provider === "openrouter") {
      const list = Array.isArray(sourceData.entries) ? sourceData.entries : [];
      const present = sourceData.presentIds instanceof Set ? sourceData.presentIds : null;
      for (const model of models) {
        const hit = list.find((e) => e.model === model);
        if (hit) {
          affected.push({ provider, model, shutdownDate: hit.shutdownDate, replacement: hit.replacement || null, status: "expiring" });
        } else if (present && !present.has(model)) {
          affected.push({ provider, model, shutdownDate: null, replacement: null, status: "missing_from_catalog" });
        }
      }
      continue;
    }
    const list = Array.isArray(sourceData) ? sourceData : [];
    for (const model of models) {
      const hit = list.find((e) => e.model === model);
      if (hit) {
        affected.push({ provider, model, shutdownDate: hit.shutdownDate || null, replacement: hit.replacement || null, status: "deprecated" });
      }
    }
  }
  return affected;
}

function trackingKey(provider, model) {
  return `${provider}:${model}`;
}

export function buildIssuePayload(item) {
  const provider = Object.prototype.hasOwnProperty.call(SOURCES, item?.provider) ? item.provider : "openai";
  const model = validateModelId(item?.model);
  if (!model) throw new Error(`Invalid model ID rejected: ${String(item?.model || "")}`);
  const shutdownDate = item?.shutdownDate ? validateDateIso(item.shutdownDate) : null;
  const replacement = item?.replacement ? validateModelId(item.replacement) : null;
  const sourceUrl = SOURCES[provider].issueUrl;
  const key = trackingKey(provider, model);
  const lines = [
    `The weekly model deprecation check flagged a default or host-preset model on **${provider}**.`,
    "",
    `- **Model:** \`${model}\``,
    `- **Shutdown date:** ${shutdownDate || "Not published"}`,
    `- **Suggested replacement:** ${replacement ? `\`${replacement}\`` : "None listed"}`,
    `- **Official source:** ${sourceUrl}`,
    "",
    `Tracked key: \`${key}\``
  ];
  return {
    title: `Retiring model: ${model} (${provider})`,
    body: lines.join("\n"),
    key
  };
}

async function readResponseTextBounded(res) {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) continue;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => void 0);
          throw new Error(`Response exceeded ${MAX_RESPONSE_BYTES} byte limit.`);
        }
        chunks.push(value);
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
    return new TextDecoder().decode(merged);
  }
  const text = await res.text();
  if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
    throw new Error(`Response exceeded ${MAX_RESPONSE_BYTES} byte limit.`);
  }
  return text;
}

async function fetchWithTimeout(url, init, fetchImpl) {
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await readResponseTextBounded(res);
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSourceText(url, fetchImpl) {
  const res = await fetchWithTimeout(url, {
    method: "GET",
    headers: { "User-Agent": "pushin-mail-deprecation-check/1.0" }
  }, fetchImpl);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text;
}

async function fetchOpenIssueBodies(repo, token, fetchImpl) {
  const openIssues = [];
  for (let page = 1; page <= MAX_GITHUB_PAGES; page++) {
    const url = `${GITHUB_API_BASE}/repos/${repo}/issues?state=open&per_page=100&page=${page}`;
    const res = await fetchWithTimeout(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "pushin-mail-deprecation-check/1.0"
      }
    }, fetchImpl);
    if (!res.ok) throw new Error(`Failed to list open GitHub issues: HTTP ${res.status}`);
    const items = JSON.parse(res.text);
    if (!Array.isArray(items)) {
      throw new Error("Failed to list open GitHub issues: expected JSON array.");
    }
    for (const item of items) {
      if (item && typeof item === "object" && !item.pull_request) openIssues.push(item);
    }
    if (items.length < 100) return openIssues;
  }
  throw new Error(`Exceeded ${MAX_GITHUB_PAGES} pages while listing open GitHub issues.`);
}

async function createGitHubIssue(repo, token, payload, fetchImpl) {
  const url = `${GITHUB_API_BASE}/repos/${repo}/issues`;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "pushin-mail-deprecation-check/1.0"
    },
    body: JSON.stringify({ title: payload.title, body: payload.body })
  }, fetchImpl);
  if (!res.ok) throw new Error(`Failed to create GitHub issue for ${payload.key}: HTTP ${res.status}`);
  return JSON.parse(res.text);
}

export async function runDeprecationCheck(options = {}) {
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : globalThis.fetch;
  const dryRun = options.dryRun !== false;
  const parsedBySource = {};
  const counts = {};
  const errors = [];

  for (const [provider, source] of Object.entries(SOURCES)) {
    let text;
    try {
      text = await fetchSourceText(source.fetchUrl, fetchImpl);
    } catch (err) {
      errors.push(`Failed to fetch ${provider} deprecation page: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    try {
      const parsed = source.parse(text);
      parsedBySource[provider] = parsed;
      counts[provider] = Array.isArray(parsed) ? parsed.length : (parsed.presentIds?.size || 0);
    } catch (err) {
      errors.push(`Failed to parse ${provider} deprecation page: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const affected = findAffectedModels(parsedBySource);
  const created = [];
  const skippedExisting = [];

  if (!dryRun && affected.length > 0) {
    const repo = String(options.repo || "").trim();
    const token = String(options.token || "").trim();
    if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      throw new Error("A valid owner/repo GITHUB_REPOSITORY is required when not running --dry-run.");
    }
    if (!token) {
      throw new Error("GITHUB_TOKEN is required when not running --dry-run.");
    }
    const openIssues = await fetchOpenIssueBodies(repo, token, fetchImpl);
    for (const item of affected) {
      const payload = buildIssuePayload(item);
      const marker = `Tracked key: \`${payload.key}\``;
      const exists = openIssues.some((issue) => (
        issue.title === payload.title
        || (typeof issue.body === "string" && issue.body.includes(marker))
      ));
      if (exists) {
        skippedExisting.push(payload.key);
        continue;
      }
      const res = await createGitHubIssue(repo, token, payload, fetchImpl);
      created.push({ key: payload.key, number: res?.number ?? null });
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join(" | "));
  }

  return { dryRun, counts, affected, created, skippedExisting };
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const result = await runDeprecationCheck({
    dryRun,
    repo: process.env.GITHUB_REPOSITORY || "",
    token: process.env.GITHUB_TOKEN || ""
  });
  console.log(JSON.stringify(result, null, 2));
}

const entryArg = process.argv[1];
const isEntrypoint = Boolean(entryArg) && pathToFileURL(entryArg || "").href === import.meta.url;
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}

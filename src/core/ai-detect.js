import { normalizeProviderSetting } from "../providers/models.js";
import { resolveOllamaBaseUrl } from "../providers/ollama.js";
import { getProviderLabel, probeOllamaServer } from "../providers/probe.js";
import { detectRuntime } from "./update-adapters.js";

export const LOCAL_OLLAMA_PROBE_TIMEOUT_MS = 1_500;

const hasEnvValue = (value) => typeof value === "string" && value.trim().length > 0;

export function detectEnvAiKeys(env) {
  return {
    aiProvider: hasEnvValue(env?.AI_PROVIDER),
    cloudflareAi: Boolean(env?.AI && typeof env.AI.run === "function"),
    openai: hasEnvValue(env?.OPENAI_API_KEY),
    anthropic: hasEnvValue(env?.ANTHROPIC_API_KEY),
    gemini: hasEnvValue(env?.GEMINI_API_KEY),
    ollamaCloud: hasEnvValue(env?.OLLAMA_API_KEY)
  };
}

const ENV_KEY_ORDER = [
  { flag: "openai", provider: "openai", envVar: "OPENAI_API_KEY" },
  { flag: "anthropic", provider: "anthropic", envVar: "ANTHROPIC_API_KEY" },
  { flag: "gemini", provider: "gemini", envVar: "GEMINI_API_KEY" },
  { flag: "ollamaCloud", provider: "ollama-cloud", envVar: "OLLAMA_API_KEY" }
];

export async function detectInitialAiProvider(env, options = {}) {
  const keys = detectEnvAiKeys(env);
  if (keys.aiProvider) {
    const provider = normalizeProviderSetting(env?.AI_PROVIDER);
    return {
      configured: true,
      provider,
      source: "env_provider",
      envVar: "AI_PROVIDER",
      label: `Using ${getProviderLabel(provider)}, set by AI_PROVIDER`
    };
  }
  if (keys.cloudflareAi) {
    return {
      configured: true,
      provider: "cloudflare",
      source: "workers_ai",
      label: "Using Cloudflare Workers AI binding"
    };
  }
  for (const entry of ENV_KEY_ORDER) {
    if (keys[entry.flag]) {
      return {
        configured: true,
        provider: entry.provider,
        source: "env_key",
        envVar: entry.envVar,
        label: `Using ${getProviderLabel(entry.provider)}, key found in environment (${entry.envVar})`
      };
    }
  }
  const runtime = detectRuntime(env);
  if (options.probeLocal === true && runtime === "node") {
    const baseUrl = resolveOllamaBaseUrl(env, "");
    const probe = await probeOllamaServer(baseUrl, {
      timeoutMs: options.timeoutMs || LOCAL_OLLAMA_PROBE_TIMEOUT_MS,
      fetch: options.fetch
    });
    if (probe.reachable) {
      return {
        configured: false,
        provider: "ollama",
        source: "local_ollama",
        baseUrl: probe.baseUrl,
        models: probe.models,
        label: `Ollama found at ${probe.baseUrl}. Select and save to use it.`
      };
    }
  }
  return {
    configured: false,
    provider: null,
    source: "none",
    label: "No AI provider detected yet. Choose one in AI Configuration."
  };
}

export function detectDefaultProviderSync(env) {
  const keys = detectEnvAiKeys(env);
  if (keys.aiProvider) return normalizeProviderSetting(env?.AI_PROVIDER);
  if (keys.cloudflareAi) return "cloudflare";
  for (const entry of ENV_KEY_ORDER) {
    if (keys[entry.flag]) return entry.provider;
  }
  return normalizeProviderSetting(env?.AI_PROVIDER);
}

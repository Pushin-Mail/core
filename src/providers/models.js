export const DEFAULT_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  ollama: "http://localhost:11434",
  "ollama-cloud": "https://ollama.com/v1"
};

export const OPENAI_HOST_PRESETS = [
  { label: "OpenAI", baseUrl: DEFAULT_BASE_URLS.openai, model: "gpt-6-luna" },
  { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-6-luna" },
  { label: "Groq", baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b" },
  { label: "Ollama (Local)", baseUrl: "http://localhost:11434/v1", model: "llama3.2" }
];

export const DEFAULT_LLM_PROVIDER = "cloudflare";

export const DEFAULT_PROVIDER_MODELS = {
  cloudflare: [
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/google/gemma-4-26b-a4b-it",
    "cloudflare/auto"
  ],
  openai: ["gpt-6-luna"],
  anthropic: ["claude-haiku-5-5"],
  gemini: ["gemini-3.5-flash-lite"],
  ollama: ["llama3.2"],
  "ollama-cloud": ["llama3.2"],
  "local-decision": ["heuristic-v1"],
  "system-one": ["opendecider-nano"]
};

export const RETIRED_MODEL_ENTRIES = {
  cloudflare: {
    "@cf/meta/llama-3.1-8b-instruct": {
      replacement: "@cf/google/gemma-4-26b-a4b-it",
      shutdownDate: "2026-05-30",
      source: "https://developers.cloudflare.com/workers-ai/changelog/"
    }
  },
  openai: {
    "gpt-4o-mini": {
      replacement: "gpt-6-luna",
      shutdownDate: "2027-01-14",
      source: "https://developers.openai.com/api/docs/deprecations",
      hosts: ["api.openai.com"]
    },
    "openai/gpt-4o-mini": {
      replacement: "openai/gpt-6-luna",
      shutdownDate: null,
      source: "https://openrouter.ai/api/v1/models",
      hosts: ["openrouter.ai"]
    },
    "llama-3.3-70b-versatile": {
      replacement: "openai/gpt-oss-120b",
      shutdownDate: "2026-08-16",
      source: "https://console.groq.com/docs/deprecations",
      hosts: ["api.groq.com"]
    }
  },
  anthropic: {
    "claude-3-5-haiku-latest": {
      replacement: "claude-haiku-5-5",
      shutdownDate: "2026-02-19",
      source: "https://platform.claude.com/docs/en/about-claude/model-deprecations",
      hosts: ["api.anthropic.com"]
    },
    "claude-3-5-haiku-20241022": {
      replacement: "claude-haiku-5-5",
      shutdownDate: "2026-02-19",
      source: "https://platform.claude.com/docs/en/about-claude/model-deprecations",
      hosts: ["api.anthropic.com"]
    }
  },
  gemini: {
    "gemini-2.5-flash": {
      replacement: "gemini-3.5-flash-lite",
      shutdownDate: "2026-12-01",
      source: "https://ai.google.dev/gemini-api/docs/deprecations",
      hosts: ["generativelanguage.googleapis.com"]
    }
  }
};

export const RETIRED_MODELS = Object.fromEntries(
  Object.entries(RETIRED_MODEL_ENTRIES).map(([provider, entries]) => [
    provider,
    Object.fromEntries(Object.entries(entries).map(([model, meta]) => [model, meta.replacement]))
  ])
);

export function getDefaultModels(provider = DEFAULT_LLM_PROVIDER) {
  const key = String(provider || DEFAULT_LLM_PROVIDER).trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_PROVIDER_MODELS, key)) {
    throw new Error(`Unknown AI provider: ${provider}`);
  }
  return [...DEFAULT_PROVIDER_MODELS[key]];
}

export function normalizeProviderSetting(value) {
  if (value === undefined || value === null) return DEFAULT_LLM_PROVIDER;
  const raw = String(value).trim();
  if (!raw) return DEFAULT_LLM_PROVIDER;
  const key = raw.toLowerCase();
  return Object.prototype.hasOwnProperty.call(DEFAULT_PROVIDER_MODELS, key) ? key : raw;
}

const comparableUrl = (url) => String(url || "").trim().toLowerCase().replace(/\/+$/, "").replace(/\/(chat\/completions|messages)$/, "");

const HOSTED_PRESET_URLS = OPENAI_HOST_PRESETS.map((p) => p.baseUrl).filter((url) => !url.includes("localhost"));

const FOREIGN_BASE_URLS = {
  openai: [DEFAULT_BASE_URLS.gemini],
  ollama: [DEFAULT_BASE_URLS.gemini, DEFAULT_BASE_URLS.anthropic],
  "ollama-cloud": [DEFAULT_BASE_URLS.gemini, DEFAULT_BASE_URLS.anthropic],
  anthropic: [...HOSTED_PRESET_URLS, DEFAULT_BASE_URLS.gemini],
  gemini: [...HOSTED_PRESET_URLS, DEFAULT_BASE_URLS.anthropic]
};

export function isForeignDefaultBaseUrl(provider, url) {
  const foreign = Object.prototype.hasOwnProperty.call(FOREIGN_BASE_URLS, provider) ? FOREIGN_BASE_URLS[provider] : [];
  return foreign.some((other) => comparableUrl(other) === comparableUrl(url));
}

export function isOtherProviderBaseUrl(provider, url) {
  const ownedBy = (id) => [DEFAULT_BASE_URLS[id], ...(id === "openai" ? OPENAI_HOST_PRESETS.map((p) => p.baseUrl) : [])]
    .filter(Boolean)
    .map(comparableUrl);
  const target = comparableUrl(url);
  return !ownedBy(provider).includes(target) && Object.keys(DEFAULT_BASE_URLS).some((id) => ownedBy(id).includes(target));
}

const bareModelName = (model) => String(model || "").toLowerCase().split("/").pop() || "";

export function isLegacyClaudeModel(model) {
  return /claude-(3|(opus|sonnet|haiku)-4(?!-?\d)|(opus|sonnet|haiku)-4-[0-6](?![\d])|(opus|sonnet)-4-\d{8})/.test(String(model || "").toLowerCase());
}

export function isOpenAIReasoningModel(model) {
  return /^(gpt-[5-9]|o\d)/.test(bareModelName(model));
}

export function isSamplingFreeGeminiModel(model) {
  return /^gemini-([3-9]|\d{2,})/.test(bareModelName(model));
}

import { parseModelJson, resolveAiTimeoutMs, withAiTimeout } from "./utils.js";
import { isLegacyClaudeModel } from "./models.js";
import { buildProviderHttpError } from "./errors.js";
import { resolveEnvApiKey } from "./connection.js";

export async function invokeAnthropic(env, model, prompt, options = {}) {
  const apiKey = options.apiKey || resolveEnvApiKey("anthropic", env, options.baseUrl);
  if (!apiKey) {
    throw new Error("Anthropic API key is required");
  }

  const baseUrl = (options.baseUrl || "https://api.anthropic.com/v1").replace(/\/$/, "");
  const endpoint = `${baseUrl}/messages`;
  const fetchFn = typeof options.fetch === "function" ? options.fetch : globalThis.fetch;
  const tuning = isLegacyClaudeModel(model)
    ? {
      max_tokens: Number(options.maxTokens) || 512,
      temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.1
    }
    : { max_tokens: Number(options.maxTokens) || 4096, output_config: { effort: "low" } };
  return withAiTimeout(resolveAiTimeoutMs(options.timeoutMs, baseUrl), async (signal) => {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model,
        ...tuning,
        messages: [{ role: "user", content: prompt }]
      }),
      signal
    });

    if (!res.ok) {
      throw buildProviderHttpError("Anthropic", res.status, await res.text(), [apiKey]);
    }

    const data = await res.json();
    const textBlock = data?.content?.find((b) => b.type === "text")?.text;
    if (!textBlock) {
      throw new Error("Empty response from Anthropic provider");
    }
    return parseModelJson(textBlock);
  });
}

import { parseModelJson, resolveAiTimeoutMs, withAiTimeout } from "./utils.js";
import { isSamplingFreeGeminiModel } from "./models.js";
import { buildProviderHttpError } from "./errors.js";
import { resolveEnvApiKey } from "./connection.js";

export async function invokeGemini(env, model, prompt, options = {}) {
  const apiKey = options.apiKey || resolveEnvApiKey("gemini", env, options.baseUrl);
  if (!apiKey) {
    throw new Error("Gemini API key is required");
  }

  const baseUrl = (options.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
  const cleanModel = model.replace(/^models\//, "");
  const endpoint = `${baseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const fetchFn = typeof options.fetch === "function" ? options.fetch : globalThis.fetch;

  return withAiTimeout(resolveAiTimeoutMs(options.timeoutMs, baseUrl), async (signal) => {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          ...(isSamplingFreeGeminiModel(model) ? {} : { temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.1 }),
          responseMimeType: "application/json"
        }
      }),
      signal
    });

    if (!res.ok) {
      throw buildProviderHttpError("Gemini", res.status, await res.text(), [apiKey]);
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      throw new Error("Empty response from Gemini provider");
    }
    return parseModelJson(text);
  });
}

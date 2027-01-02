import { parseModelJson, resolveAiTimeoutMs, withAiTimeout } from "./utils.js";
import { isOpenAIReasoningModel } from "./models.js";
import { UNKNOWN_KEY_ORIGIN, isKeylessBaseUrl, openAIKeyOrigin, resolveOpenAIBaseUrl } from "./hosts.js";
import { buildProviderHttpError } from "./errors.js";

export async function invokeOpenAI(env, model, prompt, options = {}) {
  const baseUrl = resolveOpenAIBaseUrl(env, options.baseUrl).replace(/\/$/, "");
  const origin = openAIKeyOrigin(env, baseUrl);
  if (origin === UNKNOWN_KEY_ORIGIN) {
    throw new Error("OpenAI-compatible base URL must be a valid http:// or https:// address. Update it in Settings -> AI Configuration.");
  }
  const ownsEnvKey = origin === openAIKeyOrigin(env, "");
  const apiKey = options.apiKey || (ownsEnvKey && env?.OPENAI_API_KEY) || "";

  if (!apiKey && !isKeylessBaseUrl(baseUrl)) {
    const hint = env?.OPENAI_API_KEY && !ownsEnvKey
      ? " OPENAI_API_KEY is only sent to the OPENAI_BASE_URL host (api.openai.com when unset); set OPENAI_BASE_URL to this host or save a key for it in Settings."
      : " Save a key for this host in Settings -> AI Configuration.";
    throw new Error(`OpenAI-compatible API key is required.${hint}`);
  }

  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {})
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const reasoning = isOpenAIReasoningModel(model);
  const baseBody = {
    model,
    messages: [{ role: "user", content: prompt }],
    ...(reasoning ? {} : { temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.1 })
  };
  if (options.maxTokens) {
    baseBody[reasoning ? "max_completion_tokens" : "max_tokens"] = Number(options.maxTokens);
  }

  const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  const fetchFn = typeof options.fetch === "function" ? options.fetch : globalThis.fetch;
  return withAiTimeout(resolveAiTimeoutMs(options.timeoutMs, baseUrl), async (signal) => {
    let res = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...baseBody, response_format: { type: "json_object" } }),
      signal
    });

    if (!res.ok && res.status === 400) {
      const errText = await res.text();
      if (signal.aborted) throw new Error("Request aborted");
      if (errText.includes("response_format")) {
        res = await fetchFn(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(baseBody),
          signal
        });
      } else {
        throw buildProviderHttpError("OpenAI-compatible", res.status, errText, [apiKey]);
      }
    }

    if (!res.ok) {
      throw buildProviderHttpError("OpenAI-compatible", res.status, await res.text(), [apiKey]);
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("Empty response from OpenAI-compatible provider");
    }
    return parseModelJson(content);
  });
}

import { parseModelJson, withAiTimeout } from "./utils.js";
import { isOpenAIReasoningModel } from "./models.js";

export async function invokeOpenAI(env, model, prompt, options = {}) {
  const baseUrl = (options.baseUrl || env?.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const apiKey = options.apiKey || env?.OPENAI_API_KEY || "";
  const isLocal = baseUrl.includes("localhost") || baseUrl.includes("127.0.0.1") || baseUrl.includes("ollama");

  if (!apiKey && !isLocal) {
    throw new Error("OpenAI-compatible API key is required");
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
  return withAiTimeout(options.timeoutMs, async (signal) => {
    let res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...baseBody, response_format: { type: "json_object" } }),
      signal
    });

    if (!res.ok && res.status === 400) {
      const errText = await res.text();
      if (signal.aborted) throw new Error("Request aborted");
      if (errText.includes("response_format")) {
        res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(baseBody),
          signal
        });
      } else {
        throw new Error(`OpenAI-compatible error (${res.status}): ${errText}`);
      }
    }

    if (!res.ok) {
      throw new Error(`OpenAI-compatible error (${res.status}): ${await res.text()}`);
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("Empty response from OpenAI-compatible provider");
    }
    return parseModelJson(content);
  });
}

import { getTriageSchema } from "../core/config.js";
import { getErrorMessage } from "../core/errors.js";
import { normalizeClefOutput, parseModelJson, withAiTimeout } from "./utils.js";

function extractGatewayOptions(env, options) {
  const gatewayId = options?.aiGatewayId !== undefined ? options.aiGatewayId : env?.AI_GATEWAY_ID;
  if (!gatewayId || typeof gatewayId !== "string" || !gatewayId.trim()) {
    return undefined;
  }
  return { gateway: { id: gatewayId.trim() } };
}

export async function invokeModel(env, model, prompt, options = {}) {
  if (!env?.AI || typeof env.AI.run !== "function") {
    throw new Error("Cloudflare Workers AI binding (AI) is not configured");
  }

  const gatewayOptions = extractGatewayOptions(env, options);

  return withAiTimeout(options.timeoutMs, async (signal) => {
    const runOptions = gatewayOptions ? { ...gatewayOptions, signal } : { signal };

    if (model.includes("clef")) {
      const clefData = await env.AI.run(model, { text: prompt }, runOptions);
      const mapped = normalizeClefOutput(clefData, options.clefThreshold);
      if (mapped) return mapped;
      if (signal.aborted) throw new Error("Request aborted");
    }

    let aiData;
    if (model === "cloudflare/auto") {
      aiData = await env.AI.run(model, {
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" }
      }, runOptions);
    } else {
      try {
        aiData = await env.AI.run(model, {
          messages: [{ role: "user", content: prompt }],
          response_format: {
            type: "json_schema",
            json_schema: getTriageSchema(options.summarize !== false, { categorized: Boolean(options.categorized) })
          }
        }, runOptions);
      } catch (schemaErr) {
        if (signal.aborted) throw schemaErr;
        const schemaMsg = getErrorMessage(schemaErr);
        if (schemaMsg.includes("JSON Mode") || schemaMsg.includes("response_format")) {
          aiData = await env.AI.run(model, {
            messages: [{ role: "user", content: prompt }],
            response_format: { type: "json_object" }
          }, runOptions);
        } else {
          throw schemaErr;
        }
      }
    }

    const rawResponse = aiData?.response ?? aiData?.choices?.[0]?.message?.content;
    if (rawResponse === undefined || rawResponse === null || rawResponse === "") {
      throw new Error("Empty response");
    }

    return parseModelJson(rawResponse);
  });
}

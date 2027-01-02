import { parseEmail } from "../core/parse-email.js";
import { runTriage, triageEnvelope } from "../core/triage.js";
import { normalizeInboundMessagePayload } from "../core/inbound-message.js";
import { dispatchNotifications, getNotificationTargets, getSettings, hasStoredAiProvider } from "../core/settings.js";
import { detectEnvAiKeys, detectInitialAiProvider } from "../core/ai-detect.js";
import { detectRuntime } from "../core/update-adapters.js";
import { sendTestToTarget, fetchTelegramChats } from "../notifiers/index.js";
import { getErrorMessage, getErrorStatusCode } from "../core/errors.js";
import { getEmailSource } from "../core/email-sources.js";
import { PREVIEW_MAX_EMAILS, previewEmailBoxes } from "../core/email-sync.js";
import { normalizeAiFailure } from "../core/ai-outage.js";
import { listProviderModels, resolveUnsavedAiConfig, testProviderConnection } from "../providers/probe.js";
import { authorizeRequest, isSameOriginRequest, jsonResponse } from "./auth.js";
import { readEmailPayload } from "./inbound.js";

const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

async function parseOptionalObjectBody(request) {
  const body = await request.json().catch(() => null);
  return isPlainObject(body) ? body : {};
}

async function extractTestEmail(request, maxBodyLength) {
  if (request.method === "GET") {
    return {
      from: "Test Sender <test@example.com>",
      to: "you@example.com",
      replyTo: "",
      subject: "Test Urgent Subject",
      body: "This is a test email body for simulating urgent notifications. Please reply today.",
      date: "",
      messageId: ""
    };
  }
  const payload = await readEmailPayload(request);
  if (typeof payload === "string" && !payload) {
    return { from: "Unknown Sender", to: "", replyTo: "", subject: "(No Subject)", body: "", date: "", messageId: "" };
  }
  return parseEmail(payload, { maxBodyLength });
}

function aiErrorResponse(err, settings, env) {
  const aiError = normalizeAiFailure(err, settings, env);
  return jsonResponse({ status: "error", error: aiError.summary, aiError }, 502);
}

export async function handleTestRoute(request, env) {
  const url = new URL(request.url);
  const auth = await authorizeRequest(request, env, {
    scope: "diagnostics",
    key: "ADMIN_TOKEN",
    headerName: "X-Admin-Token",
    requiredRoles: ["org_admin", "member"],
    route: url.pathname
  });
  if (!auth.ok) {
    return new Response(auth.error, { status: auth.status });
  }
  const tenant = auth.tenant;

  if (url.pathname === "/test/inbound") {
    const settings = await getSettings(env, tenant);
    const parsed = await extractTestEmail(request, settings.maxBodyLength);
    try {
      const result = await runTriage(parsed.from || "Unknown Sender", parsed.subject || "(No Subject)", parsed.body || "", env, {
        settings,
        tenant,
        to: parsed.to,
        date: parsed.date,
        messageId: parsed.messageId,
        dispatchNotifications
      });
      return jsonResponse(result);
    } catch (err) {
      return aiErrorResponse(err, settings, env);
    }
  }

  if (url.pathname === "/test/message" && request.method === "POST") {
    const settings = await getSettings(env, tenant);
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ status: "error", error: "Invalid JSON payload" }, 400);
    }
    const dryRun = body?.dryRun !== false;
    let envelope;
    try {
      envelope = normalizeInboundMessagePayload(body, { maxBodyLength: settings.maxBodyLength });
    } catch (err) {
      return jsonResponse({ status: "error", error: getErrorMessage(err) }, getErrorStatusCode(err, 400));
    }
    try {
      const result = await triageEnvelope(envelope, env, {
        dryRun,
        settings,
        tenant,
        dispatchNotifications: dryRun ? undefined : dispatchNotifications
      });
      return jsonResponse(result);
    } catch (err) {
      return aiErrorResponse(err, settings, env);
    }
  }

  if (url.pathname === "/test/ai/detect" && (request.method === "GET" || request.method === "POST")) {
    const savedProvider = await hasStoredAiProvider(env, tenant);
    const detection = savedProvider
      ? { configured: true, provider: (await getSettings(env, tenant)).aiProvider, source: "saved", label: "Using saved AI provider." }
      : await detectInitialAiProvider(env, { probeLocal: true });
    return jsonResponse({
      hasSavedAiProvider: savedProvider,
      runtime: detectRuntime(env),
      envAiKeys: detectEnvAiKeys(env),
      detection
    }, 200, { "Cache-Control": "no-store" });
  }

  if (url.pathname === "/test/ai/connection" && request.method === "POST") {
    const settings = await getSettings(env, tenant);
    const body = await parseOptionalObjectBody(request);
    const config = resolveUnsavedAiConfig(body, settings, env);
    if ("error" in config) {
      return jsonResponse({ ok: false, status: "error", error: config.error }, config.status || 400, { "Cache-Control": "no-store" });
    }
    const result = await testProviderConnection(config, env);
    const { status, ...payload } = result;
    return jsonResponse(payload, status, { "Cache-Control": "no-store" });
  }

  if (url.pathname === "/test/ai/models" && request.method === "POST") {
    const settings = await getSettings(env, tenant);
    const body = await parseOptionalObjectBody(request);
    const config = resolveUnsavedAiConfig(body, settings, env);
    if ("error" in config) {
      return jsonResponse({ ok: false, status: "error", error: config.error }, config.status || 400, { "Cache-Control": "no-store" });
    }
    const result = await listProviderModels(config);
    const status = result.ok ? 200 : (result.status || 502);
    const { status: _s, ...payload } = result;
    return jsonResponse(payload, status, { "Cache-Control": "no-store" });
  }

  if (url.pathname === "/test/ai") {
    const settings = await getSettings(env, tenant);
    const body = await parseOptionalObjectBody(request);
    try {
      const result = await runTriage(body.sender || "test@example.com", body.subject || "Test", body.body || "", env, {
        dryRun: true,
        settings,
        tenant,
        to: body.to,
        date: body.date
      });
      return jsonResponse(result);
    } catch (err) {
      return aiErrorResponse(err, settings, env);
    }
  }

  if (url.pathname === "/test/preview" && request.method === "POST") {
    if (auth.tokenSource === "cookie" && !isSameOriginRequest(request, { requireHeader: true })) {
      return jsonResponse({ status: "error", error: "Forbidden" }, 403, { "Cache-Control": "no-store" });
    }
    const body = await parseOptionalObjectBody(request);
    const sourceId = typeof body.sourceId === "string" && body.sourceId.trim() ? body.sourceId.trim() : "";
    let source = null;
    if (sourceId) {
      if (!auth.isCapabilityToken && !auth.principal?.roles?.includes("org_admin")) {
        return jsonResponse({ status: "error", error: "Forbidden" }, 403, { "Cache-Control": "no-store" });
      }
      source = await getEmailSource(env, sourceId, tenant);
      if (!source) {
        return jsonResponse({ status: "error", error: "Account not found" }, 404, { "Cache-Control": "no-store" });
      }
    }
    const promptProfile = body.promptProfile === null
      ? null
      : (isPlainObject(body.promptProfile) ? body.promptProfile : undefined);
    const preferPromptProfile = typeof body.preferPromptProfile === "boolean" ? body.preferPromptProfile : undefined;
    const urgencyPrompt = typeof body.urgencyPrompt === "string" ? body.urgencyPrompt : undefined;
    const limit = body.limit !== undefined ? Math.max(1, Math.min(PREVIEW_MAX_EMAILS, Math.floor(Number(body.limit) || PREVIEW_MAX_EMAILS))) : PREVIEW_MAX_EMAILS;
    try {
      const preview = await previewEmailBoxes(source, env, {
        tenant,
        promptProfile,
        preferPromptProfile,
        urgencyPrompt,
        limit
      });
      return jsonResponse(preview, 200, { "Cache-Control": "no-store" });
    } catch (err) {
      return jsonResponse({ status: "error", error: getErrorMessage(err) }, getErrorStatusCode(err, 502), { "Cache-Control": "no-store" });
    }
  }

  if (url.pathname === "/test/telegram/chats" && request.method === "POST") {
    const body = await parseOptionalObjectBody(request);
    try {
      const chats = await fetchTelegramChats(body.botToken);
      return jsonResponse({ status: "ok", chats });
    } catch (err) {
      return jsonResponse({ status: "error", message: getErrorMessage(err) }, 400);
    }
  }

  if (url.pathname === "/test/notify" && request.method === "POST") {
    const target = await request.json().catch(() => null);
    if (!isPlainObject(target) || typeof target.type !== "string" || !target.type.trim()) {
      return jsonResponse({ status: "error", message: "Target payload with type is required" }, 400);
    }
    try {
      const result = await sendTestToTarget(target, { env, tenant });
      return jsonResponse({ status: "sent", message: "Test notification sent successfully", result });
    } catch (err) {
      return jsonResponse({ status: "error", message: getErrorMessage(err) }, 502);
    }
  }

  if (url.pathname.startsWith("/test/notify/")) {
    const targetId = url.pathname.split("/").pop();
    const targets = await getNotificationTargets(env, tenant);
    const target = targets.find((t) => t.id === targetId || t.type === targetId);
    if (!target) {
      return jsonResponse({ targetId, status: "error", message: `Target not found: ${targetId}` }, 404);
    }
    try {
      const result = await sendTestToTarget(target, { env, tenant });
      return jsonResponse({ targetId: target.id || targetId, status: "sent", message: "Test notification sent successfully", result });
    } catch (err) {
      return jsonResponse({ targetId: target.id || targetId, status: "error", message: getErrorMessage(err) }, 502);
    }
  }

  return new Response("Not found", { status: 404 });
}

import { getConfiguredModels, getOrInitToken, isSetupPending, rotateToken } from "../core/config.js";
import { getErrorMessage } from "../core/errors.js";
import { DEFAULT_SETTINGS, getSettings, hasStoredAiProvider, saveSettings, resetSettings } from "../core/settings.js";
import { getOrgPolicy, isAiModelsOrgLocked } from "../core/org-policy.js";
import { detectEnvAiKeys, detectInitialAiProvider } from "../core/ai-detect.js";
import { sanitizeSettingsForExport } from "../core/secret-vault.js";
import { getProvider, CASCADE_PRESETS } from "../providers/index.js";
import { resolveActiveModels, resolveEffectiveBaseUrl } from "../providers/model-lifecycle.js";
import { getRememberedModel } from "../providers/live-model-swap.js";
import { getOllamaRuntimeGuidance, isServerlessRuntime } from "../providers/ollama.js";
import { isKeylessBaseUrl } from "../providers/hosts.js";
import { detectRuntime } from "../core/update-adapters.js";
import { settingsHtml } from "../ui/settingsHtml.js";
import { renderSetupHtml } from "../ui/setupHtml.js";
import { authorizeRequest, buildAdminSessionCookie, jsonResponse, wantsHtml } from "./auth.js";

const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

function getAiProviderError(settings) {
  try {
    const provider = getProvider(settings?.aiProvider);
    if (provider.kind === "decision") {
      return `Provider '${settings.aiProvider}' is a decision classifier; configure it via cascade.decisionProvider instead of aiProvider`;
    }
    return "";
  } catch (err) {
    return getErrorMessage(err);
  }
}

async function buildAiModelStatus(env, settings, tenant) {
  const provider = String(settings?.aiProvider || env?.AI_PROVIDER || "cloudflare").trim().toLowerCase();
  const baseUrl = resolveEffectiveBaseUrl(provider, settings, env);
  const liveListAllowed = !(await isAiModelsOrgLocked(env, tenant));
  let configuredModels;
  try {
    configuredModels = getConfiguredModels(env, settings);
  } catch {
    return { provider, configuredModels: [], activeModels: [], activeModel: "", swap: null, upcomingRetirements: [], liveListAllowed };
  }
  const lifecycle = resolveActiveModels(provider, configuredModels, { baseUrl, env });
  const remembered = liveListAllowed && settings?.aiAutoSelectModel === true
    ? await getRememberedModel(env, tenant, {
      provider,
      baseUrl,
      configuredModels,
      listedReplacements: lifecycle.skippedReplacements || []
    })
    : null;
  if (remembered) {
    return {
      provider,
      configuredModels,
      activeModels: [remembered.chosenModel],
      activeModel: remembered.chosenModel,
      swap: {
        kind: "live_list",
        from: configuredModels,
        to: remembered.chosenModel,
        chosenAt: remembered.chosenAt,
        summary: `Using ${remembered.chosenModel} from the provider's live list because ${configuredModels.join(", ")} ${remembered.reason === "retired" ? "retired" : "was not found"}. Your saved list is unchanged.`
      },
      upcomingRetirements: lifecycle.upcomingRetirements,
      liveListAllowed
    };
  }
  let swap = null;
  if (lifecycle.swapped) {
    swap = {
      kind: "listed_replacement",
      from: configuredModels,
      to: lifecycle.models[0] || "",
      skipped: lifecycle.skippedRetired,
      summary: `Using listed replacement ${lifecycle.models[0]} because ${configuredModels.join(", ")} passed its shutdown date. Your saved list is unchanged.`
    };
  } else if (lifecycle.skippedRetired.length > 0 && lifecycle.models.length > 0) {
    swap = {
      kind: "skipped_retired",
      from: lifecycle.skippedRetired.map((s) => s.model),
      to: lifecycle.models[0],
      skipped: lifecycle.skippedRetired,
      summary: `Skipping retired model(s) (${lifecycle.skippedRetired.map((s) => s.model).join(", ")}) and using ${lifecycle.models[0]}. Your saved list is unchanged.`
    };
  }
  return {
    provider,
    configuredModels,
    activeModels: lifecycle.models,
    activeModel: lifecycle.models[0] || "",
    swap,
    upcomingRetirements: lifecycle.upcomingRetirements,
    liveListAllowed
  };
}

async function buildCascadeMeta(env, tenant, runtime, settings) {
  const orgId = typeof tenant === "object" && tenant?.orgId ? tenant.orgId : "default";
  const policy = orgId && orgId !== "default" ? await getOrgPolicy(env, orgId).catch(() => null) : null;
  const lockedCascade = policy?.orgLockedPolicies?.cascade;
  const lockedCascadeFields = isPlainObject(lockedCascade) ? Object.keys(lockedCascade) : [];
  const decisionUrl = String(settings?.cascade?.decisionBaseUrl || "").trim();
  const isPrivateDecisionUrl = settings?.cascade?.decisionProvider === "system-one" && Boolean(decisionUrl) && isKeylessBaseUrl(decisionUrl);
  const cascadeRuntimeWarning = isServerlessRuntime(runtime) && isPrivateDecisionUrl
    ? {
      level: "warn",
      code: "serverless_private_url",
      message: "This decision server address is localhost or a private network address, which cannot be reached from serverless hosts. Use Node/Docker on the same network or a public HTTPS tunnel with a key."
    }
    : null;
  return {
    cascadeLocked: lockedCascadeFields.length > 0,
    lockedCascadeFields,
    cascadePresets: CASCADE_PRESETS,
    cascadeRuntimeWarning
  };
}

async function parseOptionalObjectBody(request) {
  const body = await request.json().catch(() => null);
  return isPlainObject(body) ? body : {};
}

async function parseRequiredObjectBody(request) {
  let raw;
  try {
    raw = await request.json();
  } catch {
    return { error: jsonResponse({ error: "Invalid JSON payload" }, 400) };
  }
  if (!isPlainObject(raw)) {
    return { error: jsonResponse({ error: "Settings payload must be a JSON object" }, 400) };
  }
  return { data: raw };
}

export async function handleSettingsRoute(request, env) {
  const url = new URL(request.url);
  const requiredRoles = url.pathname === "/settings/rotate-token" ? ["org_admin"] : ["org_admin", "member"];
  const auth = await authorizeRequest(request, env, {
    scope: "admin",
    key: "ADMIN_TOKEN",
    headerName: "X-Admin-Token",
    requiredRoles,
    route: url.pathname
  });
  if (!auth.ok) {
    if (auth.status === 401 && wantsHtml(request)) {
      const pending = await isSetupPending(env);
      return new Response(renderSetupHtml({ mode: pending ? "setup" : "login", fromSettings: true }), {
        status: 401,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          "X-Content-Type-Options": "nosniff"
        }
      });
    }
    return new Response(auth.error, { status: auth.status });
  }
  const tenant = auth.tenant;

  if (url.pathname === "/settings") {
    const acceptsJson = (request.headers.get("Accept") || "").toLowerCase().includes("application/json");
    if (request.method === "GET" && !acceptsJson) {
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff"
      };
      if (auth.tokenSource === "query" && auth.token) {
        headers["Set-Cookie"] = buildAdminSessionCookie(auth.token, request.url);
      }
      return new Response(settingsHtml, { headers });
    }

    if (request.method === "GET") {
      const settings = sanitizeSettingsForExport(await getSettings(env, tenant));
      const canReadIngestToken = Boolean(auth.isCapabilityToken || auth.principal?.roles?.includes("org_admin"));
      const ingestToken = canReadIngestToken ? await getOrInitToken(env, "INGEST_TOKEN") : null;
      const runtime = detectRuntime(env);
      const savedProvider = await hasStoredAiProvider(env, tenant);
      const aiDetection = savedProvider
        ? { configured: true, provider: settings.aiProvider, source: "saved", label: `Using saved provider: ${settings.aiProvider}` }
        : await detectInitialAiProvider(env, { probeLocal: false });
      const cascadeMeta = await buildCascadeMeta(env, tenant, runtime, settings);
      return jsonResponse({
        ...settings,
        _meta: {
          ingestToken,
          tenant,
          envPinnedAdmin: Boolean(env?.ADMIN_TOKEN),
          envPinnedIngest: Boolean(env?.INGEST_TOKEN),
          hasEnvPushover: Boolean(env?.PUSHOVER_APP_TOKEN && env?.PUSHOVER_USER_KEY),
          envAiModels: typeof env?.AI_MODELS === "string" && env.AI_MODELS.trim() ? env.AI_MODELS.trim() : "",
          aiProviderError: getAiProviderError(settings),
          aiModelStatus: await buildAiModelStatus(env, settings, tenant),
          runtime,
          ollamaGuidance: getOllamaRuntimeGuidance(runtime, settings.aiBaseUrl),
          hasSavedAiProvider: savedProvider,
          envAiKeys: detectEnvAiKeys(env),
          aiDetection,
          defaultUrgencyPrompt: DEFAULT_SETTINGS.urgencyPrompt,
          ...cascadeMeta
        }
      }, 200, { "Cache-Control": "no-store" });
    }

    if (request.method === "POST") {
      const parsed = await parseRequiredObjectBody(request);
      if (parsed.error) return parsed.error;
      const body = sanitizeSettingsForExport(parsed.data);
      const saved = await saveSettings(env, body, tenant);
      return jsonResponse({
        success: true,
        settings: sanitizeSettingsForExport(saved),
        _meta: { aiProviderError: getAiProviderError(saved), aiModelStatus: await buildAiModelStatus(env, saved, tenant) }
      });
    }

    return new Response("Method not allowed", { status: 405 });
  }

  if (url.pathname === "/settings/reset" && request.method === "POST") {
    const body = await parseOptionalObjectBody(request);
    const settings = await resetSettings(env, { keepTargets: Boolean(body.keepTargets), tenant });
    return jsonResponse({
      success: true,
      settings: sanitizeSettingsForExport(settings),
      _meta: { aiProviderError: getAiProviderError(settings), aiModelStatus: await buildAiModelStatus(env, settings, tenant) }
    });
  }

  if (url.pathname === "/settings/export" && request.method === "GET") {
    const settings = sanitizeSettingsForExport(await getSettings(env, tenant));
    return new Response(JSON.stringify(settings, null, 2), {
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": "attachment; filename=\"email-triage-settings.json\"",
        "Cache-Control": "no-store"
      }
    });
  }

  if (url.pathname === "/settings/import" && request.method === "POST") {
    const parsed = await parseRequiredObjectBody(request);
    if (parsed.error) return parsed.error;
    const body = sanitizeSettingsForExport(parsed.data);
    const saved = await saveSettings(env, body, tenant);
    return jsonResponse({
      success: true,
      settings: sanitizeSettingsForExport(saved),
      _meta: { aiProviderError: getAiProviderError(saved), aiModelStatus: await buildAiModelStatus(env, saved, tenant) }
    });
  }

  if (url.pathname === "/settings/rotate-token" && request.method === "POST") {
    const body = await parseOptionalObjectBody(request);
    const key = body.key === "ADMIN_TOKEN" ? "ADMIN_TOKEN" : "INGEST_TOKEN";
    const envPinned = Boolean(env?.[key]);
    const nextToken = await rotateToken(env, key);
    const extraHeaders = { "Cache-Control": "no-store" };
    if (key === "ADMIN_TOKEN" && !envPinned && auth.tokenSource === "cookie") {
      extraHeaders["Set-Cookie"] = buildAdminSessionCookie(nextToken, request.url);
    }
    return jsonResponse({ success: true, key, token: nextToken, envPinned }, 200, extraHeaders);
  }

  return new Response("Not found", { status: 404 });
}

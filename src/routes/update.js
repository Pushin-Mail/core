import {
  clearUpdateCredentials,
  getMaskedCredentialSummary,
  getStoredUpdateCredentials,
  saveUpdateCredentials
} from "../core/update-store.js";
import {
  applyUpdate,
  checkForUpdates,
  rollbackUpdate,
  runScheduledUpdateCheck,
  updateAutoUpdateConfig
} from "../core/update-manager.js";
import { getErrorMessage, getErrorStatusCode } from "../core/errors.js";
import {
  authorizeRequest,
  constantTimeEqual,
  isSameOriginRequest,
  jsonResponse
} from "./auth.js";

const NO_STORE = { "Cache-Control": "no-store" };
const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

async function parseOptionalObjectBody(request) {
  const body = await request.json().catch(() => null);
  return isPlainObject(body) ? body : {};
}

async function parseRequiredObjectBody(request) {
  let raw;
  try {
    raw = await request.json();
  } catch {
    return { error: jsonResponse({ error: "Invalid JSON payload" }, 400, NO_STORE) };
  }
  if (!isPlainObject(raw)) {
    return { error: jsonResponse({ error: "Payload must be a JSON object" }, 400, NO_STORE) };
  }
  return { data: raw };
}

function extractCronSecret(request) {
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const custom = request.headers.get("X-Cron-Secret");
  return custom ? custom.trim() : "";
}

async function authorizeAdmin(request, env, route) {
  const auth = await authorizeRequest(request, env, {
    scope: "admin",
    key: "ADMIN_TOKEN",
    headerName: "X-Admin-Token",
    requiredRoles: ["org_admin"],
    route
  });
  if (!auth.ok) {
    return { ok: false, response: new Response(auth.error, { status: auth.status, headers: NO_STORE }) };
  }
  const method = (request.method || "GET").toUpperCase();
  if (auth.tokenSource === "cookie" && method !== "GET" && method !== "HEAD" && !isSameOriginRequest(request, { requireHeader: true })) {
    return { ok: false, response: new Response("Forbidden", { status: 403, headers: NO_STORE }) };
  }
  return { ok: true, auth };
}

async function handleCronRoute(request, env, route) {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: NO_STORE });
  }
  const configuredSecret = String(env?.UPDATE_CRON_SECRET || env?.CRON_SECRET || "").trim();
  const providedSecret = extractCronSecret(request);
  let authorized = Boolean(configuredSecret && providedSecret && constantTimeEqual(providedSecret, configuredSecret));
  if (!authorized && request.method === "POST") {
    const adminCheck = await authorizeAdmin(request, env, route);
    authorized = adminCheck.ok;
    if (!authorized) {
      const status = adminCheck.response?.status || 401;
      return jsonResponse({ error: status === 403 ? "Forbidden" : "Unauthorized" }, status, NO_STORE);
    }
  }
  if (!authorized) {
    return jsonResponse({ error: "Unauthorized" }, 401, NO_STORE);
  }
  try {
    const result = await runScheduledUpdateCheck(env, { respectCadence: false });
    return jsonResponse({ success: true, result }, 200, NO_STORE);
  } catch (err) {
    return jsonResponse({ error: getErrorMessage(err) }, getErrorStatusCode(err, 502), NO_STORE);
  }
}

export async function handleUpdateRoute(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/system/update/cron") {
    return handleCronRoute(request, env, url.pathname);
  }

  const adminCheck = await authorizeAdmin(request, env, url.pathname);
  if (!adminCheck.ok) return adminCheck.response;

  try {
    if (url.pathname === "/system/update/status" && request.method === "GET") {
      const force = url.searchParams.get("refresh") === "1";
      const status = await checkForUpdates(env, { force });
      return jsonResponse(status, 200, NO_STORE);
    }

    if (url.pathname === "/system/update/check" && request.method === "POST") {
      const status = await checkForUpdates(env, { force: true });
      return jsonResponse(status, 200, NO_STORE);
    }

    if (url.pathname === "/system/update/credentials" && request.method === "POST") {
      const parsed = await parseRequiredObjectBody(request);
      if (parsed.error) return parsed.error;
      if (parsed.data.clear === true) {
        await clearUpdateCredentials(env);
      } else {
        await saveUpdateCredentials(env, parsed.data);
      }
      const stored = await getStoredUpdateCredentials(env);
      return jsonResponse({ success: true, credentials: getMaskedCredentialSummary(env, stored) }, 200, NO_STORE);
    }

    if (url.pathname === "/system/update/config" && request.method === "POST") {
      const parsed = await parseRequiredObjectBody(request);
      if (parsed.error) return parsed.error;
      const body = parsed.data;
      let ephemeralCredentials;
      if (body.clearCredentials === true) {
        await clearUpdateCredentials(env);
      } else if (isPlainObject(body.credentials)) {
        if (body.useOnce === true) ephemeralCredentials = body.credentials;
        else await saveUpdateCredentials(env, body.credentials);
      }
      const config = await updateAutoUpdateConfig(env, body, { ephemeralCredentials });
      const status = await checkForUpdates(env, { force: false, ephemeralCredentials });
      return jsonResponse({ success: true, config, credentials: status.credentials, status }, 200, NO_STORE);
    }

    if (url.pathname === "/system/update/apply" && request.method === "POST") {
      const body = await parseOptionalObjectBody(request);
      const ephemeralCredentials = isPlainObject(body.credentials) ? body.credentials : undefined;
      const result = await applyUpdate(env, {
        force: Boolean(body.force),
        source: "manual",
        ephemeralCredentials
      });
      return jsonResponse({ success: true, ...result }, 200, NO_STORE);
    }

    if (url.pathname === "/system/update/rollback" && request.method === "POST") {
      const body = await parseOptionalObjectBody(request);
      const ephemeralCredentials = isPlainObject(body.credentials) ? body.credentials : undefined;
      const result = await rollbackUpdate(env, { ephemeralCredentials });
      return jsonResponse({ success: Boolean(result.rolledBack), ...result }, 200, NO_STORE);
    }

    return new Response("Not found", { status: 404, headers: NO_STORE });
  } catch (err) {
    return jsonResponse({ error: getErrorMessage(err) }, getErrorStatusCode(err, 502), NO_STORE);
  }
}

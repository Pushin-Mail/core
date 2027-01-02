import { ALERT_PAGE_LIMIT, getAlert, listAlerts } from "../core/alert-history.js";
import { getErrorMessage } from "../core/errors.js";
import { authorizeRequest, jsonResponse } from "./auth.js";

const reply = (data, status = 200) => jsonResponse(data, status, { "Cache-Control": "no-store" });

async function dispatchAlertsRoute(request, env, url) {
  const auth = await authorizeRequest(request, env, {
    scope: "admin",
    key: "ADMIN_TOKEN",
    headerName: "X-Admin-Token",
    requiredRoles: ["org_admin", "member"],
    route: url.pathname,
    deviceAccess: "alerts"
  });
  if (!auth.ok) return reply({ error: auth.error }, auth.status);
  if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405);

  if (url.pathname === "/alerts") {
    const limit = Number(url.searchParams.get("limit") || ALERT_PAGE_LIMIT);
    if (!Number.isInteger(limit) || limit < 1) return reply({ error: "limit must be a positive whole number", code: "invalid_limit" }, 400);
    return reply(await listAlerts(env, auth.tenant, { cursor: url.searchParams.get("cursor") || "", limit }));
  }
  const alert = await getAlert(env, auth.tenant, url.pathname.slice("/alerts/".length));
  return alert ? reply(alert) : reply({ error: "Alert not found" }, 404);
}

export async function handleAlertsRoute(request, env) {
  try {
    return await dispatchAlertsRoute(request, env, new URL(request.url));
  } catch (err) {
    const { statusCode, code } = Object(err);
    if (statusCode && code) return reply({ error: getErrorMessage(err), code }, statusCode);
    console.error("Alerts route failed:", err);
    return reply({ error: "Internal error" }, 500);
  }
}

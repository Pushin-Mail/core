import {
  createMobilePairing,
  deleteMobileDevice,
  listMobileDevices,
  registerMobileDevice
} from "../core/mobile-devices.js";
import { getErrorMessage } from "../core/errors.js";
import { authorizeRequest, isSameOriginRequest, jsonResponse } from "./auth.js";

const NO_STORE = { "Cache-Control": "no-store" };
const ADMIN_AUTH = { scope: "admin", key: "ADMIN_TOKEN", headerName: "X-Admin-Token" };
const MAX_BODY_LENGTH = 16384;
const reply = (data, status = 200) => jsonResponse(data, status, NO_STORE);

async function readObjectBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_LENGTH) return { error: reply({ error: "Payload is too large" }, 413) };
  try {
    const data = raw.trim() ? JSON.parse(raw) : {};
    if (data && typeof data === "object" && !Array.isArray(data)) return { data };
  } catch {
    return { error: reply({ error: "Invalid JSON payload" }, 400) };
  }
  return { error: reply({ error: "Payload must be a JSON object" }, 400) };
}

async function handlePair(request, env, auth) {
  const body = await readObjectBody(request);
  if (body.error) return body.error;
  if (auth.device) return reply(await registerMobileDevice(env, auth.device, body.data));
  const input = { serverUrl: new URL(request.url).origin, ...body.data };
  return reply(await createMobilePairing(env, input, auth.tenant), 201);
}

async function canManagePhones(request, env, auth) {
  if (auth.isCapabilityToken) return true;
  const admin = await authorizeRequest(request, env, { ...ADMIN_AUTH, requiredRoles: ["org_admin"], route: "/mobile/devices" });
  return admin.ok;
}

async function dispatchMobileRoute(request, env, pathname) {
  const isPairRoute = pathname === "/mobile/pair";
  const auth = await authorizeRequest(request, env, {
    ...ADMIN_AUTH,
    requiredRoles: pathname === "/mobile/devices" ? ["org_admin", "member"] : ["org_admin"],
    route: pathname,
    deviceAccess: isPairRoute ? "pairing" : undefined
  });
  if (!auth.ok) return reply({ error: auth.error }, auth.status);
  if (auth.tokenSource === "cookie" && request.method !== "GET" && !isSameOriginRequest(request, { requireHeader: true })) {
    return reply({ error: "Forbidden" }, 403);
  }
  if (isPairRoute) {
    return request.method === "POST" ? handlePair(request, env, auth) : reply({ error: "Method not allowed" }, 405);
  }
  if (pathname === "/mobile/devices") {
    return request.method === "GET"
      ? reply({ devices: await listMobileDevices(env, auth.tenant), canManage: await canManagePhones(request, env, auth) })
      : reply({ error: "Method not allowed" }, 405);
  }
  const deviceId = pathname.match(/^\/mobile\/devices\/([^/]+)$/)?.[1];
  if (!deviceId) return reply({ error: "Not found" }, 404);
  if (request.method !== "DELETE") return reply({ error: "Method not allowed" }, 405);
  return await deleteMobileDevice(env, deviceId, auth.tenant)
    ? reply({ success: true })
    : reply({ error: "Device not found" }, 404);
}

export async function handleMobileRoute(request, env) {
  try {
    return await dispatchMobileRoute(request, env, new URL(request.url).pathname);
  } catch (err) {
    const { statusCode, code } = Object(err);
    if (statusCode && code) return reply({ error: getErrorMessage(err), code }, statusCode);
    console.error("Mobile route failed:", err);
    return reply({ error: "Internal error" }, 500);
  }
}

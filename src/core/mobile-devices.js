import { resolveTenantContext, tenantScopeKey } from "./context.js";
import { resolveSecretVault } from "./secret-vault.js";
import { resolveStore } from "./store.js";
import { withStoreLock } from "./store-lock.js";

export const PAIRING_TTL_MS = 10 * 60 * 1000;
const EXPIRED_PAIRING_GRACE_MS = 60 * 60 * 1000;
const MAX_ENDPOINT_BYTES = 1000;
const MAX_NAME_LENGTH = 80;
const DEVICE_ID_PATTERN = /^dev_[a-f0-9]{32}$/;
const DEVICE_TOKEN_PATTERN = /^pmd_[a-f0-9]{64}$/;
const CONNECTION_TYPES = ["unifiedpush", "mobile-e2ee"];
const NTFY_TOPIC_PATH = /^\/[-_A-Za-z0-9]{1,64}$/;
const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

const deviceListKey = (tenant) => tenantScopeKey(tenant, "mobile-devices");
const deviceKey = (tenant, deviceId) => tenantScopeKey(tenant, "mobile-device", deviceId);
const tokenKey = (hash) => `mobile-token:${hash}`;
const vaultScope = (tenant, deviceId) => ({ tenant, provider: "mobile-device", accountId: deviceId, name: "e2ee-key" });

function mobileError(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const randomBytes = (length) => crypto.getRandomValues(new Uint8Array(length));

async function hashToken(token) {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

async function issueToken() {
  const token = `pmd_${toHex(randomBytes(32))}`;
  return { token, hash: await hashToken(token) };
}

function requireMobileStorage(env) {
  const store = resolveStore(env);
  if (!store) throw mobileError("State store is not configured.", 503, "store_required");
  const vault = resolveSecretVault(env, store);
  if (!vault) throw mobileError("SECRET_VAULT_KEY is required before pairing a phone.", 503, "vault_required");
  return { store, vault };
}

function normalizeDeviceName(value) {
  return typeof value === "string" ? value.replace(/\p{Cc}+/gu, " ").trim().slice(0, MAX_NAME_LENGTH) : "";
}

function parseHttpsUrl(value, field) {
  let parsed;
  try {
    parsed = new URL(typeof value === "string" ? value.trim() : "");
  } catch {
    throw mobileError(`${field} must be a full https:// URL`, 400, "invalid_url");
  }
  if (parsed.protocol !== "https:") throw mobileError(`${field} must use https://`, 400, "https_required");
  if (parsed.username || parsed.password) throw mobileError(`${field} must not contain a username or password`, 400, "invalid_url");
  return parsed;
}

export function normalizeServerOrigin(value) {
  const parsed = parseHttpsUrl(value, "serverUrl");
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw mobileError("serverUrl must be an origin without a path", 400, "invalid_url");
  }
  return parsed.origin;
}

export function normalizePushEndpoint(value, field = "pushEndpoint") {
  const parsed = parseHttpsUrl(value, field);
  parsed.hash = "";
  if (new TextEncoder().encode(parsed.href).length > MAX_ENDPOINT_BYTES) {
    throw mobileError(`${field} must be at most ${MAX_ENDPOINT_BYTES} bytes`, 400, "invalid_url");
  }
  return parsed.href;
}

export const isNtfyTopicUrl = (endpoint) => NTFY_TOPIC_PATH.test(new URL(endpoint).pathname);

function describeConnection(type, pushEndpoint) {
  if (!CONNECTION_TYPES.includes(type) || (type === "mobile-e2ee" && !isNtfyTopicUrl(pushEndpoint))) return null;
  return { type, pushEndpoint };
}

const readConnectionType = ({ connection, pushEndpoint }) => (
  connection?.pushEndpoint === pushEndpoint && describeConnection(connection?.type, pushEndpoint)?.type || null
);

export function isDeviceToken(token) {
  return typeof token === "string" && DEVICE_TOKEN_PATTERN.test(token);
}

const isExpired = (record, nowMs) => record.status === "pending" && !(nowMs < Number(record.expiresAt));
const isInactive = (record, nowMs) => record.status === "revoked" || isExpired(record, nowMs);

async function readDevice(store, tenant, deviceId) {
  if (!DEVICE_ID_PATTERN.test(String(deviceId || ""))) return null;
  const record = await store.getJson(deviceKey(tenant, deviceId));
  return isPlainObject(record) && record.deviceId === deviceId ? record : null;
}

async function readDeviceIds(store, tenant) {
  const ids = await store.getJson(deviceListKey(tenant));
  return Array.isArray(ids) ? ids.filter((id) => DEVICE_ID_PATTERN.test(String(id))) : [];
}

async function addDeviceId(store, tenant, deviceId) {
  const ids = await readDeviceIds(store, tenant);
  if (!ids.includes(deviceId)) await store.putJson(deviceListKey(tenant), [...ids, deviceId]);
}

async function removeDevice(store, vault, tenant, deviceId, record) {
  const cleanup = await Promise.allSettled([
    record?.tokenHash ? store.delete(tokenKey(record.tokenHash)) : null,
    vault ? vault.deleteSecret(vaultScope(tenant, deviceId)) : null
  ]);
  const failure = cleanup.find((result) => result.status === "rejected");
  if (failure) {
    if (record) await store.putJson(deviceKey(tenant, deviceId), { ...record, status: "revoked" });
    throw failure.reason;
  }
  await store.delete(deviceKey(tenant, deviceId));
  const ids = await readDeviceIds(store, tenant);
  if (ids.includes(deviceId)) await store.putJson(deviceListKey(tenant), ids.filter((id) => id !== deviceId));
}

async function removeStalePairings(store, vault, tenant, nowMs) {
  for (const deviceId of await readDeviceIds(store, tenant)) {
    const record = await readDevice(store, tenant, deviceId);
    if (record && isInactive(record, nowMs - EXPIRED_PAIRING_GRACE_MS)) {
      await removeDevice(store, vault, tenant, deviceId, record)
        .catch((err) => console.error("Expired pairing cleanup failed:", err));
    }
  }
}

export async function createMobilePairing(env, input, tenantInput) {
  const { store, vault } = requireMobileStorage(env);
  const tenant = resolveTenantContext(tenantInput);
  const serverUrl = normalizeServerOrigin(input.serverUrl);
  const pushEndpointHint = input.pushEndpointHint === undefined ? "" : normalizePushEndpoint(input.pushEndpointHint, "pushEndpointHint");
  const deviceId = `dev_${toHex(randomBytes(16))}`;
  const e2eeKey = btoa(String.fromCharCode(...randomBytes(32)));
  const { token, hash } = await issueToken();
  const nowMs = Date.now();
  const record = {
    deviceId,
    name: normalizeDeviceName(input.name),
    status: "pending",
    tokenHash: hash,
    pushEndpoint: "",
    createdAt: new Date(nowMs).toISOString(),
    claimedAt: null,
    expiresAt: nowMs + PAIRING_TTL_MS
  };
  await withStoreLock(env, async () => {
    try {
      await removeStalePairings(store, vault, tenant, nowMs);
    } catch (err) {
      console.error("Expired pairing cleanup failed:", err);
    }
    await addDeviceId(store, tenant, deviceId);
    try {
      await vault.setSecret(vaultScope(tenant, deviceId), { e2eeKey });
      await store.putJson(deviceKey(tenant, deviceId), record);
      await store.putJson(tokenKey(hash), { tenant, deviceId });
    } catch (err) {
      await removeDevice(store, vault, tenant, deviceId, record).catch(() => void 0);
      throw err;
    }
  });
  return {
    v: 1,
    type: "pairing",
    serverUrl,
    deviceId,
    apiToken: token,
    e2eeKey,
    ...(pushEndpointHint ? { pushEndpointHint } : {})
  };
}

export async function authenticateDeviceToken(env, token) {
  const store = resolveStore(env);
  if (!store || !isDeviceToken(token)) return null;
  const hash = await hashToken(token);
  const pointer = await store.getJson(tokenKey(hash));
  if (!isPlainObject(pointer) || !pointer.tenant) return null;
  const tenant = resolveTenantContext(pointer.tenant);
  const record = await readDevice(store, tenant, pointer.deviceId);
  if (!record || record.tokenHash !== hash || isInactive(record, Date.now())) return null;
  return { deviceId: record.deviceId, status: record.status, tokenHash: hash, tenant };
}

export async function registerMobileDevice(env, device, input) {
  const { store } = requireMobileStorage(env);
  const pushEndpoint = normalizePushEndpoint(input.pushEndpoint);
  const { tenant, deviceId, tokenHash } = device;
  return withStoreLock(env, async () => {
    const record = await readDevice(store, tenant, deviceId);
    if (!record || record.tokenHash !== tokenHash || isInactive(record, Date.now())) {
      throw mobileError("Unauthorized", 401, "device_token_invalid");
    }
    const connection = describeConnection(input.connectionType, pushEndpoint);
    const next = { ...record, pushEndpoint, connection, name: normalizeDeviceName(input.name) || record.name };
    if (record.status !== "pending") {
      await store.putJson(deviceKey(tenant, deviceId), next);
      return { deviceId, status: "claimed" };
    }
    const { token, hash } = await issueToken();
    await addDeviceId(store, tenant, deviceId);
    await store.putJson(tokenKey(hash), { tenant, deviceId });
    try {
      await store.putJson(deviceKey(tenant, deviceId), {
        ...next,
        status: "claimed",
        tokenHash: hash,
        claimedAt: new Date().toISOString(),
        expiresAt: null
      });
    } catch (err) {
      await store.delete(tokenKey(hash)).catch(() => void 0);
      throw err;
    }
    await store.delete(tokenKey(tokenHash)).catch(() => void 0);
    return { deviceId, status: "claimed", apiToken: token };
  });
}

export async function listMobileDevices(env, tenantInput) {
  const store = resolveStore(env);
  if (!store) return [];
  const tenant = resolveTenantContext(tenantInput);
  const ids = await readDeviceIds(store, tenant);
  const records = await Promise.all(ids.map((id) => readDevice(store, tenant, id)));
  const nowMs = Date.now();
  return records.flatMap((record) => (record && !isInactive(record, nowMs) ? [{
    deviceId: record.deviceId,
    name: record.name,
    status: record.status,
    createdAt: record.createdAt,
    claimedAt: record.claimedAt,
    expiresAt: record.expiresAt ? new Date(record.expiresAt).toISOString() : null,
    pushHost: record.pushEndpoint ? new URL(record.pushEndpoint).host : null,
    connectionType: readConnectionType(record)
  }] : []));
}

export async function deleteMobileDevice(env, deviceId, tenantInput) {
  const store = resolveStore(env);
  if (!store || !DEVICE_ID_PATTERN.test(deviceId)) return false;
  const tenant = resolveTenantContext(tenantInput);
  return withStoreLock(env, async () => {
    const record = await readDevice(store, tenant, deviceId);
    if (!record && !(await readDeviceIds(store, tenant)).includes(deviceId)) return false;
    await removeDevice(store, resolveSecretVault(env, store), tenant, deviceId, record);
    return true;
  });
}

export async function resolveMobilePushTarget(env, deviceId, tenantInput) {
  const store = resolveStore(env);
  const vault = store ? resolveSecretVault(env, store) : null;
  if (!store || !vault) return null;
  const tenant = resolveTenantContext(tenantInput);
  const record = await readDevice(store, tenant, deviceId);
  if (!record || record.status !== "claimed" || !record.pushEndpoint) return null;
  const secret = await vault.getSecret(vaultScope(tenant, deviceId));
  if (typeof secret?.e2eeKey !== "string") return null;
  return { deviceId, pushEndpoint: record.pushEndpoint, connectionType: readConnectionType(record), e2eeKey: secret.e2eeKey };
}

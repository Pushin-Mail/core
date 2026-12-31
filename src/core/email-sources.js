import { resolveTenantContext, tenantScopeKey } from "./context.js";
import { resolveSecretVault } from "./secret-vault.js";
import { resolveStore } from "./store.js";
import { normalizeMicrosoftTenantId, resolveOAuthAppConfig } from "../connectors/email/oauth-flow.js";
import { buildCursorKey } from "./sync-stores.js";

export const EMAIL_SOURCE_TENANTS_KEY = "email-sources:tenants";
const EMAIL_SOURCES_KEY = "email-sources";
const OAUTH_PROVIDERS_LIST = ["gmail", "ms_graph", "fastmail", "zoho"];
const VALID_STATUSES = new Set(["connected", "auth_expired", "rate_limited", "error", "paused"]);
const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

function sourcesKey(tenant) {
  return tenantScopeKey(resolveTenantContext(tenant), EMAIL_SOURCES_KEY);
}

function tenantIdString(tenant) {
  const ctx = resolveTenantContext(tenant);
  return `${ctx.orgId}:${ctx.userId}:${ctx.accountId}`;
}

export function normalizeFolders(folders) {
  if (typeof folders === "string") {
    const parsed = folders.split(",").map((f) => f.trim()).filter(Boolean);
    return parsed.length > 0 ? parsed : ["INBOX"];
  }
  if (Array.isArray(folders)) {
    const parsed = folders.map((f) => String(f || "").trim()).filter(Boolean);
    return parsed.length > 0 ? parsed : ["INBOX"];
  }
  return ["INBOX"];
}

export function sanitizeEmailSourceRecord(input) {
  const obj = isPlainObject(input) ? input : {};
  const nowIso = new Date().toISOString();
  const status = VALID_STATUSES.has(String(obj.status || "")) ? String(obj.status) : "connected";
  const pollInterval = Number(obj.pollIntervalMinutes);
  return {
    id: String(obj.id || "").trim(),
    providerId: String(obj.providerId || "custom_imap").trim(),
    connectorType: String(obj.connectorType || "imap").trim(),
    authMode: String(obj.authMode || "app_password").trim(),
    email: String(obj.email || "").trim(),
    label: String(obj.label || obj.email || obj.providerId || "Mailbox").trim().slice(0, 80),
    accountTypeHint: String(obj.accountTypeHint || "").trim(),
    folders: normalizeFolders(obj.folders),
    region: String(obj.region || "").trim(),
    host: String(obj.host || "").trim(),
    port: Number(obj.port) > 0 ? Number(obj.port) : 0,
    tls: obj.tls !== false,
    origin: String(obj.origin || "").trim(),
    rulesOverride: isPlainObject(obj.rulesOverride) ? structuredClone(obj.rulesOverride) : null,
    promptProfileOverride: isPlainObject(obj.promptProfileOverride) ? structuredClone(obj.promptProfileOverride) : null,
    pollIntervalMinutes: Number.isFinite(pollInterval) && pollInterval >= 1 && pollInterval <= 60 ? Math.round(pollInterval) : 2,
    status,
    paused: Boolean(obj.paused),
    lastSuccessAt: typeof obj.lastSuccessAt === "string" && obj.lastSuccessAt ? obj.lastSuccessAt : null,
    lastError: typeof obj.lastError === "string" && obj.lastError ? obj.lastError.slice(0, 300) : null,
    authAlertSentAt: typeof obj.authAlertSentAt === "string" && obj.authAlertSentAt ? obj.authAlertSentAt : null,
    aiFailingSince: typeof obj.aiFailingSince === "string" && obj.aiFailingSince ? obj.aiFailingSince : null,
    aiLastFailureAt: typeof obj.aiLastFailureAt === "string" && obj.aiLastFailureAt ? obj.aiLastFailureAt : null,
    aiAlertSentAt: typeof obj.aiAlertSentAt === "string" && obj.aiAlertSentAt ? obj.aiAlertSentAt : null,
    subscriptionId: typeof obj.subscriptionId === "string" && obj.subscriptionId ? obj.subscriptionId : null,
    subscriptionExpiresAt: typeof obj.subscriptionExpiresAt === "string" && obj.subscriptionExpiresAt ? obj.subscriptionExpiresAt : null,
    createdAt: typeof obj.createdAt === "string" && obj.createdAt ? obj.createdAt : nowIso,
    updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : nowIso
  };
}

export function requireEmailVault(env) {
  const store = resolveStore(env);
  if (!store) {
    throw Object.assign(new Error("State store is not configured."), { statusCode: 503, code: "store_required" });
  }
  const vault = resolveSecretVault(env, store);
  if (!vault) {
    throw Object.assign(
      new Error("SECRET_VAULT_KEY is required before storing mailbox credentials."),
      { statusCode: 503, code: "vault_required" }
    );
  }
  return { store, vault };
}

export function isEmailVaultReady(env) {
  const store = resolveStore(env);
  return Boolean(store && resolveSecretVault(env, store));
}

export async function listActiveEmailSourceTenants(env) {
  const store = resolveStore(env);
  if (!store) return [];
  const raw = await store.getJson(EMAIL_SOURCE_TENANTS_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => isPlainObject(item) && typeof item.orgId === "string");
}

async function registerTenantIndex(store, tenant) {
  const ctx = resolveTenantContext(tenant);
  const id = tenantIdString(ctx);
  const existing = await store.getJson(EMAIL_SOURCE_TENANTS_KEY);
  const list = Array.isArray(existing) ? existing.filter((item) => isPlainObject(item)) : [];
  if (list.some((item) => tenantIdString(item) === id)) return;
  list.push({ orgId: ctx.orgId, userId: ctx.userId, accountId: ctx.accountId });
  await store.putJson(EMAIL_SOURCE_TENANTS_KEY, list);
}

async function unregisterTenantIndex(store, tenant) {
  const id = tenantIdString(tenant);
  const existing = await store.getJson(EMAIL_SOURCE_TENANTS_KEY);
  if (!Array.isArray(existing)) return;
  const filtered = existing.filter((item) => isPlainObject(item) && tenantIdString(item) !== id);
  if (filtered.length !== existing.length) {
    await store.putJson(EMAIL_SOURCE_TENANTS_KEY, filtered);
  }
}

export async function listEmailSources(env, tenant) {
  const store = resolveStore(env);
  if (!store) return [];
  const raw = await store.getJson(sourcesKey(tenant));
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => isPlainObject(item) && item.id).map(sanitizeEmailSourceRecord);
}

export async function getEmailSource(env, sourceId, tenant) {
  const list = await listEmailSources(env, tenant);
  return list.find((item) => item.id === String(sourceId || "")) || null;
}

export async function upsertEmailSource(env, record, tenant) {
  const store = resolveStore(env);
  if (!store) throw Object.assign(new Error("State store is not configured."), { statusCode: 503 });
  const ctx = resolveTenantContext(tenant);
  const key = sourcesKey(ctx);
  const existing = await listEmailSources(env, ctx);
  const sanitized = sanitizeEmailSourceRecord({ ...record, updatedAt: new Date().toISOString() });
  const idx = existing.findIndex((item) => item.id === sanitized.id);
  const wasEmpty = existing.length === 0;
  const current = idx === -1 ? null : existing[idx];
  const saved = current
    ? sanitizeEmailSourceRecord({ ...current, ...sanitized, createdAt: current.createdAt })
    : sanitized;
  if (idx === -1) existing.push(saved);
  else existing[idx] = saved;
  await store.putJson(key, existing);
  if (wasEmpty) await registerTenantIndex(store, ctx);
  return saved;
}

export async function updateEmailSourceMetadata(env, sourceId, patch, tenant) {
  const store = resolveStore(env);
  if (!store) return null;
  const ctx = resolveTenantContext(tenant);
  const existing = await listEmailSources(env, ctx);
  const idx = existing.findIndex((item) => item.id === String(sourceId || ""));
  if (idx === -1) return null;
  const current = existing[idx];
  if (!current) return null;
  const updated = sanitizeEmailSourceRecord({
    ...current,
    ...(isPlainObject(patch) ? patch : {}),
    id: current.id,
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString()
  });
  existing[idx] = updated;
  await store.putJson(sourcesKey(ctx), existing);
  return updated;
}

export function sourceVaultScope(sourceId, tenant, name = "credentials") {
  return { tenant: resolveTenantContext(tenant), provider: "email-source", accountId: String(sourceId || ""), name };
}

export async function saveSourceCredentials(env, sourceId, creds, tenant) {
  const { vault } = requireEmailVault(env);
  await vault.setSecret(sourceVaultScope(sourceId, tenant, "credentials"), creds);
}

export async function getSourceCredentials(env, sourceId, tenant) {
  const store = resolveStore(env);
  const vault = store ? resolveSecretVault(env, store) : null;
  if (!vault) return null;
  return vault.getSecret(sourceVaultScope(sourceId, tenant, "credentials"));
}

export async function saveSourceWebhookSecret(env, sourceId, secret, tenant) {
  const { vault } = requireEmailVault(env);
  await vault.setSecret(sourceVaultScope(sourceId, tenant, "webhook-secret"), { secret: String(secret || "") });
}

export async function getSourceWebhookSecret(env, sourceId, tenant) {
  const store = resolveStore(env);
  const vault = store ? resolveSecretVault(env, store) : null;
  if (!vault) return "";
  const entry = await vault.getSecret(sourceVaultScope(sourceId, tenant, "webhook-secret"));
  return typeof entry?.secret === "string" ? entry.secret : "";
}

export async function deleteEmailSource(env, sourceId, tenant) {
  const store = resolveStore(env);
  if (!store) return false;
  const ctx = resolveTenantContext(tenant);
  const existing = await listEmailSources(env, ctx);
  const target = existing.find((item) => item.id === String(sourceId || ""));
  if (!target) return false;
  const remaining = existing.filter((item) => item.id !== target.id);
  await store.putJson(sourcesKey(ctx), remaining);
  if (remaining.length === 0) await unregisterTenantIndex(store, ctx);
  const vault = resolveSecretVault(env, store);
  if (vault && typeof vault.deleteSecret === "function") {
    await vault.deleteSecret(sourceVaultScope(target.id, ctx, "credentials")).catch(() => void 0);
    await vault.deleteSecret(sourceVaultScope(target.id, ctx, "webhook-secret")).catch(() => void 0);
  }
  if (typeof store.delete === "function") {
    await store.delete(buildCursorKey({ tenant: ctx, provider: target.connectorType, accountId: target.id })).catch(() => void 0);
  }
  return true;
}

export async function saveOAuthAppCredentials(env, provider, creds, tenant) {
  const key = String(provider || "").trim().toLowerCase();
  if (!OAUTH_PROVIDERS_LIST.includes(key)) {
    throw Object.assign(new Error(`Unsupported OAuth provider: ${provider}`), { statusCode: 400 });
  }
  const { vault } = requireEmailVault(env);
  const clientId = String(creds?.clientId || "").trim();
  const clientSecret = String(creds?.clientSecret || "").trim();
  if (!clientId) throw Object.assign(new Error("clientId is required"), { statusCode: 400 });
  const tenantId = key === "ms_graph" ? normalizeMicrosoftTenantId(creds?.tenantId) : "";
  await vault.setSecret(
    { tenant: resolveTenantContext(tenant), provider: "oauth-app", accountId: key, name: "app" },
    { clientId, clientSecret, ...(tenantId ? { tenantId } : {}) }
  );
}

export async function clearOAuthAppCredentials(env, provider, tenant) {
  const key = String(provider || "").trim().toLowerCase();
  const { vault } = requireEmailVault(env);
  await vault.deleteSecret({ tenant: resolveTenantContext(tenant), provider: "oauth-app", accountId: key, name: "app" });
}

export async function getMaskedOAuthAppSummary(env, tenant) {
  const store = resolveStore(env);
  const vault = store ? resolveSecretVault(env, store) : null;
  const ctx = resolveTenantContext(tenant);
  const out = {};
  for (const provider of OAUTH_PROVIDERS_LIST) {
    const cfg = await resolveOAuthAppConfig(env, vault, provider, ctx);
    out[provider] = {
      configured: Boolean(cfg.clientId),
      source: cfg.source,
      hasSecret: Boolean(cfg.clientSecret),
      clientIdPreview: cfg.clientId ? `${cfg.clientId.slice(0, 6)}…` : "",
      ...(cfg.tenantId ? { tenantId: cfg.tenantId } : {}),
      ...(cfg.tenantIdError ? { tenantIdError: cfg.tenantIdError } : {})
    };
  }
  return out;
}

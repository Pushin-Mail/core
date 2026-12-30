import { resolveTenantContext } from "./context.js";
import { getErrorMessage } from "./errors.js";
import { getOrgPolicy, resolveEffectiveSettings } from "./org-policy.js";
import { normalizeRuleList } from "./rules.js";
import { resolveSecretVault } from "./secret-vault.js";
import { dispatchNotifications, getSettings } from "./settings.js";
import { resolveStore } from "./store.js";
import { createStoreBackedDedupeStore, createStoreBackedSyncCursorStore } from "./sync-stores.js";
import { triageEnvelope } from "./triage.js";
import {
  listActiveEmailSourceTenants,
  listEmailSources,
  normalizeFolders,
  saveSourceWebhookSecret,
  sourceVaultScope,
  updateEmailSourceMetadata
} from "./email-sources.js";
import { createOAuthTokenManager } from "../connectors/oauth.js";
import { createGmailConnector } from "../connectors/email/gmail.js";
import { createMsGraphConnector } from "../connectors/email/ms-graph.js";
import { createJmapConnector } from "../connectors/email/jmap.js";
import { createZohoConnector } from "../connectors/email/zoho.js";
import { createImapConnector } from "../connectors/email/imap.js";
import { generateRandomNonce, getOAuthEndpoints, resolveOAuthAppConfig } from "../connectors/email/oauth-flow.js";
import { detectRuntime } from "./update-adapters.js";

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

const RULE_LIST_KEYS = [
  "alwaysUrgentSenders",
  "neverUrgentSenders",
  "alwaysUrgentConversations",
  "ignoreConversations",
  "urgentKeywords",
  "ignoreKeywords"
];

export function sanitizeSourceErrorText(raw) {
  return String(raw || "Sync failed")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/Zoho-oauthtoken\s+[A-Za-z0-9._~+/=-]+/gi, "Zoho-oauthtoken [redacted]")
    .replace(/(AUTHENTICATE\s+XOAUTH2)\s+\S+/gi, "$1 [redacted]")
    .replace(/(LOGIN\s+)(?:"(?:\\.|[^"\\])*"|\S+)\s+(?:"(?:\\.|[^"\\])*"|\S+)/gi, "$1[redacted] [redacted]")
    .replace(/("(?:access_token|accessToken|refresh_token|refreshToken|client_secret|clientSecret|password|appPassword|app_password|secret|token|authorization)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/\b(access_token|accessToken|refresh_token|refreshToken|client_secret|clientSecret|password|appPassword|app_password|token|secret|authorization)\s*([=:])\s*([^\s&,"']+)/gi, "$1$2[redacted]")
    .slice(0, 260);
}

export function classifySourceError(err) {
  const message = sanitizeSourceErrorText(getErrorMessage(err));
  const code = err && typeof err === "object" && "code" in err ? String(err.code || "") : "";
  const statusCode = err && typeof err === "object" && "statusCode" in err ? Number(err.statusCode || 0) : 0;
  if (
    code === "auth_expired"
    || statusCode === 401
    || /invalid_grant|InvalidAuthenticationToken|AUTHENTICATIONFAILED|invalid_oauth|invalid_token|credentials not found|refresh token missing|unauthorized/i.test(message)
  ) {
    return { status: "auth_expired", terminal: true, message };
  }
  if (code === "rate_limited" || statusCode === 429 || /rate.?limit|quota|too many requests/i.test(message)) {
    return { status: "rate_limited", terminal: false, message };
  }
  return { status: "error", terminal: false, message };
}

export function isPublicHttpsOrigin(origin) {
  try {
    const parsed = new URL(String(origin || "").trim());
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]" && !host.endsWith(".local");
  } catch {
    return false;
  }
}

export function buildEffectiveAccountSettings(baseSettings, source, orgPolicy) {
  const base = isPlainObject(baseSettings) ? baseSettings : {};
  const baseRules = isPlainObject(base.rules) ? base.rules : {};
  const merged = { ...base };
  if (isPlainObject(source?.rulesOverride)) {
    const nextRules = { ...baseRules };
    for (const key of RULE_LIST_KEYS) {
      if (source.rulesOverride[key] !== undefined) {
        nextRules[key] = normalizeRuleList(source.rulesOverride[key]);
      }
    }
    if (isPlainObject(source.rulesOverride.quietHours)) {
      nextRules.quietHours = {
        ...(isPlainObject(baseRules.quietHours) ? baseRules.quietHours : {}),
        ...source.rulesOverride.quietHours
      };
    }
    merged.rules = nextRules;
  }
  if (isPlainObject(source?.promptProfileOverride)) {
    merged.promptProfile = source.promptProfileOverride;
    merged.preferPromptProfile = true;
  }
  if (isPlainObject(orgPolicy) && isPlainObject(orgPolicy.orgLockedPolicies)) {
    return resolveEffectiveSettings({
      baseSettings: base,
      orgDefaults: isPlainObject(orgPolicy.orgDefaults) ? orgPolicy.orgDefaults : {},
      userOverrides: merged,
      orgLockedPolicies: orgPolicy.orgLockedPolicies
    });
  }
  return merged;
}

export async function createConnectorForSource(source, env, deps = {}) {
  const store = resolveStore(env);
  const vault = deps.vault || (store ? resolveSecretVault(env, store) : null);
  if (!vault) {
    throw Object.assign(
      new Error("SECRET_VAULT_KEY is required to access mailbox credentials."),
      { statusCode: 503, code: "vault_required" }
    );
  }
  const tenant = resolveTenantContext(deps.tenant || source.tenant);
  const cursorStore = deps.cursorStore || (store ? createStoreBackedSyncCursorStore(store) : null);
  const fetchImpl = deps.fetch || globalThis.fetch;
  const maxBodyLength = Number(deps.maxBodyLength) || 2000;
  const folders = normalizeFolders(source.folders);
  const credScope = sourceVaultScope(source.id, tenant, "credentials");

  const makeOAuthManager = async (provider) => {
    const isMsPublicClient = provider === "ms_graph" && ["oauth_device_code", "oauth_native"].includes(source.authMode);
    const appCfg = await resolveOAuthAppConfig(env, vault, provider, tenant, { allowBuiltIn: isMsPublicClient });
    const endpoints = getOAuthEndpoints(provider, source.region || "com");
    const isPublicClient = isMsPublicClient || source.authMode === "oauth_native";
    const resolveMsTokenUrl = (existing) => {
      const hasStoredTenant = typeof existing?.tenantId === "string" && existing.tenantId.trim().length > 0;
      if (hasStoredTenant) {
        return getOAuthEndpoints("ms_graph", "com", { tenantId: existing.tenantId }).tokenUrl;
      }
      if (existing?.clientId) {
        return getOAuthEndpoints("ms_graph", "com").tokenUrl;
      }
      if (appCfg.tenantIdError) {
        throw Object.assign(new Error(appCfg.tenantIdError), { statusCode: 400 });
      }
      return getOAuthEndpoints("ms_graph", "com", { tenantId: appCfg.tenantId || "" }).tokenUrl;
    };
    return createOAuthTokenManager({
      vault,
      scope: credScope,
      tokenUrl: endpoints.tokenUrl,
      ...(provider === "ms_graph" ? { resolveTokenUrl: resolveMsTokenUrl } : {}),
      clientId: appCfg.clientId,
      clientSecret: isPublicClient ? "" : appCfg.clientSecret,
      fetch: fetchImpl
    });
  };

  if (source.connectorType === "gmail") {
    return createGmailConnector({
      tokenManager: await makeOAuthManager("gmail"),
      cursorStore,
      tenant,
      accountId: source.id,
      labelIds: folders,
      fetch: fetchImpl,
      maxBodyLength
    });
  }
  if (source.connectorType === "ms_graph") {
    const webhookSecret = await vault.getSecret(sourceVaultScope(source.id, tenant, "webhook-secret")).catch(() => null);
    return createMsGraphConnector({
      tokenManager: await makeOAuthManager("ms_graph"),
      cursorStore,
      tenant,
      accountId: source.id,
      folders,
      clientState: typeof webhookSecret?.secret === "string" ? webhookSecret.secret : "",
      fetch: fetchImpl,
      maxBodyLength
    });
  }
  if (source.connectorType === "zoho") {
    return createZohoConnector({
      tokenManager: await makeOAuthManager("zoho"),
      region: source.region || "com",
      cursorStore,
      tenant,
      accountId: source.id,
      folders,
      fetch: fetchImpl,
      maxBodyLength
    });
  }
  if (source.connectorType === "jmap") {
    const isOAuth = source.authMode === "oauth_pkce" || source.authMode === "oauth_native";
    const stored = isOAuth ? null : await vault.getSecret(credScope);
    const staticToken = String(stored?.accessToken || stored?.token || stored?.password || "");
    return createJmapConnector({
      origin: source.origin || "https://api.fastmail.com",
      token: staticToken,
      tokenManager: isOAuth ? await makeOAuthManager("fastmail") : null,
      cursorStore,
      tenant,
      accountId: source.id,
      folders,
      fetch: fetchImpl,
      maxBodyLength
    });
  }
  if (source.connectorType === "imap") {
    const transportFactory = deps.imapTransportFactory || env?.IMAP_TRANSPORT_FACTORY;
    if (typeof transportFactory !== "function") {
      throw Object.assign(new Error("IMAP transport is unavailable on this runtime."), { statusCode: 501 });
    }
    return createImapConnector({
      host: source.host,
      port: source.port || 993,
      tls: source.tls !== false,
      user: source.email,
      vault,
      vaultScope: credScope,
      mailbox: folders[0] || "INBOX",
      folders,
      transportFactory,
      cursorStore,
      tenant,
      accountId: source.id,
      maxBodyLength
    });
  }
  throw new Error(`Unsupported email connector type: ${source.connectorType}`);
}

async function tryDisconnect(connector, keepConnected) {
  if (!keepConnected && typeof connector?.disconnect === "function") {
    await connector.disconnect().catch(() => void 0);
  }
}

export async function bootstrapEmailSource(source, env, deps = {}) {
  const tenant = resolveTenantContext(deps.tenant);
  const connector = deps.connector || await createConnectorForSource(source, env, { ...deps, tenant });
  let cursor;
  let subscriptionPatch = {};
  try {
    cursor = await connector.bootstrapCursor();
    if (source.connectorType === "ms_graph" && isPublicHttpsOrigin(deps.publicOrigin) && typeof connector.ensureSubscription === "function") {
      try {
        const clientState = generateRandomNonce(24);
        await saveSourceWebhookSecret(env, source.id, clientState, tenant);
        const webhookConnector = deps.connector || await createConnectorForSource(source, env, { ...deps, tenant });
        const notificationUrl = `${String(deps.publicOrigin).replace(/\/+$/, "")}/sources/webhook/ms-graph/${encodeURIComponent(source.id)}`;
        const sub = await webhookConnector.ensureSubscription({ notificationUrl });
        if (sub?.id) {
          subscriptionPatch = {
            subscriptionId: String(sub.id),
            subscriptionExpiresAt: String(sub.expirationDateTime || "")
          };
          await updateEmailSourceMetadata(env, source.id, subscriptionPatch, tenant);
        }
      } catch {
        void 0;
      }
    }
  } finally {
    await tryDisconnect(connector, false);
  }
  return { cursor, ...subscriptionPatch };
}

export async function dryRunEmailSource(source, env, deps = {}) {
  const tenant = resolveTenantContext(deps.tenant);
  const baseSettings = deps.settings || await getSettings(env, tenant);
  const orgPolicy = deps.orgPolicy !== undefined ? deps.orgPolicy : await getOrgPolicy(env, tenant.orgId);
  const effectiveSettings = buildEffectiveAccountSettings(baseSettings, source, orgPolicy);
  const connector = deps.connector || await createConnectorForSource(source, env, { ...deps, tenant, maxBodyLength: effectiveSettings.maxBodyLength });
  const triageFn = deps.triageFn || triageEnvelope;
  let envelopes;
  try {
    envelopes = await connector.fetchRecent(Number(deps.limit) || 3);
  } finally {
    await tryDisconnect(connector, false);
  }
  const emails = [];
  for (const envelope of envelopes) {
    const result = await triageFn(
      { ...envelope, accountId: source.id },
      env,
      { dryRun: true, tenant, settings: effectiveSettings }
    );
    emails.push({
      from: envelope.from || "",
      subject: envelope.subject || "(No Subject)",
      date: envelope.date || "",
      triage: {
        is_urgent: result.is_urgent,
        account_type: result.account_type,
        priority: result.priority,
        reason: result.reason,
        source: result._meta?.source || "ai"
      }
    });
  }
  return { sourceId: source.id, count: emails.length, emails };
}

async function sendReconnectAlert(env, source, message, tenant, deps) {
  const dispatch = deps.dispatchNotifications || dispatchNotifications;
  try {
    await dispatch(env, {
      title: `Reconnect Mailbox: ${source.label}`,
      message: `${message}. Open Settings -> Sign In to Email to reconnect.`,
      priority: 1,
      accountType: "AUTOMATED",
      groupKey: `source-auth:${source.id}`
    }, { tenant });
  } catch {
    void 0;
  }
}

export async function syncEmailSource(source, env, deps = {}) {
  const tenant = resolveTenantContext(deps.tenant);
  if (!deps.force && (source.paused || source.status === "auth_expired")) {
    return { sourceId: source.id, skipped: true, newCount: 0 };
  }
  const store = resolveStore(env);
  const dedupeStore = deps.dedupeStore || env?.DEDUPE_STORE || (store ? createStoreBackedDedupeStore(store) : null);
  const baseSettings = deps.settings || await getSettings(env, tenant);
  const orgPolicy = deps.orgPolicy !== undefined ? deps.orgPolicy : await getOrgPolicy(env, tenant.orgId);
  const effectiveSettings = buildEffectiveAccountSettings(baseSettings, source, orgPolicy);
  const triageFn = deps.triageFn || triageEnvelope;
  const dispatch = deps.dispatchNotifications || dispatchNotifications;
  const nowMs = typeof deps.now === "number" ? deps.now : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let connector = null;

  try {
    connector = deps.connector || await createConnectorForSource(source, env, { ...deps, tenant, maxBodyLength: effectiveSettings.maxBodyLength });
    let result;
    if (source.connectorType === "gmail") result = await connector.syncHistory();
    else if (source.connectorType === "ms_graph") result = await connector.syncDelta();
    else if (source.connectorType === "jmap") result = await connector.syncChanges();
    else result = await connector.syncNew();

    const envelopes = Array.isArray(result?.envelopes) ? result.envelopes : [];
    let processed = 0;
    for (const envelope of envelopes) {
      const tagged = { ...envelope, accountId: source.id };
      let marked = false;
      if (dedupeStore && tagged.messageId) {
        const isDup = await dedupeStore.checkAndMark({ tenant, accountId: source.id, messageId: tagged.messageId });
        if (isDup) continue;
        marked = true;
      }
      try {
        await triageFn(tagged, env, { tenant, settings: effectiveSettings, dispatchNotifications: dispatch });
        processed++;
      } catch (triageErr) {
        if (marked && typeof dedupeStore?.delete === "function") {
          await dedupeStore.delete({ tenant, accountId: source.id, messageId: tagged.messageId }).catch(() => void 0);
        }
        throw triageErr;
      }
    }

    const patch = {};
    if (source.connectorType === "ms_graph" && source.subscriptionId && source.subscriptionExpiresAt) {
      const expiresMs = Date.parse(source.subscriptionExpiresAt);
      if (Number.isFinite(expiresMs) && expiresMs - nowMs <= TWELVE_HOURS_MS && typeof connector.renewSubscription === "function") {
        try {
          const renewed = await connector.renewSubscription(source.subscriptionId);
          if (renewed?.expirationDateTime) patch.subscriptionExpiresAt = String(renewed.expirationDateTime);
        } catch {
          void 0;
        }
      }
    }

    const needsWrite = processed > 0
      || source.status !== "connected"
      || Boolean(source.lastError)
      || Object.keys(patch).length > 0;
    if (needsWrite) {
      await updateEmailSourceMetadata(env, source.id, {
        ...patch,
        status: "connected",
        lastSuccessAt: nowIso,
        lastError: null,
        authAlertSentAt: null
      }, tenant);
    }
    return { sourceId: source.id, skipped: false, newCount: processed };
  } catch (err) {
    const classified = classifySourceError(err);
    if (classified.terminal) {
      const firstAlert = !source.authAlertSentAt;
      await updateEmailSourceMetadata(env, source.id, {
        status: "auth_expired",
        paused: true,
        lastError: classified.message,
        authAlertSentAt: source.authAlertSentAt || nowIso
      }, tenant);
      if (firstAlert) await sendReconnectAlert(env, source, classified.message, tenant, deps);
    } else if (source.status !== classified.status || source.lastError !== classified.message) {
      await updateEmailSourceMetadata(env, source.id, {
        status: classified.status,
        lastError: classified.message
      }, tenant);
    }
    return { sourceId: source.id, skipped: false, newCount: 0, error: classified.message, status: classified.status };
  } finally {
    await tryDisconnect(connector, Boolean(deps.keepConnected));
  }
}

export async function runScheduledEmailSync(env, deps = {}) {
  const tenants = deps.tenantFilter
    ? [resolveTenantContext(deps.tenantFilter)]
    : await listActiveEmailSourceTenants(env);
  if (tenants.length === 0) {
    return { tenants: 0, checked: 0, synced: 0, skipped: 0, errors: 0 };
  }
  const runtime = detectRuntime(env);
  const nowMs = typeof deps.now === "number" ? deps.now : Date.now();
  const currentMinute = Math.floor(nowMs / 60000);
  let checked = 0;
  let synced = 0;
  let skipped = 0;
  let errors = 0;

  for (const tenant of tenants) {
    const sources = await listEmailSources(env, tenant);
    const tasks = sources.map(async (source) => {
      if (source.paused || source.status === "auth_expired") {
        skipped++;
        return;
      }
      if (source.providerId === "proton_bridge" && runtime !== "node") {
        skipped++;
        return;
      }
      const interval = Math.max(1, Number(source.pollIntervalMinutes) || 2);
      if (!deps.force && interval > 2 && currentMinute % interval !== 0) {
        skipped++;
        return;
      }
      checked++;
      const res = await syncEmailSource(source, env, { ...deps, tenant, now: nowMs });
      if (res.error) errors++;
      else if (res.skipped) skipped++;
      else synced++;
    });
    await Promise.allSettled(tasks);
  }
  return { tenants: tenants.length, checked, synced, skipped, errors };
}

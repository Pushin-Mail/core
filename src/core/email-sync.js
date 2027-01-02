import { getConfiguredModels } from "./config.js";
import { resolveTenantContext, tenantScopeKey } from "./context.js";
import { getErrorMessage } from "./errors.js";
import { getOrgPolicy, resolveEffectiveSettings } from "./org-policy.js";
import { normalizeRuleList } from "./rules.js";
import { resolveSecretVault } from "./secret-vault.js";
import { dispatchNotifications, getSettings } from "./settings.js";
import { resolveStore } from "./store.js";
import { createDeferrableCursorStore, createStoreBackedDedupeStore, createStoreBackedSyncCursorStore } from "./sync-stores.js";
import { triageEnvelope } from "./triage.js";
import { collectEnvAiSecrets, recordAiFailure, recordAiRecovery } from "./ai-outage.js";
import { getActiveBoxCategories, isBoxProfile } from "./prompt-profile.js";
import { redactAiSecrets } from "../providers/errors.js";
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
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const AI_RETRY_WINDOW_MS = 7 * ONE_DAY_MS;
const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_CONSECUTIVE_AI_FAILURES = 3;
const SYNC_IN_FLIGHT_LIMIT_MS = 15 * 60 * 1000;
const DEDUPE_TTL_MS = AI_RETRY_WINDOW_MS + ONE_DAY_MS;
export const PREVIEW_MAX_EMAILS = 3;
export const BUILTIN_PREVIEW_SAMPLES = [
  {
    from: "client@acme.example",
    subject: "Re: Invoice issue — need help today",
    date: "2026-01-15T10:15:00Z",
    bodyText: "We were double-charged on invoice #4821 and our account manager has not replied yet. Please fix this today."
  },
  {
    from: "shipping@parcel.example",
    subject: "Your package is out for delivery today",
    date: "2026-01-15T11:30:00Z",
    bodyText: "Track #1Z999AA10123456784 is on the delivery truck and will arrive today between 2pm and 6pm."
  },
  {
    from: "news@digest.example",
    subject: "Weekly product roundup & 20% off",
    date: "2026-01-15T12:00:00Z",
    bodyText: "Top stories from this week plus a limited-time coupon code. Unsubscribe anytime."
  }
];
const inFlightSyncs = new Map();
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
  return redactAiSecrets(String(raw || "Sync failed"))
    .replace(/Zoho-oauthtoken\s+[A-Za-z0-9._~+/=-]+/gi, "Zoho-oauthtoken [redacted]")
    .replace(/(AUTHENTICATE\s+XOAUTH2)\s+\S+/gi, "$1 [redacted]")
    .replace(/(LOGIN\s+)(?:"(?:\\.|[^"\\])*"|\S+)\s+(?:"(?:\\.|[^"\\])*"|\S+)/gi, "$1[redacted] [redacted]")
    .replace(/("(?:password|appPassword|app_password|client_secret|clientSecret)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/\b(password|appPassword|app_password|client_secret|clientSecret)\s*([=:])\s*([^\s&,"']+)/gi, "$1$2[redacted]")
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

const isAiFailure = (err) => Boolean(err && typeof err === "object" && "code" in err && err.code === "ai_unavailable");

export function isSyncBlocked(source) {
  const blocked = Boolean(source.paused || source.status === "auth_expired");
  return blocked && !(source.status === "auth_expired" && String(source.lastError || "").startsWith("All models failed"));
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
  const baseCursorStore = deps.cursorStore || (store ? createStoreBackedSyncCursorStore(store) : null);
  const cursorStore = baseCursorStore ? createDeferrableCursorStore(baseCursorStore) : null;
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

  const withCursorStage = (connector) => Object.assign(connector, { cursorStage: cursorStore });

  if (source.connectorType === "gmail") {
    return withCursorStage(createGmailConnector({
      tokenManager: await makeOAuthManager("gmail"),
      cursorStore,
      tenant,
      accountId: source.id,
      labelIds: folders,
      fetch: fetchImpl,
      maxBodyLength
    }));
  }
  if (source.connectorType === "ms_graph") {
    const webhookSecret = await vault.getSecret(sourceVaultScope(source.id, tenant, "webhook-secret")).catch(() => null);
    return withCursorStage(createMsGraphConnector({
      tokenManager: await makeOAuthManager("ms_graph"),
      cursorStore,
      tenant,
      accountId: source.id,
      folders,
      clientState: typeof webhookSecret?.secret === "string" ? webhookSecret.secret : "",
      fetch: fetchImpl,
      maxBodyLength
    }));
  }
  if (source.connectorType === "zoho") {
    return withCursorStage(createZohoConnector({
      tokenManager: await makeOAuthManager("zoho"),
      region: source.region || "com",
      cursorStore,
      tenant,
      accountId: source.id,
      folders,
      fetch: fetchImpl,
      maxBodyLength
    }));
  }
  if (source.connectorType === "jmap") {
    const isOAuth = source.authMode === "oauth_pkce" || source.authMode === "oauth_native";
    const stored = isOAuth ? null : await vault.getSecret(credScope);
    const staticToken = String(stored?.accessToken || stored?.token || stored?.password || "");
    return withCursorStage(createJmapConnector({
      origin: source.origin || "https://api.fastmail.com",
      token: staticToken,
      tokenManager: isOAuth ? await makeOAuthManager("fastmail") : null,
      cursorStore,
      tenant,
      accountId: source.id,
      folders,
      fetch: fetchImpl,
      maxBodyLength
    }));
  }
  if (source.connectorType === "imap") {
    const transportFactory = deps.imapTransportFactory || env?.IMAP_TRANSPORT_FACTORY;
    if (typeof transportFactory !== "function") {
      throw Object.assign(new Error("IMAP transport is unavailable on this runtime."), { statusCode: 501 });
    }
    return withCursorStage(createImapConnector({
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
    }));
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

function resolvePreviewBoxLabel(result, activeProfile) {
  if (result._meta?.source === "rule") {
    return `Rule: ${result._meta.matchedRule?.rule || "rule"}`;
  }
  if (result._meta?.unmatched === true) {
    return "Don't notify me about";
  }
  const catId = result.category_id;
  if (catId === "dont_notify") return "Don't notify me about";
  if (isBoxProfile(activeProfile)) {
    const { inclusions, exclusion } = getActiveBoxCategories(activeProfile);
    if (catId) {
      const hit = inclusions.find((c) => c.id === catId);
      if (hit) return hit.label;
      if (exclusion && exclusion.id === catId) return exclusion.label;
    }
  } else if (activeProfile && Array.isArray(activeProfile.categories) && catId) {
    const hit = activeProfile.categories.find((c) => c && c.id === catId);
    if (hit?.label) return hit.label;
  }
  return catId || (result.is_urgent ? "Notify me about" : "Don't notify me about");
}

function resolvePreviewReason(result) {
  if (result._meta?.unmatched === true) return "nothing matched";
  return String(result.reason || "");
}

export async function previewEmailBoxes(source, env, deps = {}) {
  const tenant = resolveTenantContext(deps.tenant);
  const rawLimit = Number(deps.limit);
  const cap = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(PREVIEW_MAX_EMAILS, Math.floor(rawLimit)))
    : PREVIEW_MAX_EMAILS;
  const baseSettings = deps.settings || await getSettings(env, tenant);
  const unsavedSettings = {
    ...baseSettings,
    ...(deps.promptProfile === null ? { promptProfile: null } : (isPlainObject(deps.promptProfile) ? { promptProfile: deps.promptProfile } : {})),
    ...(typeof deps.preferPromptProfile === "boolean" ? { preferPromptProfile: deps.preferPromptProfile } : {}),
    ...(typeof deps.urgencyPrompt === "string" ? { urgencyPrompt: deps.urgencyPrompt } : {})
  };
  const orgPolicy = deps.orgPolicy !== undefined ? deps.orgPolicy : await getOrgPolicy(env, tenant.orgId);
  const effectiveSettings = buildEffectiveAccountSettings(unsavedSettings, source, orgPolicy);
  const overriddenBySourceProfile = Boolean(isPlainObject(source?.promptProfileOverride));
  const configuredModels = getConfiguredModels(env, effectiveSettings);
  const modelCount = Math.max(1, configuredModels.length);
  const cascadeEnabled = Boolean(effectiveSettings.cascade?.enabled);
  const triageFn = deps.triageFn || triageEnvelope;
  const usedSamples = !source;
  let envelopes;
  if (usedSamples) {
    envelopes = BUILTIN_PREVIEW_SAMPLES.slice(0, cap);
  } else {
    const connector = deps.connector || await createConnectorForSource(source, env, { ...deps, tenant, maxBodyLength: effectiveSettings.maxBodyLength });
    try {
      const fetched = await connector.fetchRecent(cap);
      envelopes = Array.isArray(fetched) ? fetched.slice(0, cap) : [];
    } finally {
      await tryDisconnect(connector, false);
    }
  }
  const secrets = collectEnvAiSecrets(env, effectiveSettings);
  const emails = [];
  for (const envelope of envelopes) {
    try {
      const safeOptions = {
        ...(deps.triageOptions || {}),
        dryRun: true,
        trackOutage: false,
        skipLiveSelection: true,
        tenant,
        settings: effectiveSettings,
        dispatchNotifications: undefined
      };
      const result = await triageFn(
        source ? { ...envelope, accountId: source.id } : { source: { kind: "email", provider: "preview" }, ...envelope },
        env,
        safeOptions
      );
      emails.push({
        ok: true,
        from: envelope.from || "",
        subject: envelope.subject || "(No Subject)",
        date: envelope.date || "",
        box: resolvePreviewBoxLabel(result, effectiveSettings.promptProfile),
        wouldAlert: Boolean(result.is_urgent && !result._meta?.suppressedByQuietHours),
        isUrgent: Boolean(result.is_urgent),
        suppressedByQuietHours: Boolean(result._meta?.suppressedByQuietHours),
        priority: result.priority,
        categoryId: result.category_id,
        unmatched: Boolean(result._meta?.unmatched),
        reason: resolvePreviewReason(result),
        source: result._meta?.source || "ai",
        model: result._meta?.model || "",
        escalated: Boolean(result._meta?.cascade?.escalated)
      });
    } catch (err) {
      emails.push({
        ok: false,
        from: envelope.from || "",
        subject: envelope.subject || "(No Subject)",
        date: envelope.date || "",
        error: redactAiSecrets(getErrorMessage(err), secrets)
      });
    }
  }
  const decisionCallCap = cascadeEnabled ? envelopes.length : 0;
  return {
    sourceId: source ? source.id : null,
    usedSamples,
    maxEmails: PREVIEW_MAX_EMAILS,
    emailCount: envelopes.length,
    modelCount,
    decisionCallCap,
    aiCallCap: envelopes.length * modelCount + decisionCallCap,
    overriddenBySourceProfile,
    count: emails.length,
    emails
  };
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

const syncKey = (tenant, sourceId) => tenantScopeKey(tenant, "sync", sourceId);

export function isSyncInFlight(tenant, sourceId) {
  const running = inFlightSyncs.get(syncKey(tenant, sourceId)) || [];
  return [...running].some((sync) => Date.now() - sync.activeAt < SYNC_IN_FLIGHT_LIMIT_MS);
}

export async function syncEmailSource(inputSource, env, deps = {}) {
  const key = syncKey(deps.tenant, inputSource.id);
  const sync = { activeAt: Date.now() };
  const running = inFlightSyncs.get(key) || new Set();
  inFlightSyncs.set(key, running.add(sync));
  try {
    return await runSourceSync(inputSource, env, deps, sync);
  } finally {
    running.delete(sync);
    if (running.size === 0) inFlightSyncs.delete(key);
  }
}

async function runSourceSync(inputSource, env, deps, sync) {
  const tenant = resolveTenantContext(deps.tenant);
  const stored = deps.keepConnected ? (await listEmailSources(env, tenant)).find((item) => item.id === inputSource.id) : null;
  const source = stored || inputSource;
  if (!deps.force && isSyncBlocked(source)) {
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
  const healing = Boolean(source.paused) && !isSyncBlocked(source);
  let connector = null;
  let cursorStage = null;
  let holdCursor = false;

  try {
    connector = deps.connector || await createConnectorForSource(source, env, { ...deps, tenant, maxBodyLength: effectiveSettings.maxBodyLength });
    cursorStage = Object(connector).cursorStage || null;
    cursorStage?.begin();
    const stale = !(nowMs - Date.parse(source.aiLastFailureAt || "") < ONE_DAY_MS);
    const failingSince = (!stale && source.aiFailingSince) || nowIso;
    const canRetry = Boolean(cursorStage) && nowMs - Date.parse(failingSince) < AI_RETRY_WINDOW_MS;
    let result;
    if (source.connectorType === "gmail") result = await connector.syncHistory();
    else if (source.connectorType === "ms_graph") result = await connector.syncDelta();
    else if (source.connectorType === "jmap") result = await connector.syncChanges();
    else result = await connector.syncNew();

    const envelopes = Array.isArray(result?.envelopes) ? result.envelopes : [];
    let processed = 0;
    const aiFailures = [];
    let aiSucceeded = false;
    let retryableFailure = false;
    let consecutiveOutages = 0;
    for (const envelope of envelopes) {
      sync.activeAt = Date.now();
      const tagged = { ...envelope, accountId: source.id };
      const scope = dedupeStore && tagged.messageId ? { tenant, accountId: source.id, messageId: tagged.messageId } : null;
      let claimedByDispatch = false;
      const dispatchOnce = async (dispatchEnv, payload, options) => {
        if (!scope) return dispatch(dispatchEnv, payload, options);
        if (await dedupeStore.checkAndMark(scope, DEDUPE_TTL_MS).catch(() => false)) return { total: 0, sent: 0, failed: 0, skipped: 0, results: [] };
        claimedByDispatch = true;
        return dispatch(dispatchEnv, payload, options);
      };
      try {
        if (scope && await dedupeStore.has(scope)) continue;
        const result = await triageFn(tagged, env, { tenant, settings: effectiveSettings, dispatchNotifications: dispatchOnce, dispatchSystemNotifications: dispatch, trackOutage: false });
        if (scope && !claimedByDispatch) await dedupeStore.mark(scope, DEDUPE_TTL_MS).catch(() => void 0);
        processed++;
        const resultMeta = Object(result)._meta || {};
        if (resultMeta.source === "fallback") {
          aiFailures.push({
            provider: String(resultMeta.provider || effectiveSettings.aiProvider || "cloudflare"),
            message: sanitizeSourceErrorText(resultMeta.aiError?.detail || resultMeta.aiError?.summary || "AI unavailable"),
            aiFailure: resultMeta.aiError || null,
            err: null
          });
        } else {
          aiSucceeded ||= resultMeta.source !== "rule";
          consecutiveOutages = 0;
        }
      } catch (triageErr) {
        if (claimedByDispatch) await dedupeStore.delete(scope).catch(() => void 0);
        if (!isAiFailure(triageErr)) throw triageErr;
        aiFailures.push({
          provider: String(Object(triageErr).provider),
          message: getErrorMessage(triageErr),
          aiFailure: Object(triageErr).aiFailure || null,
          err: triageErr
        });
        if (!Object(triageErr).retryable) continue;
        retryableFailure = true;
        holdCursor ||= canRetry;
        if (Object(triageErr).providerWide && ++consecutiveOutages >= MAX_CONSECUTIVE_AI_FAILURES && canRetry) break;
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

    const aiFailure = aiFailures.at(-1);
    const hasAiState = Boolean(source.aiFailingSince || source.aiAlertSentAt);
    if (aiFailure) {
      const willRetry = retryableFailure && canRetry;
      if (retryableFailure) {
        if (source.aiFailingSince !== failingSince) patch.aiFailingSince = failingSince;
        if (!(nowMs - Date.parse(source.aiLastFailureAt || "") < ONE_HOUR_MS)) patch.aiLastFailureAt = nowIso;
      }
      const nextLastError = sanitizeSourceErrorText(aiFailure.message);
      if (!String(source.lastError || "").startsWith("All models failed") && source.lastError !== nextLastError) {
        patch.lastError = nextLastError;
      }
      const failureError = aiFailure.err || Object.assign(new Error(aiFailure.message), {
        provider: aiFailure.provider,
        aiFailure: aiFailure.aiFailure
      });
      const messageAlertSuppressed = nowMs - Date.parse(source.aiAlertSentAt || "") < ONE_DAY_MS;
      const outcome = await recordAiFailure(env, failureError, effectiveSettings, {
        tenant,
        now: nowMs,
        sourceLabel: source.label,
        willRetry,
        skipMessageAlert: messageAlertSuppressed,
        dispatchNotifications: dispatch
      });
      if (outcome.alerted) patch.aiAlertSentAt = nowIso;
    } else if (aiSucceeded) {
      const recovered = await recordAiRecovery(env, effectiveSettings.aiProvider || env?.AI_PROVIDER || "cloudflare", effectiveSettings, {
        tenant,
        now: nowMs,
        dispatchNotifications: dispatch
      });
      if (hasAiState) {
        Object.assign(patch, {
          aiFailingSince: null,
          aiLastFailureAt: null,
          ...((recovered.transitioned || !(nowMs - Date.parse(source.aiAlertSentAt || "") < ONE_DAY_MS)) ? { aiAlertSentAt: null } : {})
        });
      }
    }
    const keepAiError = Boolean(aiFailure) || (!aiSucceeded && hasAiState);
    if (healing) patch.paused = false;
    if (holdCursor) cursorStage?.discard();
    else await cursorStage?.commit();

    const needsWrite = processed > 0
      || source.status !== "connected"
      || (Boolean(source.lastError) && !keepAiError)
      || Object.keys(patch).length > 0;
    if (needsWrite) {
      await updateEmailSourceMetadata(env, source.id, {
        status: "connected",
        lastSuccessAt: nowIso,
        ...(keepAiError ? {} : { lastError: null }),
        authAlertSentAt: null,
        ...patch
      }, tenant);
    }
    return { sourceId: source.id, skipped: false, newCount: processed };
  } catch (err) {
    if (holdCursor) cursorStage?.discard();
    else await cursorStage?.commit().catch(() => void 0);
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
    } else if (healing || source.status !== classified.status || source.lastError !== classified.message) {
      await updateEmailSourceMetadata(env, source.id, {
        ...(healing ? { paused: false } : {}),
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
      if (isSyncBlocked(source)) {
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
      if (!deps.force && runtime === "node" && isSyncInFlight(tenant, source.id)) {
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

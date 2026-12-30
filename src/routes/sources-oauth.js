import {
  DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID,
  appendMicrosoftErrorHint,
  buildAuthorizationUrl,
  computeCodeChallenge,
  exchangeAuthorizationCode,
  generateCodeVerifier,
  generateRandomNonce,
  pollMicrosoftDeviceCode,
  resolveOAuthAppConfig,
  startMicrosoftDeviceCode
} from "../connectors/email/oauth-flow.js";
import { createGmailConnector } from "../connectors/email/gmail.js";
import { createMsGraphConnector } from "../connectors/email/ms-graph.js";
import { createJmapConnector } from "../connectors/email/jmap.js";
import {
  getEmailSource,
  getSourceWebhookSecret,
  listActiveEmailSourceTenants,
  listEmailSources,
  normalizeFolders,
  requireEmailVault,
  saveSourceCredentials,
  updateEmailSourceMetadata,
  upsertEmailSource
} from "../core/email-sources.js";
import { bootstrapEmailSource, classifySourceError, syncEmailSource } from "../core/email-sync.js";
import { getErrorMessage, getErrorStatusCode } from "../core/errors.js";
import { resolveStore } from "../core/store.js";
import { ADMIN_SESSION_COOKIE, constantTimeEqual, jsonResponse, parseCookie } from "./auth.js";

const NO_STORE = { "Cache-Control": "no-store" };
const OAUTH_STATE_PREFIX = "oauth:state:";
const OAUTH_DEVICE_PREFIX = "oauth:device:";
const OAUTH_BINDING_COOKIE = "et_oauth_bind";
export const PROVIDER_TO_CONNECTOR = Object.freeze({
  gmail: { providerId: "gmail", connectorType: "gmail", origin: "" },
  ms_graph: { providerId: "outlook", connectorType: "ms_graph", origin: "" },
  fastmail: { providerId: "fastmail", connectorType: "jmap", origin: "https://api.fastmail.com" },
  zoho: { providerId: "zoho", connectorType: "zoho", origin: "" }
});

async function sha256Hex(value) {
  const raw = String(value || "");
  if (!raw) return "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function buildOAuthBindingCookie(value, requestUrl, clear = false) {
  const secure = new URL(requestUrl).protocol === "https:" ? "; Secure" : "";
  if (clear) {
    return `${OAUTH_BINDING_COOKIE}=; Path=/sources/oauth; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
  }
  return `${OAUTH_BINDING_COOKIE}=${encodeURIComponent(String(value || ""))}; Path=/sources/oauth; HttpOnly; SameSite=Lax; Max-Age=600${secure}`;
}

export function sameTenant(left, right) {
  return Boolean(
    left && right
    && left.orgId === right.orgId
    && left.userId === right.userId
    && left.accountId === right.accountId
  );
}

function redirectSettings(origin, params, extraHeaders = {}) {
  const target = new URL("/settings", origin);
  for (const [k, v] of Object.entries(params)) {
    if (v) target.searchParams.set(k, String(v));
  }
  return new Response(null, { status: 302, headers: { Location: target.toString(), ...NO_STORE, ...extraHeaders } });
}

function buildSourceRecord(meta, tokens, fallbackId) {
  return {
    id: fallbackId || `src-${generateRandomNonce(8)}`,
    providerId: meta.providerId,
    connectorType: meta.connectorType,
    authMode: meta.authMode,
    email: meta.email || "",
    label: meta.label || meta.email || meta.providerId,
    folders: normalizeFolders(meta.folders),
    region: meta.region || "",
    origin: meta.origin || "",
    status: "connected",
    paused: false,
    lastError: null,
    authAlertSentAt: null,
    tokens
  };
}

async function fetchOAuthProfileEmail(provider, accessToken, region) {
  try {
    if (provider === "gmail") {
      const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => null);
      return res.ok && data?.emailAddress ? String(data.emailAddress) : "";
    }
    if (provider === "ms_graph") {
      const res = await fetch("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName", {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => null);
      return res.ok ? String(data?.mail || data?.userPrincipalName || "") : "";
    }
    if (provider === "fastmail") {
      const res = await fetch("https://api.fastmail.com/jmap/session", {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => null);
      return res.ok && data?.username ? String(data.username) : "";
    }
    if (provider === "zoho") {
      const tld = region === "eu" ? "eu" : (region === "in" ? "in" : (region === "au" ? "com.au" : (region === "jp" ? "jp" : (region === "ca" ? "ca" : "com"))));
      const base = tld === "ca" ? "https://mail.zohocloud.ca/api" : `https://mail.zoho.${tld}/api`;
      const res = await fetch(`${base}/accounts`, { headers: { Authorization: `Zoho-oauthtoken ${accessToken}` } });
      const data = await res.json().catch(() => null);
      return res.ok && Array.isArray(data?.data) ? String(data.data[0]?.primaryEmailAddress || data.data[0]?.mailboxAddress || "") : "";
    }
  } catch {
    void 0;
  }
  return "";
}

async function reloadSupervisor(env) {
  if (typeof env?.EMAIL_SYNC_SUPERVISOR?.reload === "function") {
    await env.EMAIL_SYNC_SUPERVISOR.reload().catch(() => void 0);
  }
}

export async function handleOAuthStart(request, env, auth, provider, body) {
  const key = String(provider || "").toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_TO_CONNECTOR, key)) {
    return jsonResponse({ error: `Unsupported OAuth provider: ${provider}` }, 400, NO_STORE);
  }
  const { store, vault } = requireEmailVault(env);
  const appCfg = await resolveOAuthAppConfig(env, vault, key, auth.tenant, { allowBuiltIn: false });
  if (!appCfg.clientId) {
    if (key === "ms_graph" && DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID.trim()) {
      return jsonResponse({
        error: "OAuth Redirect (PKCE) on your own domain requires your own Azure App Registration Client ID (with this server's Redirect URI). Switch to Device Code to use the built-in Microsoft OAuth app, or save your own Client ID in Settings.",
        code: "oauth_client_missing"
      }, 400, NO_STORE);
    }
    if (key === "ms_graph") {
      return jsonResponse({
        error: "No Microsoft OAuth Client ID configured for Redirect (PKCE). Creating an Azure App Registration requires a Microsoft Entra ID directory (an existing org/school directory, or Azure signup with card verification). Save a Client ID in Settings, or use Outlook.com Email Forwarding for zero-Azure setup.",
        code: "oauth_client_missing"
      }, 400, NO_STORE);
    }
    return jsonResponse({
      error: `No OAuth Client ID configured for ${key}. Follow the OAuth App setup guide in Settings to save one (or set the provider's OAuth Client ID environment secret).`,
      code: "oauth_client_missing"
    }, 400, NO_STORE);
  }
  if (appCfg.tenantIdError) {
    return jsonResponse({ error: appCfg.tenantIdError, code: "invalid_oauth_tenant" }, 400, NO_STORE);
  }
  const mapping = PROVIDER_TO_CONNECTOR[key];
  const reconnectAccountId = typeof body.reconnectAccountId === "string" ? body.reconnectAccountId.trim() : "";
  if (reconnectAccountId) {
    const existing = await getEmailSource(env, reconnectAccountId, auth.tenant);
    if (!existing) return jsonResponse({ error: "Account to reconnect was not found" }, 404, NO_STORE);
    if (existing.connectorType !== mapping.connectorType || existing.providerId !== mapping.providerId) {
      return jsonResponse({ error: "Account provider mismatch for reconnect" }, 400, NO_STORE);
    }
  }
  const url = new URL(request.url);
  const redirectUri = `${url.origin}/sources/oauth/${encodeURIComponent(key)}/callback`;
  const codeVerifier = generateCodeVerifier(32);
  const codeChallenge = await computeCodeChallenge(codeVerifier);
  const state = generateRandomNonce(24);
  const bindingNonce = generateRandomNonce(24);
  const sessionHash = await sha256Hex(bindingNonce);
  const adminCookie = parseCookie(request, ADMIN_SESSION_COOKIE);
  const region = String(body.region || "com").trim() || "com";
  await store.putJson(`${OAUTH_STATE_PREFIX}${state}`, {
    provider: key,
    clientId: appCfg.clientId,
    hadSecret: Boolean(appCfg.clientSecret),
    oauthTenantId: appCfg.tenantId || "",
    codeVerifier,
    redirectUri,
    tenant: auth.tenant,
    reconnectAccountId,
    region,
    label: String(body.label || "").trim(),
    email: String(body.email || "").trim(),
    folders: normalizeFolders(body.folders),
    sessionHash,
    adminHash: adminCookie ? await sha256Hex(adminCookie) : "",
    expiresAt: Date.now() + 10 * 60 * 1000
  }, { expirationTtl: 600 });

  const authorizeUrl = buildAuthorizationUrl({
    provider: key,
    clientId: appCfg.clientId,
    redirectUri,
    state,
    codeChallenge,
    region,
    tenantId: appCfg.tenantId || "",
    loginHint: String(body.email || "").trim()
  });
  return jsonResponse(
    { authorizeUrl, redirectUri, state },
    200,
    { ...NO_STORE, "Set-Cookie": buildOAuthBindingCookie(bindingNonce, request.url, false) }
  );
}

export async function handleOAuthCallback(request, env, provider) {
  const url = new URL(request.url);
  const key = String(provider || "").toLowerCase();
  const clearCookieHeaders = { "Set-Cookie": buildOAuthBindingCookie("", request.url, true) };
  const oauthErr = url.searchParams.get("error");
  const oauthErrDesc = url.searchParams.get("error_description") || "";
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  if (oauthErr) {
    const storeForErr = resolveStore(env);
    const bindingNonceForErr = parseCookie(request, OAUTH_BINDING_COOKIE);
    let boundErrRecord = null;
    if (storeForErr && state && bindingNonceForErr) {
      const errKey = `${OAUTH_STATE_PREFIX}${state}`;
      const candidate = await storeForErr.getJson(errKey);
      if (candidate && candidate.provider === key && Number(candidate.expiresAt || 0) >= Date.now() && candidate.sessionHash) {
        const candidateHash = await sha256Hex(bindingNonceForErr);
        if (constantTimeEqual(candidateHash, candidate.sessionHash)) {
          boundErrRecord = candidate;
          if (typeof storeForErr.delete === "function") await storeForErr.delete(errKey);
        }
      }
    }
    if (boundErrRecord) {
      const rawOAuthErr = oauthErrDesc ? `${oauthErr}: ${oauthErrDesc}` : oauthErr;
      const formattedErr = key === "ms_graph" ? appendMicrosoftErrorHint(rawOAuthErr) : rawOAuthErr;
      return redirectSettings(url.origin, { sourceError: formattedErr.slice(0, 400) }, clearCookieHeaders);
    }
    return redirectSettings(url.origin, { sourceError: oauthErr.slice(0, 80) });
  }
  if (!state || !code) return redirectSettings(url.origin, { sourceError: "Missing OAuth code or state" }, clearCookieHeaders);

  const store = resolveStore(env);
  if (!store) return redirectSettings(url.origin, { sourceError: "State store unavailable" }, clearCookieHeaders);
  const stateKey = `${OAUTH_STATE_PREFIX}${state}`;
  const record = await store.getJson(stateKey);
  if (typeof store.delete === "function") await store.delete(stateKey);
  if (!record || record.provider !== key || Number(record.expiresAt || 0) < Date.now()) {
    return redirectSettings(url.origin, { sourceError: "Invalid or expired OAuth state" }, clearCookieHeaders);
  }

  const bindingNonce = parseCookie(request, OAUTH_BINDING_COOKIE);
  if (!record.sessionHash || !bindingNonce) {
    return redirectSettings(url.origin, { sourceError: "OAuth session mismatch" }, clearCookieHeaders);
  }
  const bindingHash = await sha256Hex(bindingNonce);
  if (!constantTimeEqual(bindingHash, record.sessionHash)) {
    return redirectSettings(url.origin, { sourceError: "OAuth session mismatch" }, clearCookieHeaders);
  }
  const cookieToken = parseCookie(request, ADMIN_SESSION_COOKIE);
  if (record.adminHash && cookieToken) {
    const cookieHash = await sha256Hex(cookieToken);
    if (!constantTimeEqual(cookieHash, record.adminHash)) {
      return redirectSettings(url.origin, { sourceError: "OAuth session mismatch" }, clearCookieHeaders);
    }
  }

  try {
    const { vault } = requireEmailVault(env);
    const appCfg = await resolveOAuthAppConfig(env, vault, key, record.tenant, { allowBuiltIn: false });
    const clientId = record.clientId || appCfg.clientId;
    if (!clientId) {
      return redirectSettings(url.origin, { sourceError: "OAuth Client ID is no longer configured. Save it in Settings and try again." }, clearCookieHeaders);
    }
    if (record.clientId && appCfg.clientId && appCfg.clientId !== record.clientId) {
      return redirectSettings(url.origin, { sourceError: "OAuth app settings changed during sign-in. Start sign-in again." }, clearCookieHeaders);
    }
    if (record.hadSecret && (!appCfg.clientId || appCfg.clientId !== clientId || !appCfg.clientSecret)) {
      return redirectSettings(url.origin, { sourceError: "OAuth app settings changed during sign-in. Start sign-in again." }, clearCookieHeaders);
    }
    const clientSecret = appCfg.clientId === clientId ? appCfg.clientSecret : "";
    const mapping = PROVIDER_TO_CONNECTOR[key];
    const oauthTenantId = key === "ms_graph"
      ? (record.oauthTenantId || (record.clientId ? "" : (appCfg.tenantId || "")))
      : "";
    if (record.reconnectAccountId) {
      const existing = await getEmailSource(env, record.reconnectAccountId, record.tenant);
      if (!existing) return redirectSettings(url.origin, { sourceError: "Account to reconnect was not found" }, clearCookieHeaders);
      if (existing.connectorType !== mapping.connectorType || existing.providerId !== mapping.providerId) {
        return redirectSettings(url.origin, { sourceError: "Account provider mismatch for reconnect" }, clearCookieHeaders);
      }
      const tokens = await exchangeAuthorizationCode({
        provider: key,
        clientId,
        clientSecret,
        code,
        redirectUri: record.redirectUri,
        codeVerifier: record.codeVerifier,
        region: record.region || "com",
        tenantId: oauthTenantId
      });
      const storedTokens = key === "ms_graph"
        ? { ...tokens, clientId, clientSecret, ...(oauthTenantId ? { tenantId: oauthTenantId } : {}) }
        : tokens;
      await saveSourceCredentials(env, existing.id, storedTokens, record.tenant);
      await updateEmailSourceMetadata(env, existing.id, { authMode: "oauth_pkce", status: "connected", paused: false, lastError: null, authAlertSentAt: null }, record.tenant);
      await reloadSupervisor(env);
      return redirectSettings(url.origin, { sourceConnected: existing.id }, clearCookieHeaders);
    }

    const tokens = await exchangeAuthorizationCode({
      provider: key,
      clientId,
      clientSecret,
      code,
      redirectUri: record.redirectUri,
      codeVerifier: record.codeVerifier,
      region: record.region || "com",
      tenantId: oauthTenantId
    });
    const storedTokens = key === "ms_graph"
      ? { ...tokens, clientId, clientSecret, ...(oauthTenantId ? { tenantId: oauthTenantId } : {}) }
      : tokens;
    const email = record.email || await fetchOAuthProfileEmail(key, tokens.accessToken, record.region || "com");
    const built = buildSourceRecord({
      providerId: mapping.providerId,
      connectorType: mapping.connectorType,
      authMode: "oauth_pkce",
      email,
      label: record.label || email || mapping.providerId,
      folders: record.folders,
      region: key === "zoho" ? (record.region || "com") : "",
      origin: mapping.origin
    }, storedTokens);
    const { tokens: tokenData, ...metadata } = built;
    await saveSourceCredentials(env, metadata.id, tokenData, record.tenant);
    const saved = await upsertEmailSource(env, metadata, record.tenant);
    await bootstrapEmailSource(saved, env, { tenant: record.tenant, publicOrigin: url.origin });
    await reloadSupervisor(env);
    return redirectSettings(url.origin, { sourceConnected: saved.id }, clearCookieHeaders);
  } catch (err) {
    return redirectSettings(url.origin, { sourceError: getErrorMessage(err).slice(0, 400) }, clearCookieHeaders);
  }
}

export async function handleMsDeviceStart(env, auth, body) {
  const { store, vault } = requireEmailVault(env);
  const appCfg = await resolveOAuthAppConfig(env, vault, "ms_graph", auth.tenant, { allowBuiltIn: true });
  if (!appCfg.clientId) {
    return jsonResponse({
      error: "No Microsoft OAuth Client ID configured yet. Creating an Azure App Registration requires a Microsoft Entra ID directory (an existing org/school directory, or Azure signup with card verification). Save an Application (client) ID in Settings (or set MS_GRAPH_OAUTH_CLIENT_ID), or use Outlook.com Email Forwarding for zero-Azure setup.",
      code: "oauth_client_missing"
    }, 400, NO_STORE);
  }
  if (appCfg.tenantIdError) {
    return jsonResponse({ error: appCfg.tenantIdError, code: "invalid_oauth_tenant" }, 400, NO_STORE);
  }
  const reconnectAccountId = typeof body.reconnectAccountId === "string" ? body.reconnectAccountId.trim() : "";
  if (reconnectAccountId) {
    const existing = await getEmailSource(env, reconnectAccountId, auth.tenant);
    if (!existing) return jsonResponse({ error: "Account to reconnect was not found" }, 404, NO_STORE);
    if (existing.connectorType !== "ms_graph") {
      return jsonResponse({ error: "Account provider mismatch for reconnect" }, 400, NO_STORE);
    }
  }
  const oauthTenantId = appCfg.tenantId || "";
  const started = await startMicrosoftDeviceCode({ clientId: appCfg.clientId, tenantId: oauthTenantId });
  const flowId = `dev-${generateRandomNonce(16)}`;
  await store.putJson(`${OAUTH_DEVICE_PREFIX}${flowId}`, {
    deviceCode: started.deviceCode,
    clientId: appCfg.clientId,
    oauthTenantId,
    tenant: auth.tenant,
    reconnectAccountId,
    label: String(body.label || "").trim(),
    email: String(body.email || "").trim(),
    folders: normalizeFolders(body.folders),
    expiresAt: Date.now() + started.expiresIn * 1000
  }, { expirationTtl: started.expiresIn });
  return jsonResponse({
    flowId,
    userCode: started.userCode,
    verificationUri: started.verificationUri,
    expiresIn: started.expiresIn,
    interval: started.interval,
    message: started.message
  }, 200, NO_STORE);
}

export async function connectOAuthSource(request, env, auth, provider, record, tokens, authMode) {
  const mapping = PROVIDER_TO_CONNECTOR[provider];
  if (record.reconnectAccountId) {
    const existing = await getEmailSource(env, record.reconnectAccountId, auth.tenant);
    if (!existing) return jsonResponse({ error: "Account not found" }, 404, NO_STORE);
    if (existing.providerId !== mapping.providerId || existing.connectorType !== mapping.connectorType) {
      return jsonResponse({ error: "Account provider mismatch for reconnect" }, 400, NO_STORE);
    }
    await saveSourceCredentials(env, existing.id, tokens, auth.tenant);
    const updated = await updateEmailSourceMetadata(env, existing.id, { authMode, status: "connected", paused: false, lastError: null, authAlertSentAt: null }, auth.tenant);
    await reloadSupervisor(env);
    return jsonResponse({ status: "authorized", source: updated }, 200, NO_STORE);
  }
  const email = record.email || await fetchOAuthProfileEmail(provider, tokens.accessToken, "");
  const { tokens: tokenData, ...metadata } = buildSourceRecord({
    ...mapping,
    authMode,
    email,
    label: record.label || email || (provider === "ms_graph" ? "Outlook" : "Fastmail"),
    folders: record.folders
  }, tokens);
  await saveSourceCredentials(env, metadata.id, tokenData, auth.tenant);
  const saved = await upsertEmailSource(env, metadata, auth.tenant);
  await bootstrapEmailSource(saved, env, { tenant: auth.tenant, publicOrigin: new URL(request.url).origin });
  await reloadSupervisor(env);
  return jsonResponse({ status: "authorized", source: saved }, 200, NO_STORE);
}

export async function handleMsDevicePoll(request, env, auth, body) {
  const flowId = String(body.flowId || "").trim();
  if (!flowId) return jsonResponse({ error: "flowId is required" }, 400, NO_STORE);
  const { store, vault } = requireEmailVault(env);
  const key = `${OAUTH_DEVICE_PREFIX}${flowId}`;
  const record = await store.getJson(key);
  if (!record || Number(record.expiresAt || 0) < Date.now()) {
    return jsonResponse({ status: "expired", error: "Device code expired." }, 410, NO_STORE);
  }
  if (!sameTenant(record.tenant, auth.tenant)) {
    return jsonResponse({ error: "Forbidden" }, 403, NO_STORE);
  }
  let clientId = record.clientId || "";
  let oauthTenantId = record.oauthTenantId || "";
  if (!clientId) {
    const appCfg = await resolveOAuthAppConfig(env, vault, "ms_graph", auth.tenant, { allowBuiltIn: true });
    clientId = appCfg.clientId;
    oauthTenantId = appCfg.tenantId || "";
  }
  const polled = await pollMicrosoftDeviceCode({ clientId, deviceCode: record.deviceCode, tenantId: oauthTenantId });
  if (polled.status === "pending" || polled.status === "slow_down") {
    return jsonResponse({ status: polled.status }, 200, NO_STORE);
  }
  if (typeof store.delete === "function") await store.delete(key);
  if (polled.status !== "authorized" || !polled.tokens) {
    return jsonResponse({ status: polled.status, error: polled.error || "Authorization failed" }, 400, NO_STORE);
  }
  const storedTokens = { ...polled.tokens, clientId, ...(oauthTenantId ? { tenantId: oauthTenantId } : {}) };
  return connectOAuthSource(request, env, auth, "ms_graph", record, storedTokens, "oauth_device_code");
}

async function findSourceAcrossTenants(env, accountId) {
  const tenants = await listActiveEmailSourceTenants(env);
  for (const tenant of tenants) {
    const sources = await listEmailSources(env, tenant);
    const found = sources.find((item) => item.id === accountId);
    if (found) return { source: found, tenant };
  }
  return null;
}

function extractWebhookToken(request) {
  const auth = request.headers.get("Authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  return new URL(request.url).searchParams.get("secret") || "";
}

export async function handleSourceWebhook(request, env, kind, accountId) {
  const url = new URL(request.url);
  const located = await findSourceAcrossTenants(env, accountId);
  if (!located) return new Response("Not found", { status: 404, headers: NO_STORE });
  if (kind === "ms-graph") {
    const validationToken = url.searchParams.get("validationToken");
    if (validationToken) {
      if (validationToken.length > 512) return new Response("Bad Request", { status: 400, headers: NO_STORE });
      return new Response(validationToken, {
        status: 200,
        headers: { "Content-Type": "text/plain", "X-Content-Type-Options": "nosniff", ...NO_STORE }
      });
    }
  }
  const { source, tenant } = located;
  const secret = await getSourceWebhookSecret(env, source.id, tenant);
  if (!secret) return new Response("Unauthorized", { status: 401, headers: NO_STORE });

  try {
    if (kind === "ms-graph") {
      const hook = createMsGraphConnector({ tokenManager: { getAccessToken: async () => "" }, clientState: secret });
      const res = await hook.handleWebhook(request);
      if (res.response.status !== 202) return res.response;
      await syncEmailSource(source, env, { tenant });
      return res.response;
    }
    const provided = extractWebhookToken(request);
    if (!provided || !constantTimeEqual(provided, secret)) {
      return new Response("Unauthorized", { status: 401, headers: NO_STORE });
    }
    if (kind === "gmail") {
      const hook = createGmailConnector({ tokenManager: { getAccessToken: async () => "" } });
      const parsed = await hook.handleWebhook(request);
      if (!parsed.valid) return jsonResponse({ error: "Invalid Pub/Sub payload" }, 400, NO_STORE);
      const outcome = await syncEmailSource(source, env, { tenant });
      return jsonResponse({ accepted: true, ...outcome }, 202, NO_STORE);
    }
    if (kind === "jmap") {
      const hook = createJmapConnector({ origin: source.origin || "https://api.fastmail.com", token: "unused" });
      const parsed = await hook.handlePush(request);
      if (!parsed.changed) return jsonResponse({ accepted: false }, 200, NO_STORE);
      const outcome = await syncEmailSource(source, env, { tenant });
      return jsonResponse({ accepted: true, ...outcome }, 202, NO_STORE);
    }
    return new Response("Not found", { status: 404, headers: NO_STORE });
  } catch (err) {
    const classified = classifySourceError(err);
    return jsonResponse({ error: classified.message }, getErrorStatusCode(err, 502), NO_STORE);
  }
}

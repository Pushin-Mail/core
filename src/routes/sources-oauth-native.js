import {
  buildAuthorizationUrl,
  computeCodeChallenge,
  exchangeAuthorizationCode,
  generateCodeVerifier,
  generateRandomNonce,
  registerFastmailClient,
  resolveOAuthAppConfig
} from "../connectors/email/oauth-flow.js";
import { getEmailSource, normalizeFolders, requireEmailVault } from "../core/email-sources.js";
import { getErrorMessage } from "../core/errors.js";
import { jsonResponse } from "./auth.js";
import { PROVIDER_TO_CONNECTOR, connectOAuthSource, sameTenant } from "./sources-oauth.js";

const NO_STORE = { "Cache-Control": "no-store" };
const OAUTH_NATIVE_PREFIX = "oauth:native:";
const FLOW_TTL_SECONDS = 600;
const FASTMAIL_ISSUER = "https://api.fastmail.com";
const MS_REDIRECT_RE = /^http:\/\/localhost:(\d{1,5})$/;
const FASTMAIL_REDIRECT_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/$/;

function isLoopbackRedirect(provider, value) {
  const pattern = provider === "fastmail" ? FASTMAIL_REDIRECT_RE : MS_REDIRECT_RE;
  const port = Number(value.match(pattern)?.[1] || 0);
  return port > 0 && port <= 65535;
}

async function resolveNativeClientId(env, vault, provider, tenant) {
  if (provider === "fastmail") return registerFastmailClient({ redirectUri: "http://127.0.0.1/" });
  return (await resolveOAuthAppConfig(env, vault, provider, tenant, { allowBuiltIn: true })).clientId;
}

export async function handleNativeStart(env, auth, provider, body) {
  const { store, vault } = requireEmailVault(env);
  const redirectUri = String(body.redirectUri || "").trim();
  if (!isLoopbackRedirect(provider, redirectUri)) {
    return jsonResponse({ error: provider === "fastmail" ? "redirectUri must be http://127.0.0.1:<port>/." : "redirectUri must be http://localhost:<port>." }, 400, NO_STORE);
  }
  const reconnectAccountId = String(body.reconnectAccountId || "").trim();
  if (reconnectAccountId) {
    const existing = await getEmailSource(env, reconnectAccountId, auth.tenant);
    if (!existing) return jsonResponse({ error: "Account to reconnect was not found" }, 404, NO_STORE);
    const mapping = PROVIDER_TO_CONNECTOR[provider];
    if (existing.providerId !== mapping.providerId || existing.connectorType !== mapping.connectorType) {
      return jsonResponse({ error: "Account provider mismatch for reconnect" }, 400, NO_STORE);
    }
  }
  const clientId = await resolveNativeClientId(env, vault, provider, auth.tenant);
  if (!clientId) {
    return jsonResponse({
      error: "No Microsoft OAuth Client ID is configured on this server. Save one under Outlook in Settings first.",
      code: "oauth_client_missing"
    }, 400, NO_STORE);
  }
  const email = String(body.email || "").trim();
  const codeVerifier = generateCodeVerifier(32);
  const state = generateRandomNonce(24);
  await store.putJson(`${OAUTH_NATIVE_PREFIX}${state}`, {
    provider,
    tenant: auth.tenant,
    clientId,
    codeVerifier,
    redirectUri,
    reconnectAccountId,
    email,
    label: String(body.label || "").trim(),
    folders: normalizeFolders(body.folders),
    expiresAt: Date.now() + FLOW_TTL_SECONDS * 1000
  }, { expirationTtl: FLOW_TTL_SECONDS });
  const authorizeUrl = buildAuthorizationUrl({
    provider,
    clientId,
    redirectUri,
    state,
    codeChallenge: await computeCodeChallenge(codeVerifier),
    loginHint: email
  });
  return jsonResponse({ authorizeUrl, state, expiresIn: FLOW_TTL_SECONDS }, 200, NO_STORE);
}

export async function handleNativeComplete(request, env, auth, provider, body) {
  const { store } = requireEmailVault(env);
  const state = String(body.state || "").trim();
  const code = String(body.code || "").trim();
  if (!state || !code) return jsonResponse({ error: "state and code are required" }, 400, NO_STORE);
  const key = `${OAUTH_NATIVE_PREFIX}${state}`;
  const record = await store.getJson(key);
  if (!record || record.provider !== provider || Number(record.expiresAt || 0) < Date.now()) {
    return jsonResponse({ error: "This sign-in expired or was already used. Start again." }, 410, NO_STORE);
  }
  if (!sameTenant(record.tenant, auth.tenant)) return jsonResponse({ error: "Forbidden" }, 403, NO_STORE);
  if (typeof store.delete === "function") await store.delete(key);
  if (provider === "fastmail" && body.issuer !== FASTMAIL_ISSUER) {
    return jsonResponse({ error: "The sign-in response did not come from Fastmail. Start again." }, 400, NO_STORE);
  }
  let tokens;
  try {
    tokens = await exchangeAuthorizationCode({
      provider,
      clientId: record.clientId,
      code,
      redirectUri: record.redirectUri,
      codeVerifier: record.codeVerifier
    });
  } catch (err) {
    return jsonResponse({ error: getErrorMessage(err).slice(0, 400) }, 400, NO_STORE);
  }
  return connectOAuthSource(request, env, auth, provider, record, { ...tokens, clientId: record.clientId }, "oauth_native");
}

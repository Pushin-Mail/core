import { resolveZohoRegion } from "./provider-catalog.js";

export const DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID = "fb14654d-954c-4ad3-a229-5b6c2315165e";

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateCodeVerifier(byteLength = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(Math.max(32, Math.min(64, byteLength))));
  return bytesToBase64Url(bytes);
}

export async function computeCodeChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(verifier || "")));
  return bytesToBase64Url(new Uint8Array(digest));
}

export function generateRandomNonce(byteLength = 24) {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export const OAUTH_PROVIDERS = Object.freeze({
  gmail: Object.freeze({
    id: "gmail",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: "https://www.googleapis.com/auth/gmail.readonly",
    extraAuthParams: Object.freeze({ access_type: "offline", prompt: "consent" })
  }),
  ms_graph: Object.freeze({
    id: "ms_graph",
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    deviceCodeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode",
    scopes: "https://graph.microsoft.com/Mail.Read offline_access",
    extraAuthParams: Object.freeze({})
  }),
  fastmail: Object.freeze({
    id: "fastmail",
    authorizeUrl: "https://api.fastmail.com/oauth/authorize",
    tokenUrl: "https://api.fastmail.com/oauth/refresh",
    scopes: "urn:ietf:params:oauth:scope:mail offline_access",
    extraAuthParams: Object.freeze({ resource: "https://api.fastmail.com/jmap/session" })
  }),
  zoho: Object.freeze({
    id: "zoho",
    scopes: "ZohoMail.messages.READ,ZohoMail.accounts.READ,ZohoMail.folders.READ",
    extraAuthParams: Object.freeze({ access_type: "offline", prompt: "consent" })
  })
});

export function normalizeMicrosoftTenantId(raw) {
  const trimmed = String(raw || "").trim().toLowerCase();
  if (!trimmed || trimmed === "common") return "";
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,253}[a-z0-9])?$/.test(trimmed) || trimmed.includes("..")) {
    throw Object.assign(
      new Error("Invalid Microsoft Directory (tenant) ID. Use a tenant GUID, org domain, organizations, consumers, or leave blank for common."),
      { statusCode: 400 }
    );
  }
  return trimmed;
}

function parseOptionalMicrosoftTenantId(raw) {
  try {
    return { tenantId: normalizeMicrosoftTenantId(raw), error: "" };
  } catch (err) {
    return { tenantId: "", error: err instanceof Error ? err.message : "Invalid Microsoft Directory (tenant) ID." };
  }
}

export function getOAuthEndpoints(provider, region = "com", options = {}) {
  const key = String(provider || "").trim().toLowerCase();
  if (key === "zoho") {
    const zoho = resolveZohoRegion(region);
    return {
      authorizeUrl: `${zoho.authBase}/auth`,
      tokenUrl: `${zoho.authBase}/token`,
      deviceCodeUrl: "",
      scopes: OAUTH_PROVIDERS.zoho.scopes,
      extraAuthParams: OAUTH_PROVIDERS.zoho.extraAuthParams
    };
  }
  if (!Object.prototype.hasOwnProperty.call(OAUTH_PROVIDERS, key)) {
    throw new Error(`Unsupported OAuth provider: ${provider}`);
  }
  const entry = OAUTH_PROVIDERS[key];
  if (key === "ms_graph") {
    const msTenant = normalizeMicrosoftTenantId(options?.tenantId) || "common";
    const base = `https://login.microsoftonline.com/${encodeURIComponent(msTenant)}/oauth2/v2.0`;
    return {
      authorizeUrl: `${base}/authorize`,
      tokenUrl: `${base}/token`,
      deviceCodeUrl: `${base}/devicecode`,
      scopes: entry.scopes,
      extraAuthParams: entry.extraAuthParams
    };
  }
  return {
    authorizeUrl: entry.authorizeUrl,
    tokenUrl: entry.tokenUrl,
    deviceCodeUrl: entry.deviceCodeUrl || "",
    scopes: entry.scopes,
    extraAuthParams: entry.extraAuthParams
  };
}

export function buildAuthorizationUrl(options = {}) {
  const { provider, clientId, redirectUri, state, codeChallenge, region = "com", loginHint = "", tenantId = "" } = options;
  if (!clientId) throw new Error(`OAuth clientId is required for ${provider}`);
  if (!redirectUri) throw new Error("OAuth redirectUri is required");
  if (!state) throw new Error("OAuth state is required");
  if (!codeChallenge) throw new Error("OAuth codeChallenge is required");

  const endpoints = getOAuthEndpoints(provider, region, { tenantId });
  const url = new URL(endpoints.authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", endpoints.scopes);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  for (const [k, v] of Object.entries(endpoints.extraAuthParams || {})) {
    url.searchParams.set(k, String(v));
  }
  if (loginHint) url.searchParams.set("login_hint", String(loginHint));
  return url.toString();
}

export function appendMicrosoftErrorHint(detail) {
  const text = String(detail || "");
  if (/AADSTS7000218/i.test(text)) {
    return `In Azure App registrations -> Authentication -> Advanced settings, enable "Allow public client flows" = Yes for Device Code, or add a Client Secret for Web PKCE. Details: ${text}`;
  }
  if (/AADSTS50194|AADSTS9002331/i.test(text)) {
    return `For a single-tenant work/school app, enter your Directory (tenant) ID in Settings (or MS_GRAPH_OAUTH_CLIENT_ID + MS_GRAPH_OAUTH_TENANT_ID); for multi-tenant/personal accounts, set Supported account types to "Accounts in any organizational directory and personal Microsoft accounts". Details: ${text}`;
  }
  if (/AADSTS65001|AADSTS90094|AADSTS900941|admin_consent_required|consent_required/i.test(text)) {
    return `Your organization blocked user consent for this app. Ask IT to approve Mail.Read (read-only), register a single-tenant app in Microsoft Entra ID with your Directory (tenant) ID if your org allows App Registrations, or use Power Automate to POST emails to /inbound/message. Details: ${text}`;
  }
  if (/AADSTS53003|AADSTS530032|AADSTS530033|AADSTS530034/i.test(text)) {
    return `Blocked by your organization's Conditional Access policy (often Device Code flow or cloud server IPs). Try Companion sign-in (connect-outlook from your computer), or use Power Automate to POST emails to /inbound/message. Details: ${text}`;
  }
  if (/AADSTS50076|AADSTS50079|interaction_required/i.test(text)) {
    return `Your organization requires multi-factor authentication (MFA) or interactive sign-in. Reconnect using Companion sign-in (connect-outlook) or OAuth Redirect. Details: ${text}`;
  }
  if (/AADSTS700016/i.test(text)) {
    return `Double-check that you pasted the Application (client) ID from the Azure Overview page. Details: ${text}`;
  }
  if (/AADSTS700025/i.test(text)) {
    return `Public client flows such as Device Code must not send a Client Secret. Details: ${text}`;
  }
  if (/AADSTS50011/i.test(text)) {
    return `Add the exact Redirect URI shown in Settings under Azure App registrations -> Authentication (or switch to Device Code, which needs no Redirect URI). Details: ${text}`;
  }
  return text;
}

export async function exchangeAuthorizationCode(options = {}) {
  const {
    provider,
    clientId,
    clientSecret = "",
    code,
    redirectUri,
    codeVerifier,
    region = "com",
    tenantId = "",
    fetch: fetchImpl = globalThis.fetch,
    now = () => Date.now()
  } = options;
  const endpoints = getOAuthEndpoints(provider, region, { tenantId });
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: String(code || ""),
    redirect_uri: String(redirectUri || ""),
    client_id: String(clientId || ""),
    code_verifier: String(codeVerifier || "")
  });
  if (clientSecret) form.set("client_secret", String(clientSecret));
  const res = await fetchImpl(endpoints.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString()
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    const rawDetail = data?.error_description || data?.error || "unknown";
    const detail = provider === "ms_graph" ? appendMicrosoftErrorHint(rawDetail) : rawDetail;
    throw new Error(`OAuth token exchange failed (${res.status}): ${detail}`);
  }
  const expiresIn = Number(data.expires_in) || 3600;
  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token || ""),
    expiresAt: now() + expiresIn * 1000,
    scope: String(data.scope || endpoints.scopes),
    apiDomain: String(data.api_domain || "")
  };
}

export async function registerFastmailClient(options = {}) {
  const { redirectUri, fetch: fetchImpl = globalThis.fetch } = options;
  const res = await fetchImpl("https://api.fastmail.com/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Pushin Mail",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: OAUTH_PROVIDERS.fastmail.scopes
    })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.client_id) {
    throw new Error(`Fastmail app registration failed (${res.status}): ${data?.error_description || data?.error || "unknown"}`);
  }
  return String(data.client_id);
}

export async function startMicrosoftDeviceCode(options = {}) {
  const { clientId, tenantId = "", fetch: fetchImpl = globalThis.fetch } = options;
  if (!clientId) throw new Error("Microsoft OAuth Client ID is required for device code flow");
  const endpoints = getOAuthEndpoints("ms_graph", "com", { tenantId });
  const form = new URLSearchParams({
    client_id: String(clientId),
    scope: endpoints.scopes
  });
  const res = await fetchImpl(endpoints.deviceCodeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString()
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.device_code || !data?.user_code) {
    const detail = appendMicrosoftErrorHint(data?.error_description || data?.error || "unknown");
    throw new Error(`Microsoft device code failed (${res.status}): ${detail}`);
  }
  return {
    deviceCode: String(data.device_code),
    userCode: String(data.user_code),
    verificationUri: String(data.verification_uri || "https://microsoft.com/devicelogin"),
    expiresIn: Number(data.expires_in) || 900,
    interval: Math.max(2, Number(data.interval) || 5),
    message: String(data.message || "")
  };
}

export async function pollMicrosoftDeviceCode(options = {}) {
  const { clientId, deviceCode, tenantId = "", fetch: fetchImpl = globalThis.fetch, now = () => Date.now() } = options;
  const endpoints = getOAuthEndpoints("ms_graph", "com", { tenantId });
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    client_id: String(clientId || ""),
    device_code: String(deviceCode || "")
  });
  const res = await fetchImpl(endpoints.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString()
  });
  const data = await res.json().catch(() => null);
  if (res.ok && data?.access_token) {
    const expiresIn = Number(data.expires_in) || 3600;
    return {
      status: "authorized",
      tokens: {
        accessToken: String(data.access_token),
        refreshToken: String(data.refresh_token || ""),
        expiresAt: now() + expiresIn * 1000,
        scope: String(data.scope || endpoints.scopes)
      }
    };
  }
  const code = String(data?.error || "");
  if (code === "authorization_pending") return { status: "pending" };
  if (code === "slow_down") return { status: "slow_down" };
  if (code === "expired_token") return { status: "expired", error: "Device code expired. Start sign-in again." };
  if (code === "authorization_declined" || code === "access_denied") {
    const desc = String(data?.error_description || "");
    if (/AADSTS\d+|admin_consent_required|consent_required|interaction_required/i.test(desc)) {
      return { status: "declined", error: appendMicrosoftErrorHint(desc) };
    }
    return { status: "declined", error: "Microsoft sign-in was declined." };
  }
  return { status: "error", error: appendMicrosoftErrorHint(data?.error_description || code || `HTTP ${res.status}`) };
}

const ENV_OAUTH_MAP = Object.freeze({
  gmail: { idKey: "GMAIL_OAUTH_CLIENT_ID", secretKey: "GMAIL_OAUTH_CLIENT_SECRET", tenantKey: "", builtInId: "" },
  ms_graph: { idKey: "MS_GRAPH_OAUTH_CLIENT_ID", secretKey: "MS_GRAPH_OAUTH_CLIENT_SECRET", tenantKey: "MS_GRAPH_OAUTH_TENANT_ID", builtInId: DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID },
  fastmail: { idKey: "FASTMAIL_OAUTH_CLIENT_ID", secretKey: "FASTMAIL_OAUTH_CLIENT_SECRET", tenantKey: "", builtInId: "" },
  zoho: { idKey: "ZOHO_OAUTH_CLIENT_ID", secretKey: "ZOHO_OAUTH_CLIENT_SECRET", tenantKey: "", builtInId: "" }
});

export async function resolveOAuthAppConfig(env, vault, provider, tenant, options = {}) {
  const { allowBuiltIn = true, builtInClientId = "" } = options;
  const key = String(provider || "").trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(ENV_OAUTH_MAP, key)) {
    return { clientId: "", clientSecret: "", source: "none" };
  }
  const mapping = ENV_OAUTH_MAP[key];
  const envId = String(env?.[mapping.idKey] || "").trim();
  const envSecret = String(env?.[mapping.secretKey] || "").trim();
  if (envId) {
    if (mapping.tenantKey) {
      const parsed = parseOptionalMicrosoftTenantId(env?.[mapping.tenantKey]);
      if (parsed.error) return { clientId: envId, clientSecret: envSecret, source: "env", tenantId: "", tenantIdError: parsed.error };
      return { clientId: envId, clientSecret: envSecret, source: "env", ...(parsed.tenantId ? { tenantId: parsed.tenantId } : {}) };
    }
    return { clientId: envId, clientSecret: envSecret, source: "env" };
  }
  if (vault && typeof vault.getSecret === "function") {
    const stored = await vault.getSecret({ tenant, provider: "oauth-app", accountId: key, name: "app" }).catch(() => null);
    const storedId = String(stored?.clientId || "").trim();
    const storedSecret = String(stored?.clientSecret || "").trim();
    if (storedId) {
      if (key === "ms_graph") {
        const parsed = parseOptionalMicrosoftTenantId(stored?.tenantId);
        if (parsed.error) return { clientId: storedId, clientSecret: storedSecret, source: "vault", tenantId: "", tenantIdError: parsed.error };
        return { clientId: storedId, clientSecret: storedSecret, source: "vault", ...(parsed.tenantId ? { tenantId: parsed.tenantId } : {}) };
      }
      return { clientId: storedId, clientSecret: storedSecret, source: "vault" };
    }
  }
  const resolvedBuiltIn = String(builtInClientId || mapping.builtInId || "").trim();
  if (allowBuiltIn && resolvedBuiltIn) {
    return { clientId: resolvedBuiltIn, clientSecret: "", source: "builtin" };
  }
  return { clientId: "", clientSecret: "", source: "none" };
}

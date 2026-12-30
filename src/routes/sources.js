import { discoverEmailProvider } from "../connectors/email/discovery.js";
import { generateRandomNonce } from "../connectors/email/oauth-flow.js";
import { getEmailProviderPreset, listEmailProviderCatalog, resolveZohoRegion } from "../connectors/email/provider-catalog.js";
import {
  clearOAuthAppCredentials,
  deleteEmailSource,
  getEmailSource,
  getMaskedOAuthAppSummary,
  isEmailVaultReady,
  listEmailSources,
  requireEmailVault,
  sanitizeEmailSourceRecord,
  saveOAuthAppCredentials,
  saveSourceCredentials,
  updateEmailSourceMetadata,
  upsertEmailSource
} from "../core/email-sources.js";
import {
  bootstrapEmailSource,
  classifySourceError,
  createConnectorForSource,
  dryRunEmailSource,
  runScheduledEmailSync,
  syncEmailSource
} from "../core/email-sync.js";
import { getErrorMessage, getErrorStatusCode } from "../core/errors.js";
import { createMemorySecretVault } from "../core/secret-vault.js";
import { detectRuntime, putCloudflareWorkerSecret } from "../core/update-adapters.js";
import { getStoredUpdateCredentials, resolveEffectiveCredentials } from "../core/update-store.js";
import { authorizeRequest, constantTimeEqual, isSameOriginRequest, jsonResponse } from "./auth.js";
import {
  handleMsDevicePoll,
  handleMsDeviceStart,
  handleOAuthCallback,
  handleOAuthStart,
  handleSourceWebhook
} from "./sources-oauth.js";
import { handleNativeComplete, handleNativeStart } from "./sources-oauth-native.js";

const NO_STORE = { "Cache-Control": "no-store" };
const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

async function parseObjectBody(request, required) {
  let raw;
  try {
    raw = await request.json();
  } catch {
    return required ? { error: jsonResponse({ error: "Invalid JSON payload" }, 400, NO_STORE) } : { data: {} };
  }
  if (!isPlainObject(raw)) {
    return { error: jsonResponse({ error: "Payload must be a JSON object" }, 400, NO_STORE) };
  }
  return { data: raw };
}

function extractCronSecret(request) {
  const auth = request.headers.get("Authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  return (request.headers.get("X-Cron-Secret") || "").trim();
}

async function authorizeAdmin(request, env, route) {
  const auth = await authorizeRequest(request, env, {
    scope: "admin",
    key: "ADMIN_TOKEN",
    headerName: "X-Admin-Token",
    requiredRoles: ["org_admin"],
    route
  });
  if (!auth.ok) return { ok: false, response: new Response(auth.error, { status: auth.status, headers: NO_STORE }) };
  const method = (request.method || "GET").toUpperCase();
  if (auth.tokenSource === "cookie" && method !== "GET" && method !== "HEAD" && !isSameOriginRequest(request, { requireHeader: true })) {
    return { ok: false, response: new Response("Forbidden", { status: 403, headers: NO_STORE }) };
  }
  return { ok: true, auth };
}

function isValidJmapOrigin(origin) {
  try {
    const parsed = new URL(String(origin || "").trim());
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

function generateVaultKeyHex() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

async function buildVaultSetupMetadata(env, runtime) {
  const ready = isEmailVaultReady(env);
  if (runtime !== "cloudflare") {
    return { ready, runtime, canAutoConfigure: false };
  }
  const stored = await getStoredUpdateCredentials(env);
  const creds = resolveEffectiveCredentials(env, stored);
  return {
    ready,
    runtime,
    canAutoConfigure: Boolean(!ready && creds.cloudflareApiToken && creds.cloudflareAccountId && creds.cloudflareWorkerName),
    hasApiToken: Boolean(creds.cloudflareApiToken),
    accountId: creds.cloudflareAccountId || "",
    workerName: creds.cloudflareWorkerName || ""
  };
}

function extractCloudflareEphemeralCreds(body) {
  const source = isPlainObject(body.credentials) ? body.credentials : body;
  const out = {};
  for (const field of ["cloudflareApiToken", "cloudflareAccountId", "cloudflareWorkerName"]) {
    if (typeof source[field] === "string" && source[field].trim()) {
      out[field] = source[field].trim();
    }
  }
  return out;
}

async function handleCloudflareVaultSecret(request, env) {
  const parsed = await parseObjectBody(request, false);
  if (parsed.error) return parsed.error;
  if (env?.SECRET_VAULT_KEY || env?.SECRET_VAULT || isEmailVaultReady(env)) {
    return jsonResponse({
      error: "SECRET_VAULT_KEY is already configured. Rotate it manually so existing encrypted mailbox credentials remain readable.",
      code: "vault_already_configured"
    }, 409, NO_STORE);
  }
  if (detectRuntime(env) !== "cloudflare") {
    return jsonResponse({ error: "Automatic Cloudflare secret setup is only available on Cloudflare Workers." }, 400, NO_STORE);
  }
  const body = parsed.data;
  const stored = await getStoredUpdateCredentials(env);
  const creds = resolveEffectiveCredentials(env, stored, extractCloudflareEphemeralCreds(body));
  if (body.secretValue !== undefined && body.secretValue !== null && typeof body.secretValue !== "string") {
    return jsonResponse({ error: "secretValue must be a string." }, 400, NO_STORE);
  }
  const rawSecret = typeof body.secretValue === "string" ? body.secretValue.trim() : "";
  const secretValue = rawSecret || generateVaultKeyHex();
  const result = await putCloudflareWorkerSecret({
    creds,
    secretName: "SECRET_VAULT_KEY",
    secretValue,
    preventOverwrite: true
  });
  return jsonResponse({ success: true, ...result }, 200, NO_STORE);
}

async function reloadSupervisor(env) {
  if (typeof env?.EMAIL_SYNC_SUPERVISOR?.reload === "function") {
    await env.EMAIL_SYNC_SUPERVISOR.reload().catch(() => void 0);
  }
}

async function handleConnectSource(request, env, auth) {
  const parsed = await parseObjectBody(request, true);
  if (parsed.error) return parsed.error;
  const body = parsed.data;
  requireEmailVault(env);

  const runtime = detectRuntime(env);
  const providerId = String(body.providerId || "custom_imap").trim().toLowerCase();
  const preset = getEmailProviderPreset(providerId);
  if (preset?.tier === "unsupported") {
    return jsonResponse({ error: preset.unsupportedReason || "Provider is not supported directly." }, 400, NO_STORE);
  }
  if (providerId === "proton_bridge" && runtime !== "node") {
    return jsonResponse({ error: "Proton Mail Bridge requires a self-hosted Node/Docker runtime." }, 400, NO_STORE);
  }

  const connectorType = String(body.connectorType || preset?.methods?.[0]?.connectorType || "imap").trim();
  const authMode = String(body.authMode || (connectorType === "jmap" ? "jmap_token" : "app_password")).trim();
  const email = String(body.email || "").trim();
  const password = String(body.password || body.appPassword || "").trim();
  const token = String(body.token || body.accessToken || "").trim();
  const region = providerId === "zoho" ? resolveZohoRegion(body.region || email).id : "";

  if (connectorType === "jmap") {
    const origin = String(body.origin || preset?.methods?.[0]?.origin || "").trim();
    if (!isValidJmapOrigin(origin)) return jsonResponse({ error: "Valid HTTPS JMAP origin is required." }, 400, NO_STORE);
    if (!token) return jsonResponse({ error: "JMAP API token is required." }, 400, NO_STORE);
    const id = `src-${generateRandomNonce(8)}`;
    const record = sanitizeEmailSourceRecord({ id, providerId, connectorType: "jmap", authMode: "jmap_token", email, label: String(body.label || email || preset?.label || "JMAP"), folders: body.folders, origin, status: "connected", paused: false });
    const tempVault = createMemorySecretVault();
    await tempVault.setSecret({ tenant: auth.tenant, provider: "email-source", accountId: id, name: "credentials" }, { accessToken: token });
    try {
      await bootstrapEmailSource(record, env, { tenant: auth.tenant, vault: tempVault });
    } catch (err) {
      const classified = classifySourceError(err);
      return jsonResponse({ error: classified.message }, classified.terminal ? 401 : 502, NO_STORE);
    }
    await saveSourceCredentials(env, id, { accessToken: token }, auth.tenant);
    const saved = await upsertEmailSource(env, record, auth.tenant);
    await reloadSupervisor(env);
    return jsonResponse({ success: true, source: saved }, 201, NO_STORE);
  }

  if (connectorType !== "imap") {
    return jsonResponse({ error: `Connector ${connectorType} requires OAuth sign-in.` }, 400, NO_STORE);
  }
  const presetMethod = preset?.methods?.find((m) => m.connectorType === "imap");
  const defaultHost = providerId === "zoho" ? resolveZohoRegion(region).imapHost : (presetMethod?.host || "");
  const host = String(body.host || defaultHost).trim();
  const port = Number(body.port || presetMethod?.port || (providerId === "proton_bridge" ? 1143 : 993));
  const tls = body.tls !== undefined ? Boolean(body.tls) : (presetMethod?.tls !== undefined ? presetMethod.tls : providerId !== "proton_bridge");
  if (!email) return jsonResponse({ error: "Email address is required." }, 400, NO_STORE);
  if (!password) return jsonResponse({ error: "App password or password is required." }, 400, NO_STORE);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) {
    return jsonResponse({ error: "Valid IMAP host and port are required." }, 400, NO_STORE);
  }

  const id = `src-${generateRandomNonce(8)}`;
  const record = sanitizeEmailSourceRecord({ id, providerId, connectorType: "imap", authMode, email, label: String(body.label || email), folders: body.folders, region, host, port, tls, status: "connected", paused: false });
  const tempVault = createMemorySecretVault();
  await tempVault.setSecret({ tenant: auth.tenant, provider: "email-source", accountId: id, name: "credentials" }, { password });
  try {
    await bootstrapEmailSource(record, env, { tenant: auth.tenant, vault: tempVault });
  } catch (err) {
    const classified = classifySourceError(err);
    return jsonResponse({ error: classified.message }, classified.terminal ? 401 : 502, NO_STORE);
  }
  await saveSourceCredentials(env, id, { password }, auth.tenant);
  const saved = await upsertEmailSource(env, record, auth.tenant);
  await reloadSupervisor(env);
  return jsonResponse({ success: true, source: saved }, 201, NO_STORE);
}

async function handleReconnectSource(request, env, auth, sourceId) {
  const existing = await getEmailSource(env, sourceId, auth.tenant);
  if (!existing) return jsonResponse({ error: "Account not found" }, 404, NO_STORE);
  const parsed = await parseObjectBody(request, true);
  if (parsed.error) return parsed.error;
  requireEmailVault(env);
  const body = parsed.data;
  const candidate = existing.connectorType === "jmap"
    ? { accessToken: String(body.token || body.accessToken || "").trim() }
    : { password: String(body.password || body.appPassword || "").trim() };
  if ((existing.connectorType === "jmap" && !candidate.accessToken) || (existing.connectorType === "imap" && !candidate.password)) {
    return jsonResponse({ error: "Replacement credential is required." }, 400, NO_STORE);
  }
  const tempVault = createMemorySecretVault();
  await tempVault.setSecret({ tenant: auth.tenant, provider: "email-source", accountId: existing.id, name: "credentials" }, candidate);
  let connector = null;
  try {
    connector = await createConnectorForSource(existing, env, { tenant: auth.tenant, vault: tempVault });
    if (typeof connector.connect === "function") await connector.connect();
    else await connector.fetchRecent(1);
  } catch (err) {
    const classified = classifySourceError(err);
    return jsonResponse({ error: classified.message }, classified.terminal ? 401 : 502, NO_STORE);
  } finally {
    if (typeof connector?.disconnect === "function") await connector.disconnect().catch(() => void 0);
  }
  await saveSourceCredentials(env, existing.id, candidate, auth.tenant);
  const updated = await updateEmailSourceMetadata(env, existing.id, { status: "connected", paused: false, lastError: null, authAlertSentAt: null }, auth.tenant);
  await reloadSupervisor(env);
  return jsonResponse({ success: true, source: updated }, 200, NO_STORE);
}

async function handleCronRoute(request, env, route) {
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: NO_STORE });
  const configuredSecret = String(env?.SOURCES_CRON_SECRET || env?.CRON_SECRET || "").trim();
  const providedSecret = extractCronSecret(request);
  let authorized = Boolean(configuredSecret && providedSecret && constantTimeEqual(providedSecret, configuredSecret));
  if (!authorized && request.method === "POST") {
    const adminCheck = await authorizeAdmin(request, env, route);
    if (!adminCheck.ok) return adminCheck.response;
    authorized = true;
  }
  if (!authorized) return jsonResponse({ error: "Unauthorized" }, 401, NO_STORE);
  const result = await runScheduledEmailSync(env);
  return jsonResponse({ success: true, result }, 200, NO_STORE);
}

export async function handleSourcesRoute(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  const webhookMatch = path.match(/^\/sources\/webhook\/(ms-graph|gmail|jmap)\/([^/]+)$/);
  if (webhookMatch && webhookMatch[1] && webhookMatch[2]) {
    return handleSourceWebhook(request, env, webhookMatch[1], decodeURIComponent(webhookMatch[2]));
  }
  const callbackMatch = path.match(/^\/sources\/oauth\/([^/]+)\/callback$/);
  if (callbackMatch && callbackMatch[1] && request.method === "GET") {
    return handleOAuthCallback(request, env, decodeURIComponent(callbackMatch[1]));
  }
  if (path === "/sources/cron") return handleCronRoute(request, env, path);

  const adminCheck = await authorizeAdmin(request, env, path);
  if (!adminCheck.ok || !adminCheck.auth) return adminCheck.response;
  const auth = adminCheck.auth;

  try {
    if (path === "/sources/catalog" && request.method === "GET") {
      const runtime = detectRuntime(env);
      const vaultSetup = await buildVaultSetupMetadata(env, runtime);
      return jsonResponse({
        providers: listEmailProviderCatalog(),
        runtime,
        capabilities: { supportsImapIdle: runtime === "node", supportsServerlessImapPoll: runtime !== "node", supportsProtonBridge: runtime === "node", vaultReady: vaultSetup.ready },
        vaultSetup,
        oauthApps: await getMaskedOAuthAppSummary(env, auth.tenant)
      }, 200, NO_STORE);
    }
    if (path === "/sources/discover" && request.method === "POST") {
      const parsed = await parseObjectBody(request, true);
      if (parsed.error) return parsed.error;
      const result = await discoverEmailProvider(String(parsed.data.email || parsed.data.domain || ""), { dnsResolver: env?.DNS_RESOLVER });
      return jsonResponse(result, 200, NO_STORE);
    }
    if (path === "/sources" && request.method === "GET") {
      const runtime = detectRuntime(env);
      const vaultSetup = await buildVaultSetupMetadata(env, runtime);
      return jsonResponse({ sources: await listEmailSources(env, auth.tenant), runtime, vaultReady: vaultSetup.ready, vaultSetup }, 200, NO_STORE);
    }
    if (path === "/sources/connect" && request.method === "POST") return await handleConnectSource(request, env, auth);
    if (path === "/sources/vault/cloudflare-secret" && request.method === "POST") return await handleCloudflareVaultSecret(request, env);
    if (path === "/sources/oauth-apps" && request.method === "POST") {
      const parsed = await parseObjectBody(request, true);
      if (parsed.error) return parsed.error;
      const provider = String(parsed.data.provider || "").trim();
      if (parsed.data.clear === true) await clearOAuthAppCredentials(env, provider, auth.tenant);
      else await saveOAuthAppCredentials(env, provider, parsed.data, auth.tenant);
      return jsonResponse({ success: true, oauthApps: await getMaskedOAuthAppSummary(env, auth.tenant) }, 200, NO_STORE);
    }
    if (path === "/sources/oauth/ms_graph/device/start" && request.method === "POST") {
      const parsed = await parseObjectBody(request, false);
      if (parsed.error) return parsed.error;
      return await handleMsDeviceStart(env, auth, parsed.data);
    }
    if (path === "/sources/oauth/ms_graph/device/poll" && request.method === "POST") {
      const parsed = await parseObjectBody(request, true);
      if (parsed.error) return parsed.error;
      return await handleMsDevicePoll(request, env, auth, parsed.data);
    }
    const nativeMatch = path.match(/^\/sources\/oauth\/(ms_graph|fastmail)\/native\/(start|complete)$/);
    if (nativeMatch && nativeMatch[1] && request.method === "POST") {
      const parsed = await parseObjectBody(request, true);
      if (parsed.error) return parsed.error;
      return nativeMatch[2] === "start"
        ? await handleNativeStart(env, auth, nativeMatch[1], parsed.data)
        : await handleNativeComplete(request, env, auth, nativeMatch[1], parsed.data);
    }
    const oauthStartMatch = path.match(/^\/sources\/oauth\/([^/]+)\/start$/);
    if (oauthStartMatch && oauthStartMatch[1] && request.method === "POST") {
      const parsed = await parseObjectBody(request, false);
      if (parsed.error) return parsed.error;
      return await handleOAuthStart(request, env, auth, decodeURIComponent(oauthStartMatch[1]), parsed.data);
    }
    if (path === "/sources/sync" && request.method === "POST") {
      const syncDeps = auth.isCapabilityToken ? { force: true } : { force: true, tenantFilter: auth.tenant };
      return jsonResponse({ success: true, result: await runScheduledEmailSync(env, syncDeps) }, 200, NO_STORE);
    }
    const actionMatch = path.match(/^\/sources\/([^/]+)\/(reconnect|dry-run|sync)$/);
    if (actionMatch && actionMatch[1] && actionMatch[2] && request.method === "POST") {
      const sourceId = decodeURIComponent(actionMatch[1]);
      if (actionMatch[2] === "reconnect") return await handleReconnectSource(request, env, auth, sourceId);
      const source = await getEmailSource(env, sourceId, auth.tenant);
      if (!source) return jsonResponse({ error: "Account not found" }, 404, NO_STORE);
      if (actionMatch[2] === "dry-run") return jsonResponse(await dryRunEmailSource(source, env, { tenant: auth.tenant }), 200, NO_STORE);
      return jsonResponse(await syncEmailSource(source, env, { tenant: auth.tenant, force: true }), 200, NO_STORE);
    }
    const idMatch = path.match(/^\/sources\/([^/]+)$/);
    if (idMatch && idMatch[1]) {
      const sourceId = decodeURIComponent(idMatch[1]);
      if (request.method === "PATCH") {
        const parsed = await parseObjectBody(request, true);
        if (parsed.error) return parsed.error;
        const patch = {};
        for (const field of ["label", "folders", "accountTypeHint", "pollIntervalMinutes", "paused", "rulesOverride", "promptProfileOverride"]) {
          if (parsed.data[field] !== undefined) patch[field] = parsed.data[field];
        }
        const updated = await updateEmailSourceMetadata(env, sourceId, patch, auth.tenant);
        if (!updated) return jsonResponse({ error: "Account not found" }, 404, NO_STORE);
        await reloadSupervisor(env);
        return jsonResponse({ success: true, source: updated }, 200, NO_STORE);
      }
      if (request.method === "DELETE") {
        const deleted = await deleteEmailSource(env, sourceId, auth.tenant);
        if (!deleted) return jsonResponse({ error: "Account not found" }, 404, NO_STORE);
        await reloadSupervisor(env);
        return jsonResponse({ success: true, deleted: true }, 200, NO_STORE);
      }
    }
    return new Response("Not found", { status: 404, headers: NO_STORE });
  } catch (err) {
    return jsonResponse({ error: getErrorMessage(err), code: err && typeof err === "object" && "code" in err ? err.code : undefined }, getErrorStatusCode(err, 502), NO_STORE);
  }
}

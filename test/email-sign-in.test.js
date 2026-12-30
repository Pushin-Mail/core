import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/app.js";
import { createMemoryStore } from "../src/core/store.js";
import { createRbacAuthProvider } from "../src/core/auth-provider.js";
import { createConnectorForSource, dryRunEmailSource, runScheduledEmailSync, sanitizeSourceErrorText, syncEmailSource } from "../src/core/email-sync.js";
import { getSourceCredentials, listEmailSources, upsertEmailSource, saveSourceCredentials } from "../src/core/email-sources.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { createNodeConnectorSupervisor } from "../src/runtimes/node-connector-supervisor.js";
import { computeCodeChallenge, DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID } from "../src/connectors/email/oauth-flow.js";
import { createEncryptedSecretVault } from "../src/core/secret-vault.js";
import { saveUpdateCredentials } from "../src/core/update-store.js";
import { listEmailProviderCatalog } from "../src/connectors/email/provider-catalog.js";
import { settingsSourceGuidesScript } from "../src/ui/sourceGuidesScript.js";
import { settingsSourcesScript } from "../src/ui/sourcesScript.js";
import { settingsClientScript } from "../src/ui/clientScript.js";
import { normalizeInboundMessagePayload } from "../src/core/inbound-message.js";

const realFetch = globalThis.fetch;
let fetchCalls = [];
let mockFetchHandler = null;

beforeEach(() => {
  fetchCalls = [];
  mockFetchHandler = null;
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    if (mockFetchHandler) return mockFetchHandler(String(url), init);
    return new Response(JSON.stringify({ ok: true, status: 1 }));
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function createCountingStore() {
  const base = createMemoryStore();
  let writes = 0;
  let reads = 0;
  return {
    get writes() { return writes; },
    get reads() { return reads; },
    resetCounts() { writes = 0; reads = 0; },
    async getJson(k) { reads++; return base.getJson(k); },
    async putJson(k, v, o) { writes++; return base.putJson(k, v, o); },
    async getText(k) { reads++; return base.getText(k); },
    async putText(k, v, o) { writes++; return base.putText(k, v, o); },
    async delete(k) { writes++; return base.delete(k); }
  };
}

function makeFakeImapTransport(opts = {}) {
  const commands = [];
  return {
    commands,
    factory: async () => ({
      async sendCommand(_tag, cmd) {
        commands.push(cmd);
        if (opts.failAuth && (cmd.startsWith("LOGIN") || cmd.startsWith("AUTHENTICATE"))) {
          throw new Error("IMAP command failed: A1 NO [AUTHENTICATIONFAILED] Invalid credentials");
        }
        if (cmd.startsWith("EXAMINE")) return "* OK [UIDVALIDITY 42]\r\nA OK";
        if (cmd.startsWith("UID SEARCH ALL")) return `* SEARCH ${(opts.allUids || [1, 2, 3]).join(" ")}\r\nA OK`;
        if (cmd.startsWith("UID SEARCH UID")) return `* SEARCH ${(opts.newUids || []).join(" ")}\r\nA OK`;
        if (cmd.startsWith("UID FETCH")) {
          const uid = Number((cmd.match(/UID FETCH (\d+)/) || [])[1] || 1);
          const mime = `From: sender${uid}@example.com\r\nSubject: Msg ${uid}\r\nMessage-ID: <m${uid}@example.com>\r\n\r\nUrgent outage ${uid}`;
          const size = new TextEncoder().encode(mime).byteLength;
          return `* ${uid} FETCH (BODY[] {${size}}\r\n${mime})\r\nA OK`;
        }
        return "A OK";
      },
      async idle() { return false; },
      close() {}
    })
  };
}

test("sources routes enforce auth, CSRF, RBAC, tenant isolation, and fail closed without SECRET_VAULT_KEY", async () => {
  const store = createMemoryStore();
  const envNoVault = { ADMIN_TOKEN: "adm", SETTINGS_STORE: store };
  const unauth = await handleRequest(new Request("https://ex.com/sources"), envNoVault);
  assert.equal(unauth.status, 401);

  const csrf = await handleRequest(new Request("https://ex.com/sources/connect", {
    method: "POST",
    headers: { Cookie: "et_admin_token=adm", Origin: "https://evil.example", "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "icloud", email: "a@icloud.com", password: "pw" })
  }), envNoVault);
  assert.equal(csrf.status, 403);

  const noVaultConnect = await handleRequest(new Request("https://ex.com/sources/connect", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "icloud", email: "a@icloud.com", password: "pw" })
  }), envNoVault);
  assert.equal(noVaultConnect.status, 503);
  assert.equal((await noVaultConnect.json()).code, "vault_required");

  const tokenMap = {
    adminA: { authenticated: true, principal: { id: "uA", roles: ["org_admin"] }, tenant: { orgId: "orgA", userId: "uA", accountId: "a" } },
    adminB: { authenticated: true, principal: { id: "uB", roles: ["org_admin"] }, tenant: { orgId: "orgB", userId: "uB", accountId: "b" } },
    viewerA: { authenticated: true, principal: { id: "vA", roles: ["viewer"] }, tenant: { orgId: "orgA", userId: "vA", accountId: "a" } }
  };
  const authProvider = createRbacAuthProvider({
    verify: async (request) => {
      const bearer = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      return Object.prototype.hasOwnProperty.call(tokenMap, bearer) ? tokenMap[bearer] : { authenticated: false };
    }
  });
  const imap = makeFakeImapTransport();
  const rbacEnv = {
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "master-test-key",
    AUTH_PROVIDER: authProvider,
    IMAP_TRANSPORT_FACTORY: imap.factory
  };
  const forbiddenViewer = await handleRequest(new Request("https://ex.com/sources", {
    headers: { Authorization: "Bearer viewerA" }
  }), rbacEnv);
  assert.equal(forbiddenViewer.status, 403);

  const createA = await handleRequest(new Request("https://ex.com/sources/connect", {
    method: "POST",
    headers: { Authorization: "Bearer adminA", "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "icloud", email: "a@icloud.com", password: "secret-app-password" })
  }), rbacEnv);
  assert.equal(createA.status, 201);
  const idA = (await createA.json()).source.id;

  const listB = await handleRequest(new Request("https://ex.com/sources", {
    headers: { Authorization: "Bearer adminB" }
  }), rbacEnv);
  assert.equal((await listB.json()).sources.length, 0);

  const delB = await handleRequest(new Request(`https://ex.com/sources/${idA}`, {
    method: "DELETE",
    headers: { Authorization: "Bearer adminB" }
  }), rbacEnv);
  assert.equal(delB.status, 404);
});

test("IMAP connect bootstraps cursor to now, dry-run returns 3 emails without pushes, and export strips secrets", async () => {
  const store = createMemoryStore({
    settings: { notificationTargets: [{ id: "t1", type: "ntfy", topic: "alerts" }] }
  });
  const imap = makeFakeImapTransport({ allUids: [10, 11, 12, 13] });
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-1",
    IMAP_TRANSPORT_FACTORY: imap.factory,
    AI: { run: async () => ({ response: { is_urgent: true, account_type: "PERSONAL", reason: "Urgent", summary: "Alert" } }) }
  };

  const connectRes = await handleRequest(new Request("https://ex.com/sources/connect", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "icloud", email: "alice@icloud.com", password: "app-pw-value" })
  }), env);
  assert.equal(connectRes.status, 201);
  const source = (await connectRes.json()).source;
  assert.ok(!JSON.stringify(source).includes("app-pw-value"));
  assert.equal(fetchCalls.length, 0);

  const dryRes = await handleRequest(new Request(`https://ex.com/sources/${source.id}/dry-run`, {
    method: "POST",
    headers: { "X-Admin-Token": "adm" }
  }), env);
  assert.equal(dryRes.status, 200);
  const dryJson = await dryRes.json();
  assert.equal(dryJson.count, 3);
  assert.equal(dryJson.emails[0].subject, "Msg 13");
  assert.equal(fetchCalls.length, 0);

  const exportRes = await handleRequest(new Request("https://ex.com/settings/export?token=adm"), env);
  const exported = await exportRes.text();
  assert.ok(!exported.includes("app-pw-value"));
  assert.ok(!exported.includes("emailSources"));
});

test("OAuth PKCE start/callback verifies single-use state, stores tokens encrypted, and supports reconnect", async () => {
  const store = createMemoryStore();
  let exchangedVerifier = "";
  mockFetchHandler = async (url, init) => {
    if (url.includes("oauth2.googleapis.com/token")) {
      const form = new URLSearchParams(String(init.body || ""));
      exchangedVerifier = form.get("code_verifier") || "";
      return new Response(JSON.stringify({ access_token: "g-access", refresh_token: "g-refresh", expires_in: 3600 }));
    }
    if (url.includes("gmail.googleapis.com/gmail/v1/users/me/profile")) {
      return new Response(JSON.stringify({ emailAddress: "alice@gmail.com", historyId: "500" }));
    }
    return new Response(JSON.stringify({}));
  };
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-2",
    GMAIL_OAUTH_CLIENT_ID: "g-client-id",
    GMAIL_OAUTH_CLIENT_SECRET: "g-client-secret"
  };

  const startRes = await handleRequest(new Request("https://app.example.com/sources/oauth/gmail/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "alice@gmail.com" })
  }), env);
  assert.equal(startRes.status, 200);
  const bindCookie = (startRes.headers.get("Set-Cookie") || "").split(";")[0];
  assert.ok(bindCookie.startsWith("et_oauth_bind="));
  const startData = await startRes.json();
  const authUrl = new URL(startData.authorizeUrl);
  assert.equal(authUrl.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.readonly");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");

  const missingCookieRes = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/gmail/callback?code=c1&state=${encodeURIComponent(startData.state)}`),
    env
  );
  assert.equal(missingCookieRes.status, 302);
  assert.ok(missingCookieRes.headers.get("Location").includes("sourceError=OAuth+session+mismatch"));
  assert.equal(exchangedVerifier, "");

  const startRes2 = await handleRequest(new Request("https://app.example.com/sources/oauth/gmail/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "alice@gmail.com" })
  }), env);
  const startData2 = await startRes2.json();
  const mismatchRes = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/gmail/callback?code=c1&state=${encodeURIComponent(startData2.state)}`, {
      headers: { Cookie: "et_oauth_bind=wrong-nonce" }
    }),
    env
  );
  assert.equal(mismatchRes.status, 302);
  assert.ok(mismatchRes.headers.get("Location").includes("sourceError=OAuth+session+mismatch"));
  assert.equal(exchangedVerifier, "");

  const startRes3 = await handleRequest(new Request("https://app.example.com/sources/oauth/gmail/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "alice@gmail.com" })
  }), env);
  const bindCookie3 = (startRes3.headers.get("Set-Cookie") || "").split(";")[0];
  const startData3 = await startRes3.json();
  const cbRes = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/gmail/callback?code=c1&state=${encodeURIComponent(startData3.state)}`, {
      headers: { Cookie: bindCookie3 }
    }),
    env
  );
  assert.equal(cbRes.status, 302);
  const loc = new URL(cbRes.headers.get("Location"));
  const connectedId = loc.searchParams.get("sourceConnected");
  assert.ok(connectedId);
  assert.equal(await computeCodeChallenge(exchangedVerifier), new URL(startData3.authorizeUrl).searchParams.get("code_challenge"));

  const replayRes = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/gmail/callback?code=c1&state=${encodeURIComponent(startData3.state)}`, {
      headers: { Cookie: bindCookie3 }
    }),
    env
  );
  assert.equal(replayRes.status, 302);
  assert.ok(replayRes.headers.get("Location").includes("sourceError="));
});

test("Microsoft device code flow and webhook receiver fail closed and auto-sync", async () => {
  const store = createMemoryStore();
  let pollCount = 0;
  const tokenClients = [];
  mockFetchHandler = async (url, init) => {
    if (url.includes("/devicecode")) {
      return new Response(JSON.stringify({ device_code: "dc-1", user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", expires_in: 600, interval: 5 }));
    }
    if (url.includes("/oauth2/v2.0/token")) {
      pollCount++;
      tokenClients.push(new URLSearchParams(String(init?.body)).get("client_id"));
      if (pollCount === 1) return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 });
      return new Response(JSON.stringify({ access_token: "ms-access", refresh_token: "ms-refresh", expires_in: 3600 }));
    }
    if (url.includes("/v1.0/me?")) return new Response(JSON.stringify({ mail: "bob@outlook.com" }));
    if (url.includes("/messages/delta")) return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?t=1" }));
    if (url.includes("/subscriptions")) return new Response(JSON.stringify({ id: "sub-1", expirationDateTime: new Date(Date.now() + 86400000 * 2).toISOString() }));
    return new Response(JSON.stringify({}));
  };
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-3",
    MS_GRAPH_OAUTH_CLIENT_ID: "ms-cid"
  };

  const start = await (await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), env)).json();
  assert.equal(start.userCode, "ABCD-EFGH");

  const pending = await (await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/poll", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ flowId: start.flowId })
  }), env)).json();
  assert.equal(pending.status, "pending");
  env.MS_GRAPH_OAUTH_CLIENT_ID = "changed-mid-sign-in";

  const authorized = await (await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/poll", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ flowId: start.flowId })
  }), env)).json();
  assert.equal(authorized.status, "authorized");
  const sourceId = authorized.source.id;
  assert.deepEqual(tokenClients, ["ms-cid", "ms-cid"]);
  assert.equal((await getSourceCredentials(env, sourceId)).clientId, "ms-cid");

  const handshake = await handleRequest(new Request(`https://app.example.com/sources/webhook/ms-graph/${sourceId}?validationToken=hello-vt`, { method: "POST" }), env);
  assert.equal(handshake.status, 200);
  assert.equal(await handshake.text(), "hello-vt");

  const badWebhook = await handleRequest(new Request(`https://app.example.com/sources/webhook/ms-graph/${sourceId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value: [{ clientState: "wrong-secret" }] })
  }), env);
  assert.equal(badWebhook.status, 401);
});

test("terminal auth error pauses account and dispatches one deduplicated reconnect alert; empty polls do 0 KV writes", async () => {
  const store = createCountingStore();
  const env = {
    ADMIN_TOKEN: "adm",
    SOURCES_CRON_SECRET: "cron-sec",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-4",
    IMAP_TRANSPORT_FACTORY: makeFakeImapTransport({ newUids: [] }).factory
  };

  store.resetCounts();
  const emptyCron = await runScheduledEmailSync(env);
  assert.equal(emptyCron.tenants, 0);
  assert.equal(store.writes, 0);

  const deniedCron = await handleRequest(new Request("https://app.example.com/sources/cron"), env);
  assert.equal(deniedCron.status, 401);
  const okCron = await handleRequest(new Request("https://app.example.com/sources/cron", {
    headers: { Authorization: "Bearer cron-sec" }
  }), env);
  assert.equal(okCron.status, 200);

  await handleRequest(new Request("https://app.example.com/sources/connect", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "icloud", email: "poll@icloud.com", password: "pw" })
  }), env);

  store.resetCounts();
  const synced = await runScheduledEmailSync(env, { now: Date.now() });
  assert.equal(synced.checked, 1);
  assert.equal(synced.synced, 1);
  assert.equal(store.writes, 0);

  const [source] = await listEmailSources(env);
  const alerts = [];
  const failing = await syncEmailSource(source, { ...env, IMAP_TRANSPORT_FACTORY: makeFakeImapTransport({ failAuth: true }).factory }, {
    dispatchNotifications: async (_e, payload) => { alerts.push(payload); }
  });
  assert.equal(failing.status, "auth_expired");
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].title.includes("Reconnect Mailbox"));

  const [pausedSource] = await listEmailSources(env);
  assert.equal(pausedSource.paused, true);
  assert.equal(pausedSource.status, "auth_expired");

  await syncEmailSource(pausedSource, env, {
    force: true,
    connector: { syncNew: async () => { throw new Error("AUTHENTICATIONFAILED"); } },
    dispatchNotifications: async (_e, payload) => { alerts.push(payload); }
  });
  assert.equal(alerts.length, 1);
});

test("Proton Bridge is rejected on serverless and Node supervisor starts/stops cleanly", async () => {
  const store = createMemoryStore();
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_KV: store,
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-5",
    IMAP_TRANSPORT_FACTORY: makeFakeImapTransport().factory
  };
  const rejected = await handleRequest(new Request("https://ex.com/sources/connect", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "proton_bridge", email: "u@proton.me", password: "pw" })
  }), env);
  assert.equal(rejected.status, 400);

  const vault = createEncryptedSecretVault(store, { masterKey: "vault-secret-5" });
  const nodeEnv = { SETTINGS_STORE: store, SECRET_VAULT: vault, IMAP_TRANSPORT_FACTORY: makeFakeImapTransport().factory };
  await saveSourceCredentials(nodeEnv, "sup-1", { password: "pw" });
  await upsertEmailSource(nodeEnv, { id: "sup-1", providerId: "icloud", connectorType: "imap", authMode: "app_password", email: "s@icloud.com", host: "imap.mail.me.com", port: 993 });
  const supervisor = createNodeConnectorSupervisor(nodeEnv, {
    refreshIntervalMs: 60000,
    idleTimeoutMs: 50,
    syncFn: async () => ({ skipped: false, newCount: 0 }),
    createConnector: async () => ({ syncNew: async () => ({ envelopes: [] }), idleOnce: async () => false, disconnect: async () => {} })
  });
  await supervisor.start();
  assert.equal(supervisor.activeCount(), 1);
  await supervisor.stop();
  assert.equal(supervisor.activeCount(), 0);
});

test("reconnect rejects mismatched provider, orgLockedPolicies hold over rulesOverride, sanitizer redacts secrets, and supervisor aborts/serializes", async () => {
  const store = createMemoryStore();
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-6",
    GMAIL_OAUTH_CLIENT_ID: "g-cid",
    MS_GRAPH_OAUTH_CLIENT_ID: "m-cid",
    IMAP_TRANSPORT_FACTORY: makeFakeImapTransport().factory
  };
  await upsertEmailSource(env, { id: "imap-1", providerId: "icloud", connectorType: "imap", authMode: "app_password", email: "x@icloud.com", host: "imap.mail.me.com", port: 993 });
  await upsertEmailSource(env, { id: "ms-1", providerId: "outlook", connectorType: "ms_graph", authMode: "oauth_device_code", email: "y@outlook.com" });

  const mismatchGmail = await handleRequest(new Request("https://app.example.com/sources/oauth/gmail/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ reconnectAccountId: "imap-1" })
  }), env);
  assert.equal(mismatchGmail.status, 400);

  const mismatchMs = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ reconnectAccountId: "imap-1" })
  }), env);
  assert.equal(mismatchMs.status, 400);

  const mismatchMsOnGmail = await handleRequest(new Request("https://app.example.com/sources/oauth/gmail/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ reconnectAccountId: "ms-1" })
  }), env);
  assert.equal(mismatchMsOnGmail.status, 400);

  const tenant = { orgId: "locked-org", userId: "u1", accountId: "a1" };
  await saveOrgPolicy(env, "locked-org", {
    orgLockedPolicies: { rules: { neverUrgentSenders: ["spam@locked.example"] } }
  });
  let observedSettings = null;
  const lockedSource = {
    id: "lock-1",
    connectorType: "imap",
    rulesOverride: { neverUrgentSenders: [], quietHours: { enabled: false } }
  };
  await dryRunEmailSource(lockedSource, env, {
    tenant,
    settings: { rules: { neverUrgentSenders: [], quietHours: { enabled: true, start: "22:00", end: "07:00" } } },
    connector: { fetchRecent: async () => [{ messageId: "m1", from: "spam@locked.example", subject: "Hi", bodyText: "Yo" }], disconnect: async () => {} },
    triageFn: async (_envInput, _e, opts) => {
      observedSettings = opts.settings;
      return { is_urgent: false, account_type: "OTHER", reason: "rule", priority: 0, _meta: { source: "rule" } };
    }
  });
  assert.ok(observedSettings.rules.neverUrgentSenders.includes("spam@locked.example"));
  assert.equal(observedSettings.rules.quietHours.start, "22:00");

  const redacted = sanitizeSourceErrorText('LOGIN "me@ex.com" "my-app-pw\\"tail" AUTHENTICATE XOAUTH2 dXNlcj1h {"access_token":"at-123","accessToken":"atk\\"tail","refresh_token":"rt-456","client_secret":"cs-789","password":"pw-000"}');
  assert.ok(!redacted.includes("my-app-pw"));
  assert.ok(!redacted.includes("tail"));
  assert.ok(!redacted.includes("dXNlcj1h"));
  assert.ok(!redacted.includes("at-123"));
  assert.ok(!redacted.includes("atk"));
  assert.ok(!redacted.includes("rt-456"));
  assert.ok(!redacted.includes("cs-789"));
  assert.ok(!redacted.includes("pw-000"));

  let startedWorkers = 0;
  let idleAborted = false;
  const supEnv = { SETTINGS_STORE: store, SECRET_VAULT_KEY: "vault-secret-6" };
  const sup = createNodeConnectorSupervisor(supEnv, {
    listTenants: async () => [{ orgId: "t", userId: "u", accountId: "a" }],
    listSources: async () => [{ id: "w1", connectorType: "imap", status: "connected", paused: false, updatedAt: "v1" }],
    syncFn: async () => ({ skipped: false, newCount: 0 }),
    createConnector: async () => {
      startedWorkers++;
      return {
        syncNew: async () => ({ envelopes: [] }),
        idleOnce: async (_ms, opts) => new Promise((resolve) => {
          opts?.signal?.addEventListener("abort", () => { idleAborted = true; resolve(false); }, { once: true });
        }),
        disconnect: async () => {}
      };
    }
  });
  await Promise.all([sup.reload(), sup.reload()]);
  assert.equal(sup.activeCount(), 1);
  const startStop = Date.now();
  await sup.stop();
  assert.ok(Date.now() - startStop < 200);
  assert.equal(idleAborted, true);
  assert.equal(startedWorkers, 1);
});

test("vaultSetup metadata reports auto-configure availability across runtimes without leaking tokens", async () => {
  const store = createMemoryStore();
  const cfNoCreds = { ADMIN_TOKEN: "adm", SETTINGS_STORE: store, UPDATE_RUNTIME: "cloudflare" };
  const catNoCreds = await (await handleRequest(new Request("https://ex.com/sources/catalog", {
    headers: { "X-Admin-Token": "adm" }
  }), cfNoCreds)).json();
  assert.deepEqual(catNoCreds.vaultSetup, {
    ready: false,
    runtime: "cloudflare",
    canAutoConfigure: false,
    hasApiToken: false,
    accountId: "",
    workerName: ""
  });

  await saveUpdateCredentials(cfNoCreds, {
    cloudflareApiToken: "secret-cf-tok",
    cloudflareAccountId: "0123456789abcdef0123456789abcdef",
    cloudflareWorkerName: "my-mail-worker"
  });
  const listWithCreds = await (await handleRequest(new Request("https://ex.com/sources", {
    headers: { "X-Admin-Token": "adm" }
  }), cfNoCreds)).json();
  assert.deepEqual(listWithCreds.vaultSetup, {
    ready: false,
    runtime: "cloudflare",
    canAutoConfigure: true,
    hasApiToken: true,
    accountId: "0123456789abcdef0123456789abcdef",
    workerName: "my-mail-worker"
  });
  assert.equal(JSON.stringify(listWithCreds).includes("secret-cf-tok"), false);

  const cfReady = { ...cfNoCreds, SECRET_VAULT_KEY: "existing-key" };
  const listReady = await (await handleRequest(new Request("https://ex.com/sources", {
    headers: { "X-Admin-Token": "adm" }
  }), cfReady)).json();
  assert.equal(listReady.vaultSetup.ready, true);
  assert.equal(listReady.vaultSetup.canAutoConfigure, false);

  const nodeEnv = { ADMIN_TOKEN: "adm", SETTINGS_STORE: store, UPDATE_RUNTIME: "node" };
  const nodeCatalog = await (await handleRequest(new Request("https://ex.com/sources/catalog", {
    headers: { "X-Admin-Token": "adm" }
  }), nodeEnv)).json();
  assert.deepEqual(nodeCatalog.vaultSetup, {
    ready: false,
    runtime: "node",
    canAutoConfigure: false
  });
});

test("POST /sources/vault/cloudflare-secret enforces auth, CSRF, RBAC, non-overwrite, and handles ephemeral creds and errors", async () => {
  const store = createMemoryStore();
  const baseEnv = { ADMIN_TOKEN: "adm", SETTINGS_STORE: store, UPDATE_RUNTIME: "cloudflare" };
  const unauth = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    body: "{}"
  }), baseEnv);
  assert.equal(unauth.status, 401);

  const csrf = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { Cookie: "et_admin_token=adm", Origin: "https://evil.example", "Content-Type": "application/json" },
    body: "{}"
  }), baseEnv);
  assert.equal(csrf.status, 403);

  const viewerEnv = {
    SETTINGS_STORE: store,
    UPDATE_RUNTIME: "cloudflare",
    AUTH_PROVIDER: createRbacAuthProvider({
      verify: async (req) => (
        req.headers.get("Authorization") === "Bearer viewer"
          ? { authenticated: true, principal: { id: "v", roles: ["viewer"] }, tenant: { orgId: "o", userId: "v", accountId: "a" } }
          : { authenticated: false }
      )
    })
  };
  const viewerRes = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { Authorization: "Bearer viewer", "Content-Type": "application/json" },
    body: "{}"
  }), viewerEnv);
  assert.equal(viewerRes.status, 403);

  const alreadyEnv = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), { ...baseEnv, SECRET_VAULT_KEY: "already-here" });
  assert.equal(alreadyEnv.status, 409);
  assert.equal((await alreadyEnv.json()).code, "vault_already_configured");

  const nodeRes = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), { ...baseEnv, UPDATE_RUNTIME: "node" });
  assert.equal(nodeRes.status, 400);

  const badCreds = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      cloudflareApiToken: "cf-tok",
      cloudflareAccountId: "bad!",
      cloudflareWorkerName: "valid-worker"
    })
  }), baseEnv);
  assert.equal(badCreds.status, 400);

  const badWorker = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      cloudflareApiToken: "cf-tok",
      cloudflareAccountId: "0123456789abcdef0123456789abcdef",
      cloudflareWorkerName: "BAD_NAME"
    })
  }), baseEnv);
  assert.equal(badWorker.status, 400);

  const shortSecret = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      secretValue: "too-short",
      cloudflareApiToken: "cf-tok",
      cloudflareAccountId: "0123456789abcdef0123456789abcdef",
      cloudflareWorkerName: "mail-worker"
    })
  }), baseEnv);
  assert.equal(shortSecret.status, 400);

  const nonStringSecret = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      secretValue: 12345,
      cloudflareApiToken: "cf-tok",
      cloudflareAccountId: "0123456789abcdef0123456789abcdef",
      cloudflareWorkerName: "mail-worker"
    })
  }), baseEnv);
  assert.equal(nonStringSecret.status, 400);

  let unverifiedPutAttempted = false;
  mockFetchHandler = async (url, init) => {
    if (url.endsWith("/secrets") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify({ success: true, result: null }), { status: 200 });
    }
    if (url.endsWith("/secrets") && init?.method === "PUT") {
      unverifiedPutAttempted = true;
      return new Response(JSON.stringify({ success: true }));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const unverifiedList = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      cloudflareApiToken: "cf-tok-unverified",
      cloudflareAccountId: "0123456789abcdef0123456789abcdef",
      cloudflareWorkerName: "mail-worker"
    })
  }), baseEnv);
  assert.equal(unverifiedList.status, 502);
  assert.equal(unverifiedPutAttempted, false);

  mockFetchHandler = async (url, init) => {
    if (url.endsWith("/secrets") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify({ success: true, result: [{ name: "ADMIN_TOKEN" }, { name: "SECRET_VAULT_KEY" }] }), { status: 200 });
    }
    throw new Error("Should not PUT when SECRET_VAULT_KEY already exists");
  };
  const alreadyRemote = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      cloudflareApiToken: "cf-tok-remote",
      cloudflareAccountId: "0123456789abcdef0123456789abcdef",
      cloudflareWorkerName: "mail-worker"
    })
  }), baseEnv);
  assert.equal(alreadyRemote.status, 409);
  assert.equal((await alreadyRemote.json()).code, "vault_already_configured");

  fetchCalls = [];
  let putBody = null;
  mockFetchHandler = async (url, init) => {
    if (url.endsWith("/secrets") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify({ success: true, result: [{ name: "ADMIN_TOKEN" }] }), { status: 200 });
    }
    if (url.endsWith("/secrets") && init?.method === "PUT") {
      putBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ success: true, result: { name: "SECRET_VAULT_KEY", type: "secret_text" } }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const ephemeralRes = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      credentials: {
        cloudflareApiToken: "ephemeral-secret-tok",
        cloudflareAccountId: "0123456789abcdef0123456789abcdef",
        cloudflareWorkerName: "mail-worker"
      }
    })
  }), baseEnv);
  assert.equal(ephemeralRes.status, 200);
  const ephemeralJson = await ephemeralRes.json();
  assert.equal(ephemeralJson.success, true);
  assert.equal(ephemeralJson.secretName, "SECRET_VAULT_KEY");
  assert.equal(ephemeralJson.workerName, "mail-worker");
  assert.equal(JSON.stringify(ephemeralJson).includes("ephemeral-secret-tok"), false);
  assert.equal(JSON.stringify(ephemeralJson).includes(putBody.text), false);
  assert.equal(putBody.name, "SECRET_VAULT_KEY");
  assert.equal(putBody.type, "secret_text");
  assert.match(putBody.text, /^[0-9a-f]{64}$/);
  assert.equal(fetchCalls[1].init.headers.Authorization, "Bearer ephemeral-secret-tok");
  assert.equal(await store.getJson("system:update:credentials"), null);

  await saveUpdateCredentials(baseEnv, {
    cloudflareApiToken: "saved-cf-tok",
    cloudflareAccountId: "0123456789abcdef0123456789abcdef",
    cloudflareWorkerName: "saved-worker"
  });
  fetchCalls = [];
  const savedRes = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), baseEnv);
  assert.equal(savedRes.status, 200);
  assert.equal((await savedRes.json()).workerName, "saved-worker");
  assert.equal(fetchCalls[0].url, "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/scripts/saved-worker/secrets");
  assert.equal(fetchCalls[1].init.headers.Authorization, "Bearer saved-cf-tok");

  mockFetchHandler = async () => new Response(JSON.stringify({ success: false, errors: [{ message: "Authentication error" }] }), { status: 403 });
  const cfErrRes = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), baseEnv);
  assert.equal(cfErrRes.status, 502);
  assert.equal((await cfErrRes.text()).includes("saved-cf-tok"), false);

  mockFetchHandler = async () => { throw new Error("socket hang up saved-cf-tok"); };
  const netErrRes = await handleRequest(new Request("https://ex.com/sources/vault/cloudflare-secret", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), baseEnv);
  assert.equal(netErrRes.status, 502);
  assert.equal((await netErrRes.text()).includes("saved-cf-tok"), false);
});

test("settings HTML includes guided and automatic SECRET_VAULT_KEY setup controls", async () => {
  const env = { ADMIN_TOKEN: "adm", SETTINGS_STORE: createMemoryStore() };
  const htmlRes = await handleRequest(new Request("https://ex.com/settings", {
    headers: { "X-Admin-Token": "adm" }
  }), env);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  for (const needle of [
    'id="sourceVaultBanner"',
    'id="sourceVaultAutoBtn"',
    'id="sourceVaultGeneratedKey"',
    'id="sourceVaultCheckBtn"',
    'id="sourceVaultCfUploadBtn"',
    'id="sourceVaultDashboardLink"',
    'id="sourceCopyVaultCmd"',
    "https://dash.cloudflare.com/profile/api-tokens"
  ]) {
    assert.ok(html.includes(needle), `settings HTML missing ${needle}`);
  }
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1], "settings HTML missing inline script");
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
  for (const needle of [
    'id="sourceFormGuideBox"',
    'id="sourceOAuthCredsDetails"',
    'id="sourceOAuthSetupTitle"',
    'id="sourceOAuthLinksBar"',
    'id="sourceOAuthSteps"',
    'id="sourceHomepageUrlWrap"',
    'id="sourceOAuthSecretWrap"',
    'id="sourceClearOAuthAppBtn"',
    'id="sourceOAuthSwitchAltModeBtn"',
    'id="sourceOAuthJumpForwardBtn"',
    'id="sourceOAuthBlockedHint"',
    'id="sourceOutlookNotice"',
    "https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
    "https://azure.microsoft.com/free/",
    "https://outlook.live.com/mail/0/options/mail/forwarding",
    "https://myaccount.google.com/apppasswords",
    "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
    "https://account.apple.com/account/manage",
    "https://app.fastmail.com/settings/security/tokens",
    "https://api-console.zoho.eu/"
  ]) {
    assert.ok(html.includes(needle), `settings HTML missing ${needle}`);
  }
});

test("ms_graph device code omits client_secret on refresh while PKCE retains it, device start uses the built-in client, and missing client errors avoid BYO jargon", async () => {
  const store = createMemoryStore();
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-ms-refresh",
    MS_GRAPH_OAUTH_CLIENT_ID: "ms-cid",
    MS_GRAPH_OAUTH_CLIENT_SECRET: "ms-secret"
  };
  await saveSourceCredentials(env, "ms-dev", { accessToken: "old-a", refreshToken: "rt-dev", expiresAt: 0 });
  await saveSourceCredentials(env, "ms-pkce", { accessToken: "old-b", refreshToken: "rt-pkce", expiresAt: 0 });

  const refreshBodies = [];
  mockFetchHandler = async (url, init) => {
    if (url.includes("/oauth2/v2.0/token")) {
      refreshBodies.push(new URLSearchParams(String(init?.body || "")));
      return new Response(JSON.stringify({ access_token: "new-tok", refresh_token: "new-rt", expires_in: 3600 }));
    }
    return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?t=1" }));
  };

  await syncEmailSource({ id: "ms-dev", providerId: "outlook", connectorType: "ms_graph", authMode: "oauth_device_code", folders: ["INBOX"] }, env);
  await syncEmailSource({ id: "ms-pkce", providerId: "outlook", connectorType: "ms_graph", authMode: "oauth_pkce", folders: ["INBOX"] }, env);

  assert.equal(refreshBodies.length, 2);
  assert.equal(refreshBodies[0].get("client_secret"), null);
  assert.equal(refreshBodies[0].get("client_id"), "ms-cid");
  assert.equal(refreshBodies[1].get("client_secret"), "ms-secret");

  const emptyEnv = { ADMIN_TOKEN: "adm", SETTINGS_STORE: createMemoryStore(), SECRET_VAULT_KEY: "vault-secret-empty" };
  const deviceForms = [];
  mockFetchHandler = async (url, init) => {
    assert.ok(url.includes("/oauth2/v2.0/devicecode"));
    deviceForms.push(new URLSearchParams(String(init?.body || "")));
    return new Response(JSON.stringify({ device_code: "dc", user_code: "ABCD", verification_uri: "https://login.microsoft.com/device", expires_in: 900, interval: 5 }));
  };
  const msBuiltIn = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), emptyEnv);
  assert.equal(msBuiltIn.status, 200);
  assert.equal((await msBuiltIn.json()).userCode, "ABCD");
  assert.equal(deviceForms[0].get("client_id"), DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID);
  assert.match(DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);

  const msPkceMissing = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), emptyEnv);
  assert.equal(msPkceMissing.status, 400);
  const msPkceJson = await msPkceMissing.json();
  assert.equal(msPkceJson.code, "oauth_client_missing");
  assert.ok(!msPkceJson.error.includes("BYO"));
  assert.match(msPkceJson.error, /Azure App Registration/);
  assert.match(msPkceJson.error, /Device Code/);

  const gmailMissing = await handleRequest(new Request("https://app.example.com/sources/oauth/gmail/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), emptyEnv);
  assert.equal(gmailMissing.status, 400);
  const gmailJson = await gmailMissing.json();
  assert.equal(gmailJson.code, "oauth_client_missing");
  assert.ok(!gmailJson.error.includes("BYO"));
  assert.match(gmailJson.error, /setup guide/);
});

test("settings sources UI guides enforce honest OAuth readiness, regional links, secret rules, and provider switching cleanup", async () => {
  const createNode = (tag) => {
    const classSet = new Set();
    const listeners = new Map();
    const node = {
      tagName: String(tag || "div").toUpperCase(),
      id: "",
      value: "",
      type: "",
      textContent: "",
      href: "",
      target: "",
      rel: "",
      title: "",
      placeholder: "",
      open: false,
      disabled: false,
      checked: false,
      children: [],
      get className() {
        return Array.from(classSet).join(" ");
      },
      set className(val) {
        classSet.clear();
        String(val || "").split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      },
      classList: {
        add(...names) { names.forEach((n) => classSet.add(n)); },
        remove(...names) { names.forEach((n) => classSet.delete(n)); },
        toggle(name, force) {
          if (force === undefined) {
            if (classSet.has(name)) { classSet.delete(name); return false; }
            classSet.add(name);
            return true;
          }
          if (force) classSet.add(name);
          else classSet.delete(name);
          return Boolean(force);
        },
        contains(name) { return classSet.has(name); }
      },
      set innerHTML(val) {
        if (val === "") this.children = [];
      },
      get innerHTML() {
        return "";
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      addEventListener(evt, fn) {
        const list = listeners.get(evt) || [];
        list.push(fn);
        listeners.set(evt, list);
      },
      removeAttribute(name) {
        if (name === "href") this.href = "";
      },
      onclick: null,
      onchange: null
    };
    return node;
  };

  const flattenText = (node) => {
    if (!node) return "";
    return [node.textContent || "", ...(node.children || []).map(flattenText)].join("");
  };
  const collectHrefs = (node) => {
    if (!node) return [];
    const own = node.href ? [node.href] : [];
    return [...own, ...(node.children || []).flatMap(collectHrefs)];
  };

  const nodes = new Map();
  const el = (id) => {
    if (!nodes.has(id)) {
      const node = createNode("div");
      node.id = id;
      nodes.set(id, node);
    }
    return nodes.get(id);
  };
  el("sourceRegionSelect").value = "com";

  const apiCalls = [];
  const apiCall = async (path, options = {}) => {
    apiCalls.push({ path, options });
    if (String(path).includes("/sources/oauth/")) {
      return { ok: false, status: 400, data: { error: "stop" } };
    }
    if (path === "/sources/catalog") {
      return { ok: true, status: 200, data: { providers: listEmailProviderCatalog(), oauthApps: {} } };
    }
    if (path === "/sources") {
      return { ok: true, status: 200, data: { sources: [], vaultReady: true } };
    }
    return { ok: true, status: 200, data: { oauthApps: {} } };
  };
  const documentMock = {
    createElement: (tag) => createNode(tag),
    createTextNode: (text) => ({ tagName: "#text", textContent: String(text), children: [] }),
    querySelector: () => null
  };
  const windowMock = {
    location: { origin: "https://mail.example.com", search: "", href: "https://mail.example.com/settings" },
    history: { replaceState() {} },
    confirm: () => true,
    prompt: () => null
  };

  const harness = new Function(
    "document",
    "window",
    "el",
    "apiCall",
    "withButtonLoading",
    "copyWithFeedback",
    "appendRichParts",
    "URL",
    "URLSearchParams",
    "setInterval",
    "clearInterval",
    `${settingsSourceGuidesScript}\n${settingsSourcesScript}\nreturn {
      bindSourceControls,
      renderSignInCard,
      pickDefaultMode,
      setState(next) {
        if (next.catalog) sourceCatalog = next.catalog;
        if (next.capabilities) sourceCapabilities = next.capabilities;
        if (next.oauthApps) sourceOAuthApps = next.oauthApps;
        if (next.providerId) selectedProviderId = next.providerId;
        if (next.authMode) selectedAuthMode = next.authMode;
      }
    };`
  )(
    documentMock,
    windowMock,
    el,
    apiCall,
    async (_btn, _label, fn) => fn(),
    () => {},
    () => {},
    URL,
    URLSearchParams,
    setInterval,
    clearInterval
  );

  harness.bindSourceControls();
  harness.setState({ catalog: listEmailProviderCatalog() });
  harness.renderSignInCard();
  assert.equal(el("sourceSignInCard").classList.contains("hidden"), true);
  const pickedMode = (id) => harness.pickDefaultMode(listEmailProviderCatalog().find((p) => p.id === id));
  assert.equal(pickedMode("zoho"), "app_password");
  assert.equal(pickedMode("outlook"), "oauth_device_code");
  harness.setState({ oauthApps: { zoho: { configured: true } } });
  assert.equal(pickedMode("zoho"), "oauth_pkce");
  harness.setState({
    catalog: listEmailProviderCatalog(),
    capabilities: { supportsImapIdle: false, supportsServerlessImapPoll: true, supportsProtonBridge: false, vaultReady: true },
    oauthApps: {},
    providerId: "outlook",
    authMode: "oauth_device_code"
  });

  harness.renderSignInCard();
  assert.equal(el("sourceOAuthCredsDetails").open, true);
  assert.equal(el("sourceOAuthActionBtn").disabled, true);
  assert.equal(el("sourceOAuthSecretWrap").classList.contains("hidden"), true);
  assert.equal(el("sourceRedirectUriWrap").classList.contains("hidden"), true);
  assert.equal(el("sourceOAuthBlockedHint").classList.contains("hidden"), false);
  const msStepsText = flattenText(el("sourceOAuthSteps"));
  assert.ok(msStepsText.includes("Allow public client flows"));
  assert.ok(msStepsText.includes("Mail.Read"));
  assert.ok(msStepsText.includes("Directories + subscriptions"));
  const msLinks = collectHrefs(el("sourceOAuthLinksBar"));
  assert.ok(msLinks.includes("https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade"));
  assert.ok(msLinks.includes("https://azure.microsoft.com/free/"));
  assert.ok(msLinks.includes("https://outlook.live.com/mail/0/options/mail/forwarding"));
  assert.equal(el("sourceOutlookNotice").classList.contains("hidden"), false);
  assert.equal(el("sourceOutlookNotice").classList.contains("warn"), true);
  assert.match(el("sourceOutlookNotice").textContent, /outside a Microsoft Entra ID directory/);
  assert.match(el("sourceOutlookNotice").textContent, /Forwarding/);

  el("sourceOAuthClientIdInput").value = "typed-ms-id";
  el("sourceOAuthSecretInput").value = "typed-ms-secret";

  harness.setState({ authMode: "oauth_pkce" });
  harness.renderSignInCard();
  assert.equal(el("sourceRedirectUriWrap").classList.contains("hidden"), false);
  assert.equal(el("sourceOAuthRedirectUri").textContent, "https://mail.example.com/sources/oauth/ms_graph/callback");
  assert.equal(el("sourceOAuthSecretWrap").classList.contains("hidden"), false);

  harness.setState({ oauthApps: { ms_graph: { configured: true, source: "builtin", hasSecret: false, clientIdPreview: "bi1234…" } } });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthCredsDetails").open, true);
  assert.equal(el("sourceOAuthActionBtn").disabled, true);
  assert.equal(el("sourceOAuthSwitchAltModeBtn").classList.contains("hidden"), false);
  assert.match(el("sourceOAuthSwitchAltModeBtn").textContent, /Built-in/);
  assert.equal(el("sourceOutlookNotice").classList.contains("hidden"), false);
  assert.equal(el("sourceOutlookNotice").classList.contains("warn"), true);
  assert.match(el("sourceOutlookNotice").textContent, /Redirect URI/);

  harness.setState({ authMode: "oauth_device_code" });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthCredsDetails").open, false);
  assert.equal(el("sourceOAuthActionBtn").disabled, false);
  assert.equal(el("sourceClearOAuthAppBtn").classList.contains("hidden"), true);
  assert.equal(el("sourceOAuthStatusBadge").classList.contains("hidden"), true);
  assert.equal(el("sourceOAuthCredsDetails").classList.contains("hidden"), true);
  assert.equal(el("sourceOAuthClientIdInput").disabled, false);
  assert.equal(el("sourceOutlookNotice").classList.contains("hidden"), false);
  assert.equal(el("sourceOutlookNotice").classList.contains("info"), true);

  assert.equal(el("sourceOAuthActionBtn").textContent, "Sign in with Microsoft");
  assert.equal(el("sourceCompanionBox").classList.contains("hidden"), false);
  assert.match(el("sourceCompanionHint").textContent, /admin token.*hidden[\s\S]*opens Microsoft sign-in/i);
  assert.match(el("sourceCompanionCmd").textContent, /connect-outlook --server https:\/\/mail\.example\.com$/);

  harness.setState({ oauthApps: { ms_graph: { configured: true, source: "vault", hasSecret: false, clientIdPreview: "123456…" } } });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthCredsDetails").classList.contains("hidden"), false);
  assert.equal(el("sourceOAuthCredsDetails").open, false);
  assert.equal(el("sourceOAuthActionBtn").disabled, false);
  assert.equal(el("sourceClearOAuthAppBtn").classList.contains("hidden"), false);
  assert.equal(el("sourceOutlookNotice").classList.contains("hidden"), true);

  harness.setState({ oauthApps: { ms_graph: { configured: true, source: "env", hasSecret: false, clientIdPreview: "env123…" } } });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthCredsDetails").open, false);
  assert.equal(el("sourceOAuthActionBtn").disabled, false);
  assert.equal(el("sourceClearOAuthAppBtn").classList.contains("hidden"), true);

  harness.setState({ providerId: "gmail", authMode: "oauth_pkce", oauthApps: {} });
  harness.renderSignInCard();
  assert.equal(el("sourceOutlookNotice").classList.contains("hidden"), true);
  assert.equal(el("sourceOAuthClientIdInput").value, "");
  assert.equal(el("sourceOAuthSecretInput").value, "");
  el("sourceOAuthClientIdInput").value = "gmail-cid.apps.googleusercontent.com";
  await el("sourceSaveOAuthAppBtn").onclick();
  assert.equal(apiCalls.length, 0);
  assert.match(flattenText(el("sourceActionResult")), /Client Secret is required/);
  el("sourceOAuthSwitchAltModeBtn").onclick();
  assert.equal(el("sourceFormWrap").classList.contains("hidden"), false);
  assert.equal(el("sourceFormGuideLink").href, "https://myaccount.google.com/apppasswords");

  harness.setState({ providerId: "fastmail", authMode: "jmap_token" });
  harness.renderSignInCard();
  assert.equal(el("sourceCompanionBox").classList.contains("hidden"), false);
  assert.match(el("sourceCompanionHint").textContent, /admin token.*hidden[\s\S]*opens Fastmail/i);
  assert.match(el("sourceCompanionHint").textContent, /full access/);
  assert.match(el("sourceCompanionCmd").textContent, /connect-fastmail/);
  assert.equal(el("sourceAccessBadge").textContent, "Read-only");
  harness.setState({ authMode: "oauth_pkce" });
  harness.renderSignInCard();
  assert.equal(el("sourceAccessBadge").textContent, "Full mailbox access");

  windowMock.location.origin = "http://192.168.1.5:8787";
  harness.renderSignInCard();
  assert.match(el("sourceCompanionHint").textContent, /needs HTTPS/);
  assert.equal(el("sourceCompanionCmd").textContent, "");
  for (const origin of ["http://localhost:8787", "https://mail.example.com"]) {
    windowMock.location.origin = origin;
    harness.renderSignInCard();
    assert.match(el("sourceCompanionCmd").textContent, /connect-fastmail/);
  }

  assert.equal(el("sourceOtherWays").classList.contains("hidden"), false);
  harness.setState({ providerId: "proton_bridge", authMode: "app_password" });
  harness.renderSignInCard();
  assert.equal(el("sourceOtherWays").classList.contains("hidden"), true);
  assert.equal(el("sourceCompanionBox").classList.contains("hidden"), true);

  harness.setState({ providerId: "zoho", authMode: "app_password" });
  el("sourceRegionSelect").value = "com";
  harness.renderSignInCard();
  assert.equal(el("sourceHostInput").value, "imappro.zoho.com");
  el("sourceRegionSelect").value = "eu";
  el("sourceRegionSelect").onchange();
  assert.equal(el("sourceHostInput").value, "imappro.zoho.eu");
  assert.equal(el("sourceFormGuideLink").href, "https://accounts.zoho.eu/home#security/security_pwd");

  harness.setState({ authMode: "oauth_pkce" });
  harness.renderSignInCard();
  assert.ok(collectHrefs(el("sourceOAuthLinksBar")).includes("https://api-console.zoho.eu/"));
  assert.equal(el("sourceHomepageUrlWrap").classList.contains("hidden"), false);
  assert.equal(el("sourceOAuthHomepageUrl").textContent, "https://mail.example.com");

  harness.setState({ oauthApps: { zoho: { configured: true, source: "vault", hasSecret: true, clientIdPreview: "z12345…" } } });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthCredsDetails").open, false);
  el("sourceOAuthCredsDetails").open = true;
  el("sourceRegionSelect").value = "in";
  el("sourceRegionSelect").onchange();
  assert.equal(el("sourceOAuthCredsDetails").open, true);
  assert.ok(collectHrefs(el("sourceOAuthLinksBar")).includes("https://api-console.zoho.in/"));

  harness.setState({ providerId: "gmail", authMode: "app_password" });
  harness.renderSignInCard();
  el("sourceEmailInput").value = "user@gmail.com";
  el("sourcePasswordInput").value = "abcd efgh ijkl mnop";
  el("sourceFoldersInput").value = "INBOX";
  apiCalls.length = 0;
  await el("sourceConnectBtn").onclick();
  const connectCallSingle = apiCalls.find((c) => c.path === "/sources/connect");
  assert.ok(connectCallSingle);
  assert.deepEqual(JSON.parse(connectCallSingle.options.body).folders, ["INBOX"]);

  el("sourcePasswordInput").value = "abcd efgh ijkl mnop";
  el("sourceFoldersInput").value = "Work, INBOX";
  apiCalls.length = 0;
  await el("sourceConnectBtn").onclick();
  const connectCallMulti = apiCalls.find((c) => c.path === "/sources/connect");
  assert.ok(connectCallMulti);
  assert.deepEqual(JSON.parse(connectCallMulti.options.body).folders, ["Work", "INBOX"]);

  harness.setState({
    providerId: "outlook",
    authMode: "oauth_device_code",
    oauthApps: { ms_graph: { configured: true, source: "vault", hasSecret: false, clientIdPreview: "ms1234…" } }
  });
  harness.renderSignInCard();
  el("sourceFoldersInput").value = "INBOX, Alerts";
  apiCalls.length = 0;
  await el("sourceOAuthActionBtn").onclick();
  const deviceStartCall = apiCalls.find((c) => c.path === "/sources/oauth/ms_graph/device/start");
  assert.ok(deviceStartCall);
  assert.deepEqual(JSON.parse(deviceStartCall.options.body).folders, ["INBOX", "Alerts"]);

  harness.setState({
    providerId: "gmail",
    authMode: "oauth_pkce",
    oauthApps: { gmail: { configured: true, source: "vault", hasSecret: true, clientIdPreview: "gm1234…" } }
  });
  harness.renderSignInCard();
  el("sourceFoldersInput").value = "Important, INBOX";
  apiCalls.length = 0;
  await el("sourceOAuthActionBtn").onclick();
  const gmailStartCall = apiCalls.find((c) => c.path === "/sources/oauth/gmail/start");
  assert.ok(gmailStartCall);
  assert.deepEqual(JSON.parse(gmailStartCall.options.body).folders, ["Important", "INBOX"]);
});

test("handleOAuthCallback preserves Microsoft AADSTS recovery hints in redirect sourceError", async () => {
  const store = createMemoryStore();
  mockFetchHandler = async (url) => {
    if (url.includes("/oauth2/v2.0/token")) {
      return new Response(JSON.stringify({
        error: "invalid_client",
        error_description: "AADSTS7000218: The request body must contain the following parameter: 'client_assertion' or 'client_secret'. Trace ID: 11111111-2222-3333-4444-555555555555 Correlation ID: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee Timestamp: 2026-12-30 00:00:00Z"
      }), { status: 400 });
    }
    return new Response(JSON.stringify({}));
  };
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-ms-cb",
    MS_GRAPH_OAUTH_CLIENT_ID: "ms-cid"
  };

  const startRes = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), env);
  assert.equal(startRes.status, 200);
  const bindCookie = (startRes.headers.get("Set-Cookie") || "").split(";")[0];
  const startData = await startRes.json();

  const cbRes = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/ms_graph/callback?code=c1&state=${encodeURIComponent(startData.state)}`, {
      headers: { Cookie: bindCookie }
    }),
    env
  );
  assert.equal(cbRes.status, 302);
  const loc = new URL(cbRes.headers.get("Location"));
  const sourceError = loc.searchParams.get("sourceError") || "";
  assert.match(sourceError, /Allow public client flows/);
  assert.match(sourceError, /Client Secret for Web PKCE/);
  assert.match(sourceError, /AADSTS7000218/);
});

test("connect and OAuth routes normalize string folders before bootstrapping IMAP, JMAP, Gmail, and MS Graph", async () => {
  const store = createMemoryStore();
  const examined = [];
  const strictImapFactory = async () => ({
    async sendCommand(tag, cmd) {
      if (cmd.startsWith("EXAMINE ")) {
        const match = cmd.match(/^EXAMINE "([^"]*)"$/);
        const box = match?.[1] || "";
        examined.push(box);
        if (box === "I") {
          throw new Error(`IMAP command failed: ${tag} NO [NONEXISTENT] Unknown Mailbox: I (Failure)`);
        }
        return "* 0 EXISTS\r\n* OK [UIDVALIDITY 42]\r\n* OK [UIDNEXT 1]\r\nA OK";
      }
      if (cmd.startsWith("UID SEARCH ALL")) return "* SEARCH\r\nA OK";
      return "A OK";
    },
    async idle() { return false; },
    close() {}
  });
  mockFetchHandler = async (url) => {
    if (url.includes("/.well-known/jmap")) {
      return new Response(JSON.stringify({
        apiUrl: "https://jmap.example.com/api",
        primaryAccounts: { "urn:ietf:params:jmap:mail": "acc1" }
      }));
    }
    if (url.includes("jmap.example.com/api")) {
      return new Response(JSON.stringify({
        methodResponses: [
          ["Email/query", { queryState: "s1", ids: [] }, "q1"],
          ["Email/get", { state: "s1", list: [] }, "g0"]
        ]
      }));
    }
    if (url.includes("/devicecode")) {
      return new Response(JSON.stringify({
        device_code: "dc-folder",
        user_code: "WXYZ-1234",
        verification_uri: "https://microsoft.com/devicelogin",
        expires_in: 600,
        interval: 5
      }));
    }
    if (url.includes("/oauth2/v2.0/token")) {
      return new Response(JSON.stringify({ access_token: "ms-at", refresh_token: "ms-rt", expires_in: 3600 }));
    }
    if (url.includes("/v1.0/me?")) return new Response(JSON.stringify({ mail: "bob@outlook.com" }));
    if (url.includes("/messages/delta")) return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?t=2" }));
    if (url.includes("oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "g-at", refresh_token: "g-rt", expires_in: 3600 }));
    }
    if (url.includes("gmail.googleapis.com/gmail/v1/users/me/profile")) {
      return new Response(JSON.stringify({ emailAddress: "alice@gmail.com", historyId: "700" }));
    }
    return new Response(JSON.stringify({}));
  };
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-folders",
    IMAP_TRANSPORT_FACTORY: strictImapFactory,
    GMAIL_OAUTH_CLIENT_ID: "g-cid",
    GMAIL_OAUTH_CLIENT_SECRET: "g-sec",
    MS_GRAPH_OAUTH_CLIENT_ID: "ms-cid"
  };

  const gmailSingleRes = await handleRequest(new Request("https://app.example.com/sources/connect", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      providerId: "gmail",
      connectorType: "imap",
      authMode: "app_password",
      email: "user@gmail.com",
      password: "app-password-16",
      folders: "INBOX"
    })
  }), env);
  assert.equal(gmailSingleRes.status, 201);
  const gmailSingle = (await gmailSingleRes.json()).source;
  assert.deepEqual(gmailSingle.folders, ["INBOX"]);

  const gmailMultiRes = await handleRequest(new Request("https://app.example.com/sources/connect", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      providerId: "gmail",
      connectorType: "imap",
      authMode: "app_password",
      email: "user@gmail.com",
      password: "app-password-16",
      folders: "Work, INBOX"
    })
  }), env);
  assert.equal(gmailMultiRes.status, 201);
  const gmailMulti = (await gmailMultiRes.json()).source;
  assert.deepEqual(gmailMulti.folders, ["Work", "INBOX"]);

  assert.ok(!examined.includes("I"));
  assert.ok(examined.includes("INBOX"));
  assert.ok(examined.includes("Work"));

  const jmapRes = await handleRequest(new Request("https://app.example.com/sources/connect", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      providerId: "fastmail",
      connectorType: "jmap",
      authMode: "jmap_token",
      email: "user@fastmail.com",
      token: "jmap-tok",
      origin: "https://api.fastmail.com",
      folders: "INBOX"
    })
  }), env);
  assert.equal(jmapRes.status, 201);
  assert.deepEqual((await jmapRes.json()).source.folders, ["INBOX"]);

  const gmailStartRes = await handleRequest(new Request("https://app.example.com/sources/oauth/gmail/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "alice@gmail.com", folders: "INBOX, Alerts" })
  }), env);
  assert.equal(gmailStartRes.status, 200);
  const gmailBindCookie = (gmailStartRes.headers.get("Set-Cookie") || "").split(";")[0];
  const gmailStartData = await gmailStartRes.json();
  const gmailState = await store.getJson(`oauth:state:${gmailStartData.state}`);
  assert.deepEqual(gmailState.folders, ["INBOX", "Alerts"]);

  const gmailCbRes = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/gmail/callback?code=c1&state=${encodeURIComponent(gmailStartData.state)}`, {
      headers: { Cookie: gmailBindCookie }
    }),
    env
  );
  assert.equal(gmailCbRes.status, 302);
  const gmailSourceId = new URL(gmailCbRes.headers.get("Location")).searchParams.get("sourceConnected");

  const msStartRes = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "bob@outlook.com", folders: "INBOX, Alerts" })
  }), env);
  assert.equal(msStartRes.status, 200);
  const msStartData = await msStartRes.json();
  const msState = await store.getJson(`oauth:device:${msStartData.flowId}`);
  assert.deepEqual(msState.folders, ["INBOX", "Alerts"]);

  const msPollRes = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/poll", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ flowId: msStartData.flowId })
  }), env);
  const msPollData = await msPollRes.json();
  assert.equal(msPollData.status, "authorized");
  assert.deepEqual(msPollData.source.folders, ["INBOX", "Alerts"]);

  const allSources = await listEmailSources(env);
  const savedGmailOAuth = allSources.find((s) => s.id === gmailSourceId);
  assert.deepEqual(savedGmailOAuth.folders, ["INBOX", "Alerts"]);

  examined.length = 0;
  await saveSourceCredentials(env, "raw-imap-1", { password: "pw" });
  const rawConnector = await createConnectorForSource({
    id: "raw-imap-1",
    connectorType: "imap",
    host: "imap.gmail.com",
    port: 993,
    tls: true,
    email: "raw@gmail.com",
    folders: "Work, INBOX"
  }, env);
  await rawConnector.connect();
  assert.deepEqual(examined, ["Work"]);
  await rawConnector.disconnect();
});

test("single-tenant Microsoft OAuth saves tenantId, isolates refresh endpoints, and surfaces callback org error hints", async () => {
  const store = createMemoryStore();
  const orgTenant = "3f639a9b-27c8-4403-82b1-ebfb88052d15";
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-single-tenant"
  };

  const badSave = await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clientId: "org-cid", tenantId: "evil.com/path" })
  }), env);
  assert.equal(badSave.status, 400);

  const okSave = await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clientId: "org-cid", tenantId: orgTenant })
  }), env);
  assert.equal(okSave.status, 200);
  const saveJson = await okSave.json();
  assert.equal(saveJson.oauthApps.ms_graph.tenantId, orgTenant);

  const seenUrls = [];
  mockFetchHandler = async (url) => {
    seenUrls.push(url);
    if (url.includes("/devicecode")) {
      return new Response(JSON.stringify({ device_code: "dc-org", user_code: "ORG-1234", verification_uri: "https://microsoft.com/devicelogin", expires_in: 600, interval: 5 }));
    }
    if (url.includes("/oauth2/v2.0/token")) {
      return new Response(JSON.stringify({ access_token: "org-at", refresh_token: "org-rt", expires_in: 3600 }));
    }
    if (url.includes("/v1.0/me?")) return new Response(JSON.stringify({ mail: "student@swinburne.edu.my" }));
    return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?t=1" }));
  };

  const devStart = await (await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), env)).json();
  assert.equal(devStart.userCode, "ORG-1234");
  assert.equal(seenUrls[0], `https://login.microsoftonline.com/${orgTenant}/oauth2/v2.0/devicecode`);

  const devPoll = await (await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/poll", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ flowId: devStart.flowId })
  }), env)).json();
  assert.equal(devPoll.status, "authorized");
  assert.equal(seenUrls[1], `https://login.microsoftonline.com/${orgTenant}/oauth2/v2.0/token`);
  const orgSource = devPoll.source;
  const savedOrgCreds = await getSourceCredentials(env, orgSource.id);
  assert.equal(savedOrgCreds.clientId, "org-cid");
  assert.equal(savedOrgCreds.tenantId, orgTenant);

  await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clear: true })
  }), env);
  seenUrls.length = 0;
  await saveSourceCredentials(env, orgSource.id, { ...savedOrgCreds, expiresAt: 0 });
  await syncEmailSource(orgSource, env);
  assert.equal(seenUrls[0], `https://login.microsoftonline.com/${orgTenant}/oauth2/v2.0/token`);

  await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clientId: "new-org-cid", tenantId: "other.edu.my" })
  }), env);
  const multiSource = { id: "multi-1", providerId: "outlook", connectorType: "ms_graph", authMode: "oauth_device_code", folders: ["INBOX"] };
  await saveSourceCredentials(env, multiSource.id, { accessToken: "old", refreshToken: "rt-m", clientId: DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID, expiresAt: 0 });
  seenUrls.length = 0;
  await syncEmailSource(multiSource, env);
  assert.equal(seenUrls[0], "https://login.microsoftonline.com/common/oauth2/v2.0/token");

  const pkceStartRes = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), env);
  const pkceCookie = (pkceStartRes.headers.get("Set-Cookie") || "").split(";")[0];
  const pkceStart = await pkceStartRes.json();
  assert.equal(new URL(pkceStart.authorizeUrl).pathname, "/other.edu.my/oauth2/v2.0/authorize");

  const unboundDenied = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/ms_graph/callback?error=access_denied&error_description=${encodeURIComponent("spoofed phishing text")}`),
    env
  );
  assert.equal(unboundDenied.status, 302);
  const unboundErr = new URL(unboundDenied.headers.get("Location")).searchParams.get("sourceError") || "";
  assert.equal(unboundErr, "access_denied");
  assert.ok(!unboundErr.includes("spoofed"));

  const deniedCb = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/ms_graph/callback?error=access_denied&error_description=${encodeURIComponent("AADSTS65001: Consent required")}&state=${encodeURIComponent(pkceStart.state)}`, {
      headers: { Cookie: pkceCookie }
    }),
    env
  );
  assert.equal(deniedCb.status, 302);
  const deniedErr = new URL(deniedCb.headers.get("Location")).searchParams.get("sourceError") || "";
  assert.match(deniedErr, /user consent/);

  const pkceStart2Res = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), env);
  const pkceCookie2 = (pkceStart2Res.headers.get("Set-Cookie") || "").split(";")[0];
  const pkceStart2 = await pkceStart2Res.json();
  seenUrls.length = 0;
  const okCb = await handleRequest(
    new Request(`https://app.example.com/sources/oauth/ms_graph/callback?code=c-org&state=${encodeURIComponent(pkceStart2.state)}`, {
      headers: { Cookie: pkceCookie2 }
    }),
    env
  );
  assert.equal(okCb.status, 302);
  const pkceSourceId = new URL(okCb.headers.get("Location")).searchParams.get("sourceConnected");
  assert.ok(pkceSourceId);
  assert.equal(seenUrls[0], "https://login.microsoftonline.com/other.edu.my/oauth2/v2.0/token");
  const pkceCreds = await getSourceCredentials(env, pkceSourceId);
  assert.equal(pkceCreds.clientId, "new-org-cid");
  assert.equal(pkceCreds.tenantId, "other.edu.my");
});

test("malformed Microsoft tenantId isolates catalog/pinned refreshes and fails closed on sign-in starts", async () => {
  const store = createMemoryStore();
  const badEnv = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-bad-tenant",
    MS_GRAPH_OAUTH_CLIENT_ID: "env-cid",
    MS_GRAPH_OAUTH_TENANT_ID: "bad/tenant"
  };

  const catRes = await handleRequest(new Request("https://app.example.com/sources/catalog", {
    headers: { "X-Admin-Token": "adm" }
  }), badEnv);
  assert.equal(catRes.status, 200);
  const catJson = await catRes.json();
  assert.match(catJson.oauthApps.ms_graph.tenantIdError, /Invalid Microsoft Directory \(tenant\) ID/);
  assert.equal(catJson.oauthApps.gmail.configured, false);

  for (const path of [
    "/sources/oauth/ms_graph/start",
    "/sources/oauth/ms_graph/device/start",
    "/sources/oauth/ms_graph/native/start"
  ]) {
    const startRes = await handleRequest(new Request(`https://app.example.com${path}`, {
      method: "POST",
      headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
      body: JSON.stringify(path.includes("native") ? { redirectUri: "http://localhost:43123" } : {})
    }), badEnv);
    assert.equal(startRes.status, 400, path);
    assert.equal((await startRes.json()).code, "invalid_oauth_tenant", path);
  }

  const seenUrls = [];
  mockFetchHandler = async (url) => {
    seenUrls.push(url);
    if (url.includes("/oauth2/v2.0/token")) {
      return new Response(JSON.stringify({ access_token: "fresh-at", refresh_token: "fresh-rt", expires_in: 3600 }));
    }
    return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?t=1" }));
  };
  await saveSourceCredentials(badEnv, "pinned-org", {
    accessToken: "old",
    refreshToken: "rt-1",
    clientId: "org-cid",
    tenantId: "swinburne.edu.my",
    expiresAt: 0
  });
  await syncEmailSource({ id: "pinned-org", providerId: "outlook", connectorType: "ms_graph", authMode: "oauth_device_code", folders: ["INBOX"] }, badEnv);
  assert.equal(seenUrls[0], "https://login.microsoftonline.com/swinburne.edu.my/oauth2/v2.0/token");

  await saveSourceCredentials(badEnv, "pinned-multi", {
    accessToken: "old",
    refreshToken: "rt-2",
    clientId: DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID,
    expiresAt: 0
  });
  seenUrls.length = 0;
  await syncEmailSource({ id: "pinned-multi", providerId: "outlook", connectorType: "ms_graph", authMode: "oauth_device_code", folders: ["INBOX"] }, badEnv);
  assert.equal(seenUrls[0], "https://login.microsoftonline.com/common/oauth2/v2.0/token");

  const vaultEnv = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: createMemoryStore(),
    SECRET_VAULT_KEY: "vault-secret-bad-vault-tenant"
  };
  const vault = createEncryptedSecretVault(vaultEnv.SETTINGS_STORE, { masterKey: vaultEnv.SECRET_VAULT_KEY });
  await vault.setSecret(
    { tenant: { orgId: "default", userId: "default", accountId: "default" }, provider: "oauth-app", accountId: "ms_graph", name: "app" },
    { clientId: "bad-vault-cid", clientSecret: "", tenantId: "evil.com/path" }
  );
  const vaultCat = await handleRequest(new Request("https://app.example.com/sources/catalog", {
    headers: { "X-Admin-Token": "adm" }
  }), vaultEnv);
  assert.equal(vaultCat.status, 200);
  assert.match((await vaultCat.json()).oauthApps.ms_graph.tenantIdError, /Invalid Microsoft Directory \(tenant\) ID/);
});

test("oauth_pkce pins clientSecret on refresh and rejects mid-flow app changes", async () => {
  const store = createMemoryStore();
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    SECRET_VAULT_KEY: "vault-secret-pkce-iso"
  };
  const tokenCalls = [];
  mockFetchHandler = async (url, init) => {
    if (url.includes("/oauth2/v2.0/token")) {
      tokenCalls.push({ url, form: new URLSearchParams(String(init?.body || "")) });
      return new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600 }));
    }
    if (url.includes("/v1.0/me?")) return new Response(JSON.stringify({ mail: "u@tenant-a.edu" }));
    return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?t=1" }));
  };

  await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clientId: "pkce-a", clientSecret: "sec-a", tenantId: "tenant-a.edu" })
  }), env);
  const startA = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), env);
  const cookieA = (startA.headers.get("Set-Cookie") || "").split(";")[0];
  const dataA = await startA.json();
  const cbA = await handleRequest(new Request(`https://app.example.com/sources/oauth/ms_graph/callback?code=ca&state=${encodeURIComponent(dataA.state)}`, {
    headers: { Cookie: cookieA }
  }), env);
  const sourceIdA = new URL(cbA.headers.get("Location")).searchParams.get("sourceConnected");
  assert.ok(sourceIdA);
  const sourceA = (await listEmailSources(env)).find((s) => s.id === sourceIdA);

  await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clientId: "pkce-b", clientSecret: "sec-b", tenantId: "tenant-b.edu" })
  }), env);

  tokenCalls.length = 0;
  await saveSourceCredentials(env, sourceIdA, { ...(await getSourceCredentials(env, sourceIdA)), expiresAt: 0 });
  await syncEmailSource(sourceA, env);
  assert.equal(tokenCalls[0].url, "https://login.microsoftonline.com/tenant-a.edu/oauth2/v2.0/token");
  assert.equal(tokenCalls[0].form.get("client_id"), "pkce-a");
  assert.equal(tokenCalls[0].form.get("client_secret"), "sec-a");

  await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clear: true })
  }), env);
  tokenCalls.length = 0;
  await saveSourceCredentials(env, sourceIdA, { ...(await getSourceCredentials(env, sourceIdA)), expiresAt: 0 });
  await syncEmailSource(sourceA, env);
  assert.equal(tokenCalls[0].form.get("client_id"), "pkce-a");
  assert.equal(tokenCalls[0].form.get("client_secret"), "sec-a");

  await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clientId: "pkce-b", clientSecret: "sec-b", tenantId: "tenant-b.edu" })
  }), env);
  await saveSourceCredentials(env, "pkce-pub-1", {
    accessToken: "old",
    refreshToken: "rt-pub",
    clientId: "pkce-pub",
    clientSecret: "",
    tenantId: "tenant-c.edu",
    expiresAt: 0
  });
  tokenCalls.length = 0;
  await syncEmailSource({ id: "pkce-pub-1", providerId: "outlook", connectorType: "ms_graph", authMode: "oauth_pkce", folders: ["INBOX"] }, env);
  assert.equal(tokenCalls[0].url, "https://login.microsoftonline.com/tenant-c.edu/oauth2/v2.0/token");
  assert.equal(tokenCalls[0].form.get("client_id"), "pkce-pub");
  assert.equal(tokenCalls[0].form.get("client_secret"), null);

  const midStart = await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/start", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: "{}"
  }), env);
  const midCookie = (midStart.headers.get("Set-Cookie") || "").split(";")[0];
  const midData = await midStart.json();
  await handleRequest(new Request("https://app.example.com/sources/oauth-apps", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ms_graph", clientId: "pkce-c", clientSecret: "sec-c", tenantId: "tenant-c.edu" })
  }), env);
  tokenCalls.length = 0;
  const midCb = await handleRequest(new Request(`https://app.example.com/sources/oauth/ms_graph/callback?code=cm&state=${encodeURIComponent(midData.state)}`, {
    headers: { Cookie: midCookie }
  }), env);
  assert.equal(midCb.status, 302);
  assert.match(new URL(midCb.headers.get("Location")).searchParams.get("sourceError") || "", /changed during sign-in/);
  assert.equal(tokenCalls.length, 0);
});

test("settings HTML and UI expose Microsoft tenantId field and org webhook recipes with valid inbound payloads", async () => {
  const env = { ADMIN_TOKEN: "adm", SETTINGS_STORE: createMemoryStore() };
  const html = await (await handleRequest(new Request("https://ex.com/settings", { headers: { "X-Admin-Token": "adm" } }), env)).text();
  for (const needle of [
    'id="sourceOAuthTenantWrap"',
    'id="sourceOAuthTenantInput"',
    'id="orgWebhookRecipesDetails"',
    'id="quickMessageIngestUrl"',
    'id="appsScriptTemplate"',
    'id="powerAutomateBodyTemplate"'
  ]) {
    assert.ok(html.includes(needle), `settings HTML missing ${needle}`);
  }
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1]);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const nodes = new Map();
  const makeNode = (tag) => {
    const classSet = new Set();
    return {
      tagName: String(tag || "div").toUpperCase(),
      value: "",
      textContent: "",
      href: "",
      placeholder: "",
      open: false,
      disabled: false,
      checked: false,
      children: [],
      get className() {
        return Array.from(classSet).join(" ");
      },
      set className(val) {
        classSet.clear();
        String(val || "").split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      },
      classList: {
        add(...ns) { ns.forEach((n) => classSet.add(n)); },
        remove(...ns) { ns.forEach((n) => classSet.delete(n)); },
        toggle(n, force) {
          if (force === undefined) {
            if (classSet.has(n)) { classSet.delete(n); return false; }
            classSet.add(n);
            return true;
          }
          if (force) classSet.add(n);
          else classSet.delete(n);
          return Boolean(force);
        },
        contains(n) { return classSet.has(n); }
      },
      set innerHTML(v) { if (v === "") this.children = []; },
      get innerHTML() { return ""; },
      appendChild(c) { this.children.push(c); return c; },
      addEventListener() {},
      removeAttribute() {},
      onclick: null,
      onchange: null
    };
  };
  const el = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode("div"));
    return nodes.get(id);
  };
  el("sourceRegionSelect").value = "com";
  const sent = [];
  const harness = new Function(
    "document", "window", "el", "apiCall", "withButtonLoading", "copyWithFeedback", "appendRichParts", "URL", "URLSearchParams", "setInterval", "clearInterval",
    `${settingsSourceGuidesScript}\n${settingsSourcesScript}\nreturn {
      bindSourceControls,
      renderSignInCard,
      setState(next) {
        if (next.catalog) sourceCatalog = next.catalog;
        if (next.capabilities) sourceCapabilities = next.capabilities;
        if (next.oauthApps) sourceOAuthApps = next.oauthApps;
        if (next.providerId) selectedProviderId = next.providerId;
        if (next.authMode) selectedAuthMode = next.authMode;
      }
    };`
  )(
    { createElement: makeNode, createTextNode: (t) => ({ textContent: String(t), children: [] }), querySelector: () => null },
    { location: { origin: "https://mail.example.com", search: "", href: "https://mail.example.com/settings" }, history: { replaceState() {} }, confirm: () => true, prompt: () => null },
    el,
    async (path, options) => { sent.push({ path, body: JSON.parse(String(options?.body || "{}")) }); return { ok: true, status: 200, data: { oauthApps: {} } }; },
    async (_b, _l, fn) => fn(),
    () => {},
    () => {},
    URL,
    URLSearchParams,
    setInterval,
    clearInterval
  );
  harness.bindSourceControls();
  harness.setState({
    catalog: listEmailProviderCatalog(),
    capabilities: { supportsImapIdle: false, supportsServerlessImapPoll: true, supportsProtonBridge: false, vaultReady: true },
    oauthApps: {},
    providerId: "outlook",
    authMode: "oauth_pkce"
  });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthTenantWrap").classList.contains("hidden"), false);
  el("sourceOAuthClientIdInput").value = "org-cid";
  el("sourceOAuthTenantInput").value = "swinburne.edu.my";
  await el("sourceSaveOAuthAppBtn").onclick();
  assert.equal(sent[0].path, "/sources/oauth-apps");
  assert.equal(sent[0].body.tenantId, "swinburne.edu.my");

  el("sourceOAuthTenantInput").value = "stale-tenant";
  harness.setState({ providerId: "gmail", authMode: "oauth_pkce" });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthTenantWrap").classList.contains("hidden"), true);
  assert.equal(el("sourceOAuthTenantInput").value, "");

  harness.setState({ providerId: "zoho", authMode: "oauth_pkce" });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthTenantWrap").classList.contains("hidden"), true);

  harness.setState({
    providerId: "outlook",
    authMode: "oauth_pkce",
    oauthApps: { ms_graph: { configured: true, source: "vault", hasSecret: true, clientIdPreview: "org-ci…", tenantId: "swinburne.edu.my" } }
  });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthTenantInput").value, "swinburne.edu.my");

  harness.setState({
    providerId: "outlook",
    authMode: "oauth_pkce",
    oauthApps: { ms_graph: { configured: true, source: "vault", hasSecret: false, clientIdPreview: "bad-ci…", tenantIdError: "Invalid Microsoft Directory (tenant) ID." } }
  });
  harness.renderSignInCard();
  assert.equal(el("sourceOAuthActionBtn").disabled, true);
  assert.equal(el("sourceOAuthStatusBadge").classList.contains("err"), true);
  assert.equal(el("sourceOAuthCredsDetails").classList.contains("hidden"), false);
  assert.equal(el("sourceOAuthCredsDetails").open, true);

  const templateStart = settingsClientScript.indexOf("const POWER_AUTOMATE_BODY_TEMPLATE =");
  const templateEnd = settingsClientScript.indexOf("const updateUrlDisplays =");
  assert.ok(templateStart >= 0 && templateEnd > templateStart);
  const { powerAutomateTemplate, buildAppsScriptTemplate } = new Function(
    `${settingsClientScript.slice(templateStart, templateEnd)}\nreturn { powerAutomateTemplate: POWER_AUTOMATE_BODY_TEMPLATE, buildAppsScriptTemplate };`
  )();

  const trickyUrl = 'https://mail.example.com/inbound/message?token=a"b\'c';
  const scriptText = buildAppsScriptTemplate(trickyUrl);
  assert.doesNotThrow(() => new Function(scriptText));

  const nowMs = Date.now();
  const makeMsg = (id, unread, ageMs, subject) => ({
    getId: () => id,
    isUnread: () => unread,
    getDate: () => new Date(nowMs - ageMs),
    getFrom: () => "Dean <dean@swinburne.edu.my>",
    getTo: () => "student@swinburne.edu.my",
    getSubject: () => subject,
    getPlainBody: () => `Body for ${id}`
  });
  const posted = [];
  const savedProps = {};
  const runAppsScript = new Function("GmailApp", "PropertiesService", "UrlFetchApp", "console", `${scriptText}\npollInboxToPushinMail();`);
  runAppsScript(
    {
      search: () => [{
        getId: () => "thread-1",
        getMessages: () => [
          makeMsg("read-1", false, 1000, "Already read"),
          makeMsg("old-1", true, 7200000, "Too old"),
          makeMsg("err-500", true, 1000, "Returns 500"),
          makeMsg("err-throw", true, 1000, "Throws"),
          makeMsg("ok-1", true, 1000, "Good 1"),
          makeMsg("ok-2", true, 1000, "Good 2")
        ]
      }]
    },
    {
      getScriptProperties: () => ({
        getProperty: (k) => savedProps[k] || null,
        setProperty: (k, v) => { savedProps[k] = v; }
      })
    },
    {
      fetch: (url, opts) => {
        assert.equal(url, trickyUrl);
        const body = JSON.parse(opts.payload);
        posted.push(body);
        if (body.messageId === "err-throw") throw new Error("network down");
        if (body.messageId === "err-500") return { getResponseCode: () => 500 };
        return { getResponseCode: () => 200 };
      }
    },
    { error() {} }
  );
  assert.deepEqual(posted.map((p) => p.messageId), ["err-500", "err-throw", "ok-1", "ok-2"]);
  assert.deepEqual(JSON.parse(savedProps.pushin_seen_ids), ["ok-1", "ok-2"]);
  const normalizedGas = normalizeInboundMessagePayload(posted[2]);
  assert.equal(normalizedGas.source.kind, "email");
  assert.equal(normalizedGas.sender.address, "dean@swinburne.edu.my");
  assert.equal(normalizedGas.messageId, "ok-1");

  const jsExpr = powerAutomateTemplate.replace(/\)\?\[/g, ")?.[");
  const paObj = new Function("setProperty", "coalesce", "json", "triggerOutputs", `return (${jsExpr});`)(
    (obj, key, value) => ({ ...obj, [key]: value }),
    (...vals) => vals.find((v) => v !== null && v !== undefined) ?? "",
    (raw) => JSON.parse(raw),
    () => ({
      "body/from": 'Boss "Quoted" <boss@swinburne.edu.my>',
      "body/toRecipients": "student@swinburne.edu.my",
      "body/subject": "Path C:\\temp\\new\r\nUrgent\tItem",
      "body/bodyPreview": "Line 1\nLine 2 \"quote\" \\ slash",
      "body/internetMessageId": null,
      "body/conversationId": "conv-wdl-1",
      "body/receivedDateTime": "2026-12-30T12:00:00Z"
    })
  );
  const paRoundTrip = JSON.parse(JSON.stringify(paObj));
  const normalizedPa = normalizeInboundMessagePayload(paRoundTrip);
  assert.equal(normalizedPa.source.kind, "email");
  assert.equal(normalizedPa.sender.address, "boss@swinburne.edu.my");
  assert.equal(normalizedPa.subject, "Path C:\\temp\\new\r\nUrgent\tItem");
  assert.equal(normalizedPa.bodyText, "Line 1\nLine 2 \"quote\" \\ slash");
  assert.equal(normalizedPa.threadId, "conv-wdl-1");
});

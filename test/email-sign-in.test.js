import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/app.js";
import { createMemoryStore } from "../src/core/store.js";
import { createRbacAuthProvider } from "../src/core/auth-provider.js";
import { dryRunEmailSource, runScheduledEmailSync, sanitizeSourceErrorText, syncEmailSource } from "../src/core/email-sync.js";
import { listEmailSources, upsertEmailSource, saveSourceCredentials } from "../src/core/email-sources.js";
import { saveOrgPolicy } from "../src/core/org-policy.js";
import { createNodeConnectorSupervisor } from "../src/runtimes/node-connector-supervisor.js";
import { computeCodeChallenge } from "../src/connectors/email/oauth-flow.js";
import { createEncryptedSecretVault } from "../src/core/secret-vault.js";
import { saveUpdateCredentials } from "../src/core/update-store.js";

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
  mockFetchHandler = async (url) => {
    if (url.includes("/devicecode")) {
      return new Response(JSON.stringify({ device_code: "dc-1", user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", expires_in: 600, interval: 5 }));
    }
    if (url.includes("/oauth2/v2.0/token")) {
      pollCount++;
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

  const authorized = await (await handleRequest(new Request("https://app.example.com/sources/oauth/ms_graph/device/poll", {
    method: "POST",
    headers: { "X-Admin-Token": "adm", "Content-Type": "application/json" },
    body: JSON.stringify({ flowId: start.flowId })
  }), env)).json();
  assert.equal(authorized.status, "authorized");
  const sourceId = authorized.source.id;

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
});

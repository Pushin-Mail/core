import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import net from "node:net";
import process from "node:process";
import { PassThrough, Writable } from "node:stream";
import { handleRequest } from "../src/app.js";
import { createRbacAuthProvider } from "../src/core/auth-provider.js";
import { getSourceCredentials, saveSourceCredentials, upsertEmailSource } from "../src/core/email-sources.js";
import { syncEmailSource } from "../src/core/email-sync.js";
import { createMemoryStore } from "../src/core/store.js";
import { computeCodeChallenge, DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID } from "../src/connectors/email/oauth-flow.js";
import {
  buildOpenBrowserCommands,
  normalizeAdminToken,
  normalizeServerOrigin,
  openBrowser,
  parseConnectArgs,
  promptForToken,
  runConnectMailbox
} from "../scripts/connect-mailbox.js";

const START = "https://app.example.com/sources/oauth/ms_graph/native/start";
const COMPLETE = "https://app.example.com/sources/oauth/ms_graph/native/complete";
const realFetch = globalThis.fetch;
let tokenForms = [];
let tokenFailure = null;

beforeEach(() => {
  tokenForms = [];
  tokenFailure = null;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes("/oauth2/v2.0/token")) {
      tokenForms.push(new URLSearchParams(String(init?.body || "")));
      if (tokenFailure) return new Response(JSON.stringify(tokenFailure), { status: 400 });
      return new Response(JSON.stringify({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }));
    }
    if (target.includes("/v1.0/me?")) return new Response(JSON.stringify({ mail: "bob@example.com" }));
    if (target.includes("/subscriptions")) return new Response(JSON.stringify({ id: "sub-1", expirationDateTime: "2099-01-01T00:00:00Z" }));
    return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?t=1" }));
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function makeEnv(extra = {}) {
  return {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: createMemoryStore(),
    SECRET_VAULT_KEY: "synthetic-vault-key",
    MS_GRAPH_OAUTH_CLIENT_ID: "ms-cid",
    MS_GRAPH_OAUTH_CLIENT_SECRET: "ms-secret",
    ...extra
  };
}

function post(url, env, body, headers = { "X-Admin-Token": "adm" }) {
  return handleRequest(new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  }), env);
}

function visitLoopback(redirectUri, params) {
  return requestStatus(Number(new URL(redirectUri).port), `/?${new URLSearchParams(params)}`);
}

function requestStatus(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    }).on("error", reject);
  });
}

test("native Outlook sign-in keeps PKCE on the server, omits the client secret, and is single use", async () => {
  const env = makeEnv();
  const redirectUri = "http://localhost:43123";
  const started = await (await post(START, env, { redirectUri })).json();
  const authorizeUrl = new URL(started.authorizeUrl);
  assert.equal(authorizeUrl.searchParams.get("redirect_uri"), redirectUri);
  assert.equal(authorizeUrl.searchParams.get("client_id"), "ms-cid");
  assert.ok(!JSON.stringify(started).toLowerCase().includes("verifier"));

  const res = await post(COMPLETE, env, { state: started.state, code: "code-1" });
  assert.equal(res.status, 200);
  const { source } = await res.json();
  assert.equal(source.authMode, "oauth_native");
  assert.equal(source.email, "bob@example.com");
  assert.ok(!JSON.stringify(source).includes("rt-1"));

  const form = tokenForms[0];
  assert.equal(form.get("client_secret"), null);
  assert.equal(form.get("redirect_uri"), redirectUri);
  assert.equal(await computeCodeChallenge(form.get("code_verifier")), authorizeUrl.searchParams.get("code_challenge"));
  assert.equal((await getSourceCredentials(env, source.id)).refreshToken, "rt-1");

  const replay = await post(COMPLETE, env, { state: started.state, code: "code-1" });
  assert.equal(replay.status, 410);

  await saveSourceCredentials(env, source.id, { accessToken: "old", refreshToken: "rt-1", expiresAt: 0 });
  await syncEmailSource(source, env);
  assert.equal(tokenForms[1].get("grant_type"), "refresh_token");
  assert.equal(tokenForms[1].get("client_secret"), null);
});

test("native Outlook sign-in rejects unauthenticated, cross-origin, and non-loopback requests, and falls back to the built-in client", async () => {
  const env = makeEnv();
  const body = { redirectUri: "http://localhost:43123" };
  assert.equal((await post(START, env, body, {})).status, 401);
  assert.equal((await post(COMPLETE, env, { state: "s", code: "c" }, {})).status, 401);
  assert.equal((await post(START, env, body, { Cookie: "et_admin_token=adm", Origin: "https://evil.example" })).status, 403);
  for (const redirectUri of ["", "https://evil.example", "http://localhost", "http://localhost:0", "http://localhost:70000", "http://localhost:80@evil.example", "http://localhost:80/path"]) {
    assert.equal((await post(START, env, { redirectUri })).status, 400, redirectUri);
  }
  const builtIn = await post(START, makeEnv({ MS_GRAPH_OAUTH_CLIENT_ID: "" }), body);
  assert.equal(builtIn.status, 200);
  assert.equal(new URL((await builtIn.json()).authorizeUrl).searchParams.get("client_id"), DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID);
  assert.equal((await post(START, makeEnv({ SECRET_VAULT_KEY: "" }), body)).status, 503);
});

test("native Outlook sign-in is tenant-bound and another tenant cannot consume the flow", async () => {
  const env = makeEnv({
    ADMIN_TOKEN: "",
    AUTH_PROVIDER: createRbacAuthProvider({
      verify: async (request) => {
        const orgId = (request.headers.get("Authorization") || "").replace("Bearer tok-", "org-");
        return { authenticated: true, principal: { id: "u", roles: ["org_admin"] }, tenant: { orgId, userId: "u", accountId: "a" } };
      }
    })
  });
  const asA = { Authorization: "Bearer tok-a" };
  const started = await (await post(START, env, { redirectUri: "http://localhost:43123" }, asA)).json();
  assert.ok(started.state);
  const stolen = await post(COMPLETE, env, { state: started.state, code: "c" }, { Authorization: "Bearer tok-b" });
  assert.equal(stolen.status, 403);
  assert.equal(tokenForms.length, 0);
  assert.equal((await post(COMPLETE, env, { state: started.state, code: "c" }, asA)).status, 200);
});

test("reconnecting through native sign-in switches auth mode, and provider errors keep recovery hints", async () => {
  const env = makeEnv();
  await upsertEmailSource(env, { id: "src-1", providerId: "outlook", connectorType: "ms_graph", authMode: "oauth_pkce", email: "bob@example.com", status: "auth_expired" });
  await upsertEmailSource(env, { id: "src-imap", providerId: "gmail", connectorType: "imap" });
  const redirectUri = "http://localhost:43123";
  assert.equal((await post(START, env, { redirectUri, reconnectAccountId: "nope" })).status, 404);
  assert.equal((await post(START, env, { redirectUri, reconnectAccountId: "src-imap" })).status, 400);
  const started = await (await post(START, env, { redirectUri, reconnectAccountId: "src-1" })).json();
  const { source } = await (await post(COMPLETE, env, { state: started.state, code: "c" })).json();
  assert.equal(source.id, "src-1");
  assert.equal(source.authMode, "oauth_native");
  assert.equal(source.status, "connected");

  tokenFailure = { error: "invalid_client", error_description: "AADSTS7000218: secret required" };
  const again = await (await post(START, env, { redirectUri })).json();
  const failed = await post(COMPLETE, env, { state: again.state, code: "c" });
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /Allow public client flows/);
});

test("connect-outlook command signs in end to end and ignores redirects with the wrong state", async () => {
  const env = makeEnv();
  const logs = [];
  const statuses = [];
  const result = await runConnectMailbox("connect-outlook", ["--server", "https://app.example.com/settings", "--email=bob@example.com"], {
    env: { ADMIN_TOKEN: "adm" },
    log: (line) => logs.push(line),
    fetch: (url, init) => handleRequest(new Request(url, init), env),
    openBrowser: async (url) => {
      const params = new URL(url).searchParams;
      statuses.push(await visitLoopback(params.get("redirect_uri"), { state: "forged", code: "bad" }));
      statuses.push(await visitLoopback(params.get("redirect_uri"), { state: params.get("state"), code: "good" }));
    }
  });
  assert.deepEqual(statuses, [404, 200]);
  assert.equal(result.source.email, "bob@example.com");
  assert.equal(tokenForms[0].get("code"), "good");
  assert.match(logs.at(-1), /Connected bob@example\.com/);
});

test("Outlook mailboxes keep refreshing with the client that signed them in after the configured app changes", async () => {
  const env = makeEnv({ MS_GRAPH_OAUTH_CLIENT_ID: "" });
  const started = await (await post(START, env, { redirectUri: "http://localhost:43123" })).json();
  const { source } = await (await post(COMPLETE, env, { state: started.state, code: "c" })).json();
  env.MS_GRAPH_OAUTH_CLIENT_ID = "my-own-app";
  for (let attempt = 0; attempt < 2; attempt++) {
    await saveSourceCredentials(env, source.id, { ...await getSourceCredentials(env, source.id), expiresAt: 0 });
    await syncEmailSource(source, env);
    assert.equal(tokenForms.at(-1).get("grant_type"), "refresh_token");
    assert.equal(tokenForms.at(-1).get("client_id"), DEFAULT_MS_GRAPH_OAUTH_CLIENT_ID);
  }
  await saveSourceCredentials(env, source.id, { accessToken: "old", refreshToken: "rt-1", expiresAt: 0 });
  await syncEmailSource(source, env);
  assert.equal(tokenForms.at(-1).get("client_id"), "my-own-app");
});

test("connect-outlook command survives malformed requests and exits while browser sockets stay open", async () => {
  const env = makeEnv();
  const statuses = [];
  let idleSocket = null;
  let idleClosed = null;
  await runConnectMailbox("connect-outlook", ["--server", "https://app.example.com"], {
    env: { ADMIN_TOKEN: "adm" },
    log() {},
    fetch: (url, init) => handleRequest(new Request(url, init), env),
    openBrowser: async (url) => {
      const params = new URL(url).searchParams;
      const port = Number(new URL(params.get("redirect_uri")).port);
      idleSocket = net.connect(port, "127.0.0.1");
      idleSocket.on("error", () => {});
      idleClosed = once(idleSocket, "close");
      await once(idleSocket, "connect");
      for (const path of ["//", "//?state=x", "/favicon.ico"]) statuses.push(await requestStatus(port, path));
      await visitLoopback(params.get("redirect_uri"), { state: params.get("state"), code: "good" });
    }
  });
  assert.deepEqual(statuses, [404, 404, 404]);
  await idleClosed;
});

test("connect-outlook command reports declined sign-in, timeouts, and unsafe servers", async () => {
  const env = makeEnv();
  const base = { env: { ADMIN_TOKEN: "adm" }, log() {}, fetch: (url, init) => handleRequest(new Request(url, init), env) };
  const args = ["--server", "https://app.example.com"];
  await assert.rejects(runConnectMailbox("connect-outlook", args, {
    ...base,
    openBrowser: (url) => {
      const params = new URL(url).searchParams;
      visitLoopback(params.get("redirect_uri"), { state: params.get("state"), error: "access_denied" }).catch(() => {});
    }
  }), /access_denied/);
  await assert.rejects(runConnectMailbox("connect-outlook", args, { ...base, timeoutMs: 30, openBrowser() {} }), /timed out/);
  await assert.rejects(runConnectMailbox("connect-outlook", args, {
    ...base,
    fetch: async () => new Response(JSON.stringify({ authorizeUrl: "https://evil.example/", state: "s" })),
    openBrowser() { assert.fail("must not open an unexpected address"); }
  }), /unexpected sign-in address/);
  assert.throws(() => normalizeServerOrigin("http://mail.example.com"), /https/);
  assert.equal(normalizeServerOrigin("http://localhost:8787/settings"), "http://localhost:8787");
  assert.throws(() => parseConnectArgs(["--token", "x"]), /Unknown option/);
  assert.throws(() => parseConnectArgs(["--server"]), /Missing value/);
});

test("Fastmail sign-in registers itself, checks the issuer, and refreshes with its own client", async () => {
  const env = makeEnv({ FASTMAIL_OAUTH_CLIENT_ID: "byo-id", FASTMAIL_OAUTH_CLIENT_SECRET: "byo-secret" });
  const registrations = [];
  let refreshError = null;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/oauth/register")) {
      registrations.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ client_id: `fm-${registrations.length}` }), { status: 201 });
    }
    if (target === "https://api.fastmail.com/oauth/refresh") {
      const form = new URLSearchParams(String(init?.body));
      tokenForms.push(form);
      if (refreshError && form.get("grant_type") === "refresh_token") return new Response(JSON.stringify(refreshError), { status: 400 });
      return new Response(JSON.stringify({ access_token: `at-${tokenForms.length}`, refresh_token: "rt-fm", expires_in: 3600 }));
    }
    if (target.includes("/jmap")) {
      return new Response(JSON.stringify({ username: "bob@fastmail.example", apiUrl: "https://api.fastmail.com/api/", primaryAccounts: { "urn:ietf:params:jmap:mail": "a1" }, methodResponses: [] }));
    }
    return new Response(JSON.stringify({ methodResponses: [["Email/query", { queryState: "q" }, "q1"], ["Email/get", { state: "s", list: [] }, "g0"]] }));
  };
  const issued = [];
  const result = await runConnectMailbox("connect-fastmail", ["--server", "https://app.example.com"], {
    env: { ADMIN_TOKEN: "adm" },
    log() {},
    fetch: (url, init) => handleRequest(new Request(url, init), env),
    openBrowser: (url) => {
      const params = new URL(url).searchParams;
      issued.push(params);
      visitLoopback(params.get("redirect_uri"), { state: params.get("state"), code: "c", iss: "https://api.fastmail.com" }).catch(() => {});
    }
  });
  assert.deepEqual(registrations[0].redirect_uris, ["http://127.0.0.1/"]);
  assert.match(issued[0].get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(issued[0].get("resource"), "https://api.fastmail.com/jmap/session");
  assert.equal(tokenForms[0].get("client_id"), "fm-1");
  assert.equal(result.source.email, "bob@fastmail.example");
  assert.equal(result.source.providerId, "fastmail");

  const { source } = result;
  const saved = await getSourceCredentials(env, source.id);
  await saveSourceCredentials(env, source.id, { ...saved, expiresAt: 0 });
  await syncEmailSource(source, env);
  assert.equal(tokenForms[1].get("client_id"), "fm-1");
  assert.equal(tokenForms[1].get("client_secret"), null);
  assert.equal((await getSourceCredentials(env, source.id)).clientId, "fm-1");

  refreshError = { error: "invalid_client", error_description: "client not found" };
  await saveSourceCredentials(env, source.id, { ...saved, expiresAt: 0 });
  assert.equal((await syncEmailSource(source, env)).status, "auth_expired");

  const base = "https://app.example.com/sources/oauth/fastmail/native";
  assert.equal((await post(`${base}/start`, env, { redirectUri: "http://localhost:4000" })).status, 400);
  assert.equal(registrations.length, 1);
  const started = await (await post(`${base}/start`, env, { redirectUri: "http://127.0.0.1:4000/" })).json();
  assert.equal((await post(COMPLETE, env, { state: started.state, code: "c" })).status, 410);
  assert.equal((await post(`${base}/complete`, env, { state: started.state, code: "c", issuer: "https://evil.example" })).status, 400);
});

test("native Outlook sign-in honors MS_GRAPH_OAUTH_TENANT_ID and pins refresh to that tenant", async () => {
  const tenantId = "swinburne.edu.my";
  const tokenUrls = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes("/oauth2/v2.0/token")) {
      tokenUrls.push(target);
      tokenForms.push(new URLSearchParams(String(init?.body || "")));
      return new Response(JSON.stringify({ access_token: "at-org", refresh_token: "rt-org", expires_in: 3600 }));
    }
    if (target.includes("/v1.0/me?")) return new Response(JSON.stringify({ mail: "student@swinburne.edu.my" }));
    return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?t=1" }));
  };
  const env = makeEnv({
    MS_GRAPH_OAUTH_CLIENT_ID: "org-native-cid",
    MS_GRAPH_OAUTH_TENANT_ID: tenantId
  });
  const started = await (await post(START, env, { redirectUri: "http://localhost:43123" })).json();
  assert.equal(new URL(started.authorizeUrl).origin + new URL(started.authorizeUrl).pathname, `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`);

  const { source } = await (await post(COMPLETE, env, { state: started.state, code: "c-org" })).json();
  assert.equal(tokenUrls[0], `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`);
  const creds = await getSourceCredentials(env, source.id);
  assert.equal(creds.clientId, "org-native-cid");
  assert.equal(creds.tenantId, tenantId);

  env.MS_GRAPH_OAUTH_CLIENT_ID = "different-cid";
  env.MS_GRAPH_OAUTH_TENANT_ID = "other-tenant.example";
  await saveSourceCredentials(env, source.id, { ...creds, expiresAt: 0 });
  await syncEmailSource(source, env);
  assert.equal(tokenUrls[1], `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`);
  assert.equal(tokenForms[1].get("client_id"), "org-native-cid");
  assert.equal(tokenForms[1].get("client_secret"), null);
});

function createPromptIo(terminal) {
  const input = new PassThrough();
  if (terminal) {
    Object.assign(input, { isTTY: true, setRawMode() {} });
  }
  let text = "";
  const output = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    }
  });
  return { input, output, getText: () => text };
}

test("promptForToken explains hidden input and handles TTY, piped input, EOF, and Ctrl+C", async () => {
  const tty = createPromptIo(true);
  const ttyPromise = promptForToken("Microsoft", { input: tty.input, output: tty.output });
  tty.input.write("tok-tty\r");
  assert.equal(await ttyPromise, "tok-tty");
  assert.match(tty.getText(), /Admin token \(input hidden\):/);
  assert.match(tty.getText(), /open Microsoft sign-in in your browser/i);
  assert.ok(!tty.getText().includes("tok-tty"));

  const piped = createPromptIo(false);
  const pipedPromise = promptForToken("Microsoft", { input: piped.input, output: piped.output });
  piped.input.write("tok-pipe\n");
  piped.input.end();
  assert.equal(await pipedPromise, "tok-pipe");
  assert.match(piped.getText(), /ADMIN_TOKEN/);
  assert.ok(!piped.getText().includes("Admin token (input hidden):"));

  const noNewline = createPromptIo(false);
  const noNewlinePromise = promptForToken("Microsoft", { input: noNewline.input, output: noNewline.output });
  noNewline.input.write("tok-eof");
  noNewline.input.end();
  assert.equal(await noNewlinePromise, "tok-eof");

  const empty = createPromptIo(false);
  const emptyPromise = promptForToken("Microsoft", { input: empty.input, output: empty.output });
  empty.input.end();
  assert.equal(await emptyPromise, "");

  const cancelled = createPromptIo(true);
  const cancelledPromise = promptForToken("Microsoft", { input: cancelled.input, output: cancelled.output });
  cancelled.input.write("\x03");
  await assert.rejects(cancelledPromise, /Sign-in cancelled/);
});

test("normalizeAdminToken accepts plain tokens and same-origin Admin URLs only", async () => {
  assert.equal(normalizeAdminToken("  adm-123  ", "https://app.example.com"), "adm-123");
  assert.equal(normalizeAdminToken("   ", "https://app.example.com"), "");
  assert.equal(
    normalizeAdminToken("https://app.example.com/settings?token=adm%2B123", "https://app.example.com"),
    "adm+123"
  );
  assert.equal(
    normalizeAdminToken("https://app.example.com/?token=adm", "https://app.example.com"),
    "adm"
  );
  assert.throws(
    () => normalizeAdminToken("https://evil.example/settings?token=adm", "https://app.example.com"),
    /different server/
  );
  assert.throws(
    () => normalizeAdminToken("https://app.example.com/inbound/email?token=ing", "https://app.example.com"),
    /ingest URL/i
  );
  assert.throws(
    () => normalizeAdminToken("https://app.example.com/settings", "https://app.example.com"),
    /\?token=/
  );
  assert.throws(
    () => normalizeAdminToken("http://[::1", "https://app.example.com"),
    /valid Admin URL or token/
  );

  const env = makeEnv();
  let promptedProvider = "";
  const result = await runConnectMailbox("connect-outlook", ["--server", "https://app.example.com"], {
    env: {},
    log() {},
    fetch: (url, init) => handleRequest(new Request(url, init), env),
    promptForToken: async (name) => {
      promptedProvider = name;
      return "https://app.example.com/settings?token=adm";
    },
    openBrowser: (url) => {
      const params = new URL(url).searchParams;
      visitLoopback(params.get("redirect_uri"), { state: params.get("state"), code: "good" }).catch(() => {});
    }
  });
  assert.equal(promptedProvider, "Microsoft");
  assert.equal(result.source.email, "bob@example.com");
});

test("buildOpenBrowserCommands encodes Windows PowerShell safely and rejects non-HTTPS URLs", () => {
  const url = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?a=1&b=2%203+4&c=it's#x'y";
  const normalizedUrl = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?a=1&b=2%203+4&c=it%27s#x'y";
  const win = buildOpenBrowserCommands(url, "win32");
  assert.equal(win.length, 2);
  assert.equal(win[0].command, "powershell.exe");
  const encodedIdx = win[0].args.indexOf("-EncodedCommand");
  const decoded = Buffer.from(win[0].args[encodedIdx + 1], "base64").toString("utf16le");
  assert.equal(decoded, `Start-Process -FilePath '${normalizedUrl.replaceAll("'", "''")}'`);
  assert.equal(win[0].options.detached, false);
  assert.equal(win[0].options.windowsHide, true);
  assert.equal(win[1].command, "rundll32.exe");
  assert.deepEqual(win[1].args, ["url.dll,FileProtocolHandler", normalizedUrl]);
  assert.equal(win[1].options.detached, true);
  assert.equal(win[1].options.windowsHide, true);

  assert.equal(buildOpenBrowserCommands(url, "darwin")[0].command, "open");
  assert.equal(buildOpenBrowserCommands(url, "linux")[0].command, "xdg-open");

  for (const bad of ["http://example.com/", "javascript:alert(1)", "not-a-url"]) {
    assert.throws(() => buildOpenBrowserCommands(bad, "win32"), /Refusing to open/);
  }
});

test("openBrowser falls back once on spawn error or non-zero exit and stops on success", () => {
  const url = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?a=1&b=2";

  const runCase = (behavior) => {
    const calls = [];
    let unrefCount = 0;
    openBrowser(url, (command, args) => {
      const child = Object.assign(new EventEmitter(), { unref() { unrefCount += 1; } });
      calls.push({ command, args, child });
      return child;
    }, "win32");
    behavior(calls);
    return { calls, unrefCount };
  };

  const errThenExit = runCase((calls) => {
    calls[0].child.emit("error", new Error("ENOENT"));
    calls[0].child.emit("exit", 1);
  });
  assert.equal(errThenExit.calls.length, 2);
  assert.equal(errThenExit.calls[1].command, "rundll32.exe");
  assert.equal(errThenExit.unrefCount, 2);

  const nonZero = runCase((calls) => {
    calls[0].child.emit("exit", 1);
  });
  assert.equal(nonZero.calls.length, 2);
  assert.equal(nonZero.calls[1].command, "rundll32.exe");
  assert.equal(nonZero.unrefCount, 2);

  const signaled = runCase((calls) => {
    calls[0].child.emit("exit", null, "SIGTERM");
  });
  assert.equal(signaled.calls.length, 2);
  assert.equal(signaled.calls[1].command, "rundll32.exe");
  assert.equal(signaled.unrefCount, 2);

  const ok = runCase((calls) => {
    calls[0].child.emit("exit", 0);
  });
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.unrefCount, 1);

  const calls = [];
  let unrefCount = 0;
  openBrowser(url, (command) => {
    calls.push(command);
    if (calls.length === 1) throw new Error("spawn failed");
    return Object.assign(new EventEmitter(), { unref() { unrefCount += 1; } });
  }, "win32");
  assert.deepEqual(calls, ["powershell.exe", "rundll32.exe"]);
  assert.equal(unrefCount, 1);
});

test("Windows PowerShell launch options execute -EncodedCommand and propagate exit code", { skip: process.platform !== "win32" }, async () => {
  const [attempt] = buildOpenBrowserCommands("https://login.microsoftonline.com/", "win32");
  const args = attempt.args.slice(0, -1).concat(Buffer.from("exit 7", "utf16le").toString("base64"));
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(attempt.command, args, attempt.options);
    child.on("error", reject);
    child.on("exit", resolve);
  });
  assert.equal(exitCode, 7);
});

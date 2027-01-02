import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryStore } from "../src/core/store.js";
import { handleRequest as handleBundleRequest } from "../src/runtimes/node-bundle-entry.js";
import { createDenoHandler } from "../src/runtimes/deno.js";
import { createPublicUrlHandler, resolvePublicOrigin } from "../src/runtimes/node-public-url.js";
import { createVercelHandler } from "../src/runtimes/vercel.js";
import { createNodeHandler } from "../src/server.js";
import worker from "../src/worker.js";

const PUBLIC_URL = "https://mail.example.com";
const HOST = "mail.example.com";
const COOKIE = "et_admin_token=adm";
const FORWARDED = {
  "x-forwarded-proto": "https", "x-forwarded-host": HOST, "x-forwarded-ssl": "on", "x-original-host": HOST, forwarded: `proto=https;host=${HOST}`
};

const createEnv = (extra = {}) => ({
  ADMIN_TOKEN: "adm", INGEST_TOKEN: "ing", SECRET_VAULT_KEY: "synthetic-vault-key", SETTINGS_STORE: createMemoryStore(), ...extra
});

function createNodeClient(env) {
  const handler = createNodeHandler(env);
  return (method, path, headers = {}, body = undefined) => new Promise((resolve, reject) => {
    const req = {
      method, url: path, headers: { host: HOST, accept: "application/json", ...headers },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield new TextEncoder().encode(JSON.stringify(body)); }
    };
    const sent = new Headers();
    const res = {
      statusCode: 200,
      setHeader: (key, value) => sent.set(key, value),
      end: (out) => {
        const text = new TextDecoder().decode(out);
        resolve({ status: res.statusCode, headers: sent, data: text.startsWith("{") ? JSON.parse(text) : text });
      }
    };
    handler(req, res).catch(reject);
  });
}

const signedIn = (origin = PUBLIC_URL, extra = {}) => ({ cookie: COOKIE, origin, ...extra });

test("with PUBLIC_URL, a signed-in admin can pair, remove phones, and save settings through an HTTPS proxy", async () => {
  for (const host of [HOST, "127.0.0.1:8787", "email-triage:8787"]) {
    const call = createNodeClient(createEnv({ PUBLIC_URL: `${PUBLIC_URL}/` }));
    const headers = signedIn(PUBLIC_URL, { host, "sec-fetch-site": "same-origin" });
    const pairing = await call("POST", "/mobile/pair", headers, { name: "Synthetic phone" });
    assert.equal(pairing.status, 201);
    const { deviceId, apiToken, e2eeKey } = pairing.data;
    assert.deepEqual(pairing.data, { v: 1, type: "pairing", serverUrl: PUBLIC_URL, deviceId, apiToken, e2eeKey });
    assert.equal((await call("DELETE", `/mobile/devices/${deviceId}`, headers)).status, 200);

    assert.equal((await call("POST", "/settings", headers, { defaultPriority: 1 })).status, 200);
    assert.equal((await call("GET", "/settings", headers)).data.defaultPriority, 1);
  }
});

test("with PUBLIC_URL, every other origin is still refused, whatever headers it sends", async () => {
  const env = createEnv({ PUBLIC_URL });
  const call = createNodeClient(env);
  const refused = [
    signedIn("https://evil.example.com"),
    signedIn("https://evil.example.com", { ...FORWARDED, host: "evil.example.com", "x-forwarded-host": "evil.example.com" }),
    signedIn("http://mail.example.com"),
    signedIn("https://mail.example.com:8443"),
    signedIn("https://mail.example.com.evil.example.com"),
    signedIn("http://192.168.1.10:8787", { host: "192.168.1.10:8787" }),
    signedIn("null"),
    signedIn(PUBLIC_URL, { "sec-fetch-site": "cross-site" }),
    signedIn(PUBLIC_URL, { "sec-fetch-site": "same-site" }),
    { cookie: COOKIE },
    { cookie: COOKIE, ...FORWARDED }
  ];
  for (const headers of refused) {
    for (const [method, path] of [
      ["POST", "/mobile/pair"], ["DELETE", "/mobile/devices/dev_00000000000000000000000000000000"], ["POST", "/settings"],
      ["POST", "/settings/rotate-token"], ["POST", "/sources/connect"], ["POST", "/system/update/apply"], ["POST", "/test/notify"]
    ]) {
      assert.equal((await call(method, path, headers, {})).status, 403, `${method} ${path} ${JSON.stringify(headers)}`);
    }
  }
  assert.deepEqual((await call("GET", "/mobile/devices", { cookie: COOKIE })).data.devices, []);
});

test("without PUBLIC_URL, forwarded headers cannot make the origin check pass", async () => {
  const call = createNodeClient(createEnv());
  for (const origin of [PUBLIC_URL, "https://evil.example.com"]) {
    for (const [method, path] of [["POST", "/mobile/pair"], ["POST", "/settings"], ["POST", "/setup/login"]]) {
      assert.equal((await call(method, path, signedIn(origin, FORWARDED), { token: "adm" })).status, 403);
    }
  }
  assert.equal((await call("POST", "/settings", signedIn(`http://${HOST}`), { defaultPriority: 1 })).status, 200);
});

test("with PUBLIC_URL, sign-in works, its cookie is Secure, and OAuth links use the public address", async () => {
  const call = createNodeClient(createEnv({ PUBLIC_URL, GMAIL_OAUTH_CLIENT_ID: "synthetic-client", GMAIL_OAUTH_CLIENT_SECRET: "synthetic-secret" }));
  const login = await call("POST", "/setup/login", { origin: PUBLIC_URL }, { token: "adm" });
  assert.equal(login.status, 200);
  assert.match(login.headers.get("Set-Cookie") || "", /; Secure$/);
  const oauth = await call("POST", "/sources/oauth/gmail/start", signedIn(), {});
  assert.equal(oauth.status, 200);
  assert.equal(oauth.data.redirectUri, `${PUBLIC_URL}/sources/oauth/gmail/callback`);
  assert.match(oauth.headers.get("Set-Cookie") || "", /; Secure$/);

  const direct = await createNodeClient(createEnv())("POST", "/setup/login", { origin: `http://${HOST}` }, { token: "adm" });
  assert.equal(direct.status, 200);
  assert.doesNotMatch(direct.headers.get("Set-Cookie") || "", /Secure/);
});

test("an in-app update applies PUBLIC_URL under the old start script", async () => {
  const save = (env) => handleBundleRequest(new Request(`http://${HOST}/settings`, {
    method: "POST", headers: signedIn(), body: JSON.stringify({ defaultPriority: 1 })
  }), env);
  const env = { ADMIN_TOKEN: "adm", INGEST_TOKEN: "ing", SETTINGS_STORE: createMemoryStore() };
  assert.equal((await save(env)).status, 403);
  assert.equal((await save({ ...env, PUBLIC_URL })).status, 200);
});

test("Workers, Vercel, and Deno ignore PUBLIC_URL", async () => {
  const env = createEnv({ PUBLIC_URL });
  const sends = {
    worker: (request) => worker.fetch(request, env, {}),
    vercel: (request) => createVercelHandler(env).fetch(request),
    deno: createDenoHandler({ env })
  };
  for (const [runtime, send] of Object.entries(sends)) {
    for (const [origin, status] of [["https://app.example.net", 200], [PUBLIC_URL, 403]]) {
      const res = await send(new Request("https://app.example.net/settings", {
        method: "POST", headers: signedIn(origin), body: JSON.stringify({ defaultPriority: 1 })
      }));
      assert.equal(res.status, status, `${runtime} ${origin}`);
    }
  }
});

test("an invalid PUBLIC_URL is reported once and ignored", async () => {
  assert.equal(resolvePublicOrigin(" https://Mail.Example.com:443/ "), PUBLIC_URL);
  assert.equal(resolvePublicOrigin(undefined), "");
  for (const value of ["mail.example.com", "mail.example.com:8787", "ftp://mail.example.com", `${PUBLIC_URL}/mail`, `${PUBLIC_URL}/?a=1`, "https://user:pass@mail.example.com"]) {
    assert.throws(() => resolvePublicOrigin(value), /without a path/);
    const errors = [];
    const handler = createPublicUrlHandler(async (request) => new Response(request.url), { logger: { error: (line) => errors.push(line) } });
    for (let i = 0; i < 2; i++) {
      assert.equal(await (await handler(new Request("http://localhost/x?y=1"), { PUBLIC_URL: value })).text(), "http://localhost/x?y=1");
    }
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0], /user:pass/);
  }
});

test("moving a request to the public address keeps its method, query, headers, and bytes", async () => {
  const bytes = new Uint8Array([0, 255, 128, 10]);
  const handler = createPublicUrlHandler(async (request) => {
    assert.equal(request.url, `${PUBLIC_URL}:8443/inbound/email?token=a%20b&x=1`);
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("Content-Type"), "application/octet-stream");
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()), bytes);
    return new Response("ok");
  });
  const request = new Request("http://localhost:8787/inbound/email?token=a%20b&x=1", {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes
  });
  assert.equal(await (await handler(request, { PUBLIC_URL: `${PUBLIC_URL}:8443` })).text(), "ok");
});

test("a port in PUBLIC_URL is part of the allowed origin", async () => {
  const call = createNodeClient(createEnv({ PUBLIC_URL: `${PUBLIC_URL}:8443` }));
  assert.equal((await call("POST", "/settings", signedIn(`${PUBLIC_URL}:8443`), { defaultPriority: 1 })).status, 200);
  assert.equal((await call("POST", "/settings", signedIn(PUBLIC_URL), { defaultPriority: 1 })).status, 403);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/app.js";
import { createRbacAuthProvider } from "../src/core/auth-provider.js";
import { PAIRING_TTL_MS, resolveMobilePushTarget } from "../src/core/mobile-devices.js";
import { createMemoryStore } from "../src/core/store.js";
import { createDenoHandler } from "../src/runtimes/deno.js";
import { createVercelHandler } from "../src/runtimes/vercel.js";
import { createNodeHandler } from "../src/server.js";
import worker from "../src/worker.js";

const ORIGIN = "https://mail.example.com";
const ENDPOINT = "https://push.example.com/up?token=synthetic";

const createEnv = (extra = {}) => ({
  ADMIN_TOKEN: "adm", INGEST_TOKEN: "ing", SECRET_VAULT_KEY: "synthetic-vault-key", SETTINGS_STORE: createMemoryStore(), ...extra
});

function createClient(send) {
  return async (method, path, token, body, headers = {}) => {
    const res = await send(new Request(`${ORIGIN}${path}`, {
      method,
      headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
    }));
    const text = await res.text();
    const isJson = (res.headers.get("Content-Type") || "").includes("json");
    return { status: res.status, data: isJson ? JSON.parse(text) : text, text, headers: res.headers };
  };
}

const clientFor = (env) => createClient((request) => handleRequest(request, env));

async function pairPhone(call, admin = "adm") {
  const pairing = (await call("POST", "/mobile/pair", admin, { name: "Synthetic phone" })).data;
  const claim = await call("POST", "/mobile/pair", pairing.apiToken, { pushEndpoint: ENDPOINT });
  return { pairing, claim, token: claim.data.apiToken };
}

function createKvNamespace() {
  const values = new Map();
  return {
    get: async (key, type) => (values.has(key) ? (type === "json" ? JSON.parse(values.get(key)) : values.get(key)) : null),
    put: async (key, value) => { values.set(key, value); },
    delete: async (key) => { values.delete(key); }
  };
}

async function sendThroughNode(handler, request) {
  const body = new Uint8Array(await request.arrayBuffer());
  const url = new URL(request.url);
  const req = {
    method: request.method, url: url.pathname, headers: { host: url.host, ...Object.fromEntries(request.headers) },
    async *[Symbol.asyncIterator]() { if (body.length) yield body; }
  };
  return new Promise((resolve, reject) => {
    const headers = new Headers();
    const res = { statusCode: 200, setHeader: (key, value) => headers.set(key, value), end: (out) => resolve(new Response(out, { status: res.statusCode, headers })) };
    handler(req, res).catch(reject);
  });
}

const RUNTIMES = {
  worker: () => {
    const { SETTINGS_STORE: _store, ...env } = createEnv();
    return (request) => worker.fetch(request, { ...env, SETTINGS_KV: kv }, {});
  },
  node: () => {
    const handler = createNodeHandler(createEnv());
    return (request) => sendThroughNode(handler, request);
  },
  vercel: () => {
    const handler = createVercelHandler(createEnv());
    return (request) => handler.fetch(request);
  },
  deno: () => createDenoHandler({ env: createEnv() })
};
const kv = createKvNamespace();

for (const [runtime, createSend] of Object.entries(RUNTIMES)) {
  test(`pair, claim, list, and remove work on ${runtime}`, async () => {
    const call = createClient(createSend());
    const created = await call("POST", "/mobile/pair", "adm", { name: "Phone", serverUrl: ORIGIN, pushEndpointHint: "https://ntfy.example.com/" });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("Cache-Control"), "no-store");
    const { deviceId, apiToken, e2eeKey } = created.data;
    assert.deepEqual(created.data, {
      v: 1, type: "pairing", serverUrl: ORIGIN, deviceId, apiToken, e2eeKey, pushEndpointHint: "https://ntfy.example.com/"
    });
    assert.equal(atob(e2eeKey).length, 32);

    const claim = await call("POST", "/mobile/pair", apiToken, { pushEndpoint: ENDPOINT });
    assert.equal(claim.status, 200);
    assert.notEqual(claim.data.apiToken, apiToken);
    assert.equal((await call("POST", "/mobile/pair", apiToken, { pushEndpoint: ENDPOINT })).status, 401);

    const update = await call("POST", "/mobile/pair", claim.data.apiToken, { pushEndpoint: "https://other.example.com/up" });
    assert.deepEqual(update.data, { deviceId, status: "claimed" });

    const list = await call("GET", "/mobile/devices", "adm");
    assert.equal(list.data.devices.length, 1);
    assert.equal(list.data.devices[0].pushHost, "other.example.com");
    assert.equal(list.data.devices[0].name, "Phone");

    assert.equal((await call("DELETE", `/mobile/devices/${deviceId}`, "adm")).status, 200);
    assert.equal((await call("POST", "/mobile/pair", claim.data.apiToken, { pushEndpoint: ENDPOINT })).status, 401);
    assert.deepEqual((await call("GET", "/mobile/devices", "adm")).data.devices, []);
    assert.equal((await call("DELETE", `/mobile/devices/${deviceId}`, "adm")).status, 404);
  });
}

test("the phone's connection type is stored with its address, and anything unusable counts as unknown", async () => {
  const env = createEnv();
  const call = clientFor(env);
  const topic = "https://ntfy.example.com/upAAAAAAAAAAAA";
  const { data: pairing } = await call("POST", "/mobile/pair", "adm", {});
  assert.equal("connectionType" in pairing, false);
  const shown = async () => (await call("GET", "/mobile/devices", "adm")).data.devices[0].connectionType;
  assert.equal(await shown(), null);
  const claim = await call("POST", "/mobile/pair", pairing.apiToken, { pushEndpoint: topic, connectionType: "mobile-e2ee" });
  assert.deepEqual(Object.keys(claim.data), ["deviceId", "status", "apiToken"]);
  assert.equal(await shown(), "mobile-e2ee");

  const update = async (body) => {
    assert.deepEqual(await call("POST", "/mobile/pair", claim.data.apiToken, body).then((res) => [res.status, res.data]), [200, { deviceId: pairing.deviceId, status: "claimed" }]);
    return shown();
  };
  assert.equal(await update({ pushEndpoint: ENDPOINT, connectionType: "unifiedpush" }), "unifiedpush");
  assert.equal(await update({ pushEndpoint: topic }), null);
  for (const connectionType of ["ntfy", "toString", "", null, 1, ["unifiedpush"], { type: "unifiedpush" }]) {
    assert.equal(await update({ pushEndpoint: topic, connectionType }), null, JSON.stringify(connectionType));
  }
  assert.equal(await update({ pushEndpoint: "https://push.example.com/a/b", connectionType: "mobile-e2ee" }), null);
  assert.equal(await update({ pushEndpoint: topic, connectionType: "mobile-e2ee" }), "mobile-e2ee");
});

test("a saved type that another server version left for an earlier address, or that is unusable, is not trusted", async () => {
  const env = createEnv();
  const call = clientFor(env);
  const { pairing, token } = await pairPhone(call);
  await call("POST", "/mobile/pair", token, { pushEndpoint: ENDPOINT, connectionType: "unifiedpush" });
  const key = `default:default:mobile-device:${pairing.deviceId}`;
  const record = await env.SETTINGS_STORE.getJson(key);
  await env.SETTINGS_STORE.putJson(key, { ...record, pushEndpoint: "https://ntfy.example.com/upAAAAAAAAAAAA" });
  assert.equal((await resolveMobilePushTarget(env, pairing.deviceId, "default")).connectionType, null);
  for (const [type, pushEndpoint] of [["webpush", ENDPOINT], ["toString", ENDPOINT], [undefined, ENDPOINT], ["mobile-e2ee", "https://push.example.com/a/b"]]) {
    await env.SETTINGS_STORE.putJson(key, { ...record, pushEndpoint, connection: { type, pushEndpoint } });
    assert.equal((await resolveMobilePushTarget(env, pairing.deviceId, "default")).connectionType, null, String(type));
  }
  await env.SETTINGS_STORE.putJson(key, { ...record, connection: "unifiedpush" });
  assert.equal((await resolveMobilePushTarget(env, pairing.deviceId, "default")).connectionType, null);
  const { connection: _connection, ...fromOlderServer } = record;
  await env.SETTINGS_STORE.putJson(key, fromOlderServer);
  assert.equal((await call("GET", "/mobile/devices", "adm")).data.devices[0].connectionType, null);
  assert.equal((await resolveMobilePushTarget(env, pairing.deviceId, "default")).pushEndpoint, ENDPOINT);
});

test("expired pairings are rejected, hidden, and cleaned up later without touching claimed phones", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-15T12:00:00Z") });
  const env = createEnv();
  const call = clientFor(env);
  const claimed = await pairPhone(call);
  const { data } = await call("POST", "/mobile/pair", "adm", {});
  t.mock.timers.tick(PAIRING_TTL_MS);
  assert.equal((await call("POST", "/mobile/pair", data.apiToken, { pushEndpoint: ENDPOINT })).status, 401);
  assert.equal((await call("GET", "/mobile/devices", "adm")).data.devices.length, 1);

  t.mock.timers.tick(2 * 60 * 60 * 1000);
  await call("POST", "/mobile/pair", "adm", {});
  assert.equal(await env.SETTINGS_STORE.getJson(`default:default:mobile-device:${data.deviceId}`), null);
  assert.equal(await env.SETTINGS_STORE.getJson(`default:default:secret:mobile-device:${data.deviceId}:e2ee-key`), null);
  assert.ok(await resolveMobilePushTarget(env, claimed.pairing.deviceId, "default"));
});

test("simultaneous claims in one process let exactly one phone in", async () => {
  const call = clientFor(createEnv());
  const { data } = await call("POST", "/mobile/pair", "adm", {});
  const claims = await Promise.all([1, 2, 3].map(() => call("POST", "/mobile/pair", data.apiToken, { pushEndpoint: ENDPOINT })));
  assert.deepEqual(claims.map((c) => c.status).sort(), [200, 401, 401]);
});

test("a phone token only works on pairing, whether admin tokens are pinned or stored", async () => {
  const stored = createMemoryStore({ ADMIN_TOKEN: "adm", INGEST_TOKEN: "ing" });
  for (const env of [createEnv(), createEnv({ ADMIN_TOKEN: undefined, INGEST_TOKEN: undefined, SETTINGS_STORE: stored })]) {
    const call = clientFor(env);
    const { data: pending } = await call("POST", "/mobile/pair", "adm", {});
    const { claim, token } = await pairPhone(call);
    assert.equal(claim.status, 200);
    for (const candidate of [pending.apiToken, token]) {
      for (const [method, path] of [
        ["GET", "/settings"], ["POST", "/settings"], ["GET", "/settings/export"], ["POST", "/settings/rotate-token"], ["POST", "/test/notify"],
        ["POST", "/test/ai"], ["POST", "/inbound/email"], ["POST", "/inbound/message"], ["GET", "/sources"], ["POST", "/sources/connect"],
        ["POST", "/sources/cron"], ["GET", "/system/update/status"], ["POST", "/system/update/apply"], ["POST", "/system/update/cron"],
        ["GET", "/mobile/devices"], ["DELETE", "/mobile/devices/dev_00000000000000000000000000000000"]
      ]) {
        const res = await call(method, path, candidate, method === "GET" ? undefined : {});
        assert.equal(res.status, 401, `${method} ${path}`);
      }
    }
    assert.equal((await call("POST", "/mobile/pair", token, { pushEndpoint: ENDPOINT })).status, 200);
  }
});

test("a phone token never reaches AUTH_PROVIDER, and tenants cannot see or remove each other's phones", async () => {
  const seen = [];
  const verify = async (request) => {
    const user = (request.headers.get("Authorization") || "").slice(7);
    seen.push(user);
    return { authenticated: true, tenant: { orgId: user, userId: "u" }, roles: ["org_admin"] };
  };
  const env = createEnv({ AUTH_PROVIDER: createRbacAuthProvider({ verify }) });
  const call = clientFor(env);
  const { pairing, token } = await pairPhone(call, "org-a");
  assert.equal((await call("GET", "/settings", token)).status, 401);
  assert.ok(!seen.includes(token) && !seen.includes(pairing.apiToken));

  const other = await call("POST", "/mobile/pair", "org-b", {});
  assert.deepEqual((await call("GET", "/mobile/devices", "org-b")).data.devices.map((d) => d.deviceId), [other.data.deviceId]);
  assert.equal((await call("DELETE", `/mobile/devices/${pairing.deviceId}`, "org-b")).status, 404);
  await call("POST", "/mobile/pair", other.data.apiToken, { pushEndpoint: ENDPOINT, deviceId: pairing.deviceId, tenant: "org-a" });
  const orgA = (await call("GET", "/mobile/devices", "org-a")).data.devices;
  assert.deepEqual(orgA.map((d) => [d.deviceId, d.status]), [[pairing.deviceId, "claimed"]]);
  assert.equal(await resolveMobilePushTarget(env, pairing.deviceId, { orgId: "org-b", userId: "u" }), null);
});

test("with AUTH_PROVIDER only an org_admin can pair or remove a phone, and a member can still list them", async () => {
  const verify = async (request) => {
    const role = (request.headers.get("Authorization") || "").slice(7);
    return { authenticated: Boolean(role), tenant: { orgId: "org-a", userId: "u" }, roles: [role] };
  };
  const call = clientFor(createEnv({ AUTH_PROVIDER: createRbacAuthProvider({ verify }) }));
  for (const role of ["member", "viewer"]) {
    assert.equal((await call("POST", "/mobile/pair", role, {})).status, 403);
  }
  const { pairing, token } = await pairPhone(call, "org_admin");
  assert.deepEqual(await call("POST", "/mobile/pair", token, { pushEndpoint: `${ENDPOINT}-new` }).then((res) => [res.status, res.data.status]), [200, "claimed"]);

  for (const role of ["member", "viewer"]) {
    assert.equal((await call("DELETE", `/mobile/devices/${pairing.deviceId}`, role)).status, 403);
  }
  assert.equal((await call("DELETE", `/mobile/devices/${pairing.deviceId}`, token)).status, 401);
  assert.equal((await call("GET", "/mobile/devices", "viewer")).status, 403);
  const listed = await call("GET", "/mobile/devices", "member");
  assert.deepEqual(listed.data.devices.map((d) => [d.deviceId, d.status]), [[pairing.deviceId, "claimed"]]);
  assert.equal(listed.data.canManage, false);
  assert.equal((await call("GET", "/mobile/devices", "org_admin")).data.canManage, true);
  for (const secret of [token, pairing.apiToken, pairing.e2eeKey, ENDPOINT]) assert.ok(!listed.text.includes(secret));

  assert.equal((await call("DELETE", `/mobile/devices/${pairing.deviceId}`, "org_admin")).status, 200);
  assert.deepEqual((await call("GET", "/mobile/devices", "member")).data.devices, []);
});

test("removing a phone stops its token, endpoint, and key from resolving", async () => {
  const env = createEnv();
  const call = clientFor(env);
  const { pairing } = await pairPhone(call);
  assert.deepEqual(await resolveMobilePushTarget(env, pairing.deviceId, "default"), {
    deviceId: pairing.deviceId, pushEndpoint: ENDPOINT, connectionType: null, e2eeKey: pairing.e2eeKey
  });
  await call("DELETE", `/mobile/devices/${pairing.deviceId}`, "adm");
  assert.equal(await resolveMobilePushTarget(env, pairing.deviceId, "default"), null);
  assert.equal(await env.SETTINGS_STORE.getJson(`default:default:secret:mobile-device:${pairing.deviceId}:e2ee-key`), null);
});

for (const failingKey of ["mobile-token:", ":secret:mobile-device:", ":mobile-device:dev_"]) {
  test(`a removal that fails on ${failingKey} still revokes the phone, and repeating it leaves nothing behind`, async () => {
    const store = createMemoryStore();
    const env = createEnv({ SETTINGS_STORE: store });
    const call = clientFor(env);
    const keys = new Set();
    const realPut = store.putJson;
    store.putJson = async (key, value, options) => { keys.add(key); return realPut(key, value, options); };
    const { pairing, token } = await pairPhone(call);
    const realDelete = store.delete;
    store.delete = async (key) => {
      if (key.includes(failingKey)) throw new Error("synthetic outage");
      return realDelete(key);
    };
    assert.equal((await call("DELETE", `/mobile/devices/${pairing.deviceId}`, "adm")).status, 500);
    assert.equal((await call("POST", "/mobile/pair", token, { pushEndpoint: ENDPOINT })).status, 401);
    assert.equal(await resolveMobilePushTarget(env, pairing.deviceId, "default"), null);
    assert.deepEqual((await call("GET", "/mobile/devices", "adm")).data.devices, []);
    store.delete = realDelete;
    assert.equal((await call("DELETE", `/mobile/devices/${pairing.deviceId}`, "adm")).status, 200);
    const left = [];
    for (const key of keys) if (/mobile/.test(key) && await store.getJson(key)) left.push([key, await store.getJson(key)]);
    assert.deepEqual(left, [["default:default:mobile-devices", []]]);
  });
}

test("empty or non-text pairing addresses are rejected instead of ignored", async () => {
  const call = clientFor(createEnv());
  for (const value of ["", null, false, 0]) {
    assert.equal((await call("POST", "/mobile/pair", "adm", { serverUrl: value })).status, 400);
    assert.equal((await call("POST", "/mobile/pair", "adm", { pushEndpointHint: value })).status, 400);
  }
});

test("a claim that fails to save leaves the pairing claimable", async () => {
  const store = createMemoryStore();
  const call = clientFor(createEnv({ SETTINGS_STORE: store }));
  const { data } = await call("POST", "/mobile/pair", "adm", {});
  const realPut = store.putJson;
  const tokenKeys = [];
  store.putJson = async (key, value) => {
    if (key.startsWith("mobile-token:")) tokenKeys.push(key);
    if (key.includes("mobile-device:") && value.status === "claimed") throw new Error("synthetic outage");
    return realPut(key, value);
  };
  assert.equal((await call("POST", "/mobile/pair", data.apiToken, { pushEndpoint: ENDPOINT })).status, 500);
  assert.equal(tokenKeys.length, 1);
  assert.equal(await store.getJson(tokenKeys[0]), null);
  store.putJson = realPut;
  assert.equal((await call("POST", "/mobile/pair", data.apiToken, { pushEndpoint: ENDPOINT })).status, 200);
});

test("tokens and keys stay out of device lists, settings, exports, and readable storage", async () => {
  const snapshot = [];
  const store = createMemoryStore();
  const realPut = store.putJson;
  store.putJson = async (key, value, options) => { snapshot.push(JSON.stringify([key, value])); return realPut(key, value, options); };
  const call = clientFor(createEnv({ SETTINGS_STORE: store }));
  const { pairing, token } = await pairPhone(call);
  const outputs = [...snapshot];
  for (const path of ["/mobile/devices", "/settings", "/settings/export"]) outputs.push((await call("GET", path, "adm")).text);
  for (const secret of [pairing.apiToken, token, pairing.e2eeKey]) {
    assert.ok(outputs.every((output) => !output.includes(secret)));
  }
});

test("pairing fails closed without a vault and rejects unsafe URLs, bodies, and cross-origin cookies", async () => {
  const noVault = await clientFor(createEnv({ SECRET_VAULT_KEY: "" }))("POST", "/mobile/pair", "adm", {});
  assert.equal(noVault.status, 503);
  assert.equal(noVault.data.code, "vault_required");

  const call = clientFor(createEnv());
  for (const serverUrl of ["http://mail.example.com", "https://user:pw@mail.example.com", "https://mail.example.com/path", "nope", 5]) {
    assert.equal((await call("POST", "/mobile/pair", "adm", { serverUrl })).status, 400, String(serverUrl));
  }
  const { data } = await call("POST", "/mobile/pair", "adm", {});
  for (const pushEndpoint of [undefined, "http://push.example.com/a", "https://u:p@push.example.com/a", `https://push.example.com/${"a".repeat(1000)}`, {}]) {
    assert.equal((await call("POST", "/mobile/pair", data.apiToken, { pushEndpoint })).status, 400, String(pushEndpoint));
  }
  assert.equal((await call("POST", "/mobile/pair", "adm", "[1]")).status, 400);
  assert.equal((await call("POST", "/mobile/pair", "adm", "{")).status, 400);
  assert.equal((await call("POST", "/mobile/pair", "adm", { name: "x".repeat(20000) })).status, 413);
  assert.equal((await call("GET", "/mobile/pair", "adm")).status, 405);
  assert.equal((await call("POST", "/mobile/pair", "wrong", {})).status, 401);

  const cookie = { Cookie: "et_admin_token=adm" };
  assert.equal((await call("POST", "/mobile/pair", "", {}, { ...cookie, Origin: "https://evil.example.com" })).status, 403);
  assert.equal((await call("POST", "/mobile/pair", "", {}, { ...cookie, Origin: ORIGIN })).status, 201);
});

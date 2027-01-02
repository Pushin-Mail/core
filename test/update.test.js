import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import { getCurrentBuildInfo, matchesCommitSha } from "../src/core/build-info.js";
import { resolveTrustedPublicKeys, resolveUpdateRepo } from "../src/core/update-keys.js";
import {
  MAX_BUNDLE_BYTES,
  buildReleaseAssetUrl,
  fetchAndVerifyArtifact,
  readResponseBytesWithLimit,
  sha256Hex,
  signManifestWithPrivateKey,
  verifyManifestSignature
} from "../src/core/update-verify.js";
import {
  clearUpdateCredentials,
  getMaskedCredentialSummary,
  getStoredUpdateCredentials,
  getUpdateConfig,
  resolveEffectiveCredentials,
  saveUpdateConfig,
  saveUpdateCredentials
} from "../src/core/update-store.js";
import {
  createCloudflareUpdateAdapter,
  createDenoDeployUpdateAdapter,
  createVercelUpdateAdapter,
  createWebhookUpdateAdapter,
  resolveUpdateAdapter
} from "../src/core/update-adapters.js";
import {
  applyUpdate,
  checkForUpdates,
  rollbackUpdate,
  runScheduledUpdateCheck,
  updateAutoUpdateConfig
} from "../src/core/update-manager.js";
import { PROVISION_RETRY_MS, REQUIRED_WORKER_CRONS, UPDATE_PROVISION_KEY, provisionWorkerCrons } from "../src/core/update-provision.js";
import worker from "../src/worker.js";
import { createNodeUpdateAdapter } from "../src/runtimes/node-updater.js";
import { createMemoryStore } from "../src/core/store.js";
import { createEncryptedSecretVault, sanitizeSettingsForExport } from "../src/core/secret-vault.js";
import { createRbacAuthProvider } from "../src/core/auth-provider.js";
import { handleRequest } from "../src/app.js";
import { settingsUpdateScript } from "../src/ui/updateScript.js";
import { settingsClientScript } from "../src/ui/clientScript.js";
import { createSettingsFormState } from "../src/core/settings-form-state.js";
import { generateUpdateKeypair } from "../scripts/update-keygen.js";
import { buildReleaseArtifacts } from "../scripts/build-release.js";

const realFetch = globalThis.fetch;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function makeSignedManifest(keypair, options = {}) {
  const workerText = options.workerText || "export default { fetch() { return new Response('ok'); } };";
  const nodeText = options.nodeText || "export async function handleRequest() { return new Response('v2'); }";
  const denoText = options.denoText || "export default { fetch() { return new Response('deno'); } };";
  const workerBytes = new TextEncoder().encode(workerText);
  const nodeBytes = new TextEncoder().encode(nodeText);
  const denoBytes = new TextEncoder().encode(denoText);
  const commitSha = options.commitSha || SHA_B;
  const unsigned = {
    schemaVersion: 1,
    repo: options.repo || "Pushin-Mail/core",
    releaseTag: options.releaseTag || "latest",
    version: options.version || "1.0.0",
    commitSha,
    shortSha: commitSha.slice(0, 7),
    commitMessage: options.commitMessage || "Add feature",
    builtAt: options.builtAt || "2026-12-29T00:00:00.000Z",
    keyId: options.keyId || keypair.keyId,
    artifacts: {
      worker: { file: "worker.mjs", sha256: await sha256Hex(workerBytes), size: workerBytes.byteLength },
      node: { file: "node-server.mjs", sha256: await sha256Hex(nodeBytes), size: nodeBytes.byteLength },
      deno: { file: "deno-bundle.mjs", sha256: await sha256Hex(denoBytes), size: denoBytes.byteLength }
    }
  };
  const signature = await signManifestWithPrivateKey(unsigned, keypair.privateKey);
  return {
    manifest: { ...unsigned, signature },
    bundles: { worker: workerBytes, node: nodeBytes, deno: denoBytes }
  };
}

test("getCurrentBuildInfo resolves env SHA or untracked source deploy", () => {
  const untracked = getCurrentBuildInfo({});
  assert.equal(untracked.tracked, false);
  assert.equal(untracked.label, "Untracked (source deploy)");

  const fromEnv = getCurrentBuildInfo({ VERCEL_GIT_COMMIT_SHA: SHA_A });
  assert.equal(fromEnv.tracked, true);
  assert.equal(fromEnv.commitSha, SHA_A);
  assert.equal(fromEnv.shortSha, "aaaaaaa");
  assert.equal(fromEnv.source, "env");
  assert.equal(matchesCommitSha("abcdef1", "abcdef1234567890abcdef1234567890abcdef12"), true);
  assert.equal(matchesCommitSha("abcdef2", "abcdef1234567890abcdef1234567890abcdef12"), false);
});

test("mandatory Ed25519 manifest verification fails closed and supports key rotation", async () => {
  const k1 = await generateUpdateKeypair({ keyId: "main-202601" });
  const k2 = await generateUpdateKeypair({ keyId: "main-202602" });
  const { manifest, bundles } = await makeSignedManifest(k1);

  const emptyTrust = await verifyManifestSignature(manifest, { expectedRepo: "Pushin-Mail/core", trustedKeys: {} });
  assert.equal(emptyTrust.valid, false);
  assert.match(emptyTrust.error, /No trusted Ed25519 public key/);

  const unsigned = { ...manifest };
  delete unsigned.signature;
  const unsignedRes = await verifyManifestSignature(unsigned, {
    expectedRepo: "Pushin-Mail/core",
    trustedKeys: { [k1.keyId]: k1.publicKey }
  });
  assert.equal(unsignedRes.valid, false);
  assert.match(unsignedRes.error, /unsigned/i);

  const wrongRepo = await verifyManifestSignature(manifest, {
    expectedRepo: "Attacker/fork",
    trustedKeys: { [k1.keyId]: k1.publicKey }
  });
  assert.equal(wrongRepo.valid, false);
  assert.match(wrongRepo.error, /repository/i);

  const tampered = { ...manifest, commitMessage: "Tampered" };
  const tamperedRes = await verifyManifestSignature(tampered, {
    expectedRepo: "Pushin-Mail/core",
    trustedKeys: { [k1.keyId]: k1.publicKey }
  });
  assert.equal(tamperedRes.valid, false);

  const rotatedKeys = resolveTrustedPublicKeys({
    UPDATE_PUBLIC_KEYS: JSON.stringify({ [k1.keyId]: k1.publicKey, [k2.keyId]: k2.publicKey })
  });
  const ok1 = await verifyManifestSignature(manifest, { expectedRepo: "Pushin-Mail/core", trustedKeys: rotatedKeys });
  assert.equal(ok1.valid, true);

  const signed2 = await makeSignedManifest(k2, { commitSha: SHA_C });
  const ok2 = await verifyManifestSignature(signed2.manifest, { expectedRepo: "Pushin-Mail/core", trustedKeys: rotatedKeys });
  assert.equal(ok2.valid, true);

  const wrongKeyId = await verifyManifestSignature(signed2.manifest, {
    expectedRepo: "Pushin-Mail/core",
    trustedKeys: { [k1.keyId]: k1.publicKey }
  });
  assert.equal(wrongKeyId.valid, false);

  assert.throws(() => resolveUpdateRepo({ UPDATE_REPO: "https://evil.example/repo" }), /Invalid UPDATE_REPO/);
  assert.throws(() => resolveUpdateRepo({ UPDATE_REPO: "../evil" }), /Invalid UPDATE_REPO/);
  assert.throws(() => resolveUpdateRepo({ UPDATE_REPO: "owner/.." }), /Invalid UPDATE_REPO/);
  assert.throws(() => buildReleaseAssetUrl("Pushin-Mail/core", "..", "worker.mjs"), /Invalid release tag/);
  assert.throws(() => buildReleaseAssetUrl("Pushin-Mail/core", ".", "worker.mjs"), /Invalid release tag/);

  const streamRes = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(40));
      controller.enqueue(new Uint8Array(40));
      controller.close();
    }
  }), { status: 200 });
  await assert.rejects(() => readResponseBytesWithLimit(streamRes, 50, "test.bin"), /exceeds maximum allowed size/);

  const badArtifact = await fetchAndVerifyArtifact(
    manifest,
    "worker",
    {
      repo: "Pushin-Mail/core",
      fetchFn: async () => new Response(bundles.worker, { status: 200 })
    }
  );
  assert.equal(badArtifact.size, bundles.worker.byteLength);

  await assert.rejects(
    () => fetchAndVerifyArtifact(manifest, "worker", {
      repo: "Pushin-Mail/core",
      fetchFn: async () => new Response(new Uint8Array(bundles.worker.byteLength), { status: 200 })
    }),
    /checksum mismatch/
  );

  const hugeManifest = {
    ...manifest,
    artifacts: { ...manifest.artifacts, worker: { file: "worker.mjs", sha256: "0".repeat(64), size: MAX_BUNDLE_BYTES + 1 } }
  };
  const hugeRes = await verifyManifestSignature(hugeManifest, {
    expectedRepo: "Pushin-Mail/core",
    trustedKeys: { [k1.keyId]: k1.publicKey }
  });
  assert.equal(hugeRes.valid, false);
});

test("updater credentials honor env > ephemeral > stored, encrypt with SecretVault, and stay hidden from exports", async () => {
  const store = createMemoryStore();
  const vault = createEncryptedSecretVault(store, { masterKey: "test-master-key" });
  const env = {
    SETTINGS_STORE: store,
    SECRET_VAULT: vault,
    CLOUDFLARE_ACCOUNT_ID: "env-account-id-1234",
    VERCEL_DEPLOY_HOOK_URL: ""
  };

  await saveUpdateCredentials(env, {
    cloudflareAccountId: "stored-account",
    cloudflareWorkerName: "my-worker",
    cloudflareApiToken: "stored-cf-token",
    vercelDeployHookUrl: "https://api.vercel.com/v1/integrations/deploy/prj_x/secret-hook",
    updateWebhookUrl: "https://hooks.example.com/deploy?key=supersecret"
  });

  const rawLegacy = await store.getJson("system:update:credentials");
  assert.equal(rawLegacy, null);
  const stored = await getStoredUpdateCredentials(env);
  assert.equal(stored.cloudflareApiToken, "stored-cf-token");

  const effective = resolveEffectiveCredentials(env, stored, {
    cloudflareAccountId: "ephemeral-acc",
    cloudflareApiToken: "ephemeral-token"
  });
  assert.equal(effective.cloudflareAccountId, "env-account-id-1234");
  assert.equal(effective.cloudflareApiToken, "ephemeral-token");
  assert.equal(effective.cloudflareWorkerName, "my-worker");

  const masked = getMaskedCredentialSummary(env, stored);
  assert.equal(masked.vaultEncrypted, true);
  assert.equal(masked.fields.cloudflareApiToken.configured, true);
  assert.equal("value" in masked.fields.cloudflareApiToken, false);
  assert.equal(masked.fields.vercelDeployHookUrl.configured, true);
  assert.equal("value" in masked.fields.vercelDeployHookUrl, false);
  assert.equal(masked.fields.updateWebhookUrl.value, "https://hooks.example.com/…");
  assert.equal(masked.fields.updateWebhookUrl.previewOnly, true);
  assert.ok(!JSON.stringify(masked).includes("supersecret"));
  assert.ok(!JSON.stringify(masked).includes("stored-cf-token"));

  const sanitized = sanitizeSettingsForExport({
    sensitivity: "balanced",
    updateCredentials: { cloudflareApiToken: "leak" },
    cloudflareApiToken: "leak",
    vercelDeployHookUrl: "leak",
    updateWebhookUrl: "https://hooks.example.com/deploy?key=leak"
  });
  assert.deepEqual(sanitized, { sensitivity: "balanced" });

  await clearUpdateCredentials(env);
  assert.deepEqual(await getStoredUpdateCredentials(env), {});
});

test("/system/update/* enforces org_admin auth, CSRF, CRON_SECRET, and ephemeral credentials", async () => {
  const k1 = await generateUpdateKeypair({ keyId: "main-202601" });
  const { manifest, bundles } = await makeSignedManifest(k1);
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.endsWith("/manifest.json")) return new Response(JSON.stringify(manifest), { status: 200 });
    if (s.endsWith("/worker.mjs")) return new Response(bundles.worker, { status: 200 });
    if (s.includes("/workers/scripts/test-worker/settings")) {
      return new Response(JSON.stringify({ success: true, result: { compatibility_date: "2026-10-16", bindings: [] } }), { status: 200 });
    }
    if (s.includes("/workers/scripts/test-worker")) {
      return new Response(JSON.stringify({ success: true, result: { id: "dep-1" } }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${s}`);
  };

  const store = createMemoryStore();
  const rbacEnv = {
    SETTINGS_STORE: store,
    UPDATE_RUNTIME: "cloudflare",
    UPDATE_PUBLIC_KEYS: JSON.stringify({ [k1.keyId]: k1.publicKey }),
    AUTH_PROVIDER: createRbacAuthProvider({
      verify: async (req) => {
        const auth = req.headers.get("Authorization") || "";
        if (auth === "Bearer adm") return { authenticated: true, tenant: { orgId: "o1", userId: "u1" }, principal: { id: "u1", roles: ["org_admin"] } };
        if (auth === "Bearer mem") return { authenticated: true, tenant: { orgId: "o1", userId: "u2" }, principal: { id: "u2", roles: ["member"] } };
        return { authenticated: false };
      }
    })
  };

  assert.equal((await handleRequest(new Request("https://ex.com/system/update/status"), rbacEnv)).status, 401);
  assert.equal((await handleRequest(new Request("https://ex.com/system/update/status", { headers: { Authorization: "Bearer mem" } }), rbacEnv)).status, 403);
  const statusRes = await handleRequest(new Request("https://ex.com/system/update/status", { headers: { Authorization: "Bearer adm" } }), rbacEnv);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.headers.get("Cache-Control"), "no-store");
  assert.equal((await statusRes.json()).updateAvailable, true);

  const capEnv = {
    SETTINGS_STORE: store,
    ADMIN_TOKEN: "secret-adm",
    CRON_SECRET: "secret-cron",
    UPDATE_RUNTIME: "cloudflare",
    UPDATE_PUBLIC_KEYS: JSON.stringify({ [k1.keyId]: k1.publicKey })
  };
  const csrfDenied = await handleRequest(new Request("https://ex.com/system/update/apply", {
    method: "POST",
    headers: { Cookie: "et_admin_token=secret-adm", Origin: "https://evil.example", "Content-Type": "application/json" },
    body: "{}"
  }), capEnv);
  assert.equal(csrfDenied.status, 403);

  const applyRes = await handleRequest(new Request("https://ex.com/system/update/apply", {
    method: "POST",
    headers: { "X-Admin-Token": "secret-adm", "Content-Type": "application/json" },
    body: JSON.stringify({
      credentials: {
        cloudflareApiToken: "once-token",
        cloudflareAccountId: "0123456789abcdef0123456789abcdef",
        cloudflareWorkerName: "test-worker"
      }
    })
  }), capEnv);
  assert.equal(applyRes.status, 200);
  assert.equal((await applyRes.json()).mode, "cloudflare-api");
  assert.deepEqual(await getStoredUpdateCredentials(capEnv), {});

  assert.equal((await handleRequest(new Request("https://ex.com/system/update/cron"), capEnv)).status, 401);
  const cronOk = await handleRequest(new Request("https://ex.com/system/update/cron", {
    headers: { Authorization: "Bearer secret-cron" }
  }), capEnv);
  assert.equal(cronOk.status, 200);
  assert.equal((await cronOk.json()).result.reason, "disabled");
});

test("Cloudflare, Vercel, Deno Deploy, and Webhook adapters call documented endpoints cleanly", async () => {
  const k1 = await generateUpdateKeypair({ keyId: "main-202601" });
  const { manifest, bundles } = await makeSignedManifest(k1);
  const cfCalls = [];
  const cfFetch = async (url, init) => {
    cfCalls.push({ url: String(url), method: init?.method || "GET", init });
    if (String(url).endsWith("/settings")) {
      return new Response(JSON.stringify({
        success: true,
        result: {
          compatibility_date: "2026-10-16",
          bindings: [{ name: "SETTINGS_KV", type: "kv_namespace" }, { name: "CUSTOM_R2", type: "r2_bucket" }]
        }
      }));
    }
    if (String(url).endsWith("/deployments") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify({
        success: true,
        result: {
          deployments: [
            { id: "d2", versions: [{ version_id: "v2", percentage: 100 }] },
            { id: "d1", versions: [{ version_id: "v1", percentage: 100 }] }
          ]
        }
      }));
    }
    if (String(url).endsWith("/schedules") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify({
        success: true,
        result: { schedules: [{ cron: "*/15 * * * *" }, { cron: "0 4 * * *" }] }
      }));
    }
    return new Response(JSON.stringify({ success: true, result: { id: "ok-1" } }));
  };

  const cf = createCloudflareUpdateAdapter();
  const cfCreds = {
    cloudflareApiToken: "cf-tok",
    cloudflareAccountId: "0123456789abcdef0123456789abcdef",
    cloudflareWorkerName: "mail-worker"
  };
  await cf.apply({
    manifest,
    artifact: { bytes: bundles.worker, text: "", sha256: manifest.artifacts.worker.sha256, size: bundles.worker.byteLength, file: "worker.mjs" },
    creds: cfCreds,
    fetchFn: cfFetch
  });
  const putCall = cfCalls.find((c) => c.method === "PUT");
  const metaJson = JSON.parse(await putCall.init.body.get("metadata").text());
  assert.ok(metaJson.keep_bindings.includes("kv_namespace"));
  assert.ok(metaJson.keep_bindings.includes("r2_bucket"));
  assert.ok(metaJson.keep_bindings.includes("secret_text"));
  assert.ok(metaJson.keep_bindings.includes("durable_object_namespace"));

  const rb = await cf.rollback({ creds: cfCreds, fetchFn: cfFetch });
  assert.equal(rb.versionId, "v1");

  const synced = await cf.syncSchedule({ enabled: true, cron: "0 */6 * * *", previousCron: "0 4 * * *", creds: cfCreds, fetchFn: cfFetch });
  assert.deepEqual(synced.schedules, [{ cron: "*/15 * * * *" }, { cron: "0 */6 * * *" }]);

  const vercelCalls = [];
  const vercel = createVercelUpdateAdapter();
  await vercel.apply({
    manifest,
    creds: { vercelDeployHookUrl: "https://api.vercel.com/v1/integrations/deploy/prj_1/hook" },
    repo: "Pushin-Mail/core",
    fetchFn: async (u, i) => { vercelCalls.push({ u, m: i.method }); return new Response(JSON.stringify({ job: { id: "j1" } })); }
  });
  assert.equal(vercelCalls[0].m, "POST");
  const vercelApiRes = await vercel.apply({
    manifest,
    creds: { vercelToken: "vtok", vercelProjectId: "prj_1", vercelTeamId: "team_1" },
    repo: "Pushin-Mail/core",
    fetchFn: async (u, i) => { vercelCalls.push({ u, m: i.method, body: JSON.parse(i.body) }); return new Response(JSON.stringify({ id: "dpl_1" })); }
  });
  assert.equal(vercelApiRes.mode, "vercel-api");
  assert.ok(vercelCalls[1].u.includes("teamId=team_1"));
  assert.equal(vercelCalls[1].body.gitSource.ref, manifest.commitSha);

  let denoBody = null;
  const deno = createDenoDeployUpdateAdapter();
  const denoRes = await deno.apply({
    manifest,
    artifact: { bytes: bundles.deno, text: "export default {};", sha256: manifest.artifacts.deno.sha256, size: 18, file: "deno-bundle.mjs" },
    creds: { denoDeployToken: "ddp_tok", denoDeployProjectId: "proj-1234" },
    fetchFn: async (_u, i) => { denoBody = JSON.parse(i.body); return new Response(JSON.stringify({ id: "dd-1" })); }
  });
  assert.equal(denoRes.mode, "deno-deploy-api");
  assert.equal(denoBody.entryPointUrl, "deno-bundle.mjs");

  let hookReq = null;
  const webhook = createWebhookUpdateAdapter();
  await webhook.apply({
    manifest,
    creds: { updateWebhookUrl: "https://hooks.example.com/deploy", updateWebhookSecret: "hmac-sec" },
    repo: "Pushin-Mail/core",
    fetchFn: async (_u, i) => { hookReq = i; return new Response("ok", { status: 200 }); }
  });
  const expectedSig = `sha256=${createHmac("sha256", "hmac-sec").update(hookReq.body).digest("hex")}`;
  assert.equal(hookReq.headers["X-Pushin-Signature"], expectedSig);

  await webhook.apply({
    manifest,
    creds: { updateWebhookUrl: "http://[::1]:8080/deploy" },
    repo: "Pushin-Mail/core",
    fetchFn: async () => new Response("ok", { status: 200 })
  });

  const nodeFallback = resolveUpdateAdapter({ UPDATE_RUNTIME: "node" }, {});
  assert.equal(nodeFallback.nativeAdapter.runtime, "node");
  assert.equal(nodeFallback.nativeAdapter.isConfigured({}), false);
  assert.equal(nodeFallback.adapterMode, "node");
});

test("Node update adapter hot-swaps, boots overlay, falls back on corruption, rolls back, prunes, and enforces memory guardrails", async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "pushin-updater-test-"));
  try {
    let flushes = 0;
    const restarts = [];
    let rssBytes = 64 * 1024 * 1024;
    const fallbackModule = { handleRequest: async () => new Response("builtin") };

    const updater = createNodeUpdateAdapter({
      env: { UPDATE_MAX_HOT_SWAPS: "2", UPDATE_MAX_MEMORY_MB: "128", UPDATE_KEEP_BUNDLES: "2", UPDATE_RESTART_MODE: "exit" },
      updateDir: tmpDir,
      fallbackModule,
      onBeforeSwap: async () => { flushes += 1; },
      onRequestRestart: async (info) => { restarts.push(info); },
      memoryUsageFn: () => ({ rss: rssBytes, heapUsed: 32 * 1024 * 1024 })
    });

    const mkArtifact = async (label, sha) => {
      const text = `export async function handleRequest() { return new Response(${JSON.stringify(label)}); }`;
      const bytes = new TextEncoder().encode(text);
      return { manifest: { commitSha: sha }, artifact: { bytes, text, sha256: await sha256Hex(bytes), size: bytes.byteLength, file: "node-server.mjs" } };
    };

    const a1 = await mkArtifact("v1", SHA_A);
    const r1 = await updater.adapter.apply(a1);
    assert.equal(r1.mode, "node-hotswap");
    assert.equal(flushes, 1);
    assert.equal(await (await updater.getActiveModule().handleRequest()).text(), "v1");

    const a2 = await mkArtifact("v2", SHA_B);
    const r2 = await updater.adapter.apply(a2);
    assert.equal(r2.mode, "node-hotswap");
    assert.equal(await (await updater.getActiveModule().handleRequest()).text(), "v2");

    const a3 = await mkArtifact("v3", SHA_C);
    const r3 = await updater.adapter.apply(a3);
    assert.equal(r3.mode, "node-restart");
    assert.equal(r3.restartRequired, true);
    assert.equal(r3.restartReason, "max_hot_swaps");
    assert.ok(!readdirSync(path.join(tmpDir, "bundles")).includes(`${SHA_A}.mjs`));
    assert.equal(await (await updater.getActiveModule().handleRequest()).text(), "v2");
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(restarts.length, 1);
    assert.equal(restarts[0].supervised, true);

    const booted = createNodeUpdateAdapter({
      env: { UPDATE_MAX_HOT_SWAPS: "5", UPDATE_MAX_MEMORY_MB: "256" },
      updateDir: tmpDir,
      fallbackModule
    });
    const bootRes = await booted.boot();
    assert.equal(bootRes.loaded, SHA_C);
    assert.equal(await (await booted.getActiveModule().handleRequest()).text(), "v3");

    const rb1 = await booted.adapter.rollback();
    assert.equal(rb1.targetSha, SHA_B);
    assert.equal(await (await booted.getActiveModule().handleRequest()).text(), "v2");

    rssBytes = 200 * 1024 * 1024;
    const memUpdater = createNodeUpdateAdapter({
      env: { UPDATE_MAX_HOT_SWAPS: "5", UPDATE_MAX_MEMORY_MB: "128", UPDATE_KEEP_BUNDLES: "2", UPDATE_RESTART_MODE: "block" },
      updateDir: tmpDir,
      fallbackModule,
      memoryUsageFn: () => ({ rss: rssBytes, heapUsed: 100 * 1024 * 1024 })
    });
    const a4 = await mkArtifact("v4", SHA_D);
    const r4 = await memUpdater.adapter.apply(a4);
    assert.equal(r4.mode, "node-staged");
    assert.equal(r4.restartRequired, true);
    assert.equal(r4.restartScheduled, false);
    assert.equal(r4.restartReason, "memory_limit");

    const bundleFiles = readdirSync(path.join(tmpDir, "bundles"));
    assert.ok(bundleFiles.length <= 2);

    const activePath = path.join(tmpDir, "bundles", `${SHA_D}.mjs`);
    writeFileSync(activePath, "corrupted!");
    const corruptBoot = createNodeUpdateAdapter({ env: {}, updateDir: tmpDir, fallbackModule });
    const corruptRes = await corruptBoot.boot();
    assert.equal(corruptRes.loaded, "builtin");
    assert.equal(await (await corruptBoot.getActiveModule().handleRequest()).text(), "builtin");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("auto-update scheduler enforces circuit breaker, alerts on failure/success, and allows manual retry", async () => {
  const k1 = await generateUpdateKeypair({ keyId: "main-202601" });
  const { manifest, bundles } = await makeSignedManifest(k1, { commitSha: SHA_B });
  const store = createMemoryStore();
  let failApply = true;
  const alerts = [];

  const env = {
    SETTINGS_STORE: store,
    UPDATE_PUBLIC_KEYS: JSON.stringify({ [k1.keyId]: k1.publicKey }),
    UPDATE_ADAPTER: {
      runtime: "cloudflare",
      artifactTarget: "worker",
      supportsRollback: true,
      supportsDynamicSchedule: false,
      isConfigured: () => true,
      apply: async () => {
        if (failApply) throw new Error("boom");
        return { applied: true, mode: "mock" };
      },
      rollback: async () => ({ rolledBack: true })
    }
  };
  await store.putJson("settings", {
    notifyOnError: true,
    notificationTargets: [{ id: "t1", type: "ntfy", topic: "upd-alerts" }]
  });
  await saveUpdateConfig(env, { autoUpdate: true, cadence: "daily", notifyOnSuccess: true });

  const fetchFn = async (url, init) => {
    const s = String(url);
    if (s.includes("ntfy.sh/upd-alerts")) {
      alerts.push(init?.body || "");
      return new Response("ok", { status: 200 });
    }
    if (s.endsWith("/manifest.json")) return new Response(JSON.stringify(manifest), { status: 200 });
    if (s.endsWith("/worker.mjs")) return new Response(bundles.worker, { status: 200 });
    throw new Error(`Unexpected fetch: ${s}`);
  };
  globalThis.fetch = fetchFn;

  await assert.rejects(() => runScheduledUpdateCheck(env, { fetchFn, now: 1000 }), /boom/);
  assert.equal(alerts.length, 1);

  const skipped = await runScheduledUpdateCheck(env, { fetchFn, now: 2000 });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, "circuit_breaker");

  failApply = false;
  const manual = await applyUpdate(env, { source: "manual", fetchFn, now: 3000 });
  assert.equal(manual.applied, true);

  const checked = await checkForUpdates(env, { force: true, fetchFn, now: 4000 });
  assert.equal(checked.state.lastFailedSha, null);

  await updateAutoUpdateConfig(env, { cadence: "6h" });
  const notDue = await runScheduledUpdateCheck(env, { fetchFn, now: 5000, respectCadence: true });
  assert.equal(notDue.reason, "not_due");

  const disabledRes = await runScheduledUpdateCheck({ ...env, DISABLE_UPDATE_CHECK: "true" }, { fetchFn, now: 6000 });
  assert.equal(disabledRes.reason, "disabled");
});

test("buildReleaseArtifacts signs and self-verifies manifest without importing devDependencies", async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "pushin-build-test-"));
  try {
    const kp = await generateUpdateKeypair({ keyId: "ci-202612" });
    const built = await buildReleaseArtifacts({
      outDir: tmpDir,
      repo: "Pushin-Mail/core",
      commitSha: SHA_B,
      commitMessage: "Release test",
      privateKeyRaw: kp.secretPayload,
      bundleFn: async ({ outDir }) => {
        const w = path.join(outDir, "worker.mjs");
        const n = path.join(outDir, "node-server.mjs");
        const d = path.join(outDir, "deno-bundle.mjs");
        writeFileSync(w, "export default {};");
        writeFileSync(n, "export async function handleRequest() {}");
        writeFileSync(d, "export default {};");
        return { worker: w, node: n, deno: d };
      }
    });
    const manifestDisk = JSON.parse(readFileSync(built.manifestPath, "utf8"));
    const verified = await verifyManifestSignature(manifestDisk, {
      expectedRepo: "Pushin-Mail/core",
      trustedKeys: { [kp.keyId]: kp.publicKey }
    });
    assert.equal(verified.valid, true);
    assert.equal(manifestDisk.commitSha, SHA_B);
    assert.ok(manifestDisk.artifacts.worker.size > 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("settingsUpdateScript prefills cloudflareWorkerName from a workers.dev hostname only when unset", () => {
  const runRender = (hostname, credFields) => {
    const nodes = new Map();
    const getNode = (id) => {
      if (!nodes.has(id)) {
        nodes.set(id, {
          id,
          value: "",
          type: id === "cfApiToken" ? "password" : "text",
          disabled: false,
          placeholder: "",
          textContent: "",
          href: "",
          checked: false,
          className: "",
          classList: {
            add() {},
            remove() {},
            toggle() {}
          }
        });
      }
      return nodes.get(id);
    };
    const render = new Function(
      "el",
      "window",
      `${settingsUpdateScript}\nreturn renderUpdateStatus;`
    )(getNode, { location: { hostname } });
    render({
      adapter: { runtime: "cloudflare" },
      credentials: { fields: credFields }
    });
    return getNode("cfWorkerName");
  };

  const inferred = runRender("pushin-mail-core-2.patricksim09-d27.workers.dev", {});
  assert.equal(inferred.value, "pushin-mail-core-2");

  const customDomain = runRender("mail.example.com", {});
  assert.equal(customDomain.value, "");

  const nestedSubdomain = runRender("a.b.c.workers.dev", {});
  assert.equal(nestedSubdomain.value, "");

  const saved = runRender("pushin-mail-core-2.patricksim09-d27.workers.dev", {
    cloudflareWorkerName: { configured: true, source: "store", value: "saved-worker" }
  });
  assert.equal(saved.value, "saved-worker");

  const pinned = runRender("pushin-mail-core-2.patricksim09-d27.workers.dev", {
    cloudflareWorkerName: { configured: true, source: "env", value: "env-worker" }
  });
  assert.equal(pinned.value, "env-worker");
  assert.equal(pinned.disabled, true);
});

test("saveAllSettings saves dirty update credentials and respects useOnce and failures", async () => {
  const createHarness = (apiImpl) => {
    const nodes = new Map();
    const calls = [];
    const makeNode = (id) => {
      const listeners = new Map();
      return {
        id,
        value: "",
        type: ["cfApiToken", "vercelDeployHookUrl", "vercelToken", "denoDeployToken", "updateWebhookSecret"].includes(id) ? "password" : "text",
        disabled: false,
        checked: false,
        placeholder: "",
        textContent: "",
        href: "",
        className: "",
        open: false,
        children: [],
        innerHTML: "",
        style: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        prepend() {},
        querySelectorAll() { return []; },
        querySelector() { return null; },
        addEventListener(type, fn) {
          const list = listeners.get(type) || [];
          list.push(fn);
          listeners.set(type, list);
        },
        emit(type) {
          for (const fn of listeners.get(type) || []) fn({ target: this });
        },
        closest() { return null; }
      };
    };
    const el = (id) => {
      if (!nodes.has(id)) nodes.set(id, makeNode(id));
      return nodes.get(id);
    };
    const fetchMock = async (urlStr, options = {}) => {
      const url = new URL(urlStr);
      const body = options.body ? JSON.parse(options.body) : undefined;
      calls.push({ method: options.method || "GET", pathname: url.pathname, body });
      const res = await apiImpl(url.pathname, options.method || "GET", body);
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        text: async () => JSON.stringify(res.data || {})
      };
    };
    const factory = new Function(
      "document",
      "window",
      "fetch",
      "URL",
      "URLSearchParams",
      "setTimeout",
      "withButtonLoading",
      "copyWithFeedback",
      "formatUtcOffset",
      "getBrowserTimezoneOffset",
      "bindPipelineTests",
      "readPromptProfile",
      "renderPromptProfile",
      "createTargetCard",
      "readTargetCard",
      "createCategoryRow",
      "defaultProfileCategories",
      "PUSHOVER_SOUNDS",
      "OPENAI_HOST_PRESETS",
      `${settingsUpdateScript}\n${settingsClientScript.split("const initialParams")[0]}\nreturn { el, saveAllSettings, bindUpdateControls, renderUpdateStatus, getIsDirty: () => isDirty };`
    );
    const doc = {
      getElementById: el,
      querySelectorAll: () => [],
      createElement: () => makeNode("dyn")
    };
    const win = {
      location: { origin: "https://pushin-mail-core.acct.workers.dev", hostname: "pushin-mail-core.acct.workers.dev", search: "", href: "https://pushin-mail-core.acct.workers.dev/settings" },
      history: { replaceState() {} },
      addEventListener() {},
      PushinSettingsFormState: createSettingsFormState()
    };
    const api = factory(
      doc,
      win,
      fetchMock,
      URL,
      URLSearchParams,
      setTimeout,
      async (_btn, _label, fn) => fn(),
      () => {},
      () => "UTC+00:00",
      () => 0,
      () => {},
      () => null,
      () => {},
      () => makeNode("card"),
      () => ({}),
      () => makeNode("cat"),
      [],
      [],
      []
    );
    return { ...api, calls, el };
  };

  const statusPayload = {
    adapter: { runtime: "cloudflare" },
    credentials: { fields: {} }
  };

  const untouched = createHarness(async (pathname) => {
    if (pathname === "/settings") return { status: 200, data: { success: true } };
    return { status: 200, data: statusPayload };
  });
  untouched.bindUpdateControls();
  untouched.renderUpdateStatus(statusPayload);
  assert.equal(untouched.el("cfWorkerName").value, "pushin-mail-core");
  const untouchedOk = await untouched.saveAllSettings(null);
  assert.equal(untouchedOk, true);
  assert.deepEqual(
    untouched.calls.map((c) => `${c.method} ${c.pathname}`),
    ["POST /settings"]
  );

  const edited = createHarness(async (pathname) => {
    if (pathname === "/settings") return { status: 200, data: { success: true } };
    if (pathname === "/system/update/credentials") return { status: 200, data: { success: true } };
    return { status: 200, data: statusPayload };
  });
  edited.bindUpdateControls();
  edited.renderUpdateStatus(statusPayload);
  edited.el("cfAccountId").value = "1234567890abcdef1234567890abcdef";
  edited.el("cfAccountId").emit("input");
  edited.el("cfApiToken").value = "cf-secret-token";
  edited.el("cfApiToken").emit("input");
  assert.equal(edited.getIsDirty(), true);
  const editedOk = await edited.saveAllSettings(null);
  assert.equal(editedOk, true);
  assert.equal(edited.getIsDirty(), false);
  assert.equal(edited.el("cfApiToken").value, "");
  assert.deepEqual(
    edited.calls.map((c) => `${c.method} ${c.pathname}`),
    ["POST /settings", "POST /system/update/credentials", "GET /system/update/status"]
  );
  assert.deepEqual(edited.calls[1].body, {
    cloudflareAccountId: "1234567890abcdef1234567890abcdef",
    cloudflareWorkerName: "pushin-mail-core",
    cloudflareApiToken: "cf-secret-token"
  });

  const useOnce = createHarness(async (pathname) => {
    if (pathname === "/settings") return { status: 200, data: { success: true } };
    return { status: 200, data: statusPayload };
  });
  useOnce.bindUpdateControls();
  useOnce.el("updateUseOnce").checked = true;
  useOnce.el("cfApiToken").value = "temp-token";
  useOnce.el("cfApiToken").emit("input");
  const useOnceOk = await useOnce.saveAllSettings(null);
  assert.equal(useOnceOk, true);
  assert.deepEqual(
    useOnce.calls.map((c) => `${c.method} ${c.pathname}`),
    ["POST /settings"]
  );
  assert.equal(useOnce.el("cfApiToken").value, "temp-token");

  const failing = createHarness(async (pathname) => {
    if (pathname === "/settings") return { status: 200, data: { success: true } };
    if (pathname === "/system/update/credentials") return { status: 403, data: { error: "Forbidden" } };
    return { status: 200, data: statusPayload };
  });
  failing.bindUpdateControls();
  failing.el("cfApiToken").value = "cf-secret-token";
  failing.el("cfApiToken").emit("input");
  const failingOk = await failing.saveAllSettings(null);
  assert.equal(failingOk, false);
  assert.equal(failing.getIsDirty(), true);
  assert.equal(failing.el("cfApiToken").value, "cf-secret-token");
  assert.equal(failing.el("dirtyBadge").textContent, "Error");
});

test("Cloudflare update adapter auto-provisions missing SECRET_VAULT_KEY safely without overwriting existing keys", async () => {
  const k1 = await generateUpdateKeypair({ keyId: "main-202601" });
  const { manifest, bundles } = await makeSignedManifest(k1);
  const cf = createCloudflareUpdateAdapter();
  const cfCreds = {
    cloudflareApiToken: "cf-tok",
    cloudflareAccountId: "0123456789abcdef0123456789abcdef",
    cloudflareWorkerName: "mail-worker"
  };
  const artifact = {
    bytes: bundles.worker,
    text: "",
    sha256: manifest.artifacts.worker.sha256,
    size: bundles.worker.byteLength,
    file: "worker.mjs"
  };

  let secretPutBody = null;
  const resProvisioned = await cf.apply({
    manifest,
    artifact,
    creds: cfCreds,
    env: {},
    fetchFn: async (url, init) => {
      const s = String(url);
      if (s.endsWith("/settings")) {
        return new Response(JSON.stringify({ success: true, result: { compatibility_date: "2026-10-16", bindings: [] } }));
      }
      if (s.endsWith("/secrets") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ success: true, result: [{ name: "ADMIN_TOKEN" }] }));
      }
      if (s.endsWith("/secrets") && init?.method === "PUT") {
        secretPutBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ success: true, result: { name: "SECRET_VAULT_KEY", type: "secret_text" } }));
      }
      return new Response(JSON.stringify({ success: true, result: { id: "dep-new" } }));
    }
  });
  assert.equal(resProvisioned.applied, true);
  assert.equal(resProvisioned.vaultKeyProvisioned, true);
  assert.equal(secretPutBody.name, "SECRET_VAULT_KEY");
  assert.equal(secretPutBody.type, "secret_text");
  assert.match(secretPutBody.text, /^[0-9a-f]{64}$/);

  let secretCalls = 0;
  const resEnvPresent = await cf.apply({
    manifest,
    artifact,
    creds: cfCreds,
    env: { SECRET_VAULT_KEY: "existing-env-key" },
    fetchFn: async (url) => {
      const s = String(url);
      if (s.endsWith("/secrets")) secretCalls++;
      if (s.endsWith("/settings")) return new Response(JSON.stringify({ success: true, result: { bindings: [] } }));
      return new Response(JSON.stringify({ success: true, result: { id: "dep-env" } }));
    }
  });
  assert.equal(resEnvPresent.vaultKeyProvisioned, false);
  assert.equal(secretCalls, 0);

  let bindingSecretCalls = 0;
  const resBindingPresent = await cf.apply({
    manifest,
    artifact,
    creds: cfCreds,
    env: {},
    fetchFn: async (url) => {
      const s = String(url);
      if (s.endsWith("/secrets")) bindingSecretCalls++;
      if (s.endsWith("/settings")) {
        return new Response(JSON.stringify({ success: true, result: { bindings: [{ name: "SECRET_VAULT_KEY", type: "secret_text" }] } }));
      }
      return new Response(JSON.stringify({ success: true, result: { id: "dep-bind" } }));
    }
  });
  assert.equal(resBindingPresent.vaultKeyProvisioned, false);
  assert.equal(bindingSecretCalls, 0);

  let remotePutAttempted = false;
  const resRemotePresent = await cf.apply({
    manifest,
    artifact,
    creds: cfCreds,
    env: {},
    fetchFn: async (url, init) => {
      const s = String(url);
      if (s.endsWith("/settings")) return new Response(JSON.stringify({ success: true, result: { bindings: [] } }));
      if (s.endsWith("/secrets") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ success: true, result: [{ name: "SECRET_VAULT_KEY" }] }));
      }
      if (s.endsWith("/secrets") && init?.method === "PUT") {
        remotePutAttempted = true;
        return new Response(JSON.stringify({ success: true }));
      }
      return new Response(JSON.stringify({ success: true, result: { id: "dep-rem" } }));
    }
  });
  assert.equal(resRemotePresent.vaultKeyProvisioned, false);
  assert.equal(remotePutAttempted, false);

  const resPutError = await cf.apply({
    manifest,
    artifact,
    creds: cfCreds,
    env: {},
    fetchFn: async (url, init) => {
      const s = String(url);
      if (s.endsWith("/settings")) return new Response(JSON.stringify({ success: true, result: { bindings: [] } }));
      if (s.endsWith("/secrets") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ success: true, result: [] }));
      }
      if (s.endsWith("/secrets") && init?.method === "PUT") {
        return new Response(JSON.stringify({ success: false, errors: [{ message: "Forbidden" }] }), { status: 403 });
      }
      return new Response(JSON.stringify({ success: true, result: { id: "dep-err" } }));
    }
  });
  assert.equal(resPutError.applied, true);
  assert.equal(resPutError.vaultKeyProvisioned, false);
});

const PROVISION_CREDS = {
  cloudflareApiToken: "cf-tok",
  cloudflareAccountId: "0123456789abcdef0123456789abcdef",
  cloudflareWorkerName: "mail-worker"
};

function createScheduleApi(initialCrons, options = {}) {
  const api = { crons: [...initialCrons], reads: 0, writes: 0, failWith: options.failWith || "" };
  api.fetchFn = async (url, init) => {
    if (!String(url).endsWith("/schedules")) return new Response("{}", { status: 404 });
    if (api.failWith) {
      api.reads++;
      return new Response(JSON.stringify({ success: false, errors: [{ message: api.failWith }] }), { status: 403 });
    }
    if (init?.method === "PUT") {
      api.writes++;
      api.crons = JSON.parse(init.body).map((item) => item.cron);
    } else {
      api.reads++;
    }
    return new Response(JSON.stringify({ success: true, result: { schedules: api.crons.map((cron) => ({ cron })) } }));
  };
  return api;
}

function provisionEnv(extra = {}) {
  return {
    SETTINGS_STORE: createMemoryStore(),
    ADMIN_TOKEN: "secret-adm",
    UPDATE_RUNTIME: "cloudflare",
    BUILD_COMMIT_SHA: SHA_B,
    ...extra
  };
}

const getStatus = async (env) => {
  const res = await handleRequest(new Request("https://ex.com/system/update/status", { headers: { "X-Admin-Token": "secret-adm" } }), env);
  assert.equal(res.status, 200);
  return res.json();
};

test("REQUIRED_WORKER_CRONS matches every wrangler config so in-app updates and wrangler deploys schedule the same work", () => {
  for (const file of ["wrangler.jsonc", "wrangler.do.jsonc"]) {
    const config = JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
    assert.deepEqual([...REQUIRED_WORKER_CRONS], config.triggers.crons, file);
  }
});

test("a version installed by an older updater adds its missing cron on first status load and keeps existing ones", async () => {
  const env = provisionEnv();
  await saveUpdateCredentials(env, PROVISION_CREDS);
  const api = createScheduleApi(["0 4 * * *"]);
  globalThis.fetch = api.fetchFn;

  assert.equal((await getStatus(env)).provisioning.status, "ready");
  assert.deepEqual(api.crons, ["0 4 * * *", "*/2 * * * *"]);
  assert.equal(api.writes, 1);

  const { reads } = api;
  assert.equal((await getStatus(env)).provisioning.status, "ready");
  assert.equal(api.reads, reads);
});

test("worker.scheduled provisions missing crons without /settings being opened", async () => {
  const env = provisionEnv();
  await saveUpdateCredentials(env, PROVISION_CREDS);
  const api = createScheduleApi(["0 4 * * *"]);
  globalThis.fetch = api.fetchFn;
  await worker.scheduled({ scheduledTime: Date.now(), cron: "0 4 * * *" }, env, {});
  assert.deepEqual(api.crons, ["0 4 * * *", "*/2 * * * *"]);
});

test("cron provisioning reports missing credentials and failures, backs off in background, and recovers", async () => {
  const env = provisionEnv();
  const api = createScheduleApi([], { failWith: "Authentication error" });
  globalThis.fetch = api.fetchFn;

  const pending = (await getStatus(env)).provisioning;
  assert.equal(pending.status, "needs_credentials");
  assert.ok(pending.missingCredentials.includes("cloudflareApiToken"));
  assert.equal(api.reads, 0);

  await saveUpdateCredentials(env, PROVISION_CREDS);
  const failed = await provisionWorkerCrons(env, { background: true, now: 1000 });
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /Authentication error/);
  assert.equal(api.reads, 1);
  await provisionWorkerCrons(env, { background: true, now: 2000 });
  assert.equal(api.reads, 1);
  await provisionWorkerCrons(env, { background: true, now: 1000 + PROVISION_RETRY_MS });
  assert.equal(api.reads, 2);

  api.failWith = "";
  assert.equal((await getStatus(env)).provisioning.status, "ready");
  assert.deepEqual(api.crons, ["*/2 * * * *"]);
});

test("cron provisioning leaves source deploys and other runtimes alone", async () => {
  const api = createScheduleApi([]);
  globalThis.fetch = api.fetchFn;
  for (const overrides of [{ BUILD_COMMIT_SHA: "" }, { UPDATE_RUNTIME: "node" }]) {
    const env = provisionEnv(overrides);
    await saveUpdateCredentials(env, PROVISION_CREDS);
    assert.equal((await provisionWorkerCrons(env)).status, "not_applicable");
  }
  assert.equal(api.reads + api.writes, 0);
});

test("applyUpdate provisions crons with use-once credentials so the new version needs none", async () => {
  const k1 = await generateUpdateKeypair({ keyId: "main-202601" });
  const { manifest, bundles } = await makeSignedManifest(k1);
  const env = provisionEnv({ BUILD_COMMIT_SHA: "", UPDATE_PUBLIC_KEYS: JSON.stringify({ [k1.keyId]: k1.publicKey }) });
  const api = createScheduleApi(["0 4 * * *"]);
  const fetchFn = async (url, init) => {
    const s = String(url);
    if (s.endsWith("/schedules")) return api.fetchFn(url, init);
    if (s.endsWith("/manifest.json")) return new Response(JSON.stringify(manifest));
    if (s.endsWith("/worker.mjs")) return new Response(bundles.worker);
    return new Response(JSON.stringify({ success: true, result: { id: "dep-1", bindings: [] } }));
  };
  const applied = await applyUpdate(env, { fetchFn, ephemeralCredentials: PROVISION_CREDS });
  assert.equal(applied.applied, true);
  assert.equal(applied.provisioning.status, "ready");
  assert.deepEqual(api.crons, ["0 4 * * *", "*/2 * * * *"]);
  assert.equal((await provisionWorkerCrons({ ...env, BUILD_COMMIT_SHA: SHA_B })).status, "ready");

  api.failWith = "Too many cron triggers";
  const stillApplied = await applyUpdate(env, { fetchFn, ephemeralCredentials: PROVISION_CREDS });
  assert.equal(stillApplied.applied, true);
  assert.equal(stillApplied.provisioning.status, "unverified");
});

test("a firing required cron counts as provisioned without any stored credentials", async () => {
  const env = provisionEnv();
  const api = createScheduleApi([]);
  globalThis.fetch = api.fetchFn;
  assert.equal((await getStatus(env)).provisioning.status, "needs_credentials");
  await worker.scheduled({ scheduledTime: Date.now(), cron: "0 4 * * *" }, env, {});
  assert.equal((await getStatus(env)).provisioning.status, "needs_credentials");
  await worker.scheduled({ scheduledTime: Date.now(), cron: "*/2 * * * *" }, env, {});
  assert.equal((await getStatus(env)).provisioning.status, "ready");
  assert.equal(api.reads + api.writes, 0);
});

test("a failed state read never overwrites the provisioning record or escapes worker.scheduled", async () => {
  const env = provisionEnv();
  await saveUpdateCredentials(env, PROVISION_CREDS);
  const api = createScheduleApi(["*/2 * * * *"]);
  globalThis.fetch = api.fetchFn;
  assert.equal((await provisionWorkerCrons(env)).status, "ready");
  const saved = await env.SETTINGS_STORE.getJson(UPDATE_PROVISION_KEY);

  const flaky = { ...env.SETTINGS_STORE, getJson: async () => { throw new Error("KV read failed"); } };
  const failed = await provisionWorkerCrons({ ...env, SETTINGS_STORE: flaky }, { background: true });
  assert.equal(failed.status, "failed");
  assert.deepEqual(await env.SETTINGS_STORE.getJson(UPDATE_PROVISION_KEY), saved);

  const broken = { UPDATE_RUNTIME: "cloudflare", BUILD_COMMIT_SHA: SHA_B, get SETTINGS_STORE() { throw new Error("bad store"); } };
  assert.equal((await provisionWorkerCrons(broken, { background: true })).status, "failed");
});

test("a forced check reports a previously provisioned cron as unverified when Cloudflare rejects the token", async () => {
  const env = provisionEnv();
  await saveUpdateCredentials(env, PROVISION_CREDS);
  const api = createScheduleApi(["*/2 * * * *"]);
  assert.equal((await provisionWorkerCrons(env, { fetchFn: api.fetchFn })).status, "ready");
  api.failWith = "Authentication error";
  const forced = await provisionWorkerCrons(env, { fetchFn: api.fetchFn, force: true });
  assert.equal(forced.status, "unverified");
  assert.match(forced.error, /Authentication error/);
  assert.equal((await provisionWorkerCrons(env, { fetchFn: api.fetchFn })).status, "ready");
});

test("syncSchedule refuses to replace cron triggers when the existing list is unreadable", async () => {
  const cf = createCloudflareUpdateAdapter();
  for (const body of ["<html>oops</html>", JSON.stringify({ success: true, result: null })]) {
    const methods = [];
    await assert.rejects(() => cf.syncSchedule({
      enabled: true,
      cron: "*/2 * * * *",
      previousCron: null,
      creds: PROVISION_CREDS,
      fetchFn: async (_url, init) => { methods.push(init?.method || "GET"); return new Response(body, { status: 200 }); }
    }), /Could not read existing Cloudflare Cron Triggers/);
    assert.deepEqual(methods, ["GET"]);
  }
});

test("rollback pauses auto-update so the restored version does not reinstall the release it left", async () => {
  const makeEnv = (rolledBack) => ({
    SETTINGS_STORE: createMemoryStore(),
    UPDATE_ADAPTER: {
      runtime: "node",
      artifactTarget: null,
      supportsRollback: true,
      isConfigured: () => true,
      apply: async () => ({}),
      rollback: async () => ({ rolledBack })
    }
  });
  const env = makeEnv(true);
  await saveUpdateConfig(env, { autoUpdate: true, cadence: "daily", managedCron: "0 4 * * *" });
  assert.equal((await rollbackUpdate(env)).autoUpdatePaused, true);
  const config = await getUpdateConfig(env);
  assert.equal(config.autoUpdate, false);
  assert.equal(config.managedCron, "0 4 * * *");
  assert.equal((await runScheduledUpdateCheck(env)).reason, "disabled");
  assert.equal((await rollbackUpdate(env)).autoUpdatePaused, false);

  const refused = makeEnv(false);
  await saveUpdateConfig(refused, { autoUpdate: true });
  assert.equal((await rollbackUpdate(refused)).autoUpdatePaused, false);
  assert.equal((await getUpdateConfig(refused)).autoUpdate, true);
});

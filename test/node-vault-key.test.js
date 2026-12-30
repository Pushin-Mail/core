import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearOAuthAppCredentials, saveOAuthAppCredentials, upsertEmailSource } from "../src/core/email-sources.js";
import { createMemoryStore } from "../src/core/store.js";
import { saveUpdateCredentials } from "../src/core/update-store.js";
import { createSelfProvisioningHandler, wakeUpdatedServer } from "../src/runtimes/node-bundle-provision.js";
import { provisionNodeVaultKey, reportVaultKey } from "../src/runtimes/node-vault-key.js";

async function withTempDir(run) {
  const dir = mkdtempSync(path.join(tmpdir(), "vault-key-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Node creates one encryption key beside persistent data and reuses it after restart", () => withTempDir(async (dir) => {
  const env = { SQLITE_FILE: path.join(dir, "data", "triage.sqlite") };
  const first = await provisionNodeVaultKey(env, createMemoryStore());
  assert.equal(first.source, "generated");
  assert.match(first.key, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(path.join(dir, "data", "vault.key"), "utf8").trim(), first.key);
  const second = await provisionNodeVaultKey(env, createMemoryStore());
  assert.deepEqual([second.source, second.key], ["file", first.key]);
}));

test("an explicit SECRET_VAULT_KEY wins and SECRET_VAULT_KEY_FILE relocates the key", () => withTempDir(async (dir) => {
  const dataFile = path.join(dir, "settings.json");
  const pinned = await provisionNodeVaultKey({ DATA_FILE: dataFile, SECRET_VAULT_KEY: "pinned-key" }, createMemoryStore());
  assert.deepEqual(pinned, { key: "pinned-key", source: "env" });
  assert.equal(existsSync(path.join(dir, "vault.key")), false);
  const keyFile = path.join(dir, "secrets", "mail.key");
  const moved = await provisionNodeVaultKey({ DATA_FILE: dataFile, SECRET_VAULT_KEY_FILE: keyFile }, createMemoryStore());
  assert.equal(moved.keyFile, keyFile);
  assert.equal(existsSync(path.join(dir, "vault.key")), false);
}));

test("a missing or damaged key is never silently replaced", () => withTempDir(async (dir) => {
  const env = { DATA_FILE: path.join(dir, "settings.json") };
  const store = createMemoryStore();
  await upsertEmailSource({ SETTINGS_STORE: store }, { id: "src-1", connectorType: "imap" });
  const missing = await provisionNodeVaultKey(env, store);
  assert.deepEqual([missing.key, missing.source], ["", "missing_for_existing_data"]);
  const keyFile = path.join(dir, "vault.key");
  assert.equal(existsSync(keyFile), false);
  writeFileSync(keyFile, "");
  await assert.rejects(provisionNodeVaultKey(env, store), /empty or too short/);
}));

test("a lost key is noticed when only app or update credentials were encrypted, or nothing is left", () => withTempDir(async (dir) => {
  const env = { DATA_FILE: path.join(dir, "settings.json") };
  const withApp = createMemoryStore();
  await saveOAuthAppCredentials({ SETTINGS_STORE: withApp, SECRET_VAULT_KEY: "old-key-old-key-old" }, "gmail", { clientId: "id", clientSecret: "s" });
  assert.equal((await provisionNodeVaultKey(env, withApp)).source, "missing_for_existing_data");
  await clearOAuthAppCredentials({ SETTINGS_STORE: withApp, SECRET_VAULT_KEY: "old-key-old-key-old" }, "gmail");
  assert.equal((await provisionNodeVaultKey(env, withApp)).source, "generated");
  rmSync(path.join(dir, "vault.key"));
  assert.equal((await provisionNodeVaultKey(env, withApp)).source, "missing_for_existing_data");

  const withUpdater = createMemoryStore();
  await saveUpdateCredentials({ SETTINGS_STORE: withUpdater, SECRET_VAULT_KEY: "old-key-old-key-old" }, { cloudflareApiToken: "t" });
  assert.equal((await provisionNodeVaultKey(env, withUpdater)).source, "missing_for_existing_data");
  assert.equal(existsSync(path.join(dir, "vault.key")), false);
}));

test("a SECRET_VAULT_KEY that differs from the saved key file is reported", () => withTempDir(async (dir) => {
  const env = { DATA_FILE: path.join(dir, "settings.json") };
  const { key } = await provisionNodeVaultKey(env, createMemoryStore());
  assert.deepEqual(readdirSync(dir), ["vault.key"]);
  const warnings = [];
  const logger = { log() {}, warn: (line) => warnings.push(line) };
  reportVaultKey(await provisionNodeVaultKey({ ...env, SECRET_VAULT_KEY: key }, createMemoryStore()), logger);
  assert.equal(warnings.length, 0);
  reportVaultKey(await provisionNodeVaultKey({ ...env, SECRET_VAULT_KEY: "another-key" }, createMemoryStore()), logger);
  assert.match(warnings[0], /differs from the key in/);
  assert.ok(!warnings[0].includes(key));
}));

test("an updated bundle creates the key once under an older start script and takes over mailbox syncing", () => withTempDir(async (dir) => {
  const events = [];
  const env = {
    DATA_FILE: path.join(dir, "settings.json"),
    SETTINGS_STORE: createMemoryStore(),
    EMAIL_SYNC_SUPERVISOR: { stop: async () => { events.push("old stop"); } }
  };
  const seen = [];
  const handler = createSelfProvisioningHandler(async (_request, current) => { seen.push(current.SECRET_VAULT_KEY); }, {
    logger: { log() {}, warn() {}, error: (line) => events.push(line) },
    createSupervisor: (current) => ({ start: async () => { events.push(`new start ${Boolean(current.SECRET_VAULT_KEY)}`); } })
  });
  await Promise.all([handler({}, env), handler({}, env)]);
  await handler({}, env);
  const saved = readFileSync(path.join(dir, "vault.key"), "utf8").trim();
  assert.deepEqual(seen, [saved, saved, saved]);
  assert.deepEqual(events, ["old stop", "new start true"]);

  writeFileSync(path.join(dir, "vault.key"), "short");
  await handler({}, { DATA_FILE: env.DATA_FILE, SETTINGS_STORE: env.SETTINGS_STORE });
  assert.match(events.at(-1), /Could not set up mailbox syncing/);
  assert.equal(seen.length, 4);
}));

test("each updated bundle restarts mailbox syncing when the key was already set", async () => {
  const events = [];
  const makeSupervisor = (name) => ({ start: async () => { events.push(`${name} start`); }, stop: async () => { events.push(`${name} stop`); } });
  const env = { SECRET_VAULT_KEY: "pinned", SETTINGS_STORE: createMemoryStore(), EMAIL_SYNC_SUPERVISOR: makeSupervisor("original") };
  for (const name of ["first", "second"]) {
    const handler = createSelfProvisioningHandler(async () => {}, { createSupervisor: () => makeSupervisor(name) });
    await handler({}, env);
    await handler({}, env);
  }
  assert.deepEqual(events, ["original stop", "first start", "first stop", "second start"]);
  assert.equal(env.SECRET_VAULT_KEY, "pinned");
});

test("an updated bundle wakes an idle server only when it can hold mailboxes", async () => {
  assert.equal(wakeUpdatedServer({}), null);
  const urls = [];
  await new Promise((resolve) => {
    const keepAlive = setInterval(() => {}, 1000);
    wakeUpdatedServer({ DATA_FILE: "x.json", PORT: "9123" }, {
      intervalMs: 1,
      fetch: async (url) => {
        urls.push(url);
        if (urls.length === 1) throw new Error("not listening yet");
        clearInterval(keepAlive);
        resolve(undefined);
      }
    });
  });
  assert.deepEqual(urls, ["http://127.0.0.1:9123/", "http://127.0.0.1:9123/"]);
});

test("temporary keys are used only when the store is also temporary", async () => {
  assert.equal((await provisionNodeVaultKey({}, createMemoryStore(), { ephemeralStore: true })).source, "ephemeral");
  assert.deepEqual(await provisionNodeVaultKey({}, createMemoryStore()), { key: "", source: "none" });
});

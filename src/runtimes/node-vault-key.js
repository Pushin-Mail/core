import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tenantScopeKey } from "../core/context.js";
import { EMAIL_SOURCE_TENANTS_KEY } from "../core/email-sources.js";

const MIN_KEY_LENGTH = 16;
const KEY_CREATED_MARKER = "system:vault-key-created";
const UPDATE_CREDENTIALS_RECORD = "secret:system-update-credentials";
const OAUTH_APP_PROVIDERS = ["gmail", "ms_graph", "fastmail", "zoho"];

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function readKeyFile(keyFile) {
  const key = String(readFileSync(keyFile, "utf8")).trim();
  if (key.length < MIN_KEY_LENGTH) {
    throw new Error(`Encryption key file ${keyFile} is empty or too short. Restore it from a backup, or set SECRET_VAULT_KEY.`);
  }
  return key;
}

function publishWithoutOverwrite(tmpFile, keyFile, contents) {
  try {
    linkSync(tmpFile, keyFile);
  } catch (err) {
    if (Object(err).code === "EEXIST") return;
    writeFileSync(keyFile, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  }
}

function createKeyFile(keyFile) {
  const contents = `${randomBytes(32).toString("hex")}\n`;
  const tmpFile = `${keyFile}.${randomBytes(6).toString("hex")}.tmp`;
  mkdirSync(path.dirname(keyFile), { recursive: true });
  try {
    writeFileSync(tmpFile, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    publishWithoutOverwrite(tmpFile, keyFile, contents);
  } catch (err) {
    if (Object(err).code !== "EEXIST") throw err;
  } finally {
    rmSync(tmpFile, { force: true });
  }
  return readKeyFile(keyFile);
}

async function hasEncryptedData(store) {
  if (await store.getJson(KEY_CREATED_MARKER)) return true;
  const tenants = await store.getJson(EMAIL_SOURCE_TENANTS_KEY);
  if (Array.isArray(tenants) && tenants.length > 0) return true;
  const records = [
    UPDATE_CREDENTIALS_RECORD,
    ...OAUTH_APP_PROVIDERS.map((provider) => tenantScopeKey(undefined, "secret", "oauth-app", provider, "app"))
  ];
  for (const record of records) {
    if (await store.getJson(record)) return true;
  }
  return false;
}

export function resolveVaultKeyFile(env) {
  const explicit = trimmed(env?.SECRET_VAULT_KEY_FILE);
  if (explicit) return path.resolve(explicit);
  const backingFile = trimmed(env?.SQLITE_FILE) || trimmed(env?.DATA_FILE);
  return backingFile ? path.join(path.dirname(path.resolve(backingFile)), "vault.key") : "";
}

export async function provisionNodeVaultKey(env, store, options = {}) {
  const keyFile = resolveVaultKeyFile(env);
  const pinned = trimmed(env?.SECRET_VAULT_KEY);
  if (pinned) {
    const conflicts = Boolean(keyFile) && existsSync(keyFile) && String(readFileSync(keyFile, "utf8")).trim() !== pinned;
    return conflicts
      ? { key: env.SECRET_VAULT_KEY, source: "env", conflictingKeyFile: keyFile }
      : { key: env.SECRET_VAULT_KEY, source: "env" };
  }
  if (!keyFile) {
    return options.ephemeralStore
      ? { key: randomBytes(32).toString("hex"), source: "ephemeral" }
      : { key: "", source: "none" };
  }
  if (existsSync(keyFile)) return { key: readKeyFile(keyFile), source: "file", keyFile };
  if (await hasEncryptedData(store)) return { key: "", source: "missing_for_existing_data", keyFile };
  const key = createKeyFile(keyFile);
  await store.putJson(KEY_CREATED_MARKER, true);
  return { key, source: "generated", keyFile };
}

export function reportVaultKey(result, logger = console) {
  if (result.source === "generated") {
    logger.log(`Created the mailbox encryption key at ${result.keyFile}. Back it up with your data.`);
  } else if (result.source === "missing_for_existing_data") {
    logger.warn(`Saved credentials were encrypted with a key that is now missing. Restore ${result.keyFile} or set SECRET_VAULT_KEY.`);
  } else if (result.conflictingKeyFile) {
    logger.warn(`SECRET_VAULT_KEY differs from the key in ${result.conflictingKeyFile}. Credentials saved with that file's key cannot be read until SECRET_VAULT_KEY is set to its contents.`);
  }
}

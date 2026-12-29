import { resolveStore } from "./store.js";
import { resolveSecretVault } from "./secret-vault.js";

export const UPDATE_CONFIG_KEY = "system:update:config";
export const UPDATE_STATE_KEY = "system:update:state";
export const UPDATE_CREDS_KEY = "system:update:credentials";
const UPDATE_VAULT_SCOPE = "system-update-credentials";

export const CADENCE_PRESETS = Object.freeze({
  "6h": Object.freeze({ cron: "0 */6 * * *", intervalMs: 6 * 60 * 60 * 1000, label: "Every 6 hours" }),
  daily: Object.freeze({ cron: "0 4 * * *", intervalMs: 24 * 60 * 60 * 1000, label: "Daily (04:00 UTC)" }),
  weekly: Object.freeze({ cron: "0 4 * * 0", intervalMs: 7 * 24 * 60 * 60 * 1000, label: "Weekly (Sun 04:00 UTC)" })
});

export const CREDENTIAL_FIELDS = Object.freeze([
  { key: "cloudflareApiToken", envKey: "CLOUDFLARE_API_TOKEN", secret: true },
  { key: "cloudflareAccountId", envKey: "CLOUDFLARE_ACCOUNT_ID", secret: false },
  { key: "cloudflareWorkerName", envKey: "CLOUDFLARE_WORKER_NAME", secret: false },
  { key: "vercelDeployHookUrl", envKey: "VERCEL_DEPLOY_HOOK_URL", secret: true },
  { key: "vercelToken", envKey: "VERCEL_TOKEN", secret: true },
  { key: "vercelProjectId", envKey: "VERCEL_PROJECT_ID", secret: false },
  { key: "vercelTeamId", envKey: "VERCEL_TEAM_ID", secret: false },
  { key: "denoDeployToken", envKey: "DENO_DEPLOY_TOKEN", secret: true },
  { key: "denoDeployProjectId", envKey: "DENO_DEPLOY_PROJECT_ID", secret: false },
  { key: "updateWebhookUrl", envKey: "UPDATE_WEBHOOK_URL", secret: false, previewOriginOnly: true },
  { key: "updateWebhookSecret", envKey: "UPDATE_WEBHOOK_SECRET", secret: true }
]);

const DEFAULT_CONFIG = Object.freeze({
  autoUpdate: false,
  cadence: "daily",
  notifyOnSuccess: false,
  managedCron: null
});

const DEFAULT_STATE = Object.freeze({
  cachedCheck: null,
  lastAutoCheckAt: null,
  lastAppliedSha: null,
  lastAppliedAt: null,
  lastFailedSha: null,
  lastError: null,
  lastFailedAt: null
});

const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

function normalizeCadence(value) {
  if (typeof value === "string" && Object.prototype.hasOwnProperty.call(CADENCE_PRESETS, value)) {
    return value;
  }
  return DEFAULT_CONFIG.cadence;
}

function previewWebhookOrigin(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.origin}${parsed.pathname.length > 1 ? "/…" : ""}`;
  } catch {
    return "(configured)";
  }
}

export async function getUpdateConfig(env) {
  const store = resolveStore(env);
  if (!store) return { ...DEFAULT_CONFIG };
  const stored = await store.getJson(UPDATE_CONFIG_KEY);
  if (!isPlainObject(stored)) return { ...DEFAULT_CONFIG };
  return {
    autoUpdate: Boolean(stored.autoUpdate),
    cadence: normalizeCadence(stored.cadence),
    notifyOnSuccess: Boolean(stored.notifyOnSuccess),
    managedCron: typeof stored.managedCron === "string" && stored.managedCron.trim() ? stored.managedCron.trim() : null
  };
}

export async function saveUpdateConfig(env, patch) {
  const store = resolveStore(env);
  if (!store) throw Object.assign(new Error("State store is not configured."), { statusCode: 503 });
  const current = await getUpdateConfig(env);
  const input = isPlainObject(patch) ? patch : {};
  const next = {
    autoUpdate: input.autoUpdate !== undefined ? Boolean(input.autoUpdate) : current.autoUpdate,
    cadence: input.cadence !== undefined ? normalizeCadence(input.cadence) : current.cadence,
    notifyOnSuccess: input.notifyOnSuccess !== undefined ? Boolean(input.notifyOnSuccess) : current.notifyOnSuccess,
    managedCron: input.managedCron !== undefined
      ? (typeof input.managedCron === "string" && input.managedCron.trim() ? input.managedCron.trim() : null)
      : current.managedCron
  };
  await store.putJson(UPDATE_CONFIG_KEY, next);
  return next;
}

export async function getUpdateState(env) {
  const store = resolveStore(env);
  if (!store) return { ...DEFAULT_STATE };
  const stored = await store.getJson(UPDATE_STATE_KEY);
  if (!isPlainObject(stored)) return { ...DEFAULT_STATE };
  return {
    cachedCheck: isPlainObject(stored.cachedCheck) ? stored.cachedCheck : null,
    lastAutoCheckAt: typeof stored.lastAutoCheckAt === "string" ? stored.lastAutoCheckAt : null,
    lastAppliedSha: typeof stored.lastAppliedSha === "string" ? stored.lastAppliedSha : null,
    lastAppliedAt: typeof stored.lastAppliedAt === "string" ? stored.lastAppliedAt : null,
    lastFailedSha: typeof stored.lastFailedSha === "string" ? stored.lastFailedSha : null,
    lastError: typeof stored.lastError === "string" ? stored.lastError : null,
    lastFailedAt: typeof stored.lastFailedAt === "string" ? stored.lastFailedAt : null
  };
}

export async function saveUpdateState(env, patch) {
  const store = resolveStore(env);
  if (!store) return { ...DEFAULT_STATE, ...(isPlainObject(patch) ? patch : {}) };
  const current = await getUpdateState(env);
  const next = { ...current, ...(isPlainObject(patch) ? patch : {}) };
  await store.putJson(UPDATE_STATE_KEY, next);
  return next;
}

export async function getStoredUpdateCredentials(env) {
  const store = resolveStore(env);
  if (!store) return {};
  const vault = resolveSecretVault(env, store);
  let raw = null;
  if (vault) {
    try {
      raw = await vault.getSecret(UPDATE_VAULT_SCOPE);
    } catch {
      raw = null;
    }
  }
  if (!isPlainObject(raw)) {
    raw = await store.getJson(UPDATE_CREDS_KEY);
  }
  if (!isPlainObject(raw)) return {};
  const result = {};
  for (const field of CREDENTIAL_FIELDS) {
    const val = raw[field.key];
    if (typeof val === "string" && val.trim()) result[field.key] = val.trim();
  }
  return result;
}

export async function saveUpdateCredentials(env, patch) {
  const store = resolveStore(env);
  if (!store) throw Object.assign(new Error("State store is not configured."), { statusCode: 503 });
  if (!isPlainObject(patch)) {
    throw Object.assign(new Error("Credentials payload must be a JSON object."), { statusCode: 400 });
  }
  const current = await getStoredUpdateCredentials(env);
  const next = { ...current };
  for (const field of CREDENTIAL_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(patch, field.key)) continue;
    const rawVal = patch[field.key];
    if (rawVal === null || rawVal === "") {
      delete next[field.key];
      continue;
    }
    if (typeof rawVal !== "string") continue;
    const trimmed = rawVal.trim();
    if (!trimmed) delete next[field.key];
    else next[field.key] = trimmed;
  }
  const vault = resolveSecretVault(env, store);
  if (vault) {
    await vault.setSecret(UPDATE_VAULT_SCOPE, next);
    await store.delete(UPDATE_CREDS_KEY);
  } else {
    await store.putJson(UPDATE_CREDS_KEY, next);
  }
  return next;
}

export async function clearUpdateCredentials(env) {
  const store = resolveStore(env);
  if (!store) return;
  const vault = resolveSecretVault(env, store);
  if (vault) {
    await vault.deleteSecret(UPDATE_VAULT_SCOPE);
  }
  await store.delete(UPDATE_CREDS_KEY);
}

export function resolveEffectiveCredentials(env, stored, ephemeral) {
  const storedObj = isPlainObject(stored) ? stored : {};
  const ephemeralObj = isPlainObject(ephemeral) ? ephemeral : {};
  const resolved = {};
  for (const field of CREDENTIAL_FIELDS) {
    const envVal = typeof env?.[field.envKey] === "string" ? env[field.envKey].trim() : "";
    const ephVal = typeof ephemeralObj[field.key] === "string" ? ephemeralObj[field.key].trim() : "";
    const stoVal = typeof storedObj[field.key] === "string" ? storedObj[field.key].trim() : "";
    if (envVal) resolved[field.key] = envVal;
    else if (ephVal) resolved[field.key] = ephVal;
    else if (stoVal) resolved[field.key] = stoVal;
  }
  return resolved;
}

export function getMaskedCredentialSummary(env, stored) {
  const store = resolveStore(env);
  const storedObj = isPlainObject(stored) ? stored : {};
  const fields = {};
  for (const field of CREDENTIAL_FIELDS) {
    const envVal = typeof env?.[field.envKey] === "string" ? env[field.envKey].trim() : "";
    const stoVal = typeof storedObj[field.key] === "string" ? storedObj[field.key].trim() : "";
    const source = envVal ? "env" : (stoVal ? "store" : "none");
    const entry = { configured: source !== "none", source };
    if (!field.secret && source !== "none") {
      const rawVal = envVal || stoVal;
      entry.value = field.previewOriginOnly ? previewWebhookOrigin(rawVal) : rawVal;
      if (field.previewOriginOnly) entry.previewOnly = true;
    }
    fields[field.key] = entry;
  }
  return {
    fields,
    vaultEncrypted: Boolean(resolveSecretVault(env, store))
  };
}

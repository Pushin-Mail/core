import { getErrorMessage } from "../core/errors.js";
import { resolveStore } from "../core/store.js";
import { createNodeConnectorSupervisor } from "./node-connector-supervisor.js";
import { provisionNodeVaultKey, reportVaultKey, resolveVaultKeyFile } from "./node-vault-key.js";

const WAKE_INTERVAL_MS = 2000;
const WAKE_ATTEMPTS = 10;

function hasVault(env) {
  return Boolean(String(env?.SECRET_VAULT_KEY || "").trim() || env?.SECRET_VAULT);
}

function canSyncMailboxes(env) {
  return hasVault(env) || Boolean(resolveVaultKeyFile(env));
}

async function provisionRuntime(env, options) {
  const store = resolveStore(env);
  if (!store) return;
  if (!hasVault(env)) {
    const result = await provisionNodeVaultKey(env, store);
    reportVaultKey(result, options.logger);
    if (!result.key) return;
    env.SECRET_VAULT_KEY = result.key;
  }
  const previous = env.EMAIL_SYNC_SUPERVISOR;
  const supervisor = (options.createSupervisor || createNodeConnectorSupervisor)(env);
  env.EMAIL_SYNC_SUPERVISOR = supervisor;
  if (typeof previous?.stop === "function") await previous.stop();
  await supervisor.start();
}

export function createSelfProvisioningHandler(handler, options = {}) {
  const started = new WeakMap();
  return async (request, env) => {
    if (env && (started.has(env) || canSyncMailboxes(env))) {
      if (!started.has(env)) {
        started.set(env, provisionRuntime(env, options).catch((err) => {
          (options.logger || console).error(`Could not set up mailbox syncing after the update: ${getErrorMessage(err)}`);
        }));
      }
      await started.get(env);
    }
    return handler(request, env);
  };
}

export function wakeUpdatedServer(env, options = {}) {
  if (!canSyncMailboxes(env)) return null;
  const fetchImpl = options.fetch || globalThis.fetch;
  let attempts = 0;
  const timer = setInterval(async () => {
    attempts++;
    if (attempts >= WAKE_ATTEMPTS) clearInterval(timer);
    try {
      await fetchImpl(`http://127.0.0.1:${Number(env.PORT) || 8787}/`);
      clearInterval(timer);
    } catch {
      void 0;
    }
  }, options.intervalMs || WAKE_INTERVAL_MS);
  const handle = Object(timer);
  if (typeof handle.unref === "function") handle.unref();
  return timer;
}

import { handleRequest } from "../app.js";
import { createMemoryStore, resolveStore } from "../core/store.js";
import { runScheduledEmailSync } from "../core/email-sync.js";
import { runScheduledUpdateCheck } from "../core/update-manager.js";
import { createDenoImapTransport } from "./deno-imap-transport.js";

export function createDenoKvStore(kv, options = {}) {
  const prefix = Array.isArray(options.prefix) ? options.prefix : [String(options.prefix || "triage")];
  const keyOf = (key) => [...prefix, String(key)];
  const toExpireIn = (putOptions) => {
    const ttl = Number(putOptions?.expirationTtl);
    return Number.isFinite(ttl) && ttl > 0 ? Math.max(1000, Math.ceil(ttl) * 1000) : undefined;
  };

  const listKeys = async (keyPrefix) => {
    const keys = [];
    for await (const entry of kv.list({ start: keyOf(keyPrefix), end: keyOf(`${keyPrefix}\uffff`) })) {
      keys.push(String(entry.key.at(-1)));
    }
    return keys;
  };

  return {
    ...(typeof kv.list === "function" ? { listKeys } : {}),
    async getJson(key) {
      const entry = await kv.get(keyOf(key));
      if (entry?.value === null || entry?.value === undefined) return null;
      return typeof entry.value === "string" ? JSON.parse(entry.value) : structuredClone(entry.value);
    },
    async putJson(key, value, putOptions) {
      const expireIn = toExpireIn(putOptions);
      await kv.set(keyOf(key), structuredClone(value), expireIn ? { expireIn } : undefined);
    },
    async getText(key) {
      const entry = await kv.get(keyOf(key));
      if (entry?.value === null || entry?.value === undefined) return null;
      return String(entry.value);
    },
    async putText(key, value, putOptions) {
      const expireIn = toExpireIn(putOptions);
      await kv.set(keyOf(key), String(value), expireIn ? { expireIn } : undefined);
    },
    async delete(key) {
      await kv.delete(keyOf(key));
    }
  };
}

function buildDenoEnv(baseEnv, kv) {
  const denoEnv = typeof globalThis.Deno?.env?.toObject === "function" ? globalThis.Deno.env.toObject() : {};
  const merged = { ...denoEnv, ...(baseEnv || {}) };
  if (!merged.SETTINGS_STORE) {
    if (kv) {
      merged.SETTINGS_STORE = createDenoKvStore(kv);
    } else {
      merged.SETTINGS_STORE = resolveStore(merged) || createMemoryStore();
    }
  }
  if (!merged.IMAP_TRANSPORT_FACTORY) {
    merged.IMAP_TRANSPORT_FACTORY = createDenoImapTransport;
  }
  return merged;
}

export function startDenoEmailSyncCron(env) {
  const deno = globalThis.Deno;
  if (typeof deno?.cron !== "function") return false;
  deno.cron("pushin-mail-email-sync", "*/2 * * * *", async () => {
    try {
      await runScheduledEmailSync(env);
    } catch (err) {
      console.error("Deno email sync error:", err);
    }
  });
  return true;
}

export function startDenoAutoUpdateCron(env) {
  const deno = globalThis.Deno;
  if (typeof deno?.cron !== "function") return false;
  if (env?.DISABLE_UPDATE_CHECK === "true" || env?.DISABLE_UPDATE_CHECK === "1") return false;
  deno.cron("pushin-mail-auto-update", "0 */6 * * *", async () => {
    try {
      await runScheduledUpdateCheck(env, { respectCadence: true });
    } catch (err) {
      console.error("Deno auto-update error:", err);
    }
  });
  return true;
}

export function createDenoHandler(options = {}) {
  const env = buildDenoEnv(options.env, options.kv);
  if (options.enableAutoUpdateCron === true) {
    startDenoAutoUpdateCron(env);
    startDenoEmailSyncCron(env);
  }
  return (request) => handleRequest(request, env);
}

export async function startDenoServer(options = {}) {
  const deno = globalThis.Deno;
  if (!deno || typeof deno.serve !== "function") {
    throw new Error("startDenoServer requires the Deno runtime");
  }
  const kv = options.kv || (typeof deno.openKv === "function" ? await deno.openKv(options.kvPath) : null);
  const handler = createDenoHandler({
    env: options.env,
    kv,
    enableAutoUpdateCron: options.enableAutoUpdateCron !== false
  });
  const port = Number(options.port ?? deno.env?.get?.("PORT") ?? 8787);
  return deno.serve({ port }, handler);
}

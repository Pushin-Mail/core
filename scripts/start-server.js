import { spawn } from "node:child_process";
import { handleRequest } from "../src/app.js";
import { startNodeServer, createFileStore } from "../src/server.js";
import { createMemoryStore, resolveStore } from "../src/core/store.js";
import { createPersistentConversationBuffer } from "../src/core/stores/persistent-buffer.js";
import { createNodeSqliteStore } from "../src/runtimes/sqlite-store.js";
import { createNodeUpdateAdapter, startNodeAutoUpdateScheduler } from "../src/runtimes/node-updater.js";
import { createNodeImapTransport } from "../src/runtimes/node-imap-transport.js";
import { createNodeDnsResolver } from "../src/runtimes/node-dns.js";
import { provisionNodeVaultKey, reportVaultKey } from "../src/runtimes/node-vault-key.js";
import { createNodeConnectorSupervisor } from "../src/runtimes/node-connector-supervisor.js";
import { dispatchNotifications, getSettings } from "../src/core/settings.js";
import { triageEnvelope } from "../src/core/triage.js";
import { createStoreBackedDedupeStore } from "../src/core/sync-stores.js";

const env = { ...process.env };
const port = Number(env.PORT || 8787);
const dataFile = env.DATA_FILE || "";
const sqliteFile = env.SQLITE_FILE || "";

let store = null;
let ephemeralStore = false;
if (sqliteFile) {
  store = await createNodeSqliteStore(sqliteFile);
} else if (dataFile) {
  store = createFileStore(dataFile);
} else {
  store = resolveStore(env);
  if (!store) {
    store = createMemoryStore();
    ephemeralStore = true;
  }
}

const vaultKey = await provisionNodeVaultKey(env, store, { ephemeralStore });
env.SECRET_VAULT_KEY = vaultKey.key;
reportVaultKey(vaultKey);

const enableBuffer = env.ENABLE_CONVERSATION_BUFFER === "true" || env.ENABLE_CONVERSATION_BUFFER === "1";
const dedupeStore = createStoreBackedDedupeStore(store);
let nodeUpdater = null;
const activeModule = () => nodeUpdater?.getActiveModule?.() || { handleRequest, getSettings, triageEnvelope, dispatchNotifications };
const runtimeEnv = {
  ...env,
  SETTINGS_STORE: store,
  DEDUPE_STORE: dedupeStore,
  IMAP_TRANSPORT_FACTORY: createNodeImapTransport,
  DNS_RESOLVER: createNodeDnsResolver(),
  CONVERSATION_BUFFER: enableBuffer
    ? createPersistentConversationBuffer(store, {
      debounceMs: Number(env.BUFFER_DEBOUNCE_MS || 10000),
      maxWaitMs: Number(env.BUFFER_MAX_WAIT_MS || 45000),
      alertCooldownMs: Number(env.BUFFER_ALERT_COOLDOWN_MS || 0),
      onFlushError: (err, meta) => {
        console.error(`ConversationBuffer flush failed (${meta?.key || "unknown"}, ${meta?.reason || "auto"}):`, err);
      },
      onFlush: async (batch) => {
        const mod = activeModule();
        const activeGetSettings = typeof mod.getSettings === "function" ? mod.getSettings : getSettings;
        const activeTriageEnvelope = typeof mod.triageEnvelope === "function" ? mod.triageEnvelope : triageEnvelope;
        const activeDispatch = typeof mod.dispatchNotifications === "function" ? mod.dispatchNotifications : dispatchNotifications;
        const settings = await activeGetSettings(runtimeEnv, batch.tenant);
        return activeTriageEnvelope(batch, runtimeEnv, {
          settings,
          tenant: batch.tenant,
          dedupeStore,
          cooldownTracker: runtimeEnv.CONVERSATION_BUFFER ?? undefined,
          dispatchNotifications: activeDispatch
        });
      },
      onBypass: async (envelope, { tenant }) => {
        const mod = activeModule();
        const activeGetSettings = typeof mod.getSettings === "function" ? mod.getSettings : getSettings;
        const activeTriageEnvelope = typeof mod.triageEnvelope === "function" ? mod.triageEnvelope : triageEnvelope;
        const activeDispatch = typeof mod.dispatchNotifications === "function" ? mod.dispatchNotifications : dispatchNotifications;
        const settings = await activeGetSettings(runtimeEnv, tenant);
        return activeTriageEnvelope(envelope, runtimeEnv, {
          settings,
          tenant,
          dedupeStore,
          dispatchNotifications: activeDispatch
        });
      }
    })
    : null
};

let server = null;
let scheduler = { stop() {} };
let connectorSupervisor = { stop: async () => {}, reload: async () => {}, start: async () => {} };
let shuttingDown = false;

const closeResources = async (reason) => {
  scheduler.stop();
  await connectorSupervisor.stop();
  if (runtimeEnv.CONVERSATION_BUFFER) {
    await runtimeEnv.CONVERSATION_BUFFER.flushAll(reason);
    runtimeEnv.CONVERSATION_BUFFER.dispose();
  }
  if (typeof store.close === "function") store.close();
};

const closeHttpServer = async () => {
  if (!server) return;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    };
    const timer = setTimeout(() => {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      done();
    }, 2000);
    const timerHandle = Object(timer);
    if (typeof timerHandle.unref === "function") timerHandle.unref();
    if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
    server.close(() => {
      clearTimeout(timer);
      done();
    });
  });
};

const finishExit = async () => {
  await closeHttpServer();
  process.exit(0);
};

nodeUpdater = createNodeUpdateAdapter({
  env: runtimeEnv,
  fallbackModule: { handleRequest, getSettings, triageEnvelope, dispatchNotifications },
  onBeforeSwap: async () => {
    await connectorSupervisor.stop();
    if (runtimeEnv.CONVERSATION_BUFFER) {
      await runtimeEnv.CONVERSATION_BUFFER.flushAll("update");
    }
  },
  onRequestRestart: async ({ supervised }) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await closeResources("update_restart");
    } finally {
      await closeHttpServer();
      if (!supervised) {
        const child = spawn(process.execPath, process.argv.slice(1), {
          detached: true,
          stdio: "inherit",
          env: process.env
        });
        if (child && typeof child.unref === "function") child.unref();
      }
      process.exit(0);
    }
  }
});

await nodeUpdater.boot();
Object.assign(runtimeEnv, { UPDATE_ADAPTER: nodeUpdater.adapter });
connectorSupervisor = createNodeConnectorSupervisor(runtimeEnv);
Object.assign(runtimeEnv, { EMAIL_SYNC_SUPERVISOR: connectorSupervisor });

server = await startNodeServer({
  port,
  env: runtimeEnv,
  getHandler: () => nodeUpdater.getActiveModule().handleRequest
});
scheduler = startNodeAutoUpdateScheduler(runtimeEnv);
await connectorSupervisor.start();
console.log(`Email triage server listening on http://localhost:${port}`);

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await closeResources("shutdown");
  } finally {
    finishExit();
  }
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (runtimeEnv.CONVERSATION_BUFFER) {
  void runtimeEnv.CONVERSATION_BUFFER.restorePending()
    .then((res) => {
      for (const entry of res.failed || []) {
        console.error(`ConversationBuffer startup restore failed (${entry.key}):`, entry.error);
      }
    })
    .catch((err) => {
      console.error("ConversationBuffer startup restore failed:", err);
    });
}

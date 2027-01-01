import { listActiveEmailSourceTenants, listEmailSources } from "../core/email-sources.js";
import { createConnectorForSource, isSyncBlocked, isSyncInFlight, syncEmailSource } from "../core/email-sync.js";

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(undefined); return; }
    const onAbort = () => { clearTimeout(timer); resolve(undefined); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(undefined);
    }, ms);
    const handle = Object(timer);
    if (typeof handle.unref === "function") handle.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sourceKey(tenant, id) {
  return `${tenant.orgId}:${tenant.userId}:${tenant.accountId}:${id}`;
}

export function createNodeConnectorSupervisor(env, options = {}) {
  const refreshIntervalMs = Number(options.refreshIntervalMs) > 0 ? Number(options.refreshIntervalMs) : 60000;
  const idleTimeoutMs = Number(options.idleTimeoutMs) > 0 ? Number(options.idleTimeoutMs) : 25 * 60 * 1000;
  const listTenants = options.listTenants || listActiveEmailSourceTenants;
  const listSources = options.listSources || listEmailSources;
  const createConnector = options.createConnector || createConnectorForSource;
  const syncFn = options.syncFn || syncEmailSource;

  const workers = new Map();
  let stopped = false;
  let refreshTimer = null;
  let activeReload = null;
  let reloadPending = false;

  const startWorker = (tenant, source) => {
    const key = sourceKey(tenant, source.id);
    const controller = new AbortController();
    const entry = { controller, done: Promise.resolve(), signature: JSON.stringify([source.updatedAt, source.paused, source.status]) };

    const runImapIdle = async () => {
      let backoffMs = 5000;
      let connector = null;
      const onAbort = () => {
        if (connector && typeof connector.disconnect === "function") {
          connector.disconnect().catch(() => void 0);
        }
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
      try {
        while (!stopped && !controller.signal.aborted) {
          try {
            if (!connector) connector = await createConnector(source, env, { tenant });
            const res = await syncFn(source, env, { tenant, connector, keepConnected: true });
            if (res.status === "auth_expired") break;
            backoffMs = 5000;
            if (stopped || controller.signal.aborted) break;
            if (typeof connector.idleOnce === "function") {
              await connector.idleOnce(idleTimeoutMs, { signal: controller.signal });
            } else {
              await sleep(Math.max(1, source.pollIntervalMinutes || 2) * 60000, controller.signal);
            }
          } catch {
            if (connector && typeof connector.disconnect === "function") {
              await connector.disconnect().catch(() => void 0);
              connector = null;
            }
            await sleep(backoffMs, controller.signal);
            backoffMs = Math.min(backoffMs * 2, 5 * 60 * 1000);
          }
        }
      } finally {
        controller.signal.removeEventListener("abort", onAbort);
        if (connector && typeof connector.disconnect === "function") {
          await connector.disconnect().catch(() => void 0);
        }
      }
    };

    const runJmapStream = async () => {
      let backoffMs = 5000;
      while (!stopped && !controller.signal.aborted) {
        try {
          const connector = await createConnector(source, env, { tenant });
          const res = await syncFn(source, env, { tenant, connector, keepConnected: true });
          if (res.status === "auth_expired") break;
          backoffMs = 5000;
          const streamed = typeof connector.streamEvents === "function"
            ? await connector.streamEvents(() => syncFn(source, env, { tenant, connector, keepConnected: true }), { signal: controller.signal })
            : false;
          if (!streamed) {
            await sleep(Math.max(1, source.pollIntervalMinutes || 2) * 60000, controller.signal);
          }
        } catch {
          await sleep(backoffMs, controller.signal);
          backoffMs = Math.min(backoffMs * 2, 5 * 60 * 1000);
        }
      }
    };

    const runRestPoller = async () => {
      const intervalMs = Math.max(1, Number(source.pollIntervalMinutes) || 2) * 60000;
      while (!stopped && !controller.signal.aborted) {
        try {
          const res = await syncFn(source, env, { tenant });
          if (res.status === "auth_expired") break;
        } catch {
          void 0;
        }
        await sleep(intervalMs, controller.signal);
      }
    };

    entry.done = source.connectorType === "imap"
      ? runImapIdle()
      : (source.connectorType === "jmap" ? runJmapStream() : runRestPoller());
    workers.set(key, entry);
  };

  const stopWorker = (key) => {
    const entry = workers.get(key);
    if (!entry) return;
    entry.controller.abort();
    workers.delete(key);
  };

  const reloadOnce = async () => {
    if (stopped) return;
    const activeKeys = new Set();
    const tenants = await listTenants(env).catch(() => []);
    for (const tenant of tenants) {
      const sources = await listSources(env, tenant).catch(() => []);
      for (const source of sources) {
        if (isSyncBlocked(source)) continue;
        const key = sourceKey(tenant, source.id);
        activeKeys.add(key);
        const signature = JSON.stringify([source.updatedAt, source.paused, source.status]);
        const existing = workers.get(key);
        if (existing && existing.signature === signature) continue;
        if (isSyncInFlight(tenant, source.id)) continue;
        if (existing) stopWorker(key);
        startWorker(tenant, source);
      }
    }
    for (const key of Array.from(workers.keys())) {
      if (!activeKeys.has(key)) stopWorker(key);
    }
  };

  const reload = async () => {
    if (activeReload) {
      reloadPending = true;
      await activeReload;
      return;
    }
    activeReload = (async () => {
      do {
        reloadPending = false;
        await reloadOnce();
      } while (reloadPending && !stopped);
    })();
    try {
      await activeReload;
    } finally {
      activeReload = null;
    }
  };

  return {
    async start() {
      stopped = false;
      await reload();
      refreshTimer = setInterval(() => { reload().catch(() => void 0); }, refreshIntervalMs);
      const handle = Object(refreshTimer);
      if (typeof handle.unref === "function") handle.unref();
    },
    reload,
    async stop() {
      stopped = true;
      if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
      const pending = [];
      for (const entry of workers.values()) {
        entry.controller.abort();
        pending.push(entry.done);
      }
      workers.clear();
      await Promise.allSettled(pending);
    },
    activeCount() {
      return workers.size;
    }
  };
}

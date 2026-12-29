import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { runScheduledUpdateCheck } from "../core/update-manager.js";

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_HOT_SWAPS = 5;
const DEFAULT_MAX_MEMORY_MB = 256;
const DEFAULT_KEEP_BUNDLES = 3;
const DEFAULT_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const RESTART_DELAY_MS = 150;

function parsePositiveInt(raw, fallback) {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : fallback;
}

function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0 ? num : fallback;
}

function sha256FileHex(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function atomicWrite(targetPath, data) {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, data);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function unrefTimer(timer) {
  const handle = Object(timer);
  if (typeof handle.unref === "function") handle.unref();
}

function readJsonOrNull(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveUpdateDir(env) {
  if (typeof env?.UPDATE_DIR === "string" && env.UPDATE_DIR.trim()) {
    return path.resolve(env.UPDATE_DIR.trim());
  }
  const backingFile = (typeof env?.SQLITE_FILE === "string" && env.SQLITE_FILE.trim())
    || (typeof env?.DATA_FILE === "string" && env.DATA_FILE.trim());
  if (backingFile) {
    return path.join(path.dirname(path.resolve(backingFile)), "updates");
  }
  return path.join(process.cwd(), ".pushin-updates");
}

export function isSupervisedProcess(env) {
  if (env?.UPDATE_RESTART_MODE === "exit") return true;
  if (existsSync("/.dockerenv")) return true;
  return Boolean(env?.INVOCATION_ID || env?.KUBERNETES_SERVICE_HOST || env?.pm_id !== undefined);
}

export function createNodeUpdateAdapter(options = {}) {
  const env = options.env || {};
  const updateDir = options.updateDir || resolveUpdateDir(env);
  const bundlesDir = path.join(updateDir, "bundles");
  const statePath = path.join(updateDir, "current.json");
  const fallbackModule = options.fallbackModule;
  const onBeforeSwap = typeof options.onBeforeSwap === "function" ? options.onBeforeSwap : null;
  const onRequestRestart = typeof options.onRequestRestart === "function" ? options.onRequestRestart : null;
  const memoryUsageFn = typeof options.memoryUsageFn === "function" ? options.memoryUsageFn : () => process.memoryUsage();
  const importModuleFn = typeof options.importModuleFn === "function"
    ? options.importModuleFn
    : (filePath, cacheBust) => import(`${pathToFileURL(filePath).href}?v=${encodeURIComponent(cacheBust)}`);

  const maxHotSwaps = parsePositiveInt(env.UPDATE_MAX_HOT_SWAPS, DEFAULT_MAX_HOT_SWAPS);
  const maxMemoryMb = parseNonNegativeInt(env.UPDATE_MAX_MEMORY_MB, DEFAULT_MAX_MEMORY_MB);
  const keepBundles = parsePositiveInt(env.UPDATE_KEEP_BUNDLES, DEFAULT_KEEP_BUNDLES);
  const rawMode = typeof env.UPDATE_RESTART_MODE === "string" ? env.UPDATE_RESTART_MODE.trim().toLowerCase() : "auto";
  const restartMode = ["auto", "exit", "respawn", "block"].includes(rawMode) ? rawMode : "auto";

  let activeModule = fallbackModule;
  let swapCount = 0;
  let operationChain = Promise.resolve();
  const runExclusive = (fn) => {
    const next = operationChain.then(fn, fn);
    operationChain = next.then(() => undefined, () => undefined);
    return next;
  };
  let state = readJsonOrNull(statePath) || { activeSha: "builtin", previousSha: null, history: {}, order: [], lastBootError: null };
  if (!state.history || typeof state.history !== "object") state.history = {};
  if (!Array.isArray(state.order)) state.order = [];

  const persistState = () => {
    atomicWrite(statePath, JSON.stringify(state, null, 2));
  };

  const getMemoryStatus = () => {
    const usage = memoryUsageFn() || { rss: 0, heapUsed: 0 };
    const rssMb = Math.round((Number(usage.rss || 0) / (1024 * 1024)) * 10) / 10;
    const heapUsedMb = Math.round((Number(usage.heapUsed || 0) / (1024 * 1024)) * 10) / 10;
    let limitReason = null;
    if (swapCount >= maxHotSwaps) limitReason = "max_hot_swaps";
    else if (maxMemoryMb > 0 && rssMb >= maxMemoryMb) limitReason = "memory_limit";
    return { rssMb, heapUsedMb, swapCount, maxHotSwaps, maxMemoryMb, limitReached: Boolean(limitReason), limitReason };
  };

  const pruneOldBundles = () => {
    if (!existsSync(bundlesDir)) return;
    const keepShas = new Set();
    if (FULL_SHA_RE.test(String(state.activeSha || ""))) keepShas.add(state.activeSha);
    if (FULL_SHA_RE.test(String(state.previousSha || ""))) keepShas.add(state.previousSha);
    const ordered = state.order.filter((sha) => FULL_SHA_RE.test(String(sha || "")));
    for (const sha of ordered.slice(-keepBundles)) keepShas.add(sha);
    for (const entry of readdirSync(bundlesDir)) {
      if (!entry.endsWith(".mjs")) continue;
      const sha = entry.slice(0, -4);
      if (!keepShas.has(sha)) {
        rmSync(path.join(bundlesDir, entry), { force: true });
        if (Object.prototype.hasOwnProperty.call(state.history, sha)) delete state.history[sha];
      }
    }
    state.order = ordered.filter((sha) => keepShas.has(sha));
  };

  const scheduleRestart = (reason, targetSha) => {
    if (restartMode === "block" || !onRequestRestart) return false;
    const supervised = restartMode === "exit" ? true : (restartMode === "respawn" ? false : isSupervisedProcess(env));
    const timer = setTimeout(() => {
      Promise.resolve(onRequestRestart({ reason, targetSha, supervised })).catch((err) => {
        console.error("Failed to restart after update:", err);
      });
    }, RESTART_DELAY_MS);
    unrefTimer(timer);
    return true;
  };

  const loadAndValidateBundle = async (bundlePath, cacheBust) => {
    const mod = await importModuleFn(bundlePath, cacheBust);
    if (!mod || typeof mod.handleRequest !== "function") {
      throw new Error("Downloaded bundle failed smoke check (missing handleRequest export).");
    }
    return mod;
  };

  const recordActivatedSha = (sha, sha256) => {
    if (state.activeSha && state.activeSha !== sha) state.previousSha = state.activeSha;
    state.activeSha = sha;
    if (sha256) state.history[sha] = { sha256, updatedAt: new Date().toISOString() };
    state.order = [...state.order.filter((item) => item !== sha), sha];
    state.lastBootError = null;
    pruneOldBundles();
    persistState();
  };

  const boot = async () => {
    const activeSha = String(state.activeSha || "builtin");
    if (!activeSha || activeSha === "builtin") return { loaded: "builtin" };
    const bundlePath = path.join(bundlesDir, `${activeSha}.mjs`);
    try {
      if (!FULL_SHA_RE.test(activeSha)) throw new Error("Invalid activeSha in current.json.");
      const expectedSha = state.history?.[activeSha]?.sha256 || "";
      if (!SHA256_RE.test(expectedSha)) throw new Error("Missing SHA-256 record for active bundle.");
      if (!existsSync(bundlePath)) throw new Error("Active bundle file is missing.");
      const actualSha = sha256FileHex(bundlePath);
      if (actualSha !== expectedSha) throw new Error("Active bundle SHA-256 verification failed.");
      activeModule = await loadAndValidateBundle(bundlePath, `${activeSha}-boot`);
      return { loaded: activeSha };
    } catch (err) {
      console.error(`Failed to boot overlay bundle "${activeSha}", falling back to builtin:`, err);
      activeModule = fallbackModule;
      state.activeSha = "builtin";
      state.lastBootError = err instanceof Error ? err.message : String(err);
      persistState();
      return { loaded: "builtin", fallbackReason: state.lastBootError };
    }
  };

  const adapter = {
    runtime: "node",
    artifactTarget: "node",
    supportsRollback: true,
    supportsDynamicSchedule: false,
    getMissingCredentials() {
      return [];
    },
    isConfigured() {
      return true;
    },
    getDashboardUrl() {
      return null;
    },
    getCliFallback(repo) {
      return `Pull the latest release from https://github.com/${repo}/releases/tag/latest or rebuild your container.`;
    },
    getTelemetry() {
      return {
        updateDir,
        activeSha: state.activeSha || "builtin",
        previousSha: state.previousSha || null,
        lastBootError: state.lastBootError || null,
        restartMode,
        supervised: isSupervisedProcess(env),
        memory: getMemoryStatus()
      };
    },
    apply({ manifest, artifact }) {
      return runExclusive(async () => {
        const sha = String(manifest?.commitSha || "").toLowerCase();
        if (!FULL_SHA_RE.test(sha)) throw Object.assign(new Error("Invalid target commitSha."), { statusCode: 422 });
        const expectedHash = String(artifact?.sha256 || "").toLowerCase();
        if (!SHA256_RE.test(expectedHash)) throw Object.assign(new Error("Invalid artifact SHA-256."), { statusCode: 422 });
        mkdirSync(bundlesDir, { recursive: true });
        const bundlePath = path.join(bundlesDir, `${sha}.mjs`);
        atomicWrite(bundlePath, artifact.bytes);
        const writtenHash = sha256FileHex(bundlePath);
        if (writtenHash !== expectedHash) {
          rmSync(bundlePath, { force: true });
          throw Object.assign(new Error("Written bundle failed SHA-256 verification."), { statusCode: 500 });
        }

        const preMemory = getMemoryStatus();
        if (preMemory.limitReached) {
          recordActivatedSha(sha, expectedHash);
          const restartScheduled = scheduleRestart(preMemory.limitReason, sha);
          return {
            applied: true,
            mode: restartScheduled ? "node-restart" : "node-staged",
            targetSha: sha,
            restartRequired: true,
            restartScheduled,
            restartReason: preMemory.limitReason,
            memory: preMemory
          };
        }

        let nextMod;
        try {
          nextMod = await loadAndValidateBundle(bundlePath, `${sha}-${Date.now()}`);
        } catch (err) {
          rmSync(bundlePath, { force: true });
          throw err;
        }
        if (onBeforeSwap) await onBeforeSwap();
        activeModule = nextMod;
        swapCount += 1;
        recordActivatedSha(sha, expectedHash);
        const postMemory = getMemoryStatus();
        const postCap = maxMemoryMb > 0 ? Math.ceil(maxMemoryMb * 1.25) : 0;
        const restartScheduled = postCap > 0 && postMemory.rssMb >= postCap
          ? scheduleRestart("memory_limit_post_swap", sha)
          : false;
        return {
          applied: true,
          mode: "node-hotswap",
          targetSha: sha,
          restartRequired: restartScheduled,
          restartScheduled,
          memory: postMemory
        };
      });
    },
    rollback() {
      return runExclusive(async () => {
        const prevSha = String(state.previousSha || "");
        if (!prevSha) throw Object.assign(new Error("No previous version recorded for rollback."), { statusCode: 409 });
        if (prevSha === "builtin") {
          if (onBeforeSwap) await onBeforeSwap();
          activeModule = fallbackModule;
          recordActivatedSha("builtin", null);
          return { rolledBack: true, mode: "node-builtin", targetSha: "builtin", memory: getMemoryStatus() };
        }
        if (!FULL_SHA_RE.test(prevSha)) throw Object.assign(new Error("Invalid previous version SHA."), { statusCode: 409 });
        const bundlePath = path.join(bundlesDir, `${prevSha}.mjs`);
        const expectedHash = state.history?.[prevSha]?.sha256 || "";
        if (!existsSync(bundlePath) || !SHA256_RE.test(expectedHash) || sha256FileHex(bundlePath) !== expectedHash) {
          throw Object.assign(new Error("Previous bundle is missing or failed integrity verification."), { statusCode: 409 });
        }
        const preMemory = getMemoryStatus();
        if (preMemory.limitReached) {
          recordActivatedSha(prevSha, expectedHash);
          const restartScheduled = scheduleRestart(preMemory.limitReason, prevSha);
          return {
            rolledBack: true,
            mode: restartScheduled ? "node-restart" : "node-staged",
            targetSha: prevSha,
            restartRequired: true,
            restartScheduled,
            restartReason: preMemory.limitReason,
            memory: preMemory
          };
        }
        const prevMod = await loadAndValidateBundle(bundlePath, `${prevSha}-rb-${Date.now()}`);
        if (onBeforeSwap) await onBeforeSwap();
        activeModule = prevMod;
        swapCount += 1;
        recordActivatedSha(prevSha, expectedHash);
        return { rolledBack: true, mode: "node-hotswap", targetSha: prevSha, memory: getMemoryStatus() };
      });
    }
  };

  return {
    adapter,
    boot,
    getActiveModule: () => activeModule,
    getMemoryStatus,
    getState: () => ({ ...state })
  };
}

export function startNodeAutoUpdateScheduler(runtimeEnv, options = {}) {
  if (runtimeEnv?.DISABLE_UPDATE_CHECK === "true" || runtimeEnv?.DISABLE_UPDATE_CHECK === "1") {
    return { stop() {} };
  }
  const intervalMs = parsePositiveInt(options.intervalMs, DEFAULT_CHECK_INTERVAL_MS);
  const timer = setInterval(() => {
    runScheduledUpdateCheck(runtimeEnv, { respectCadence: true }).catch((err) => {
      console.error("Node auto-update check failed:", err);
    });
  }, intervalMs);
  unrefTimer(timer);
  return {
    stop() {
      clearInterval(timer);
    }
  };
}

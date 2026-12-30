import { resolveStore } from "./store.js";
import { getCurrentBuildInfo } from "./build-info.js";
import { getErrorMessage } from "./errors.js";
import { getStoredUpdateCredentials, resolveEffectiveCredentials } from "./update-store.js";
import { resolveUpdateAdapter } from "./update-adapters.js";

export const EMAIL_SYNC_CRON = "*/2 * * * *";
export const REQUIRED_WORKER_CRONS = Object.freeze([EMAIL_SYNC_CRON]);
export const UPDATE_PROVISION_KEY = "system:update:provision";
export const PROVISION_RETRY_MS = 15 * 60 * 1000;

function buildProvisionResult(status, details = {}) {
  return { status, missingCredentials: [], error: null, ...details };
}

function recordedCrons(record) {
  return Array.isArray(record?.crons) ? record.crons : [];
}

function hasProvisionedAll(record) {
  return REQUIRED_WORKER_CRONS.every((cron) => recordedCrons(record).includes(cron));
}

function isBackingOff(record, nowMs) {
  const elapsed = nowMs - Number(record?.failedAt);
  return Number.isFinite(elapsed) && Boolean(record?.failedAt) && elapsed >= 0 && elapsed < PROVISION_RETRY_MS;
}

async function saveProvisionRecord(store, record) {
  try {
    await store.putJson(UPDATE_PROVISION_KEY, record);
  } catch (err) {
    console.error("Failed to save cron provisioning state:", getErrorMessage(err));
  }
}

export async function provisionWorkerCrons(env, options = {}) {
  const nowMs = typeof options.now === "number" ? options.now : Date.now();
  let store = null;
  let record = null;
  let recordLoaded = false;
  try {
    if (!options.installing && !getCurrentBuildInfo(env).tracked) return buildProvisionResult("not_applicable");
    store = resolveStore(env);
    const { nativeAdapter } = resolveUpdateAdapter(env, {});
    if (!store || !nativeAdapter.supportsDynamicSchedule || typeof nativeAdapter.syncSchedule !== "function") {
      return buildProvisionResult("not_applicable");
    }
    record = await store.getJson(UPDATE_PROVISION_KEY);
    recordLoaded = true;
    const firedCron = String(options.firedCron || "");
    if (REQUIRED_WORKER_CRONS.includes(firedCron) && !recordedCrons(record).includes(firedCron)) {
      record = { ...record, crons: [...recordedCrons(record), firedCron] };
      await saveProvisionRecord(store, record);
    }
    if (!options.force && hasProvisionedAll(record)) return buildProvisionResult("ready");
    if (options.background && isBackingOff(record, nowMs)) {
      return buildProvisionResult("failed", { error: record.error || null });
    }

    const stored = await getStoredUpdateCredentials(env);
    const creds = resolveEffectiveCredentials(env, stored, options.ephemeralCredentials);
    const missingCredentials = nativeAdapter.getMissingCredentials?.(creds) || [];
    if (missingCredentials.length > 0) {
      return hasProvisionedAll(record)
        ? buildProvisionResult("ready")
        : buildProvisionResult("needs_credentials", { missingCredentials });
    }
    for (const cron of REQUIRED_WORKER_CRONS) {
      await nativeAdapter.syncSchedule({ enabled: true, cron, previousCron: null, creds, fetchFn: options.fetchFn });
    }
    if (!hasProvisionedAll(record)) await saveProvisionRecord(store, { crons: [...REQUIRED_WORKER_CRONS] });
    return buildProvisionResult("ready");
  } catch (err) {
    const error = getErrorMessage(err);
    if (options.background) {
      console.error("Cron provisioning failed:", error);
      if (store && recordLoaded) await saveProvisionRecord(store, { crons: recordedCrons(record), failedAt: nowMs, error });
    }
    return buildProvisionResult(hasProvisionedAll(record) ? "unverified" : "failed", { error });
  }
}

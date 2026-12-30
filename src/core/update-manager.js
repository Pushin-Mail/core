import { getCurrentBuildInfo, matchesCommitSha } from "./build-info.js";
import { resolveUpdateRepo, resolveTrustedPublicKeys } from "./update-keys.js";
import {
  MAX_MANIFEST_BYTES,
  buildReleaseAssetUrl,
  fetchAndVerifyArtifact,
  readResponseBytesWithLimit,
  verifyManifestSignature
} from "./update-verify.js";
import {
  CADENCE_PRESETS,
  getMaskedCredentialSummary,
  getStoredUpdateCredentials,
  getUpdateConfig,
  getUpdateState,
  resolveEffectiveCredentials,
  saveUpdateConfig,
  saveUpdateState
} from "./update-store.js";
import { resolveUpdateAdapter } from "./update-adapters.js";
import { provisionWorkerCrons } from "./update-provision.js";
import { dispatchNotifications, getSettings } from "./settings.js";
import { getErrorMessage } from "./errors.js";

export const UPDATE_CACHE_TTL_MS = 15 * 60 * 1000;

function isCheckDisabled(env) {
  return env?.DISABLE_UPDATE_CHECK === "true" || env?.DISABLE_UPDATE_CHECK === "1";
}

function buildCompareUrl(repo, current, latest) {
  if (!latest?.commitSha) return `https://github.com/${repo}/releases/tag/latest`;
  if (current?.tracked && current?.commitSha && !matchesCommitSha(current.commitSha, latest.commitSha)) {
    return `https://github.com/${repo}/compare/${current.commitSha}...${latest.commitSha}`;
  }
  return `https://github.com/${repo}/commit/${latest.commitSha}`;
}

function buildAdapterSummary(nativeAdapter, effectiveAdapter, adapterMode, creds, repo) {
  const telemetry = typeof effectiveAdapter.getTelemetry === "function"
    ? effectiveAdapter.getTelemetry()
    : null;
  return {
    runtime: nativeAdapter.runtime,
    mode: adapterMode,
    configured: effectiveAdapter.isConfigured(creds),
    missingCredentials: effectiveAdapter.getMissingCredentials ? effectiveAdapter.getMissingCredentials(creds) : [],
    supportsRollback: Boolean(effectiveAdapter.supportsRollback),
    supportsDynamicSchedule: Boolean(nativeAdapter.supportsDynamicSchedule),
    dashboardUrl: effectiveAdapter.getDashboardUrl ? effectiveAdapter.getDashboardUrl(creds) : null,
    cliFallback: effectiveAdapter.getCliFallback ? effectiveAdapter.getCliFallback(repo) : `npx --yes github:${repo}`,
    telemetry
  };
}

async function safeSaveState(env, patch) {
  try {
    return await saveUpdateState(env, patch);
  } catch {
    return null;
  }
}

async function shouldNotifyOnError(env) {
  try {
    return (await getSettings(env)).notifyOnError !== false;
  } catch {
    return true;
  }
}

async function safeNotify(env, payload) {
  try {
    await dispatchNotifications(env, payload);
  } catch (err) {
    console.error("Failed to dispatch update notification:", getErrorMessage(err));
  }
}

async function fetchAndVerifyLatestManifest(env, options = {}) {
  const repo = resolveUpdateRepo(env);
  const trustedKeys = resolveTrustedPublicKeys(env);
  const fetchFn = typeof options.fetchFn === "function" ? options.fetchFn : fetch;
  const manifestUrl = buildReleaseAssetUrl(repo, "latest", "manifest.json");
  let rawManifest;
  try {
    const res = await fetchFn(manifestUrl, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      return {
        ok: false,
        signatureValid: false,
        manifest: null,
        repo,
        manifestUrl,
        error: `Failed to fetch update manifest (HTTP ${res.status}).`
      };
    }
    const manifestBytes = await readResponseBytesWithLimit(res, MAX_MANIFEST_BYTES, "manifest.json");
    rawManifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  } catch (err) {
    return {
      ok: false,
      signatureValid: false,
      manifest: null,
      repo,
      manifestUrl,
      error: `Update check unavailable: ${getErrorMessage(err)}`
    };
  }
  const verified = await verifyManifestSignature(rawManifest, { expectedRepo: repo, trustedKeys });
  if (!verified.valid || !verified.manifest) {
    return {
      ok: false,
      signatureValid: false,
      manifest: null,
      repo,
      manifestUrl,
      error: verified.error || "Update manifest verification failed."
    };
  }
  return {
    ok: true,
    signatureValid: true,
    manifest: verified.manifest,
    repo,
    manifestUrl,
    error: null
  };
}

export async function checkForUpdates(env, options = {}) {
  const force = Boolean(options.force);
  const nowMs = typeof options.now === "number" ? options.now : Date.now();
  const current = getCurrentBuildInfo(env);
  const repo = resolveUpdateRepo(env);
  const config = await getUpdateConfig(env);
  const state = await getUpdateState(env);
  const stored = await getStoredUpdateCredentials(env);
  const creds = resolveEffectiveCredentials(env, stored, options.ephemeralCredentials);
  const { nativeAdapter, effectiveAdapter, adapterMode } = resolveUpdateAdapter(env, creds);
  const disabled = isCheckDisabled(env);

  let checkRecord;
  if (disabled && !force) {
    checkRecord = {
      checkedAt: null,
      repo,
      signatureValid: false,
      verificationError: null,
      latest: null,
      fetchError: null,
      disabled: true
    };
  } else {
    const cached = state.cachedCheck;
    const cacheAge = cached?.checkedAt ? nowMs - Date.parse(cached.checkedAt) : Infinity;
    if (!force && cached && cached.repo === repo && Number.isFinite(cacheAge) && cacheAge >= 0 && cacheAge < UPDATE_CACHE_TTL_MS) {
      checkRecord = cached;
    } else {
      const fetched = await fetchAndVerifyLatestManifest(env, { fetchFn: options.fetchFn });
      checkRecord = {
        checkedAt: new Date(nowMs).toISOString(),
        repo,
        signatureValid: fetched.signatureValid,
        verificationError: fetched.signatureValid ? null : fetched.error,
        latest: fetched.manifest ? {
          version: fetched.manifest.version,
          commitSha: fetched.manifest.commitSha,
          shortSha: fetched.manifest.shortSha,
          commitMessage: fetched.manifest.commitMessage,
          builtAt: fetched.manifest.builtAt,
          releaseTag: fetched.manifest.releaseTag,
          keyId: fetched.manifest.keyId
        } : null,
        fetchError: !fetched.ok && !fetched.manifest ? fetched.error : null,
        disabled: false
      };
      await safeSaveState(env, { cachedCheck: checkRecord });
    }
  }

  const provisioning = await provisionWorkerCrons(env, {
    force,
    ephemeralCredentials: options.ephemeralCredentials,
    fetchFn: options.fetchFn
  });
  const latest = checkRecord.latest || null;
  const updateAvailable = Boolean(
    checkRecord.signatureValid && latest?.commitSha && (!current.tracked || !matchesCommitSha(current.commitSha, latest.commitSha))
  );
  return {
    current,
    latest,
    repo,
    disabled: Boolean(checkRecord.disabled),
    checkedAt: checkRecord.checkedAt || null,
    signatureValid: Boolean(checkRecord.signatureValid),
    verificationError: checkRecord.verificationError || null,
    updateAvailable,
    compareUrl: latest ? buildCompareUrl(repo, current, latest) : `https://github.com/${repo}/releases/tag/latest`,
    config,
    cadences: CADENCE_PRESETS,
    state: {
      lastAutoCheckAt: state.lastAutoCheckAt,
      lastAppliedSha: state.lastAppliedSha,
      lastAppliedAt: state.lastAppliedAt,
      lastFailedSha: state.lastFailedSha,
      lastError: state.lastError,
      lastFailedAt: state.lastFailedAt
    },
    adapter: buildAdapterSummary(nativeAdapter, effectiveAdapter, adapterMode, creds, repo),
    provisioning,
    credentials: getMaskedCredentialSummary(env, stored)
  };
}

export async function applyUpdate(env, options = {}) {
  const source = options.source === "auto" ? "auto" : "manual";
  const force = Boolean(options.force);
  const nowMs = typeof options.now === "number" ? options.now : Date.now();
  const current = getCurrentBuildInfo(env);
  const fetched = await fetchAndVerifyLatestManifest(env, { fetchFn: options.fetchFn });
  if (!fetched.ok || !fetched.manifest) {
    throw Object.assign(new Error(fetched.error || "Update manifest verification failed."), { statusCode: 422 });
  }
  const manifest = fetched.manifest;
  if (!force && current.tracked && matchesCommitSha(current.commitSha, manifest.commitSha)) {
    return { applied: false, alreadyUpToDate: true, current, latest: manifest };
  }
  if (source === "auto") {
    const latestState = await getUpdateState(env);
    if (latestState.lastFailedSha && latestState.lastFailedSha === manifest.commitSha) {
      return { skipped: true, applied: false, reason: "circuit_breaker", failedSha: latestState.lastFailedSha };
    }
  }

  const config = await getUpdateConfig(env);
  const stored = await getStoredUpdateCredentials(env);
  const creds = resolveEffectiveCredentials(env, stored, options.ephemeralCredentials);
  const { effectiveAdapter } = resolveUpdateAdapter(env, creds);
  if (!effectiveAdapter.isConfigured(creds)) {
    const missing = effectiveAdapter.getMissingCredentials ? effectiveAdapter.getMissingCredentials(creds) : [];
    throw Object.assign(
      new Error(`Update credentials are not configured${missing.length ? `: ${missing.join(", ")}` : "."}`),
      { statusCode: 400 }
    );
  }

  try {
    const artifact = effectiveAdapter.artifactTarget
      ? await fetchAndVerifyArtifact(manifest, effectiveAdapter.artifactTarget, { repo: fetched.repo, fetchFn: options.fetchFn })
      : null;
    const result = await effectiveAdapter.apply({ manifest, artifact, creds, env, fetchFn: options.fetchFn, repo: fetched.repo });
    const provisioning = await provisionWorkerCrons(env, {
      installing: true,
      force: true,
      ephemeralCredentials: options.ephemeralCredentials,
      fetchFn: options.fetchFn
    });
    await safeSaveState(env, {
      lastAppliedSha: manifest.commitSha,
      lastAppliedAt: new Date(nowMs).toISOString(),
      lastFailedSha: null,
      lastError: null,
      lastFailedAt: null
    });
    if (source === "auto" && config.notifyOnSuccess) {
      await safeNotify(env, {
        title: "Pushin Mail Updated",
        message: `Auto-updated to ${manifest.shortSha}${manifest.commitMessage ? `: ${manifest.commitMessage}` : ""}`,
        priority: 0,
        accountType: "AUTOMATED"
      });
    }
    return { ...result, provisioning, applied: true, alreadyUpToDate: false, current, latest: manifest };
  } catch (err) {
    const message = getErrorMessage(err);
    if (source === "auto") {
      await safeSaveState(env, {
        lastFailedSha: manifest.commitSha,
        lastError: message,
        lastFailedAt: new Date(nowMs).toISOString()
      });
      if (await shouldNotifyOnError(env)) {
        await safeNotify(env, {
          title: "Pushin Mail Auto-Update Failed",
          message: `Failed updating to ${manifest.shortSha}: ${message}`,
          priority: 1,
          accountType: "AUTOMATED"
        });
      }
    }
    throw err;
  }
}

async function pauseAutoUpdate(env) {
  try {
    if (!(await getUpdateConfig(env)).autoUpdate) return false;
    await saveUpdateConfig(env, { autoUpdate: false });
    return true;
  } catch (err) {
    console.error("Failed to pause auto-update after rollback:", getErrorMessage(err));
    return false;
  }
}

export async function rollbackUpdate(env, options = {}) {
  const stored = await getStoredUpdateCredentials(env);
  const creds = resolveEffectiveCredentials(env, stored, options.ephemeralCredentials);
  const { effectiveAdapter } = resolveUpdateAdapter(env, creds);
  if (!effectiveAdapter.supportsRollback) {
    return {
      rolledBack: false,
      supported: false,
      dashboardUrl: effectiveAdapter.getDashboardUrl ? effectiveAdapter.getDashboardUrl(creds) : null
    };
  }
  if (!effectiveAdapter.isConfigured(creds)) {
    const missing = effectiveAdapter.getMissingCredentials ? effectiveAdapter.getMissingCredentials(creds) : [];
    throw Object.assign(
      new Error(`Update credentials are not configured${missing.length ? `: ${missing.join(", ")}` : "."}`),
      { statusCode: 400 }
    );
  }
  const result = await effectiveAdapter.rollback({ creds, env, fetchFn: options.fetchFn });
  await safeSaveState(env, { lastError: null, lastFailedAt: null });
  return { ...result, autoUpdatePaused: result.rolledBack ? await pauseAutoUpdate(env) : false };
}

export async function updateAutoUpdateConfig(env, patch, options = {}) {
  const currentConfig = await getUpdateConfig(env);
  const autoUpdate = patch?.autoUpdate !== undefined ? Boolean(patch.autoUpdate) : currentConfig.autoUpdate;
  const cadence = patch?.cadence !== undefined ? String(patch.cadence) : currentConfig.cadence;
  if (!Object.prototype.hasOwnProperty.call(CADENCE_PRESETS, cadence)) {
    throw Object.assign(new Error(`Invalid cadence "${cadence}". Expected 6h, daily, or weekly.`), { statusCode: 400 });
  }
  const notifyOnSuccess = patch?.notifyOnSuccess !== undefined ? Boolean(patch.notifyOnSuccess) : currentConfig.notifyOnSuccess;
  const stored = await getStoredUpdateCredentials(env);
  const creds = resolveEffectiveCredentials(env, stored, options.ephemeralCredentials);
  const { nativeAdapter } = resolveUpdateAdapter(env, creds);

  let managedCron = currentConfig.managedCron;
  if (nativeAdapter.supportsDynamicSchedule && typeof nativeAdapter.syncSchedule === "function") {
    const nextCron = CADENCE_PRESETS[cadence].cron;
    const needsSync = autoUpdate !== currentConfig.autoUpdate || (autoUpdate && nextCron !== currentConfig.managedCron);
    if (needsSync) {
      await nativeAdapter.syncSchedule({
        enabled: autoUpdate,
        cron: nextCron,
        previousCron: currentConfig.managedCron,
        creds,
        fetchFn: options.fetchFn
      });
      managedCron = autoUpdate ? nextCron : null;
    }
  }
  return saveUpdateConfig(env, { autoUpdate, cadence, notifyOnSuccess, managedCron });
}

export async function runScheduledUpdateCheck(env, options = {}) {
  if (isCheckDisabled(env)) return { skipped: true, reason: "disabled" };
  const nowMs = typeof options.now === "number" ? options.now : Date.now();
  const config = await getUpdateConfig(env);
  if (!config.autoUpdate) return { skipped: true, reason: "disabled" };
  const state = await getUpdateState(env);
  if (options.respectCadence && state.lastAutoCheckAt) {
    const elapsed = nowMs - Date.parse(state.lastAutoCheckAt);
    const interval = CADENCE_PRESETS[config.cadence]?.intervalMs || CADENCE_PRESETS.daily.intervalMs;
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < interval) {
      return { skipped: true, reason: "not_due" };
    }
  }
  await safeSaveState(env, { lastAutoCheckAt: new Date(nowMs).toISOString() });
  const check = await checkForUpdates(env, { force: true, fetchFn: options.fetchFn, now: nowMs });
  if (!check.signatureValid) {
    await safeSaveState(env, {
      lastError: check.verificationError || "Manifest signature verification failed.",
      lastFailedAt: new Date(nowMs).toISOString()
    });
    return { skipped: true, reason: "verification_failed", error: check.verificationError };
  }
  if (!check.updateAvailable) return { skipped: true, reason: "up_to_date" };
  if (state.lastFailedSha && check.latest?.commitSha === state.lastFailedSha) {
    return { skipped: true, reason: "circuit_breaker", failedSha: state.lastFailedSha };
  }
  return applyUpdate(env, { source: "auto", fetchFn: options.fetchFn, now: nowMs });
}

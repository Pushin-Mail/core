export const BUILD_INFO = Object.freeze({
  version: "1.0.0",
  commitSha: "__PUSHIN_BUILD_COMMIT_SHA__",
  builtAt: "__PUSHIN_BUILD_TIMESTAMP__",
  bundleTarget: "__PUSHIN_BUILD_TARGET__"
});

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const ENV_SHA_RE = /^[0-9a-f]{7,40}$/i;

function normalizeOptionalString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("__PUSHIN_BUILD_")) return null;
  return trimmed;
}

export function getCurrentBuildInfo(env) {
  const stampedSha = normalizeOptionalString(BUILD_INFO.commitSha);
  if (stampedSha && FULL_SHA_RE.test(stampedSha)) {
    const commitSha = stampedSha.toLowerCase();
    const shortSha = commitSha.slice(0, 7);
    return {
      tracked: true,
      version: BUILD_INFO.version,
      commitSha,
      shortSha,
      builtAt: normalizeOptionalString(BUILD_INFO.builtAt),
      bundleTarget: normalizeOptionalString(BUILD_INFO.bundleTarget),
      label: shortSha,
      source: "bundle"
    };
  }

  const rawEnvSha = normalizeOptionalString(
    env?.BUILD_COMMIT_SHA || env?.VERCEL_GIT_COMMIT_SHA || env?.GIT_COMMIT_SHA
  );
  if (rawEnvSha && ENV_SHA_RE.test(rawEnvSha)) {
    const commitSha = rawEnvSha.toLowerCase();
    const shortSha = commitSha.slice(0, 7);
    return {
      tracked: true,
      version: BUILD_INFO.version,
      commitSha,
      shortSha,
      builtAt: normalizeOptionalString(env?.BUILD_TIMESTAMP),
      bundleTarget: null,
      label: shortSha,
      source: "env"
    };
  }

  return {
    tracked: false,
    version: BUILD_INFO.version,
    commitSha: null,
    shortSha: null,
    builtAt: null,
    bundleTarget: null,
    label: "Untracked (source deploy)",
    source: "source"
  };
}

export function matchesCommitSha(currentSha, latestSha) {
  const current = typeof currentSha === "string" ? currentSha.trim().toLowerCase() : "";
  const latest = typeof latestSha === "string" ? latestSha.trim().toLowerCase() : "";
  if (!current || !latest) return false;
  if (current === latest) return true;
  if (ENV_SHA_RE.test(current) && current.length < 40 && FULL_SHA_RE.test(latest)) {
    return latest.startsWith(current);
  }
  return false;
}

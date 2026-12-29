export const DEFAULT_UPDATE_REPO = "Pushin-Mail/core";

export const PINNED_UPDATE_PUBLIC_KEYS = Object.freeze({
  "main-202612": "MCowBQYDK2VwAyEAhOySAjzCkyoxiGsdLMgpeYzxRga0CqHigEvw1DyMcMw="
});

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeRepo(repo) {
  if (!REPO_RE.test(repo)) return false;
  const parts = repo.split("/");
  return parts.length === 2 && parts[0] !== "." && parts[0] !== ".." && parts[1] !== "." && parts[1] !== "..";
}

export function resolveUpdateRepo(env) {
  const raw = env?.UPDATE_REPO;
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_UPDATE_REPO;
  const trimmed = raw.trim();
  if (!isSafeRepo(trimmed)) {
    throw new Error(`Invalid UPDATE_REPO "${trimmed}". Expected "owner/repo".`);
  }
  return trimmed;
}

export function resolveTrustedPublicKeys(env) {
  const raw = env?.UPDATE_PUBLIC_KEYS;
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return { ...PINNED_UPDATE_PUBLIC_KEYS };
  }

  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Invalid UPDATE_PUBLIC_KEYS: expected JSON object mapping keyId to SPKI base64 public key.");
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid UPDATE_PUBLIC_KEYS: expected plain object mapping keyId to SPKI base64 public key.");
  }

  const keys = Object.create(null);
  for (const [keyId, value] of Object.entries(parsed)) {
    const trimmedKeyId = keyId.trim();
    if (FORBIDDEN_KEYS.has(trimmedKeyId) || !trimmedKeyId) {
      throw new Error("Invalid UPDATE_PUBLIC_KEYS: invalid keyId.");
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Invalid UPDATE_PUBLIC_KEYS: public key for "${trimmedKeyId}" must be a non-empty string.`);
    }
    keys[trimmedKeyId] = value.trim();
  }
  return keys;
}

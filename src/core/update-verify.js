export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const RELEASE_TAG_RE = /^[A-Za-z0-9._-]+$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ARTIFACT_FILE_RE = /^[a-z0-9][a-z0-9._-]{0,63}\.mjs$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SIGNING_PREFIX = "pushin-mail-core-manifest-v1\n";

function isSafePathSegment(segment) {
  return Boolean(segment && segment !== "." && segment !== "..");
}

function isSafeRepo(repo) {
  if (!REPO_RE.test(repo)) return false;
  const [owner, name] = repo.split("/");
  return isSafePathSegment(owner) && isSafePathSegment(name);
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function constantTimeEqualHex(left, right) {
  const a = String(left || "").toLowerCase();
  const b = String(right || "").toLowerCase();
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function base64ToBytes(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodePemOrBase64Key(rawKey, headerLabel) {
  const cleaned = String(rawKey || "")
    .replace(new RegExp(`-----BEGIN ${headerLabel}-----`, "g"), "")
    .replace(new RegExp(`-----END ${headerLabel}-----`, "g"), "")
    .replace(/\s+/g, "");
  if (!cleaned) throw new Error(`Missing ${headerLabel} key material.`);
  return base64ToBytes(cleaned);
}

function toArrayBufferBytes(input) {
  const source = input instanceof Uint8Array
    ? input
    : (input instanceof ArrayBuffer ? new Uint8Array(input) : new TextEncoder().encode(String(input)));
  const out = new Uint8Array(new ArrayBuffer(source.byteLength));
  out.set(source);
  return out;
}

export function decodeSpkiKey(rawKey) {
  return decodePemOrBase64Key(rawKey, "PUBLIC KEY");
}

function decodePkcs8Key(rawKey) {
  return decodePemOrBase64Key(rawKey, "PRIVATE KEY");
}

export function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
  }
  return `{${pairs.join(",")}}`;
}

export function buildManifestSigningPayload(manifest) {
  if (!isPlainObject(manifest)) throw new Error("Manifest must be a plain object.");
  const unsigned = {};
  for (const [key, val] of Object.entries(manifest)) {
    if (key === "signature" || val === undefined) continue;
    unsigned[key] = val;
  }
  return toArrayBufferBytes(`${SIGNING_PREFIX}${canonicalStringify(unsigned)}`);
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBufferBytes(bytes));
  const out = new Uint8Array(digest);
  let hex = "";
  for (const byte of out) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export async function signManifestWithPrivateKey(unsignedManifest, pkcs8Key) {
  const keyBytes = decodePkcs8Key(pkcs8Key);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes,
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  const payload = buildManifestSigningPayload(unsignedManifest);
  const sig = await crypto.subtle.sign("Ed25519", cryptoKey, payload);
  return bytesToBase64(new Uint8Array(sig));
}

function normalizeArtifacts(rawArtifacts) {
  if (!isPlainObject(rawArtifacts)) return null;
  const entries = Object.entries(rawArtifacts);
  if (entries.length === 0) return null;
  const normalized = Object.create(null);
  for (const [target, info] of entries) {
    if (!target || FORBIDDEN_KEYS.has(target) || !isPlainObject(info)) return null;
    const file = typeof info.file === "string" ? info.file.trim() : "";
    const sha256 = typeof info.sha256 === "string" ? info.sha256.trim().toLowerCase() : "";
    const size = Number(info.size);
    if (!ARTIFACT_FILE_RE.test(file)) return null;
    if (!SHA256_RE.test(sha256)) return null;
    if (!Number.isInteger(size) || size <= 0 || size > MAX_BUNDLE_BYTES) return null;
    normalized[target] = { file, sha256, size };
  }
  return normalized;
}

function validateManifestShape(manifest, expectedRepo) {
  if (!isPlainObject(manifest)) return { error: "Update manifest must be a JSON object." };
  if (manifest.schemaVersion !== 1) return { error: "Unsupported update manifest schemaVersion." };
  if (manifest.repo !== expectedRepo) {
    return { error: `Manifest repository "${String(manifest.repo || "")}" does not match expected "${expectedRepo}".` };
  }
  const commitSha = typeof manifest.commitSha === "string" ? manifest.commitSha.trim().toLowerCase() : "";
  if (!FULL_SHA_RE.test(commitSha)) return { error: "Manifest commitSha must be a 40-char hex SHA." };
  const releaseTag = typeof manifest.releaseTag === "string" ? manifest.releaseTag.trim() : "";
  if (!RELEASE_TAG_RE.test(releaseTag) || !isSafePathSegment(releaseTag)) return { error: "Manifest releaseTag contains invalid characters." };
  const keyId = typeof manifest.keyId === "string" ? manifest.keyId.trim() : "";
  if (!keyId) return { error: "Manifest keyId is missing." };
  const signature = typeof manifest.signature === "string" ? manifest.signature.trim() : "";
  if (!signature) return { error: "Manifest signature is missing (unsigned manifests are rejected)." };
  const artifacts = normalizeArtifacts(manifest.artifacts);
  if (!artifacts) return { error: "Manifest artifacts are missing or invalid." };
  return {
    manifest: {
      schemaVersion: 1,
      repo: expectedRepo,
      releaseTag,
      version: typeof manifest.version === "string" ? manifest.version.trim() : "1.0.0",
      commitSha,
      shortSha: typeof manifest.shortSha === "string" && manifest.shortSha.trim()
        ? manifest.shortSha.trim().toLowerCase()
        : commitSha.slice(0, 7),
      commitMessage: typeof manifest.commitMessage === "string" ? manifest.commitMessage.trim().slice(0, 240) : "",
      builtAt: typeof manifest.builtAt === "string" ? manifest.builtAt.trim() : "",
      keyId,
      artifacts,
      signature
    }
  };
}

export async function verifyManifestSignature(manifest, options = {}) {
  const expectedRepo = options.expectedRepo || "";
  const trustedKeys = options.trustedKeys;
  const shaped = validateManifestShape(manifest, expectedRepo);
  if (shaped.error || !shaped.manifest) {
    return { valid: false, error: shaped.error || "Invalid manifest." };
  }
  const normalized = shaped.manifest;
  if (!trustedKeys || typeof trustedKeys !== "object" || !Object.prototype.hasOwnProperty.call(trustedKeys, normalized.keyId)) {
    return {
      valid: false,
      error: `No trusted Ed25519 public key configured for keyId "${normalized.keyId}". Run "npm run update:keygen" and configure src/core/update-keys.js (or UPDATE_PUBLIC_KEYS).`
    };
  }
  let sigBytes;
  let keyBytes;
  try {
    sigBytes = base64ToBytes(normalized.signature);
    keyBytes = decodeSpkiKey(trustedKeys[normalized.keyId]);
  } catch {
    return { valid: false, error: "Invalid base64 encoding in manifest signature or public key." };
  }
  if (sigBytes.byteLength !== 64) {
    return { valid: false, error: "Manifest signature must be a 64-byte Ed25519 signature." };
  }
  let valid;
  try {
    const pubKey = await crypto.subtle.importKey("spki", keyBytes, { name: "Ed25519" }, false, ["verify"]);
    const payload = buildManifestSigningPayload(manifest);
    valid = await crypto.subtle.verify("Ed25519", pubKey, sigBytes, payload);
  } catch {
    return { valid: false, error: "Ed25519 signature verification failed due to an invalid key or runtime error." };
  }
  if (!valid) {
    return { valid: false, error: "Ed25519 manifest signature is invalid." };
  }
  return { valid: true, manifest: normalized };
}

export function buildReleaseAssetUrl(repo, releaseTag, filename) {
  const safeRepo = String(repo || "");
  const safeTag = String(releaseTag || "");
  const safeFile = String(filename || "");
  if (!isSafeRepo(safeRepo)) throw new Error("Invalid update repository.");
  if (!RELEASE_TAG_RE.test(safeTag) || !isSafePathSegment(safeTag)) throw new Error("Invalid release tag.");
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(safeFile) || !isSafePathSegment(safeFile)) throw new Error("Invalid release asset filename.");
  return `https://github.com/${safeRepo}/releases/download/${safeTag}/${safeFile}`;
}

export async function readResponseBytesWithLimit(res, maxBytes, label) {
  const declaredLen = Number(res.headers?.get?.("content-length") || 0);
  if (declaredLen > maxBytes) {
    throw Object.assign(new Error(`Response "${label}" exceeds maximum allowed size (${maxBytes} bytes).`), { statusCode: 422 });
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw Object.assign(new Error(`Response "${label}" exceeds maximum allowed size (${maxBytes} bytes).`), { statusCode: 422 });
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock?.();
    }
    const merged = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  const bytes = toArrayBufferBytes(await res.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw Object.assign(new Error(`Response "${label}" exceeds maximum allowed size (${maxBytes} bytes).`), { statusCode: 422 });
  }
  return bytes;
}

export async function fetchAndVerifyArtifact(manifest, targetName, options = {}) {
  const repo = options.repo || manifest?.repo || "";
  const fetchFn = typeof options.fetchFn === "function" ? options.fetchFn : fetch;
  if (!manifest?.artifacts || !Object.prototype.hasOwnProperty.call(manifest.artifacts, targetName)) {
    throw Object.assign(new Error(`Update manifest does not contain artifact target "${targetName}".`), { statusCode: 422 });
  }
  const artifact = manifest.artifacts[targetName];
  const url = buildReleaseAssetUrl(repo, manifest.releaseTag, artifact.file);
  const res = await fetchFn(url, { headers: { Accept: "application/octet-stream" } });
  if (!res.ok) {
    throw Object.assign(new Error(`Failed to download update artifact "${artifact.file}" (HTTP ${res.status}).`), { statusCode: 502 });
  }
  const declaredLen = Number(res.headers?.get?.("content-length") || 0);
  if (declaredLen > 0 && declaredLen !== artifact.size) {
    throw Object.assign(new Error(`Artifact "${artifact.file}" content-length does not match manifest.`), { statusCode: 422 });
  }
  const bytes = await readResponseBytesWithLimit(res, Math.min(artifact.size, MAX_BUNDLE_BYTES), artifact.file);
  if (bytes.byteLength !== artifact.size) {
    throw Object.assign(new Error(`Artifact "${artifact.file}" size (${bytes.byteLength}) does not match manifest (${artifact.size}).`), { statusCode: 422 });
  }
  const digest = await sha256Hex(bytes);
  if (!constantTimeEqualHex(digest, artifact.sha256)) {
    throw Object.assign(new Error(`Artifact "${artifact.file}" SHA-256 checksum mismatch.`), { statusCode: 422 });
  }
  return {
    bytes,
    text: new TextDecoder().decode(bytes),
    sha256: digest,
    size: bytes.byteLength,
    file: artifact.file
  };
}

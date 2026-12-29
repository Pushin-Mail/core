#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  sha256Hex,
  signManifestWithPrivateKey,
  verifyManifestSignature
} from "../src/core/update-verify.js";

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const BUILD_INFO_FILTER = /[\\/]src[\\/]core[\\/]build-info\.js$/;

export function parsePrivateKeySecret(rawValue, fallbackKeyId) {
  const trimmed = String(rawValue || "").trim();
  if (!trimmed) {
    throw new Error("UPDATE_SIGNING_PRIVATE_KEY is required to build signed release artifacts.");
  }
  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("UPDATE_SIGNING_PRIVATE_KEY JSON could not be parsed.");
    }
    const keyId = typeof parsed?.keyId === "string" ? parsed.keyId.trim() : "";
    const privateKey = typeof parsed?.privateKey === "string" ? parsed.privateKey.trim() : "";
    if (!keyId || !privateKey) {
      throw new Error("UPDATE_SIGNING_PRIVATE_KEY JSON must include non-empty keyId and privateKey.");
    }
    return { keyId, privateKey };
  }
  const resolvedKeyId = typeof fallbackKeyId === "string" && fallbackKeyId.trim()
    ? fallbackKeyId.trim()
    : "main-2026";
  return { keyId: resolvedKeyId, privateKey: trimmed };
}

function buildStampedBuildInfoSource({ version, commitSha, builtAt, target }) {
  const info = { version, commitSha, builtAt, bundleTarget: target };
  const shortSha = commitSha.slice(0, 7);
  return `export const BUILD_INFO = Object.freeze(${JSON.stringify(info)});
export function getCurrentBuildInfo() {
  return {
    tracked: true,
    version: BUILD_INFO.version,
    commitSha: BUILD_INFO.commitSha,
    shortSha: ${JSON.stringify(shortSha)},
    builtAt: BUILD_INFO.builtAt,
    bundleTarget: BUILD_INFO.bundleTarget,
    label: ${JSON.stringify(shortSha)},
    source: "bundle"
  };
}
export function matchesCommitSha(currentSha, latestSha) {
  const current = typeof currentSha === "string" ? currentSha.trim().toLowerCase() : "";
  const latest = typeof latestSha === "string" ? latestSha.trim().toLowerCase() : "";
  if (!current || !latest) return false;
  if (current === latest) return true;
  if (/^[0-9a-f]{7,39}$/.test(current) && /^[0-9a-f]{40}$/.test(latest)) return latest.startsWith(current);
  return false;
}`;
}

export function createBuildInfoPlugin({ version, commitSha, builtAt, target }) {
  return {
    name: "pushin-build-info",
    setup(build) {
      build.onLoad({ filter: BUILD_INFO_FILTER }, () => ({
        contents: buildStampedBuildInfoSource({ version, commitSha, builtAt, target }),
        loader: "js"
      }));
    }
  };
}

function deriveSpkiBase64FromPkcs8(pkcs8Key) {
  const cleaned = String(pkcs8Key || "")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const keyObj = createPrivateKey({ key: Buffer.from(cleaned, "base64"), format: "der", type: "pkcs8" });
  const spki = createPublicKey(keyObj).export({ format: "der", type: "spki" });
  return Buffer.from(spki).toString("base64");
}

export async function bundleAllTargets({ projectRoot, outDir, version, commitSha, builtAt }) {
  const esbuild = await import("esbuild");
  mkdirSync(outDir, { recursive: true });
  const targets = [
    {
      name: "worker",
      entry: path.join(projectRoot, "src", "worker.js"),
      file: "worker.mjs",
      platform: "browser",
      conditions: ["workerd", "worker", "browser", "module"],
      external: ["cloudflare:*"]
    },
    {
      name: "node",
      entry: path.join(projectRoot, "src", "runtimes", "node-bundle-entry.js"),
      file: "node-server.mjs",
      platform: "node",
      conditions: ["node", "module"],
      external: ["node:*", "telegram"]
    },
    {
      name: "deno",
      entry: path.join(projectRoot, "deno.js"),
      file: "deno-bundle.mjs",
      platform: "browser",
      conditions: ["deno", "worker", "browser", "module"],
      external: []
    }
  ];
  const outputs = {};
  for (const target of targets) {
    const outfile = path.join(outDir, target.file);
    await esbuild.build({
      entryPoints: [target.entry],
      outfile,
      bundle: true,
      format: "esm",
      platform: target.platform,
      conditions: target.conditions,
      target: "es2022",
      external: target.external,
      legalComments: "none",
      plugins: [createBuildInfoPlugin({ version, commitSha, builtAt, target: target.name })]
    });
    outputs[target.name] = outfile;
  }
  return outputs;
}

export async function buildReleaseArtifacts(options = {}) {
  const projectRoot = options.projectRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = path.resolve(options.outDir || path.join(projectRoot, "dist", "release"));
  const repo = String(options.repo || process.env.UPDATE_REPO || "Pushin-Mail/core").trim();
  const releaseTag = String(options.releaseTag || "latest").trim();
  const commitSha = String(options.commitSha || "").trim().toLowerCase();
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha "${commitSha}". Expected 40-char hex SHA.`);
  }
  const builtAt = options.builtAt || new Date().toISOString();
  const commitMessage = String(options.commitMessage || "").trim().slice(0, 240);
  const pkg = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8"));
  const version = String(options.version || pkg.version || "1.0.0").trim();
  const { keyId, privateKey } = parsePrivateKeySecret(options.privateKeyRaw, options.keyId);

  const bundleFn = typeof options.bundleFn === "function" ? options.bundleFn : bundleAllTargets;
  const files = await bundleFn({ projectRoot, outDir, version, commitSha, builtAt });

  const artifacts = {};
  for (const targetName of ["worker", "node", "deno"]) {
    const filePath = files[targetName];
    if (!filePath) throw new Error(`Missing bundle output for target "${targetName}".`);
    const bytes = readFileSync(filePath);
    artifacts[targetName] = {
      file: path.basename(filePath),
      sha256: await sha256Hex(new Uint8Array(bytes)),
      size: bytes.byteLength
    };
  }

  const unsignedManifest = {
    schemaVersion: 1,
    repo,
    releaseTag,
    version,
    commitSha,
    shortSha: commitSha.slice(0, 7),
    commitMessage,
    builtAt,
    keyId,
    artifacts
  };
  const signature = await signManifestWithPrivateKey(unsignedManifest, privateKey);
  const manifest = { ...unsignedManifest, signature };
  const publicKey = deriveSpkiBase64FromPkcs8(privateKey);
  const verification = await verifyManifestSignature(manifest, {
    expectedRepo: repo,
    trustedKeys: { [keyId]: publicKey }
  });
  if (!verification.valid) {
    throw new Error(`Self-verification of signed manifest failed: ${verification.error}`);
  }

  mkdirSync(outDir, { recursive: true });
  const manifestPath = path.join(outDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  return { outDir, manifestPath, manifest, files };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = String(argv[i]);
    if (flag === "--out" && argv[i + 1]) args.outDir = argv[++i];
    else if (flag === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (flag === "--sha" && argv[i + 1]) args.commitSha = argv[++i];
    else if (flag === "--message" && argv[i + 1]) args.commitMessage = argv[++i];
    else if (flag === "--tag" && argv[i + 1]) args.releaseTag = argv[++i];
    else if (flag === "--key-id" && argv[i + 1]) args.keyId = argv[++i];
    else throw new Error(`Unknown or incomplete argument: ${flag}`);
  }
  return args;
}

function readGitInfo(projectRoot) {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8" }).trim();
  const message = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: projectRoot, encoding: "utf8" }).trim();
  return { sha, message };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cli = parseCliArgs(process.argv.slice(2));
  const needsGit = !cli.commitSha || cli.commitMessage === undefined;
  const git = needsGit ? readGitInfo(projectRoot) : { sha: "", message: "" };
  buildReleaseArtifacts({
    projectRoot,
    outDir: cli.outDir,
    repo: cli.repo || process.env.GITHUB_REPOSITORY || process.env.UPDATE_REPO || "Pushin-Mail/core",
    commitSha: cli.commitSha || process.env.GITHUB_SHA || git.sha,
    commitMessage: cli.commitMessage ?? git.message,
    releaseTag: cli.releaseTag || "latest",
    keyId: cli.keyId || process.env.UPDATE_SIGNING_KEY_ID,
    privateKeyRaw: process.env.UPDATE_SIGNING_PRIVATE_KEY
  }).then((res) => {
    console.log(`Built and signed release artifacts in ${res.outDir} (${res.manifest.shortSha}, keyId=${res.manifest.keyId})`);
  }).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}

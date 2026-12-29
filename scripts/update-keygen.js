#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function defaultKeyId() {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `main-${year}${month}`;
}

function parseKeyIdArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i]);
    if (raw === "--key-id") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error("Missing value for --key-id");
      return next.trim();
    }
    if (raw.startsWith("--key-id=")) {
      const val = raw.slice("--key-id=".length).trim();
      if (!val) throw new Error("Missing value for --key-id");
      return val;
    }
  }
  return defaultKeyId();
}

export async function generateUpdateKeypair(options = {}) {
  const keyId = typeof options.keyId === "string" && options.keyId.trim()
    ? options.keyId.trim()
    : defaultKeyId();
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const publicKey = Buffer.from(spki).toString("base64");
  const privateKey = Buffer.from(pkcs8).toString("base64");
  return {
    keyId,
    publicKey,
    privateKey,
    secretPayload: JSON.stringify({ keyId, privateKey })
  };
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
  const keyId = parseKeyIdArg(process.argv.slice(2));
  generateUpdateKeypair({ keyId }).then((res) => {
    console.log("Generated Ed25519 update signing keypair.");
    console.log("\n1. Commit this public key entry in src/core/update-keys.js:");
    console.log(`export const PINNED_UPDATE_PUBLIC_KEYS = Object.freeze({\n  "${res.keyId}": "${res.publicKey}"\n});`);
    console.log("\n2. Save this private secret in GitHub Actions (keep private, never commit):");
    console.log("   gh secret set UPDATE_SIGNING_PRIVATE_KEY --repo Pushin-Mail/core");
    console.log("\n   Secret value (paste on stdin when prompted):");
    console.log(res.secretPayload);
  }).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}

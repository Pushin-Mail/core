import { handleRequest } from "../app.js";
import { resolveStore } from "../core/store.js";
import { createNodeImapTransport } from "./node-imap-transport.js";
import { createNodeDnsResolver } from "./node-dns.js";

function buildRuntimeEnv(baseEnv) {
  const processEnv = globalThis.process?.env || {};
  const merged = { ...processEnv, ...(baseEnv || {}) };
  if (!merged.SETTINGS_STORE) {
    const resolved = resolveStore(merged);
    if (resolved) merged.SETTINGS_STORE = resolved;
  }
  if (!merged.IMAP_TRANSPORT_FACTORY) {
    merged.IMAP_TRANSPORT_FACTORY = createNodeImapTransport;
  }
  if (!merged.DNS_RESOLVER) {
    merged.DNS_RESOLVER = createNodeDnsResolver();
  }
  return merged;
}

export function createVercelHandler(baseEnv = {}) {
  const env = buildRuntimeEnv(baseEnv);
  return {
    async fetch(request) {
      return handleRequest(request, env);
    }
  };
}

export async function handleVercelRequest(request, baseEnv = {}) {
  const env = buildRuntimeEnv(baseEnv);
  return handleRequest(request, env);
}

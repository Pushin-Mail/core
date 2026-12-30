const CF_ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const CF_WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CF_SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const DENO_PROJECT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

function generateSecretHex() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export async function listCloudflareWorkerSecrets({ creds, fetchFn = fetch }) {
  const missing = assertCloudflareCreds(creds);
  if (missing.length > 0) {
    throw Object.assign(new Error(`Missing Cloudflare credentials: ${missing.join(", ")}`), { statusCode: 400 });
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${creds.cloudflareAccountId}/workers/scripts/${creds.cloudflareWorkerName}/secrets`;
  let res;
  try {
    res = await fetchFn(url, { headers: { Authorization: `Bearer ${creds.cloudflareApiToken}` } });
  } catch {
    throw Object.assign(new Error("Cloudflare API request failed (network error)."), { statusCode: 502 });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.success === false) {
    throw Object.assign(new Error(cfErrorMessage(res.status, json, "Failed to list Cloudflare Worker secrets")), { statusCode: 502 });
  }
  if (!Array.isArray(json?.result)) {
    return { verified: false, names: [] };
  }
  const names = json.result
    .map((item) => (item && typeof item.name === "string" ? item.name : ""))
    .filter(Boolean);
  return { verified: true, names };
}

export async function putCloudflareWorkerSecret({ creds, secretName, secretValue, preventOverwrite = true, fetchFn = fetch }) {
  const missing = assertCloudflareCreds(creds);
  if (missing.length > 0) {
    throw Object.assign(new Error(`Missing Cloudflare credentials: ${missing.join(", ")}`), { statusCode: 400 });
  }
  const name = String(secretName || "").trim();
  if (!CF_SECRET_NAME_RE.test(name)) {
    throw Object.assign(new Error("Invalid Cloudflare secret name format."), { statusCode: 400 });
  }
  const text = String(secretValue || "").trim();
  if (text.length < 16 || text.length > 512) {
    throw Object.assign(new Error("Secret value must be between 16 and 512 characters."), { statusCode: 400 });
  }
  if (preventOverwrite) {
    const listed = await listCloudflareWorkerSecrets({ creds, fetchFn });
    if (!listed.verified) {
      throw Object.assign(
        new Error("Could not verify existing Cloudflare Worker secrets before uploading."),
        { statusCode: 502 }
      );
    }
    if (listed.names.includes(name)) {
      throw Object.assign(
        new Error(`${name} is already set on this Cloudflare Worker. Wait a few seconds and refresh, or rotate it manually.`),
        { statusCode: 409, code: "vault_already_configured" }
      );
    }
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${creds.cloudflareAccountId}/workers/scripts/${creds.cloudflareWorkerName}/secrets`;
  let res;
  try {
    res = await fetchFn(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${creds.cloudflareApiToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ name, text, type: "secret_text" })
    });
  } catch {
    throw Object.assign(new Error("Cloudflare API request failed (network error)."), { statusCode: 502 });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.success === false) {
    throw Object.assign(new Error(cfErrorMessage(res.status, json, "Failed to upload Cloudflare Worker secret")), { statusCode: 502 });
  }
  return {
    applied: true,
    mode: "cloudflare-api",
    secretName: name,
    workerName: creds.cloudflareWorkerName
  };
}
const VALID_RUNTIMES = new Set(["cloudflare", "node", "vercel", "deno"]);
const DEFAULT_KEEP_BINDINGS = [
  "secret_text",
  "kv_namespace",
  "ai",
  "durable_object_namespace",
  "d1",
  "plain_text"
];

export function detectRuntime(env) {
  const explicit = typeof env?.UPDATE_RUNTIME === "string" ? env.UPDATE_RUNTIME.trim().toLowerCase() : "";
  if (VALID_RUNTIMES.has(explicit)) return explicit;
  const injected = typeof env?.UPDATE_ADAPTER?.runtime === "string" ? env.UPDATE_ADAPTER.runtime.trim().toLowerCase() : "";
  if (VALID_RUNTIMES.has(injected)) return injected;
  if (env?.VERCEL || env?.VERCEL_ENV || env?.VERCEL_URL) return "vercel";
  if (globalThis.Deno?.version?.deno || env?.DENO_DEPLOYMENT_ID) return "deno";
  if (env?.SETTINGS_KV || env?.AI || env?.CONVERSATION_BUFFER_DO || env?.CLOUDFLARE_ACCOUNT_ID || Object.prototype.hasOwnProperty.call(globalThis, "WebSocketPair")) {
    return "cloudflare";
  }
  const runtimeGlobal = Object(globalThis);
  if (runtimeGlobal.process?.versions?.node) return "node";
  return "cloudflare";
}

function isValidHttpsUrl(raw, allowLoopbackHttp) {
  try {
    const parsed = new URL(String(raw || "").trim());
    if (parsed.protocol === "https:") return true;
    if (allowLoopbackHttp && parsed.protocol === "http:") {
      return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

function cfErrorMessage(status, json, fallback) {
  const firstErr = Array.isArray(json?.errors) && json.errors[0]?.message ? String(json.errors[0].message) : "";
  return firstErr ? `${fallback} (HTTP ${status}: ${firstErr})` : `${fallback} (HTTP ${status})`;
}

function assertCloudflareCreds(creds) {
  const missing = [];
  if (!creds?.cloudflareApiToken) missing.push("cloudflareApiToken");
  if (!creds?.cloudflareAccountId) missing.push("cloudflareAccountId");
  if (!creds?.cloudflareWorkerName) missing.push("cloudflareWorkerName");
  if (missing.length > 0) return missing;
  if (!CF_ACCOUNT_ID_RE.test(creds.cloudflareAccountId)) {
    throw Object.assign(new Error("Invalid Cloudflare Account ID format."), { statusCode: 400 });
  }
  if (!CF_WORKER_NAME_RE.test(creds.cloudflareWorkerName)) {
    throw Object.assign(new Error("Invalid Cloudflare Worker name format."), { statusCode: 400 });
  }
  return [];
}

function buildCfMetadata(settingsResult) {
  const result = settingsResult && typeof settingsResult === "object" ? settingsResult : {};
  const bindingTypes = new Set(DEFAULT_KEEP_BINDINGS);
  if (Array.isArray(result.bindings)) {
    for (const binding of result.bindings) {
      if (binding && typeof binding.type === "string" && binding.type.trim()) {
        bindingTypes.add(binding.type.trim());
      }
    }
  }
  const metadata = {
    main_module: "worker.mjs",
    compatibility_date: typeof result.compatibility_date === "string" && result.compatibility_date ? result.compatibility_date : "2026-10-16",
    observability: result.observability && typeof result.observability === "object" ? result.observability : { enabled: true },
    keep_bindings: Array.from(bindingTypes)
  };
  for (const field of ["compatibility_flags", "logpush", "placement", "tail_consumers"]) {
    if (result[field] !== undefined) metadata[field] = result[field];
  }
  return metadata;
}

export function createCloudflareUpdateAdapter() {
  return {
    runtime: "cloudflare",
    artifactTarget: "worker",
    supportsRollback: true,
    supportsDynamicSchedule: true,
    getMissingCredentials(creds) {
      return assertCloudflareCreds(creds);
    },
    isConfigured(creds) {
      return Boolean(creds?.cloudflareApiToken && creds?.cloudflareAccountId && creds?.cloudflareWorkerName);
    },
    getDashboardUrl(creds) {
      if (creds?.cloudflareAccountId && creds?.cloudflareWorkerName) {
        return `https://dash.cloudflare.com/${encodeURIComponent(creds.cloudflareAccountId)}/workers/services/view/${encodeURIComponent(creds.cloudflareWorkerName)}/production/deployments`;
      }
      return "https://dash.cloudflare.com";
    },
    getCliFallback(repo) {
      return `npx --yes github:${repo}`;
    },
    async apply({ manifest, artifact, creds, env, fetchFn = fetch }) {
      const missing = assertCloudflareCreds(creds);
      if (missing.length > 0) {
        throw Object.assign(new Error(`Missing Cloudflare update credentials: ${missing.join(", ")}`), { statusCode: 400 });
      }
      const base = `https://api.cloudflare.com/client/v4/accounts/${creds.cloudflareAccountId}/workers/scripts/${creds.cloudflareWorkerName}`;
      const authHeaders = { Authorization: `Bearer ${creds.cloudflareApiToken}` };
      const settingsRes = await fetchFn(`${base}/settings`, { headers: authHeaders });
      const settingsJson = await settingsRes.json().catch(() => ({}));
      if (!settingsRes.ok || settingsJson?.success === false) {
        throw Object.assign(new Error(cfErrorMessage(settingsRes.status, settingsJson, "Failed to read Cloudflare Worker settings")), { statusCode: 502 });
      }
      const metadata = buildCfMetadata(settingsJson.result);
      const form = new FormData();
      form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
      form.append("worker.mjs", new Blob([artifact.bytes], { type: "application/javascript+module" }), "worker.mjs");
      const putRes = await fetchFn(base, { method: "PUT", headers: authHeaders, body: form });
      const putJson = await putRes.json().catch(() => ({}));
      if (!putRes.ok || putJson?.success === false) {
        throw Object.assign(new Error(cfErrorMessage(putRes.status, putJson, "Failed to upload updated Worker script")), { statusCode: 502 });
      }
      let vaultKeyProvisioned = false;
      const bindings = Array.isArray(settingsJson?.result?.bindings) ? settingsJson.result.bindings : [];
      const bindingHasVaultKey = bindings.some((binding) => binding && binding.name === "SECRET_VAULT_KEY");
      if (env && !env.SECRET_VAULT_KEY && !env.SECRET_VAULT && !bindingHasVaultKey) {
        try {
          const listed = await listCloudflareWorkerSecrets({ creds, fetchFn });
          if (listed.verified === true && !listed.names.includes("SECRET_VAULT_KEY")) {
            await putCloudflareWorkerSecret({
              creds,
              secretName: "SECRET_VAULT_KEY",
              secretValue: generateSecretHex(),
              preventOverwrite: false,
              fetchFn
            });
            vaultKeyProvisioned = true;
          }
        } catch {
          vaultKeyProvisioned = false;
        }
      }
      return { applied: true, mode: "cloudflare-api", targetSha: manifest.commitSha, deploymentId: putJson?.result?.id || null, vaultKeyProvisioned };
    },
    async rollback({ creds, fetchFn = fetch }) {
      const missing = assertCloudflareCreds(creds);
      if (missing.length > 0) {
        throw Object.assign(new Error(`Missing Cloudflare update credentials: ${missing.join(", ")}`), { statusCode: 400 });
      }
      const base = `https://api.cloudflare.com/client/v4/accounts/${creds.cloudflareAccountId}/workers/scripts/${creds.cloudflareWorkerName}/deployments`;
      const authHeaders = { Authorization: `Bearer ${creds.cloudflareApiToken}` };
      const listRes = await fetchFn(base, { headers: authHeaders });
      const listJson = await listRes.json().catch(() => ({}));
      if (!listRes.ok || listJson?.success === false) {
        throw Object.assign(new Error(cfErrorMessage(listRes.status, listJson, "Failed to list Cloudflare deployments")), { statusCode: 502 });
      }
      const deployments = Array.isArray(listJson?.result?.deployments) ? listJson.result.deployments : [];
      const activeVersionId = deployments[0]?.versions?.[0]?.version_id || "";
      let prevVersionId = "";
      for (let i = 1; i < deployments.length; i++) {
        const candidate = deployments[i]?.versions?.[0]?.version_id || "";
        if (candidate && candidate !== activeVersionId) {
          prevVersionId = candidate;
          break;
        }
      }
      if (!prevVersionId) {
        throw Object.assign(new Error("No previous Worker version available to roll back to."), { statusCode: 409 });
      }
      const postRes = await fetchFn(base, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          strategy: "percentage",
          versions: [{ version_id: prevVersionId, percentage: 100 }],
          annotations: { "workers/message": "Rollback via Pushin Mail UI" }
        })
      });
      const postJson = await postRes.json().catch(() => ({}));
      if (!postRes.ok || postJson?.success === false) {
        throw Object.assign(new Error(cfErrorMessage(postRes.status, postJson, "Failed to roll back Worker deployment")), { statusCode: 502 });
      }
      return { rolledBack: true, mode: "cloudflare-deployments", versionId: prevVersionId, deploymentId: postJson?.result?.id || null };
    },
    async syncSchedule({ enabled, cron, previousCron, creds, fetchFn = fetch }) {
      const missing = assertCloudflareCreds(creds);
      if (missing.length > 0) {
        throw Object.assign(new Error(`Missing Cloudflare update credentials: ${missing.join(", ")}`), { statusCode: 400 });
      }
      const url = `https://api.cloudflare.com/client/v4/accounts/${creds.cloudflareAccountId}/workers/scripts/${creds.cloudflareWorkerName}/schedules`;
      const authHeaders = { Authorization: `Bearer ${creds.cloudflareApiToken}` };
      const getRes = await fetchFn(url, { headers: authHeaders });
      const getJson = await getRes.json().catch(() => ({}));
      if (!getRes.ok || getJson?.success === false) {
        throw Object.assign(new Error(cfErrorMessage(getRes.status, getJson, "Failed to read Cloudflare Cron Triggers")), { statusCode: 502 });
      }
      if (!Array.isArray(getJson?.result?.schedules)) {
        throw Object.assign(new Error("Could not read existing Cloudflare Cron Triggers, so none were changed."), { statusCode: 502 });
      }
      const existing = getJson.result.schedules;
      const schedules = existing
        .map((item) => (typeof item?.cron === "string" ? item.cron.trim() : ""))
        .filter((expr) => expr && expr !== previousCron);
      if (enabled && cron && !schedules.includes(cron)) schedules.push(cron);
      const payload = schedules.map((expr) => ({ cron: expr }));
      if (schedules.length === existing.length && existing.every((item, i) => item?.cron === schedules[i])) {
        return { synced: true, cron: enabled ? cron : null, schedules: payload };
      }
      const putRes = await fetchFn(url, {
        method: "PUT",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const putJson = await putRes.json().catch(() => ({}));
      if (!putRes.ok || putJson?.success === false) {
        throw Object.assign(new Error(cfErrorMessage(putRes.status, putJson, "Failed to update Cloudflare Cron Triggers")), { statusCode: 502 });
      }
      return { synced: true, cron: enabled ? cron : null, schedules: payload };
    }
  };
}

export function createVercelUpdateAdapter() {
  return {
    runtime: "vercel",
    artifactTarget: null,
    supportsRollback: false,
    supportsDynamicSchedule: false,
    getMissingCredentials(creds) {
      if (creds?.vercelDeployHookUrl) return [];
      const missing = [];
      if (!creds?.vercelToken) missing.push("vercelToken");
      if (!creds?.vercelProjectId) missing.push("vercelProjectId");
      return missing;
    },
    isConfigured(creds) {
      return Boolean(creds?.vercelDeployHookUrl || (creds?.vercelToken && creds?.vercelProjectId));
    },
    getDashboardUrl() {
      return "https://vercel.com/dashboard";
    },
    getCliFallback(repo) {
      return `vercel --prod (sync ${repo} main to your connected Git repository first)`;
    },
    async apply({ manifest, creds, repo, fetchFn = fetch }) {
      if (creds?.vercelDeployHookUrl) {
        if (!isValidHttpsUrl(creds.vercelDeployHookUrl, false)) {
          throw Object.assign(new Error("Vercel Deploy Hook URL must use https://."), { statusCode: 400 });
        }
        let hookRes;
        try {
          hookRes = await fetchFn(creds.vercelDeployHookUrl, { method: "POST" });
        } catch {
          throw Object.assign(new Error("Vercel Deploy Hook request failed (network error)."), { statusCode: 502 });
        }
        const hookJson = await hookRes.json().catch(() => ({}));
        if (!hookRes.ok) {
          throw Object.assign(new Error(`Vercel Deploy Hook failed (HTTP ${hookRes.status}).`), { statusCode: 502 });
        }
        return { applied: true, mode: "vercel-hook", targetSha: manifest.commitSha, deploymentId: hookJson?.job?.id || null };
      }
      if (!creds?.vercelToken || !creds?.vercelProjectId) {
        throw Object.assign(new Error("Missing Vercel update credentials (vercelDeployHookUrl or vercelToken + vercelProjectId)."), { statusCode: 400 });
      }
      const [org, repoName] = String(repo || "").split("/");
      const qs = creds.vercelTeamId ? `?teamId=${encodeURIComponent(creds.vercelTeamId)}` : "";
      const res = await fetchFn(`https://api.vercel.com/v13/deployments${qs}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${creds.vercelToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: creds.vercelProjectId,
          project: creds.vercelProjectId,
          target: "production",
          gitSource: { type: "github", org, repo: repoName, ref: manifest.commitSha }
        })
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw Object.assign(new Error(`Vercel deployment API failed (HTTP ${res.status}: ${json?.error?.message || "request rejected"}).`), { statusCode: 502 });
      }
      return { applied: true, mode: "vercel-api", targetSha: manifest.commitSha, deploymentId: json?.id || null };
    },
    async rollback() {
      return { rolledBack: false, supported: false, dashboardUrl: "https://vercel.com/dashboard" };
    }
  };
}

export function createDenoDeployUpdateAdapter() {
  return {
    runtime: "deno",
    artifactTarget: "deno",
    supportsRollback: false,
    supportsDynamicSchedule: false,
    getMissingCredentials(creds) {
      const missing = [];
      if (!creds?.denoDeployToken) missing.push("denoDeployToken");
      if (!creds?.denoDeployProjectId) missing.push("denoDeployProjectId");
      return missing;
    },
    isConfigured(creds) {
      return Boolean(creds?.denoDeployToken && creds?.denoDeployProjectId);
    },
    getDashboardUrl(creds) {
      return creds?.denoDeployProjectId
        ? `https://dash.deno.com/projects/${encodeURIComponent(creds.denoDeployProjectId)}/deployments`
        : "https://dash.deno.com";
    },
    getCliFallback(repo) {
      return `deployctl deploy --prod deno.js (from updated ${repo} checkout)`;
    },
    async apply({ manifest, artifact, creds, fetchFn = fetch }) {
      if (!creds?.denoDeployToken || !creds?.denoDeployProjectId) {
        throw Object.assign(new Error("Missing Deno Deploy credentials (denoDeployToken, denoDeployProjectId)."), { statusCode: 400 });
      }
      if (!DENO_PROJECT_ID_RE.test(creds.denoDeployProjectId)) {
        throw Object.assign(new Error("Invalid Deno Deploy project ID format."), { statusCode: 400 });
      }
      const res = await fetchFn(`https://api.deno.com/v1/projects/${creds.denoDeployProjectId}/deployments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${creds.denoDeployToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          entryPointUrl: "deno-bundle.mjs",
          assets: {
            "deno-bundle.mjs": { kind: "file", content: artifact.text, encoding: "utf-8" }
          },
          description: `Pushin Mail update ${manifest.shortSha}`
        })
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw Object.assign(new Error(`Deno Deploy API failed (HTTP ${res.status}: ${json?.message || "request rejected"}).`), { statusCode: 502 });
      }
      return { applied: true, mode: "deno-deploy-api", targetSha: manifest.commitSha, deploymentId: json?.id || null };
    },
    async rollback({ creds }) {
      const dashboardUrl = creds?.denoDeployProjectId
        ? `https://dash.deno.com/projects/${encodeURIComponent(creds.denoDeployProjectId)}/deployments`
        : "https://dash.deno.com";
      return { rolledBack: false, supported: false, dashboardUrl };
    }
  };
}

async function hmacSha256Hex(secret, payloadText) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payloadText));
  let hex = "";
  for (const byte of new Uint8Array(sig)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export function createWebhookUpdateAdapter() {
  return {
    runtime: "webhook",
    artifactTarget: null,
    supportsRollback: false,
    supportsDynamicSchedule: false,
    getMissingCredentials(creds) {
      return creds?.updateWebhookUrl ? [] : ["updateWebhookUrl"];
    },
    isConfigured(creds) {
      return Boolean(creds?.updateWebhookUrl);
    },
    getDashboardUrl() {
      return null;
    },
    getCliFallback(repo) {
      return `Pull the latest release from https://github.com/${repo}/releases/tag/latest and restart your service.`;
    },
    async apply({ manifest, creds, repo, fetchFn = fetch }) {
      if (!creds?.updateWebhookUrl || !isValidHttpsUrl(creds.updateWebhookUrl, true)) {
        throw Object.assign(new Error("Custom update webhook URL must use https:// (or http://localhost / 127.0.0.1)."), { statusCode: 400 });
      }
      const body = JSON.stringify({
        event: "update",
        repo,
        commitSha: manifest.commitSha,
        shortSha: manifest.shortSha,
        version: manifest.version,
        builtAt: manifest.builtAt,
        manifestUrl: `https://github.com/${repo}/releases/download/${manifest.releaseTag}/manifest.json`
      });
      const headers = { "Content-Type": "application/json" };
      if (creds.updateWebhookSecret) {
        headers["X-Pushin-Signature"] = `sha256=${await hmacSha256Hex(creds.updateWebhookSecret, body)}`;
      }
      let res;
      try {
        res = await fetchFn(creds.updateWebhookUrl, { method: "POST", headers, body });
      } catch {
        throw Object.assign(new Error("Custom update webhook request failed (network error)."), { statusCode: 502 });
      }
      if (!res.ok) {
        throw Object.assign(new Error(`Custom update webhook failed (HTTP ${res.status}).`), { statusCode: 502 });
      }
      return { applied: true, mode: "custom-webhook", targetSha: manifest.commitSha, status: res.status };
    },
    async rollback() {
      return { rolledBack: false, supported: false, dashboardUrl: null };
    }
  };
}

export function createManualNodeUpdateAdapter() {
  return {
    runtime: "node",
    artifactTarget: null,
    supportsRollback: false,
    supportsDynamicSchedule: false,
    getMissingCredentials() {
      return ["UPDATE_ADAPTER"];
    },
    isConfigured() {
      return false;
    },
    getDashboardUrl() {
      return null;
    },
    getCliFallback(repo) {
      return `Start via "npm start" (scripts/start-server.js) or pull the latest release from https://github.com/${repo}/releases/tag/latest.`;
    },
    async apply() {
      throw Object.assign(new Error("In-app Node.js updates require running via scripts/start-server.js (UPDATE_ADAPTER) or configuring UPDATE_WEBHOOK_URL."), { statusCode: 400 });
    },
    async rollback() {
      return { rolledBack: false, supported: false, dashboardUrl: null };
    }
  };
}

export function resolveUpdateAdapter(env, creds) {
  let nativeAdapter;
  if (env?.UPDATE_ADAPTER) {
    nativeAdapter = env.UPDATE_ADAPTER;
  } else {
    const runtime = detectRuntime(env);
    if (runtime === "vercel") nativeAdapter = createVercelUpdateAdapter();
    else if (runtime === "deno") nativeAdapter = createDenoDeployUpdateAdapter();
    else if (runtime === "node") nativeAdapter = createManualNodeUpdateAdapter();
    else nativeAdapter = createCloudflareUpdateAdapter();
  }
  const webhookAdapter = createWebhookUpdateAdapter();
  const useWebhook = !nativeAdapter.isConfigured(creds) && webhookAdapter.isConfigured(creds);
  return {
    nativeAdapter,
    effectiveAdapter: useWebhook ? webhookAdapter : nativeAdapter,
    adapterMode: useWebhook ? "webhook" : nativeAdapter.runtime
  };
}

#!/usr/bin/env node
import js from "@eslint/js";
import { build } from "esbuild";
import { Linter } from "eslint";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const BROWSER_GLOBALS = [
  "AbortController", "AbortSignal", "Blob", "CustomEvent", "Event", "FileReader", "FormData", "Headers", "Option", "Response",
  "TextDecoder", "TextEncoder", "URL", "URLSearchParams", "alert", "atob", "btoa", "clearInterval", "clearTimeout", "confirm",
  "console", "crypto", "document", "fetch", "history", "localStorage", "location", "matchMedia", "navigator", "prompt",
  "requestAnimationFrame", "sessionStorage", "setInterval", "setTimeout", "structuredClone", "window"
];

function lintScript(label, code) {
  const config = Object([
    js.configs.recommended,
    {
      languageOptions: { ecmaVersion: 2022, sourceType: "script", globals: Object.fromEntries(BROWSER_GLOBALS.map((name) => [name, "readonly"])) },
      rules: { "no-empty": "off", "no-unused-vars": "off", "no-useless-assignment": "off" }
    }
  ]);
  const lines = code.split("\n");
  return new Linter().verify(code, config)
    .map((issue) => `${label}: ${issue.message} (${issue.ruleId || "syntax"}) at: ${String(lines[issue.line - 1]).trim().slice(0, 120)}`);
}

async function loadBundledWorker(root, outDir) {
  const outfile = path.join(outDir, "worker.mjs");
  await build({
    entryPoints: [path.join(root, "src", "worker.js")],
    outfile,
    bundle: true,
    keepNames: true,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser", "module"],
    target: "es2022",
    external: ["cloudflare:*"],
    logLevel: "error"
  });
  return (await import(pathToFileURL(outfile).href)).default;
}

async function checkPages(worker) {
  const values = new Map();
  const settingsKv = {
    get: async (key) => values.get(key) ?? null,
    put: async (key, value) => { values.set(key, value); },
    delete: async (key) => { values.delete(key); }
  };
  const context = { waitUntil() {}, passThroughOnException() {} };
  const load = async (route, env, headers = {}) => {
    const response = await worker.fetch(new Request(`https://example.com${route}`, { headers }), { SETTINGS_KV: settingsKv, ...env }, context);
    return { status: response.status, text: await response.text() };
  };
  const signedIn = { ADMIN_TOKEN: "synthetic-admin-token", DISABLE_UPDATE_CHECK: "true" };
  const html = { Accept: "text/html" };
  const admin = { ...html, "X-Admin-Token": signedIn.ADMIN_TOKEN };
  const problems = [];

  for (const [label, page] of Object.entries({
    "setup page": await load("/", {}, html),
    "sign-in page": await load("/", signedIn, html),
    "settings page": await load("/settings", signedIn, admin)
  })) {
    const code = [...page.text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
    if (!code.trim()) problems.push(`${label}: no script found (HTTP ${page.status})`);
    else problems.push(...lintScript(label, code));
  }

  const formState = await load("/settings/form-state.js", signedIn, admin);
  problems.push(...lintScript("form-state.js", formState.text));
  try {
    const window = Object.create(null);
    new Function("window", formState.text)(window);
    const profile = window.PushinSettingsFormState.buildBoxPromptProfile({ notifyMe: "Outages" });
    if (profile?.mode !== "boxes") problems.push("form-state.js: bundled script returned an unexpected prompt profile");
  } catch (err) {
    problems.push(`form-state.js: bundled script failed to run: ${err}`);
  }
  return problems;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(path.join(tmpdir(), "pushin-ui-check-"));
try {
  const problems = await checkPages(await loadBundledWorker(root, outDir));
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
  else console.log("Bundled setup, sign-in, and settings page scripts are valid.");
} finally {
  rmSync(outDir, { recursive: true, force: true });
}

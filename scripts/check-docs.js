#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const INJECTED_AT_RUNTIME = new Set([
  "AI", "BUFFER_CONFIG", "BUILD_COMMIT_SHA", "BUILD_TIMESTAMP", "CONVERSATION_BUFFER", "CONVERSATION_BUFFER_DO",
  "DEDUPE_STORE", "DENO_DEPLOYMENT_ID", "DNS_RESOLVER", "EMAIL_SYNC_SUPERVISOR", "GIT_COMMIT_SHA", "IMAP_TRANSPORT_FACTORY",
  "INVOCATION_ID", "KUBERNETES_SERVICE_HOST", "PORT", "SECRET_VAULT", "SETTINGS_KV", "SETTINGS_STORE", "UPDATE_ADAPTER",
  "UPDATE_RUNTIME", "VERCEL", "VERCEL_ENV", "VERCEL_GIT_COMMIT_SHA", "VERCEL_URL"
]);

const COMPOSE_OMISSIONS = {
  "other platforms only": [
    "AI_GATEWAY_ID", "AUTH_PROVIDER", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_WORKER_NAME", "DENO_DEPLOY_PROJECT_ID",
    "DENO_DEPLOY_TOKEN", "SETTINGS_DB", "UPSTASH_REDIS_PREFIX", "UPSTASH_REDIS_REST_TOKEN", "UPSTASH_REDIS_REST_URL",
    "VERCEL_DEPLOY_HOOK_URL", "VERCEL_PROJECT_ID", "VERCEL_TEAM_ID", "VERCEL_TOKEN"
  ],
  "fixed by the image or replaced by SQLITE_FILE": ["DATA_FILE", "UPDATE_DIR"],
  "advanced updater tuning, added to the file by hand": [
    "UPDATE_KEEP_BUNDLES", "UPDATE_MAX_HOT_SWAPS", "UPDATE_MAX_MEMORY_MB", "UPDATE_PUBLIC_KEYS", "UPDATE_REPO",
    "UPDATE_RESTART_MODE", "UPDATE_WEBHOOK_SECRET", "UPDATE_WEBHOOK_URL"
  ]
};

const matches = (text, pattern) => [...text.matchAll(pattern)].map((m) => String(m[1]));

const withoutFences = (markdown) => markdown.replace(/^[ \t]*(`{3,}|~{3,})[^`\n]*\n[\s\S]*?^[ \t]*\1[`~]*[ \t]*\r?$/gm, "");

function headingAnchors(markdown) {
  const seen = new Map();
  return matches(withoutFences(markdown), /^#{1,6}\s+(.+?)\s*#*$/gm).map((heading) => {
    const slug = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "").toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s/g, "-");
    const repeats = seen.get(slug) || 0;
    seen.set(slug, repeats + 1);
    return repeats ? `${slug}-${repeats}` : slug;
  });
}

export function findBrokenLinks(files, readText, exists) {
  const problems = [];
  for (const file of files) {
    const prose = withoutFences(readText(file)).replace(/(`+)[^\n]*?\1/g, "");
    for (const link of matches(prose, /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue;
      const [target = "", anchor = ""] = link.split("#");
      const resolved = target ? path.join(path.dirname(file), decodeURIComponent(target)) : file;
      if (!exists(resolved)) problems.push(`${file}: link to missing file ${link}`);
      else if (anchor && resolved.endsWith(".md") && !headingAnchors(readText(resolved)).includes(anchor)) {
        problems.push(`${file}: link to missing heading ${link}`);
      }
    }
  }
  return problems;
}

function documentedRoutes(apiDocs) {
  const routes = new Set();
  for (const line of apiDocs.split("\n")) {
    let previous = "";
    for (const route of matches(line, /`(?:[A-Z]+ )?(\/[^\s`?]*)/g)) {
      routes.add(route);
      if (previous) routes.add(previous.replace(/\/[^/]*$/, route));
      else previous = route;
    }
  }
  return routes;
}

export function findUndocumentedRoutes(routeSource, apiDocs) {
  const documented = documentedRoutes(apiDocs);
  const withoutPrefixDispatch = routeSource.replace(/\w+\.pathname === "([^"]+)" \|\| \w+\.pathname\.startsWith\("\1\/"\)/g, "");
  const handled = new Set(matches(withoutPrefixDispatch, /\bpath(?:name)? === "([^"]+)"/g));
  return [...handled].filter((route) => !documented.has(route)).map((route) => `docs/user/http-api.md: missing route ${route}`);
}

export function findEnvGaps(source, deploymentDocs, compose) {
  const omitted = new Set(Object.values(COMPOSE_OMISSIONS).flat());
  const documented = new Set(matches(deploymentDocs, /^\| (`[A-Z].*?) \|/gm).flatMap((cell) => matches(cell, /`([A-Z][A-Z0-9_]+)`/g)));
  const read = new Set(matches(source, /\benv\??\.([A-Z][A-Z0-9_]*)\b/g));
  const passed = new Set(matches(compose, /^ {6}([A-Z][A-Z0-9_]+):/gm));
  return [
    ...[...read].filter((name) => !documented.has(name) && !INJECTED_AT_RUNTIME.has(name))
      .map((name) => `docs/user/deployment.md: ${name} is read by the code but missing from the variable table`),
    ...[...documented].filter((name) => !passed.has(name) && !omitted.has(name))
      .map((name) => `docker-compose.yml: ${name} is documented but not passed to the container; pass it or list it in COMPOSE_OMISSIONS`),
    ...[...passed].filter((name) => !documented.has(name) && !INJECTED_AT_RUNTIME.has(name))
      .map((name) => `docker-compose.yml: ${name} is passed but not documented`)
  ];
}

function checkRepository(root) {
  const readText = (file) => String(readFileSync(path.join(root, file), "utf8"));
  const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\n").filter((file) => file && existsSync(path.join(root, file)));
  const sourceOf = (pattern) => tracked.filter((file) => pattern.test(file)).map(readText).join("\n");
  const markdown = tracked.filter((file) => file.endsWith(".md") && !file.startsWith("test/"));
  return [
    ...findBrokenLinks(markdown, readText, (file) => existsSync(path.join(root, file))),
    ...findUndocumentedRoutes(sourceOf(/^src\/(app|routes\/[^/]+)\.js$/), readText("docs/user/http-api.md")),
    ...findEnvGaps(sourceOf(/^(src\/.+|scripts\/start-server)\.js$/), readText("docs/user/deployment.md"), readText("docker-compose.yml"))
  ];
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const problems = checkRepository(path.resolve(path.dirname(self), ".."));
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
  else console.log("Links, routes, and environment variables match the docs.");
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findBrokenLinks, findEnvGaps, findUndocumentedRoutes } from "../scripts/check-docs.js";
import { resolveOAuthAppConfig } from "../src/connectors/email/oauth-flow.js";
import { resolveOllamaBaseUrl } from "../src/providers/ollama.js";
import { resolveVaultKeyFile } from "../src/runtimes/node-vault-key.js";

test("docs check reports missing files, missing headings, and nothing inside code", () => {
  const pages = {
    "docs/a.md": "# Start\n[ok](./b.md#two-words) [self](#start) [web](https://example.com/x) `[code](gone.md)` ``[code](gone.md)``\n  ```\n  [indented](gone.md)\n  ```\n```\n[fenced](gone.md)\n```\n```inline``` [file](./gone.md) [head](b.md#nope)",
    "docs/b.md": "## Two Words\n```bash\n# not a heading\n```\n"
  };
  const normalize = (file) => file.replaceAll("\\", "/");
  const problems = findBrokenLinks(["docs/a.md"], (file) => pages[normalize(file)], (file) => normalize(file) in pages);
  assert.deepEqual(problems, ["docs/a.md: link to missing file ./gone.md", "docs/a.md: link to missing heading b.md#nope"]);
});

test("docs check reports a handled route that the API reference leaves out", () => {
  const source = 'if (url.pathname === "/a" || url.pathname.startsWith("/a/")) {} if (path === "/a/start") {} if (path === "/a/poll") {} if (path === "/a/secret") {}';
  assert.deepEqual(findUndocumentedRoutes(source, "| `POST` | `/a/start`, `/poll` |"), ["docs/user/http-api.md: missing route /a/secret"]);
});

test("docs check reports variables missing from the table or from Docker Compose", () => {
  const table = "| `DOCUMENTED` / `SECOND` | text with `OTHER_WORD` |";
  const compose = "    environment:\n      DOCUMENTED: \"x\"\n      SURPRISE: \"y\"\n";
  const gaps = findEnvGaps("env.DOCUMENTED; env?.HIDDEN; env?.SETTINGS_KV;", table, compose);
  assert.deepEqual(gaps.map((gap) => gap.split(" ").slice(0, 2).join(" ")), [
    "docs/user/deployment.md: HIDDEN",
    "docker-compose.yml: SECOND",
    "docker-compose.yml: SURPRISE"
  ]);
});

test("variables that Docker Compose passes as empty strings behave as unset", async () => {
  const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
  const blank = Object.fromEntries([...compose.matchAll(/^ {6}([A-Z_]+): "\$\{\1:-\}"/gm)].map((m) => [m[1], ""]));
  for (const name of ["OLLAMA_BASE_URL", "SECRET_VAULT_KEY_FILE", "GMAIL_OAUTH_CLIENT_ID", "MS_GRAPH_OAUTH_TENANT_ID"]) assert.ok(name in blank, name);
  assert.equal(resolveOllamaBaseUrl(blank), resolveOllamaBaseUrl({}));
  const sqlite = { SQLITE_FILE: "/data/triage.sqlite" };
  assert.equal(resolveVaultKeyFile({ ...blank, ...sqlite }), resolveVaultKeyFile(sqlite));
  assert.equal((await resolveOAuthAppConfig({ GMAIL_OAUTH_CLIENT_ID: "synthetic-id" }, null, "gmail")).clientId, "synthetic-id");
  for (const provider of ["gmail", "ms_graph", "fastmail", "zoho"]) {
    assert.deepEqual(await resolveOAuthAppConfig(blank, null, provider), await resolveOAuthAppConfig({}, null, provider), provider);
  }
});

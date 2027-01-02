import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseAnthropicDeprecations,
  parseCloudflareChangelog,
  parseGeminiDeprecations,
  parseGroqDeprecations,
  parseOpenAIDeprecations,
  parseOpenRouterModels,
  validateDateIso,
  validateModelId
} from "../scripts/deprecation-parsers.js";
import {
  buildIssuePayload,
  findAffectedModels,
  runDeprecationCheck
} from "../scripts/check-model-deprecations.js";

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "deprecations");
const fixture = (name) => readFileSync(path.join(fixturesDir, name), "utf8");

test("parsers extract real deprecation records from saved provider samples", () => {
  const openai = parseOpenAIDeprecations(fixture("openai.md"));
  assert.equal(openai.find((e) => e.model === "gpt-4o-mini")?.shutdownDate, "2027-01-14");
  assert.equal(openai.find((e) => e.model === "gpt-4o-mini")?.replacement, "gpt-6-luna");
  assert.equal(openai.find((e) => e.model === "gpt-5-nano")?.shutdownDate, "2026-12-11");
  assert.equal(openai.find((e) => e.model === "/v1/audio/translations"), undefined);

  const anthropic = parseAnthropicDeprecations(fixture("anthropic.md"));
  assert.equal(anthropic.find((e) => e.model === "claude-3-5-haiku-20241022")?.shutdownDate, "2026-02-19");
  assert.equal(anthropic.find((e) => e.model === "claude-3-5-haiku-20241022")?.replacement, "claude-haiku-4-5-20251001");
  assert.equal(anthropic.find((e) => e.model === "claude-opus-4-5-20251101")?.shutdownDate, "2027-01-22");
  assert.equal(anthropic.find((e) => e.model === "claude-haiku-5-5"), undefined);

  const gemini = parseGeminiDeprecations(fixture("gemini.md"));
  assert.equal(gemini.find((e) => e.model === "gemini-2.5-flash")?.shutdownDate, "2026-12-01");
  assert.equal(gemini.find((e) => e.model === "gemini-2.5-flash")?.replacement, "gemini-3.5-flash-lite");
  assert.equal(gemini.find((e) => e.model === "gemini-3.5-flash-lite"), undefined);

  const groq = parseGroqDeprecations(fixture("groq.md"));
  assert.equal(groq.find((e) => e.model === "llama-3.3-70b-versatile")?.shutdownDate, "2026-08-16");
  assert.equal(groq.find((e) => e.model === "llama-3.3-70b-versatile")?.replacement, "openai/gpt-oss-120b");
  assert.equal(groq.find((e) => e.model === "groq/compound")?.replacement, null);

  const cloudflare = parseCloudflareChangelog(fixture("cloudflare.md"));
  assert.equal(cloudflare.find((e) => e.model === "@cf/meta/llama-3.1-8b-instruct")?.shutdownDate, "2026-05-30");
  assert.equal(cloudflare.find((e) => e.model === "@cf/moonshotai/kimi-k2.5")?.replacement, "@cf/moonshotai/kimi-k2.6");
  assert.equal(cloudflare.find((e) => e.model === "@cf/qwen/qwen1.5-0.5b-chat")?.shutdownDate, "2025-10-01");

  const openrouter = parseOpenRouterModels(fixture("openrouter.json"));
  assert.equal(openrouter.presentIds.has("openai/gpt-6-luna"), true);
  assert.equal(openrouter.entries.find((e) => e.model === "google/gemini-3.7-flash")?.shutdownDate, "2027-01-28");
  assert.equal(openrouter.entries.find((e) => e.model === "openai/gpt-6-luna"), undefined);
});

test("parsers fail closed on empty, partial, or changed pages", () => {
  assert.throws(() => parseOpenAIDeprecations("<html>moved</html>"));
  assert.throws(() => parseOpenAIDeprecations(fixture("openai.md").replace("## Upcoming deprecations", "## Future changes")));
  assert.throws(() => parseOpenAIDeprecations(fixture("openai.md").replace("**Jan 14, 2027**", "2027-01-14")));
  assert.throws(() => parseOpenAIDeprecations(fixture("openai.md").replace("`gpt-4o-mini`, `gpt-4o-mini-2024-07-18`", "gpt-4o-mini, gpt-4o-mini-2024-07-18")));
  assert.throws(() => parseOpenAIDeprecations(fixture("openai.md").replace("| Shutdown date    | Affected model |", "| Extra | Shutdown date | Affected model |")));
  assert.throws(() => parseAnthropicDeprecations("<html>moved</html>"));
  assert.throws(() => parseGeminiDeprecations("<html>moved</html>"));
  assert.throws(() => parseGeminiDeprecations(fixture("gemini.md").replace("December 1, 2026", "Earliest March 2027")));
  assert.throws(() => parseGroqDeprecations("<html>moved</html>"));
  assert.throws(() => parseCloudflareChangelog("# Empty changelog"));
  assert.throws(() => parseCloudflareChangelog(fixture("cloudflare.md").replace("May 30, 2026", "2026-05-30")));
  assert.throws(() => parseOpenRouterModels("{}"));
  assert.throws(() => parseOpenRouterModels(fixture("openrouter.json").replace("2027-01-28", "March 2027")));
});

test("validators reject unsafe untrusted values before building issues", () => {
  assert.equal(validateModelId("@cf/meta/llama-3.1-8b-instruct"), "@cf/meta/llama-3.1-8b-instruct");
  assert.equal(validateModelId("bad model; rm -rf /"), null);
  assert.equal(validateModelId("model`id`"), null);
  assert.equal(validateDateIso("2027-01-14"), "2027-01-14");
  assert.equal(validateDateIso("2027-02-31"), null);

  const issue = buildIssuePayload({
    provider: "openai",
    model: "gpt-4o-mini",
    shutdownDate: "2027-01-14",
    replacement: "bad $(whoami)",
    sourceUrl: "https://evil.example/fake"
  });
  assert.equal(issue.body.includes("whoami"), false);
  assert.equal(issue.body.includes("evil.example"), false);
  assert.ok(issue.body.includes("https://developers.openai.com/api/docs/deprecations"));
});

test("runDeprecationCheck fails on fetch failure and avoids duplicate issues on repeat runs", async () => {
  const sampleMap = {
    "https://developers.openai.com/api/docs/deprecations.md": fixture("openai.md").replace("gpt-4o-mini", "gpt-6-luna"),
    "https://platform.claude.com/docs/en/about-claude/model-deprecations.md": fixture("anthropic.md"),
    "https://ai.google.dev/gemini-api/docs/deprecations.md.txt": fixture("gemini.md"),
    "https://console.groq.com/docs/deprecations.md": fixture("groq.md"),
    "https://developers.cloudflare.com/workers-ai/changelog/index.md": fixture("cloudflare.md"),
    "https://openrouter.ai/api/v1/models": fixture("openrouter.json")
  };

  await assert.rejects(async () => runDeprecationCheck({
    dryRun: true,
    fetchImpl: async (url) => {
      if (String(url).includes("openai")) return new Response("boom", { status: 503 });
      return new Response(sampleMap[String(url)] || "");
    }
  }), /openai/i);

  const created = [];
  const existingIssues = [];
  const fetchImpl = async (url, init = {}) => {
    const key = String(url);
    if (key.includes("/issues") && (!init.method || init.method === "GET")) {
      return new Response(JSON.stringify(existingIssues), { status: 200 });
    }
    if (key.includes("/issues") && init.method === "POST") {
      const payload = JSON.parse(String(init.body));
      created.push(payload);
      existingIssues.push({ number: created.length, title: payload.title, body: payload.body, state: "open" });
      return new Response(JSON.stringify({ number: created.length }), { status: 201 });
    }
    return new Response(sampleMap[key] || "", { status: 200 });
  };

  const first = await runDeprecationCheck({ dryRun: false, repo: "Pushin-Mail/core", token: "tok", fetchImpl });
  assert.equal(first.affected.length, 1);
  assert.equal(first.created.length, 1);
  assert.equal(created.length, 1);

  const second = await runDeprecationCheck({ dryRun: false, repo: "Pushin-Mail/core", token: "tok", fetchImpl });
  assert.equal(second.affected.length, 1);
  assert.equal(second.created.length, 0);
  assert.equal(second.skippedExisting.length, 1);
  assert.equal(created.length, 1);
});

test("runDeprecationCheck paginates open issues beyond 100 items, rejects non-array responses, and checks all sources before failing", async () => {
  const sampleMap = {
    "https://developers.openai.com/api/docs/deprecations.md": fixture("openai.md").replace("gpt-4o-mini", "gpt-6-luna"),
    "https://platform.claude.com/docs/en/about-claude/model-deprecations.md": fixture("anthropic.md"),
    "https://ai.google.dev/gemini-api/docs/deprecations.md.txt": fixture("gemini.md"),
    "https://console.groq.com/docs/deprecations.md": fixture("groq.md"),
    "https://developers.cloudflare.com/workers-ai/changelog/index.md": fixture("cloudflare.md"),
    "https://openrouter.ai/api/v1/models": fixture("openrouter.json")
  };
  const page1 = Array.from({ length: 100 }, (_v, i) => ({ number: i + 1, title: `PR ${i + 1}`, body: "", pull_request: {} }));
  const page2 = [{ number: 101, title: "Retiring model: gpt-6-luna (openai)", body: "Tracked key: `openai:gpt-6-luna`", state: "open" }];
  const created = [];
  const paginatedFetch = async (url, init = {}) => {
    const key = String(url);
    if (key.includes("/issues") && (!init.method || init.method === "GET")) {
      return new Response(JSON.stringify(key.includes("page=2") ? page2 : page1), { status: 200 });
    }
    if (key.includes("/issues") && init.method === "POST") {
      created.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ number: 200 }), { status: 201 });
    }
    return new Response(sampleMap[key] || "", { status: 200 });
  };
  const res = await runDeprecationCheck({ dryRun: false, repo: "Pushin-Mail/core", token: "tok", fetchImpl: paginatedFetch });
  assert.equal(res.created.length, 0);
  assert.equal(res.skippedExisting.length, 1);
  assert.equal(created.length, 0);

  await assert.rejects(async () => runDeprecationCheck({
    dryRun: false,
    repo: "Pushin-Mail/core",
    token: "tok",
    fetchImpl: async (url) => {
      const key = String(url);
      if (key.includes("/issues")) return new Response(JSON.stringify({ message: "bad" }), { status: 200 });
      return new Response(sampleMap[key] || "", { status: 200 });
    }
  }), /JSON array/);

  const partialCreated = [];
  await assert.rejects(async () => runDeprecationCheck({
    dryRun: false,
    repo: "Pushin-Mail/core",
    token: "tok",
    fetchImpl: async (url, init = {}) => {
      const key = String(url);
      if (key.includes("platform.claude.com")) return new Response("boom", { status: 500 });
      if (key.includes("/issues") && (!init.method || init.method === "GET")) return new Response("[]", { status: 200 });
      if (key.includes("/issues") && init.method === "POST") {
        partialCreated.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ number: 1 }), { status: 201 });
      }
      return new Response(sampleMap[key] || "", { status: 200 });
    }
  }), /anthropic/i);
  assert.equal(partialCreated.length, 1);
});

test("findAffectedModels tracks defaults and host presets and excludes ollama", () => {
  const affected = findAffectedModels({
    openai: [{ model: "gpt-6-luna", shutdownDate: "2027-06-01", replacement: "gpt-7" }],
    anthropic: [],
    gemini: [],
    groq: [],
    cloudflare: [],
    openrouter: { entries: [], presentIds: new Set(["openai/gpt-6-luna"]) }
  });
  assert.equal(affected.length, 1);
  assert.equal(affected[0].provider, "openai");
  assert.equal(affected[0].model, "gpt-6-luna");
});

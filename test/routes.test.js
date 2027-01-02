import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/app.js";
import { createMemoryStore } from "../src/core/store.js";
import { createNodeHandler } from "../src/server.js";

const realFetch = globalThis.fetch;
let fetchCalls;

beforeEach(() => {
  fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return new Response(JSON.stringify({ status: 1, ok: true, result: [{ message: { chat: { id: 777, type: "private", title: "My Chat" } } }] }));
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("settings routes handle HTML, JSON with ingestToken, partial POST, export, reset, and token rotation", async () => {
  const store = createMemoryStore();
  const env = { ADMIN_TOKEN: "adm", INGEST_TOKEN: "ing", SETTINGS_STORE: store };

  const htmlRes = await handleRequest(new Request("https://ex.com/settings?token=adm"), env);
  assert.equal(htmlRes.status, 200);
  assert.ok(htmlRes.headers.get("Content-Type").includes("text/html"));
  const html = await htmlRes.text();
  assert.ok(html.includes("Sign In to Email"));
  assert.ok(html.includes("Forwarding Webhook"));
  assert.ok(html.includes("Cloudflare Email Routing"));

  const postRes = await handleRequest(new Request("https://ex.com/settings", {
    method: "POST",
    headers: { Authorization: "Bearer adm", "Content-Type": "application/json" },
    body: JSON.stringify({ aiProvider: "openai", notificationTargets: [{ id: "t1", type: "ntfy", topic: "abc" }] })
  }), env);
  assert.equal(postRes.status, 200);

  const jsonRes = await handleRequest(new Request("https://ex.com/settings?token=adm", { headers: { Accept: "application/json" } }), env);
  const data = await jsonRes.json();
  assert.equal(data.aiProvider, "openai");
  assert.equal(data._meta.ingestToken, "ing");

  const rotateRes = await handleRequest(new Request("https://ex.com/settings/rotate-token?token=adm", {
    method: "POST",
    body: JSON.stringify({ key: "INGEST_TOKEN" })
  }), env);
  const rotated = await rotateRes.json();
  assert.equal(rotated.success, true);
  assert.ok(rotated.token);

  const exportRes = await handleRequest(new Request("https://ex.com/settings/export?token=adm"), env);
  assert.equal(exportRes.status, 200);
});

test("catalog and test routes support unsaved targets and telegram chat detection", async () => {
  const env = { ADMIN_TOKEN: "adm", SETTINGS_STORE: createMemoryStore() };

  const provRes = await handleRequest(new Request("https://ex.com/providers"), env);
  assert.ok((await provRes.json()).providers.length >= 4);

  const notRes = await handleRequest(new Request("https://ex.com/notifiers"), env);
  assert.ok((await notRes.json()).notifiers.length >= 9);

  const inlineNotify = await handleRequest(new Request("https://ex.com/test/notify?token=adm", {
    method: "POST",
    body: JSON.stringify({ type: "ntfy", topic: "preview-topic" })
  }), env);
  assert.equal(inlineNotify.status, 200);
  assert.ok(fetchCalls.some((c) => c.url.includes("ntfy.sh/preview-topic")));

  const tgRes = await handleRequest(new Request("https://ex.com/test/telegram/chats?token=adm", {
    method: "POST",
    body: JSON.stringify({ botToken: "bot123" })
  }), env);
  const tgJson = await tgRes.json();
  assert.equal(tgJson.chats[0].chatId, "777");
});

test("/inbound/email accepts JSON and raw MIME with token via query or header", async () => {
  const store = createMemoryStore({
    settings: { notificationTargets: [{ id: "1", type: "ntfy", topic: "alerts" }] }
  });
  const env = {
    INGEST_TOKEN: "secret-ingest",
    SETTINGS_STORE: store,
    AI: { run: async () => ({ response: { is_urgent: true, account_type: "WORK", reason: "Urgent", summary: "Reply needed" } }) }
  };

  const unauth = await handleRequest(new Request("https://ex.com/inbound/email", { method: "POST", body: "{}" }), env);
  assert.equal(unauth.status, 401);

  const jsonInbound = await handleRequest(new Request("https://ex.com/inbound/email?token=secret-ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: { from: "boss@ex.com", subject: "Urgent", body: "Please respond" } })
  }), env);
  assert.equal(jsonInbound.status, 200);
  assert.ok(fetchCalls.some((c) => c.url.includes("ntfy.sh/alerts")));

  const mimeInbound = await handleRequest(new Request("https://ex.com/inbound/email", {
    method: "POST",
    headers: { "X-Ingest-Token": "secret-ingest" },
    body: "From: a@b.com\r\nSubject: MIME Test\r\n\r\nBody"
  }), env);
  assert.equal(mimeInbound.status, 200);
});

test("createNodeHandler adapts Node req/res without Cloudflare bindings", async () => {
  const handler = createNodeHandler({ ADMIN_TOKEN: "node-adm" });
  const req = {
    method: "GET",
    url: "/providers",
    headers: { host: "localhost:8787" },
    [Symbol.asyncIterator]: async function* () {}
  };
  let status = 0;
  let body = "";
  const res = {
    setHeader: () => {},
    end: (buf) => { body = Buffer.from(buf).toString("utf8"); },
    set statusCode(val) { status = val; }
  };
  await handler(req, res);
  assert.equal(status, 200);
  assert.ok(JSON.parse(body).providers.length > 0);
});

test("settings persists summarize false and /test/inbound forwards to into full notification", async () => {
  const store = createMemoryStore();
  const env = {
    ADMIN_TOKEN: "adm",
    SETTINGS_STORE: store,
    AI: { run: async () => ({ response: { is_urgent: true, account_type: "WORK", reason: "Urgent" } }) }
  };

  const saveRes = await handleRequest(new Request("https://ex.com/settings?token=adm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ summarize: false, notificationTargets: [{ id: "1", type: "ntfy", topic: "full-alerts" }] })
  }), env);
  assert.equal(saveRes.status, 200);
  assert.equal((await saveRes.json()).settings.summarize, false);

  const testRes = await handleRequest(new Request("https://ex.com/test/inbound?token=adm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from: "Alice <alice@ex.com>", to: "team@ex.com", subject: "Deploy", body: "Full message body text." })
  }), env);
  assert.equal(testRes.status, 200);
  const result = await testRes.json();
  assert.equal(result._meta.summarized, false);
  const ntfyCall = fetchCalls.find((c) => c.url.includes("ntfy.sh/full-alerts"));
  assert.ok(ntfyCall);
  assert.ok(ntfyCall.init.body.includes("From: Alice <alice@ex.com>"));
  assert.ok(ntfyCall.init.body.includes("To: team@ex.com"));
  assert.ok(ntfyCall.init.body.includes("Full message body text."));
});

test("GET / serves plain text for non-HTML clients and setup/login/redirect for browsers", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };

  const apiHealth = await handleRequest(new Request("https://ex.com/"), env);
  assert.equal(apiHealth.status, 200);
  assert.equal(await apiHealth.text(), "Email triage worker is active.");

  const setupPage = await handleRequest(new Request("https://ex.com/", {
    headers: { Accept: "text/html" }
  }), env);
  assert.equal(setupPage.status, 200);
  const setupHtml = await setupPage.text();
  assert.ok(setupHtml.includes("Create Workspace"));
  assert.equal(await store.getText("ADMIN_TOKEN"), null);

  const settingsUnauthApi = await handleRequest(new Request("https://ex.com/settings"), env);
  assert.equal(settingsUnauthApi.status, 401);
  assert.equal(await settingsUnauthApi.text(), "Unauthorized");
  assert.equal(await store.getText("ADMIN_TOKEN"), null);

  const settingsUnauthHtml = await handleRequest(new Request("https://ex.com/settings", {
    headers: { Accept: "text/html" }
  }), env);
  assert.equal(settingsUnauthHtml.status, 401);
  assert.ok((await settingsUnauthHtml.text()).includes("Create Workspace"));
  assert.equal(await store.getText("ADMIN_TOKEN"), null);
});

test("first-run setup, cookie login/logout, CSRF checks, and webhook cookie rejection work end-to-end", async () => {
  const store = createMemoryStore();
  const env = { SETTINGS_STORE: store };

  const crossOriginInit = await handleRequest(new Request("https://ex.com/setup/init", {
    method: "POST",
    headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
    body: JSON.stringify({})
  }), env);
  assert.equal(crossOriginInit.status, 403);

  const shortTokenInit = await handleRequest(new Request("https://ex.com/setup/init", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
    body: JSON.stringify({ adminToken: "short" })
  }), env);
  assert.equal(shortTokenInit.status, 400);

  const initRes = await handleRequest(new Request("https://ex.com/setup/init", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
    body: JSON.stringify({})
  }), env);
  assert.equal(initRes.status, 200);
  const initData = await initRes.json();
  assert.equal(initData.success, true);
  assert.ok(initData.adminToken);
  const setCookie = initRes.headers.get("Set-Cookie") || "";
  assert.ok(setCookie.includes("et_admin_token="));
  assert.ok(setCookie.includes("HttpOnly"));
  assert.ok(setCookie.includes("SameSite=Strict"));
  assert.ok(setCookie.includes("Secure"));
  const cookieHeader = setCookie.split(";")[0];

  const repeatInit = await handleRequest(new Request("https://ex.com/setup/init", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
    body: JSON.stringify({})
  }), env);
  assert.equal(repeatInit.status, 403);

  const envPinnedInit = await handleRequest(new Request("https://ex.com/setup/init", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
    body: JSON.stringify({})
  }), { SETTINGS_STORE: createMemoryStore(), ADMIN_TOKEN: "pinned-admin" });
  assert.equal(envPinnedInit.status, 403);

  const settingsExistsInit = await handleRequest(new Request("https://ex.com/setup/init", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
    body: JSON.stringify({})
  }), { SETTINGS_STORE: createMemoryStore({ settings: { sensitivity: "low" } }) });
  assert.equal(settingsExistsInit.status, 403);

  const rootAfterInit = await handleRequest(new Request("https://ex.com/", {
    headers: { Accept: "text/html" }
  }), env);
  assert.equal(rootAfterInit.status, 200);
  assert.ok((await rootAfterInit.text()).includes("Sign In"));

  const rootWithCookie = await handleRequest(new Request("https://ex.com/", {
    headers: { Accept: "text/html", Cookie: cookieHeader }
  }), env);
  assert.equal(rootWithCookie.status, 302);
  assert.ok(rootWithCookie.headers.get("Location").endsWith("/settings"));

  const cookieGet = await handleRequest(new Request("https://ex.com/settings", {
    headers: { Accept: "application/json", Cookie: cookieHeader }
  }), env);
  assert.equal(cookieGet.status, 200);
  const meta = (await cookieGet.json())._meta;
  assert.equal(meta.envPinnedAdmin, false);
  assert.equal(meta.envPinnedIngest, false);
  assert.equal(meta.hasEnvPushover, false);

  const csrfCrossOrigin = await handleRequest(new Request("https://ex.com/settings", {
    method: "POST",
    headers: { Origin: "https://evil.example", Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ sensitivity: "high" })
  }), env);
  assert.equal(csrfCrossOrigin.status, 403);

  const csrfMissingOrigin = await handleRequest(new Request("https://ex.com/settings", {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ sensitivity: "high" })
  }), env);
  assert.equal(csrfMissingOrigin.status, 403);

  const csrfSameOrigin = await handleRequest(new Request("https://ex.com/settings", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Sec-Fetch-Site": "same-origin", Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ sensitivity: "high" })
  }), env);
  assert.equal(csrfSameOrigin.status, 200);

  const inboundWithAdminCookie = await handleRequest(new Request("https://ex.com/inbound/email", {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "a@b.com", subject: "s", text: "b" })
  }), env);
  assert.equal(inboundWithAdminCookie.status, 401);

  const inboundMsgWithAdminCookie = await handleRequest(new Request("https://ex.com/inbound/message", {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "hello" })
  }), env);
  assert.equal(inboundMsgWithAdminCookie.status, 401);

  const badLogin = await handleRequest(new Request("https://ex.com/setup/login", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
    body: JSON.stringify({ token: "wrong-token" })
  }), env);
  assert.equal(badLogin.status, 401);

  const okLogin = await handleRequest(new Request("https://ex.com/setup/login", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
    body: JSON.stringify({ token: initData.adminToken })
  }), env);
  assert.equal(okLogin.status, 200);
  assert.ok((okLogin.headers.get("Set-Cookie") || "").includes("HttpOnly"));

  const rotateAdmin = await handleRequest(new Request("https://ex.com/settings/rotate-token", {
    method: "POST",
    headers: { Origin: "https://ex.com", Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ key: "ADMIN_TOKEN" })
  }), env);
  assert.equal(rotateAdmin.status, 200);
  const rotatedJson = await rotateAdmin.json();
  assert.equal(rotatedJson.envPinned, false);
  assert.ok((rotateAdmin.headers.get("Set-Cookie") || "").includes(encodeURIComponent(rotatedJson.token)));

  const logoutRes = await handleRequest(new Request("https://ex.com/setup/logout", {
    method: "POST",
    headers: { Origin: "https://ex.com" }
  }), env);
  assert.equal(logoutRes.status, 200);
  assert.ok((logoutRes.headers.get("Set-Cookie") || "").includes("Max-Age=0"));

  const queryCookieRes = await handleRequest(new Request(`https://ex.com/settings?token=${encodeURIComponent(rotatedJson.token)}`, {
    headers: { Accept: "text/html" }
  }), env);
  assert.equal(queryCookieRes.status, 200);
  assert.ok((queryCookieRes.headers.get("Set-Cookie") || "").includes("HttpOnly"));
  assert.equal(queryCookieRes.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(queryCookieRes.headers.get("X-Frame-Options"), "DENY");
  assert.equal(queryCookieRes.headers.get("Cache-Control"), "no-store");

  const authProviderInit = await handleRequest(new Request("https://ex.com/setup/init", {
    method: "POST",
    headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
    body: JSON.stringify({})
  }), { SETTINGS_STORE: createMemoryStore(), AUTH_PROVIDER: { id: "rbac", authenticate: async () => ({ authenticated: false, status: 401 }) } });
  assert.equal(authProviderInit.status, 403);

  const crossOriginLogin = await handleRequest(new Request("https://ex.com/setup/login", {
    method: "POST",
    headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
    body: JSON.stringify({ token: rotatedJson.token })
  }), env);
  assert.equal(crossOriginLogin.status, 403);

  const crossOriginLogout = await handleRequest(new Request("https://ex.com/setup/logout", {
    method: "POST",
    headers: { "Sec-Fetch-Site": "cross-site" }
  }), env);
  assert.equal(crossOriginLogout.status, 403);

  const crossSiteCookiePost = await handleRequest(new Request("https://ex.com/settings", {
    method: "POST",
    headers: {
      Origin: "https://ex.com",
      "Sec-Fetch-Site": "cross-site",
      Cookie: `et_admin_token=${encodeURIComponent(rotatedJson.token)}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ sensitivity: "low" })
  }), env);
  assert.equal(crossSiteCookiePost.status, 403);

  const raceStore = createMemoryStore();
  const raceEnv = { SETTINGS_STORE: raceStore };
  const [rA, rB] = await Promise.all([
    handleRequest(new Request("https://ex.com/setup/init", {
      method: "POST",
      headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
      body: JSON.stringify({ adminToken: "first&token+1#abc" })
    }), raceEnv),
    handleRequest(new Request("https://ex.com/setup/init", {
      method: "POST",
      headers: { Origin: "https://ex.com", "Content-Type": "application/json" },
      body: JSON.stringify({ adminToken: "second&token+2#def" })
    }), raceEnv)
  ]);
  assert.deepEqual([rA.status, rB.status].sort(), [200, 403]);
  const winnerData = await (rA.status === 200 ? rA : rB).json();
  assert.equal(await raceStore.getText("ADMIN_TOKEN"), winnerData.adminToken);
});

test("settings and diagnostic routes reject malformed or non-object JSON payloads cleanly", async () => {
  const env = { ADMIN_TOKEN: "adm", SETTINGS_STORE: createMemoryStore() };
  const headers = { "X-Admin-Token": "adm", "Content-Type": "application/json" };

  for (const endpoint of ["/settings", "/settings/import"]) {
    for (const body of ["{bad", "[]", "\"str\"", "null"]) {
      const res = await handleRequest(new Request(`https://ex.com${endpoint}`, { method: "POST", headers, body }), env);
      assert.equal(res.status, 400);
    }
  }

  for (const endpoint of ["/settings/reset", "/settings/rotate-token", "/test/ai", "/test/telegram/chats"]) {
    const res = await handleRequest(new Request(`https://ex.com${endpoint}`, { method: "POST", headers, body: "null" }), env);
    assert.notEqual(res.status, 500);
  }

  for (const body of ["[]", JSON.stringify({ type: 123 }), JSON.stringify({ type: "   " })]) {
    const res = await handleRequest(new Request("https://ex.com/test/notify", { method: "POST", headers, body }), env);
    assert.equal(res.status, 400);
  }

  const protoRes = await handleRequest(new Request("https://ex.com/test/notify", {
    method: "POST",
    headers,
    body: JSON.stringify({ type: "toString" })
  }), env);
  assert.equal(protoRes.status, 502);
  assert.match((await protoRes.json()).message, /Unknown notification type: toString/);
});

test("/inbound/email and /test/inbound parse multipart/form-data and urlencoded CloudMailin/Mailgun webhooks and dedupe by headers[message_id]", async () => {
  const seenPrompts = [];
  const store = createMemoryStore({
    settings: { notificationTargets: [{ id: "1", type: "ntfy", topic: "alerts" }] }
  });
  const env = {
    ADMIN_TOKEN: "adm",
    INGEST_TOKEN: "secret-ingest",
    SETTINGS_STORE: store,
    AI: {
      run: async (_model, input) => {
        const prompt = input?.messages?.map((m) => m.content).join("\n") || JSON.stringify(input);
        seenPrompts.push(prompt);
        return { response: { is_urgent: true, account_type: "PERSONAL", reason: "Urgent test", summary: "Summary text" } };
      }
    }
  };

  const makeMultipart = (msgId, subject) => {
    const form = new FormData();
    form.append("envelope[from]", "patricksim09+SRS=abc=KP=gmail.com=sender@hotmail.com");
    form.append("envelope[to]", "c63e6e25654088b85d58@cloudmailin.net");
    form.append("headers[from]", "HaHaBlah <taphahablah@gmail.com>");
    form.append("headers[to]", "Patrick Sim <patricksim09@hotmail.com>");
    form.append("headers[subject]", subject);
    form.append("headers[message_id]", msgId);
    form.append("plain", "Important multipart body.");
    return form;
  };

  const firstRes = await handleRequest(new Request("https://ex.com/inbound/email?token=secret-ingest", {
    method: "POST",
    body: makeMultipart("<mp-dedupe-1@gmail.com>", "Re: Urgent Multipart Check")
  }), env);
  assert.equal(firstRes.status, 200);
  const firstJson = await firstRes.json();
  assert.equal(firstJson.status, "processed");
  assert.equal(firstJson.triage._meta.deduplicated, false);
  assert.ok(seenPrompts[0].includes("HaHaBlah <taphahablah@gmail.com>"));
  assert.ok(seenPrompts[0].includes("Re: Urgent Multipart Check"));
  assert.ok(!seenPrompts[0].includes("(No Subject)"));
  assert.ok(!seenPrompts[0].includes("Unknown Sender"));

  const dupRes = await handleRequest(new Request("https://ex.com/inbound/email?token=secret-ingest", {
    method: "POST",
    body: makeMultipart("<mp-dedupe-1@gmail.com>", "Re: Urgent Multipart Check")
  }), env);
  assert.equal(dupRes.status, 200);
  assert.equal((await dupRes.json()).triage._meta.deduplicated, true);

  const formParams = new URLSearchParams({
    from: "Sender <sender@mailgun.test>",
    recipient: "me@example.com",
    subject: "URL-Encoded Alert",
    "body-plain": "Encoded body text",
    "Message-Id": "<urlencoded-1@mailgun.test>"
  });
  const encRes = await handleRequest(new Request("https://ex.com/inbound/email", {
    method: "POST",
    headers: { "X-Ingest-Token": "secret-ingest", "Content-Type": "application/x-www-form-urlencoded" },
    body: formParams.toString()
  }), env);
  assert.equal(encRes.status, 200);
  assert.ok(seenPrompts[1].includes("Sender <sender@mailgun.test>"));
  assert.ok(seenPrompts[1].includes("URL-Encoded Alert"));

  const diagRes = await handleRequest(new Request("https://ex.com/test/inbound?token=adm", {
    method: "POST",
    body: makeMultipart("<diag-mp-1@gmail.com>", "Diag Multipart Subject")
  }), env);
  assert.equal(diagRes.status, 200);
  assert.ok(seenPrompts[2].includes("Diag Multipart Subject"));
  assert.ok(seenPrompts[2].includes("HaHaBlah <taphahablah@gmail.com>"));

  const boundary = "----fallbackboundary";
  const rawMultipart = [
    `--${boundary}\r\nContent-Disposition: form-data; name="headers[from]"\r\n\r\nFallback <fallback@example.com>\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="headers[subject]"\r\n\r\nFallback Multipart Subject\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="plain"\r\n\r\nRecovered via fallback text parser.\r\n`,
    `--${boundary}--\r\n`
  ].join("");
  const fallbackRes = await handleRequest(new Request("https://ex.com/inbound/email", {
    method: "POST",
    headers: { "X-Ingest-Token": "secret-ingest", "Content-Type": "multipart/form-data" },
    body: rawMultipart
  }), env);
  assert.equal(fallbackRes.status, 200);
  assert.ok(seenPrompts[3].includes("Fallback <fallback@example.com>"));
  assert.ok(seenPrompts[3].includes("Fallback Multipart Subject"));
});

test("setup and settings HTML render clickable external service links with safe target and rel attributes", async () => {
  const store = createMemoryStore();
  const setupRes = await handleRequest(new Request("https://ex.com/", { headers: { Accept: "text/html" } }), { SETTINGS_STORE: store });
  assert.equal(setupRes.status, 200);
  const setupHtml = await setupRes.text();
  for (const url of [
    "https://ntfy.sh",
    "https://t.me/BotFather",
    "https://pushover.net",
    "https://api.slack.com/apps",
    "https://www.cloudmailin.com",
    "https://resend.com/docs/dashboard/receiving/introduction",
    "https://dash.cloudflare.com"
  ]) {
    assert.ok(setupHtml.includes(`href="${url}"`), `setupHtml missing link ${url}`);
  }

  const settingsRes = await handleRequest(new Request("https://ex.com/settings?token=adm"), { ADMIN_TOKEN: "adm", SETTINGS_STORE: store });
  assert.equal(settingsRes.status, 200);
  const settingsHtml = await settingsRes.text();
  for (const url of [
    "https://www.cloudmailin.com",
    "https://resend.com/docs/dashboard/receiving/introduction",
    "https://dash.cloudflare.com",
    "https://dash.cloudflare.com/?to=/:account/ai/ai-gateway",
    "https://n8n.io",
    "https://zapier.com",
    "https://pushover.net",
    "https://pushover.net/apps/build",
    "https://t.me/BotFather",
    "https://ntfy.sh",
    "https://api.slack.com/apps",
    "https://platform.openai.com/api-keys"
  ]) {
    assert.ok(settingsHtml.includes(url), `settingsHtml missing link ${url}`);
  }
  assert.ok(settingsHtml.includes('id="aiProviderLinks"'));
  assert.ok(settingsHtml.includes('target="_blank" rel="noopener noreferrer"'));
  const scriptSrcIdx = settingsHtml.indexOf('<script src="/settings/form-state.js"></script>');
  const inlineScriptIdx = settingsHtml.indexOf("<script>");
  assert.ok(scriptSrcIdx > -1 && scriptSrcIdx < inlineScriptIdx);

  const unauthScript = await handleRequest(new Request("https://ex.com/settings/form-state.js"), { ADMIN_TOKEN: "adm", SETTINGS_STORE: store });
  assert.equal(unauthScript.status, 401);

  const authScript = await handleRequest(new Request("https://ex.com/settings/form-state.js", {
    headers: { "X-Admin-Token": "adm" }
  }), { ADMIN_TOKEN: "adm", SETTINGS_STORE: store });
  assert.equal(authScript.status, 200);
  assert.equal(authScript.headers.get("Content-Type"), "application/javascript; charset=utf-8");
  assert.equal(authScript.headers.get("Cache-Control"), "no-store");
  assert.equal(authScript.headers.get("X-Content-Type-Options"), "nosniff");
  const scriptBody = await authScript.text();
  const mockWin = {};
  new Function("window", scriptBody)(mockWin);
  assert.equal(typeof mockWin.PushinSettingsFormState?.buildBoxPromptProfile, "function");
  assert.equal(typeof mockWin.PushinSettingsFormState?.matchCascadePreset, "function");
  assert.equal(typeof mockWin.PushinSettingsFormState?.switchAiCredentialFormProvider, "function");

  assert.match(scriptBody, /var __name\s*=\s*function/);
  const simulatedKeepNames = scriptBody.replace(
    /const buildBoxPromptProfile = \(/,
    'const buildBoxPromptProfile = __name(('
  ).replace(
    /const extractBoxState = \(/,
    'const extractBoxState = __name(('
  ).replace(
    / {2}\};\r?\n\r?\n {2}const extractBoxState/,
    '  }, "buildBoxPromptProfile");\n\n  const extractBoxState'
  ).replace(
    / {2}\};\r?\n\r?\n {2}const isLocalOrPrivateHost/,
    '  }, "extractBoxState");\n\n  const isLocalOrPrivateHost'
  );
  assert.ok(simulatedKeepNames.includes('__name(('));
  const bundledWin = {};
  new Function("window", simulatedKeepNames)(bundledWin);
  assert.equal(bundledWin.PushinSettingsFormState.buildBoxPromptProfile({ notifyMe: "Alerts" }).mode, "boxes");
});

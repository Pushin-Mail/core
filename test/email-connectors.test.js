import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemorySyncCursorStore } from "../src/core/sync-stores.js";
import { createMsGraphConnector } from "../src/connectors/email/ms-graph.js";
import { createGmailConnector } from "../src/connectors/email/gmail.js";
import { createJmapConnector } from "../src/connectors/email/jmap.js";
import { createImapConnector, extractImapLiteral } from "../src/connectors/email/imap.js";
import { createMemorySecretVault } from "../src/core/secret-vault.js";
import { createMemoryDedupeStore } from "../src/core/sync-stores.js";
import { createConnectorRunner } from "../src/connectors/base.js";
import { createNodeImapTransport } from "../src/runtimes/node-imap-transport.js";
import { createZohoConnector } from "../src/connectors/email/zoho.js";
import { discoverEmailProvider, parseAutoconfigXml } from "../src/connectors/email/discovery.js";
import { createCloudflareImapTransport } from "../src/runtimes/cloudflare-imap-transport.js";
import { createDenoImapTransport } from "../src/runtimes/deno-imap-transport.js";
import {
  appendMicrosoftErrorHint,
  exchangeAuthorizationCode,
  getOAuthEndpoints,
  normalizeMicrosoftTenantId,
  pollMicrosoftDeviceCode,
  resolveOAuthAppConfig,
  startMicrosoftDeviceCode
} from "../src/connectors/email/oauth-flow.js";

const mockTokenManager = { getAccessToken: async () => "access-tok" };

test("MS Graph connector syncs delta cursor, renews subscription, and validates webhook", async () => {
  const cursorStore = createMemorySyncCursorStore();
  const deltaUrls = [];
  let expired = false;
  const recent = new Date(Date.now() + 60000).toISOString();
  const graph = createMsGraphConnector({
    tokenManager: mockTokenManager,
    cursorStore,
    clientState: "cs-123",
    fetch: async (url) => {
      if (url.includes("/delta")) {
        deltaUrls.push(url);
        if (url.includes("$select=")) {
          return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?tok=d1" }));
        }
        if (expired) return new Response(JSON.stringify({ error: { code: "syncStateNotFound" } }), { status: 410 });
        return new Response(JSON.stringify({
          value: [{ id: "gone", "@removed": { reason: "deleted" } }, { id: "old", subject: "Old", receivedDateTime: "2024-01-01T00:00:00Z" }, { id: "m1", receivedDateTime: recent, internetMessageId: "<g1@ex.com>", from: { emailAddress: { name: "Bob", address: "bob@ex.com" } }, subject: "Hi", body: { contentType: "html", content: "<p>Hello</p>" } }],
          "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?tok=d2"
        }));
      }
      return new Response(JSON.stringify({ id: "sub1" }));
    }
  });

  const legacyCursor = { deltaLink: "https://graph.microsoft.com/v1.0/delta?tok=id-only" };
  await cursorStore.setCursor({ provider: "ms_graph", accountId: "default" }, legacyCursor);
  assert.deepEqual((await graph.syncDelta()).envelopes, []);
  const firstQuery = new URL(deltaUrls[0]).searchParams;
  assert.equal(firstQuery.get("changeType"), "created");
  assert.match(firstQuery.get("$filter"), /^receivedDateTime ge \d{4}-/);
  assert.ok(["from", "subject", "body"].every((field) => firstQuery.get("$select").split(",").includes(field)));

  const res = await graph.syncDelta();
  assert.equal(deltaUrls.at(-1), "https://graph.microsoft.com/v1.0/delta?tok=d1");
  assert.equal(res.envelopes.length, 1);
  assert.equal(res.envelopes[0].bodyText, "Hello");
  assert.equal(res.deltaLink, "https://graph.microsoft.com/v1.0/delta?tok=d2");
  expired = true;
  const recovered = await graph.syncDelta();
  assert.deepEqual([recovered.envelopes, recovered.rebootstrapped, recovered.deltaLink], [[], true, "https://graph.microsoft.com/v1.0/delta?tok=d1"]);
  assert.ok((await graph.renewSubscription("sub1")).id === "sub1");

  const handshake = await graph.handleWebhook(new Request("https://ex.com/hook?validationToken=vt-99"));
  assert.equal(await handshake.response.text(), "vt-99");
  const badState = await graph.handleWebhook(new Request("https://ex.com/hook", { method: "POST", body: JSON.stringify({ value: [{ clientState: "wrong" }] }) }));
  assert.equal(badState.response.status, 401);
});

test("Gmail connector bootstraps history cursor, syncs added messages, and parses Pub/Sub push", async () => {
  const cursorStore = createMemorySyncCursorStore();
  const bodyB64 = btoa("Urgent Gmail").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const gmail = createGmailConnector({
    tokenManager: mockTokenManager,
    cursorStore,
    fetch: async (url) => {
      if (url.includes("/profile")) return new Response(JSON.stringify({ historyId: "100" }));
      if (url.includes("/history")) return new Response(JSON.stringify({ historyId: "105", history: [{ messagesAdded: [{ message: { id: "gm1" } }] }] }));
      if (url.includes("/messages/gm1")) {
        return new Response(JSON.stringify({
          id: "gm1",
          payload: {
            mimeType: "text/plain",
            headers: [{ name: "From", value: "alice@ex.com" }, { name: "Subject", value: "Action" }, { name: "Message-ID", value: "<gm1@ex.com>" }],
            body: { data: bodyB64 }
          }
        }));
      }
      return new Response(JSON.stringify({ historyId: "106" }));
    }
  });

  const boot = await gmail.syncHistory();
  assert.equal(boot.historyId, "100");
  const synced = await gmail.syncHistory();
  assert.equal(synced.envelopes.length, 1);
  assert.equal(synced.envelopes[0].bodyText, "Urgent Gmail");
  assert.equal(synced.historyId, "105");

  const pubsubData = btoa(JSON.stringify({ emailAddress: "me@ex.com", historyId: 108 }));
  const pushed = await gmail.handleWebhook(new Request("https://ex.com/pubsub", { method: "POST", body: JSON.stringify({ message: { data: pubsubData } }) }));
  assert.equal(pushed.historyId, "108");
});

test("JMAP connector discovers session, syncs state cursor, and parses StateChange push", async () => {
  const cursorStore = createMemorySyncCursorStore();
  const jmap = createJmapConnector({
    origin: "https://jmap.example.com",
    token: "jt",
    cursorStore,
    fetch: async (url) => {
      if (url.includes(".well-known/jmap")) {
        return new Response(JSON.stringify({ apiUrl: "https://jmap.example.com/api", primaryAccounts: { "urn:ietf:params:jmap:mail": "acc1" } }));
      }
      return new Response(JSON.stringify({
        methodResponses: [
          ["Email/changes", { newState: "s2" }, "c1"],
          ["Email/get", { state: "s2", list: [{ id: "e1", messageId: ["<j1@ex.com>"], from: [{ email: "boss@ex.com" }], subject: "JMAP Ping", textBody: [{ partId: "1" }], bodyValues: { 1: { value: "Review PR" } } }] }, "g1"]
        ]
      }));
    }
  });
  const res = await jmap.syncChanges();
  assert.equal(res.envelopes.length, 1);
  assert.equal(res.envelopes[0].bodyText, "Review PR");
  assert.equal(res.state, "s2");
  const push = await jmap.handlePush(new Request("https://ex.com/push", { method: "POST", body: JSON.stringify({ "@type": "StateChange", changed: { acc1: { Email: "s3" } } }) }));
  assert.equal(push.state, "s3");
});

test("IMAP connector uses read-only EXAMINE, UID cursor, and XOAUTH2", async () => {
  const cursorStore = createMemorySyncCursorStore();
  const sent = [];
  const imap = createImapConnector({
    host: "imap.example.com",
    user: "me@example.com",
    accessToken: "oauth-tok",
    cursorStore,
    transportFactory: async () => ({
      async sendCommand(_tag, cmd) {
        sent.push(cmd);
        if (cmd.startsWith("EXAMINE")) return "* OK [UIDVALIDITY 77]\r\nA OK";
        if (cmd.startsWith("UID SEARCH")) return "* SEARCH 10 11\r\nA OK";
        if (cmd.startsWith("UID FETCH")) return "From: bob@ex.com\r\nSubject: IMAP Test\r\n\r\nHello IMAP";
        return "A OK";
      },
      async idle() { return true; },
      close() {}
    })
  });
  const out = await imap.syncNew();
  assert.equal(out.envelopes.length, 2);
  assert.equal(out.cursor.lastUid, 11);
  assert.ok(sent.some((c) => c.startsWith("AUTHENTICATE XOAUTH2")));
  assert.ok(sent.some((c) => c.startsWith("EXAMINE")));
  assert.equal(await imap.idleOnce(10), true);
  await imap.disconnect();
});

test("IMAP extracts BODY[] literals, sanitizes CRLF, reads SecretVault, and runner rolls back dedupe on failure", async () => {
  const mime = "From: sec@ex.com\r\nSubject: Café 🚨\r\n\r\nBody text 日本語";
  const mimeBytes = new TextEncoder().encode(mime).byteLength;
  const framed = `* 1 FETCH (BODY[] {${mimeBytes}}\r\n${mime})\r\nA OK`;
  assert.equal(extractImapLiteral(framed), mime);

  const listeners = {};
  const written = [];
  const fakeSocket = {
    on(evt, fn) { listeners[evt] = fn; },
    write(chunk) {
      written.push(chunk);
      if (chunk.includes("FETCH")) {
        const body = "From: a@ex.com\r\n\r\nFake A1 OK inside body 🚨";
        const len = new TextEncoder().encode(body).byteLength;
        const full = new TextEncoder().encode(`* 1 FETCH (BODY[] {${len}}\r\n${body})\r\nA1 OK FETCH completed\r\n`);
        listeners.data(full.subarray(0, 35));
        listeners.data(full.subarray(35));
      } else if (chunk.includes("IDLE\r\n")) {
        listeners.data(new TextEncoder().encode("+ idling\r\n"));
        setTimeout(() => listeners.data(new TextEncoder().encode("* 2 EXISTS\r\n")), 5);
      } else if (chunk.includes("DONE\r\n")) {
        listeners.data(new TextEncoder().encode("IDLE1 OK Terminated\r\n"));
      }
    },
    end() {},
    destroy() {}
  };
  const nodeTransport = await createNodeImapTransport({ socket: fakeSocket });
  const fetchOut = await nodeTransport.sendCommand("A1", "UID FETCH 1 (BODY.PEEK[])");
  assert.ok(fetchOut.includes("Fake A1 OK inside body 🚨"));
  assert.ok(fetchOut.includes("A1 OK FETCH completed"));
  assert.equal(await nodeTransport.idle(500), true);
  assert.ok(written.some((w) => w === "DONE\r\n"));

  const vault = createMemorySecretVault();
  const vaultScope = { provider: "imap", accountId: "v1", name: "login" };
  await vault.setSecret(vaultScope, { password: "pw\"line\r\nINJECT" });
  const cmds = [];
  const imap = createImapConnector({
    host: "imap.example.com",
    user: "me@ex.com\r\nX",
    mailbox: "INBOX\r\nNOOP",
    vault,
    vaultScope,
    transportFactory: async () => ({
      async sendCommand(_t, cmd) {
        cmds.push(cmd);
        if (cmd.startsWith("EXAMINE")) return "* OK [UIDVALIDITY 1]\r\nA OK";
        if (cmd.startsWith("UID SEARCH")) return "* SEARCH 5\r\nA OK";
        if (cmd.startsWith("UID FETCH")) return framed;
        return "A OK";
      },
      close() {}
    })
  });
  const res = await imap.syncNew();
  assert.equal(res.envelopes[0].bodyText, "Body text 日本語");
  assert.ok(cmds.every((c) => !c.includes("\r") && !c.includes("\n")));
  await imap.disconnect();

  const dedupeStore = createMemoryDedupeStore();
  let calls = 0;
  const runner = createConnectorRunner({
    source: { id: "s" },
    dedupeStore,
    triageFn: async () => {
      calls++;
      if (calls === 1) throw new Error("transient");
      return { ok: true };
    }
  });
  await assert.rejects(() => runner.processEnvelope({ source: { kind: "email", provider: "imap" }, messageId: "m-retry", bodyText: "hi" }), /transient/);
  const retry = await runner.processEnvelope({ source: { kind: "email", provider: "imap" }, messageId: "m-retry", bodyText: "hi" });
  assert.deepEqual(retry, { ok: true });
});

test("Zoho Mail connector bootstraps cursor, avoids empty-poll writes, fetches recent, and tags 401", async () => {
  let writes = 0;
  const baseStore = createMemorySyncCursorStore();
  const cursorStore = {
    getCursor: (s) => baseStore.getCursor(s),
    setCursor: async (s, c) => { writes++; return baseStore.setCursor(s, c); },
    deleteCursor: (s) => baseStore.deleteCursor(s)
  };
  let statusMode = "ok";
  let messages = [{ messageId: "100", folderId: "f1", receivedTime: 1000, fromAddress: "a@zoho.eu", subject: "Old", summary: "Hi" }];
  const zoho = createZohoConnector({
    tokenManager: mockTokenManager,
    region: "eu",
    cursorStore,
    fetch: async (url) => {
      if (statusMode === "401") return new Response(JSON.stringify({ data: { errorCode: "INVALID_OAUTHTOKEN" } }), { status: 401 });
      if (url.includes("/accounts?")) return new Response(JSON.stringify({ data: [{ accountId: "z1" }] }));
      if (url.endsWith("/accounts")) return new Response(JSON.stringify({ data: [{ accountId: "z1" }] }));
      if (url.includes("/folders") && !url.includes("/content")) return new Response(JSON.stringify({ data: [{ folderId: "f1", folderName: "Inbox", folderType: "Inbox" }] }));
      if (url.includes("/content")) return new Response(JSON.stringify({ data: { content: "Full Zoho Body" } }));
      if (url.includes("/messages/view")) return new Response(JSON.stringify({ data: messages }));
      return new Response(JSON.stringify({ data: [] }));
    }
  });

  await zoho.bootstrapCursor();
  assert.equal(writes, 1);

  const empty = await zoho.syncNew();
  assert.equal(empty.envelopes.length, 0);
  assert.equal(writes, 1);

  messages = [{ messageId: "101", folderId: "f1", receivedTime: 2000, fromAddress: "boss@zoho.eu", subject: "New" }, ...messages];
  const next = await zoho.syncNew();
  assert.equal(next.envelopes.length, 1);
  assert.equal(next.envelopes[0].bodyText, "Full Zoho Body");
  assert.equal(writes, 2);

  const recent = await zoho.fetchRecent(2);
  assert.equal(recent.length, 2);
  assert.equal(writes, 2);

  statusMode = "401";
  await assert.rejects(() => zoho.syncNew(), (err) => err.code === "auth_expired" && err.statusCode === 401);
});

test("Gmail, MS Graph, and JMAP avoid cursor writes on empty polls", async () => {
  const wrapCounter = () => {
    const base = createMemorySyncCursorStore();
    let writes = 0;
    return {
      get writes() { return writes; },
      getCursor: (s) => base.getCursor(s),
      setCursor: async (s, c) => { writes++; return base.setCursor(s, c); },
      deleteCursor: (s) => base.deleteCursor(s)
    };
  };

  const gCursor = wrapCounter();
  let gMode = "bump";
  const gmail = createGmailConnector({
    tokenManager: mockTokenManager,
    cursorStore: gCursor,
    fetch: async (url) => {
      if (url.includes("/profile")) return new Response(JSON.stringify({ historyId: "200" }));
      if (gMode === "404") return new Response(JSON.stringify({ error: { message: "History expired" } }), { status: 404 });
      return new Response(JSON.stringify({ historyId: "205", history: [] }));
    }
  });
  await gmail.bootstrapCursor();
  assert.equal(gCursor.writes, 1);
  await gmail.syncHistory();
  assert.equal(gCursor.writes, 1);
  gMode = "404";
  const reboot = await gmail.syncHistory();
  assert.equal(reboot.rebootstrapped, true);
  assert.equal(reboot.historyId, "200");
  assert.equal(gCursor.writes, 2);

  const mCursor = wrapCounter();
  const graph = createMsGraphConnector({
    tokenManager: mockTokenManager,
    cursorStore: mCursor,
    fetch: async () => new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?tok=same" }))
  });
  await graph.bootstrapCursor();
  assert.equal(mCursor.writes, 1);
  await graph.syncDelta();
  assert.equal(mCursor.writes, 1);

  const jCursor = wrapCounter();
  let jPhase = "boot";
  const jmap = createJmapConnector({
    origin: "https://jmap.example.com",
    token: "jt",
    cursorStore: jCursor,
    fetch: async (url) => {
      if (url.includes(".well-known/jmap")) return new Response(JSON.stringify({ apiUrl: "https://jmap.example.com/api", primaryAccounts: { "urn:ietf:params:jmap:mail": "a1" } }));
      if (jPhase === "boot") return new Response(JSON.stringify({ methodResponses: [["Email/query", { queryState: "s1" }, "q1"], ["Email/get", { state: "s1", list: [] }, "g0"]] }));
      return new Response(JSON.stringify({ methodResponses: [["Email/changes", { newState: "s2" }, "c1"], ["Email/get", { state: "s2", list: [] }, "g1"]] }));
    }
  });
  await jmap.bootstrapCursor();
  assert.equal(jCursor.writes, 1);
  jPhase = "poll";
  await jmap.syncChanges();
  assert.equal(jCursor.writes, 1);
});

test("discoverEmailProvider resolves offline catalog, well-known JMAP, autoconfig XML, MX, SRV, and manual fallback", async () => {
  let fetched = 0;
  const gmailHit = await discoverEmailProvider("alice@gmail.com", { fetch: async () => { fetched++; return new Response(""); } });
  assert.equal(gmailHit.providerId, "gmail");
  assert.equal(gmailHit.source, "catalog");
  assert.equal(fetched, 0);

  const jmapHit = await discoverEmailProvider("alice@jmap.example.org", {
    fetch: async (url) => (url.endsWith("/.well-known/jmap") ? new Response(JSON.stringify({ apiUrl: "https://jmap.example.org/api" })) : new Response("", { status: 404 }))
  });
  assert.equal(jmapHit.source, "well_known_jmap");
  assert.equal(jmapHit.origin, "https://jmap.example.org");

  const acHit = await discoverEmailProvider("alice@ac.example.org", {
    fetch: async (url) => (url.includes("config-v1.1.xml")
      ? new Response('<clientConfig version="1.1"><emailProvider id="ac"><incomingServer type="imap"><hostname>imap.ac.example.org</hostname><port>993</port><socketType>SSL</socketType></incomingServer></emailProvider></clientConfig>')
      : new Response("", { status: 404 }))
  });
  assert.equal(acHit.source, "autoconfig");
  assert.equal(acHit.host, "imap.ac.example.org");

  const mxHit = await discoverEmailProvider("ceo@company.example.org", {
    fetch: async () => new Response("", { status: 404 }),
    dnsResolver: { resolveMx: async () => [{ exchange: "aspmx.l.google.com", priority: 10 }] }
  });
  assert.equal(mxHit.source, "mx");
  assert.equal(mxHit.providerId, "gmail");

  const srvHit = await discoverEmailProvider("dev@srv.example.org", {
    fetch: async () => new Response("", { status: 404 }),
    dnsResolver: {
      resolveMx: async () => [],
      resolveSrv: async (name) => (name.startsWith("_imaps") ? [{ name: "mail.srv.example.org", port: 993, priority: 0, weight: 1 }] : [])
    }
  });
  assert.equal(srvHit.source, "srv");
  assert.equal(srvHit.host, "mail.srv.example.org");

  const urls = [];
  const manual = await discoverEmailProvider("nobody@unknown.example.org", {
    fetch: async (url) => { urls.push(url); return new Response("", { status: 404 }); }
  });
  assert.equal(manual.source, "manual");
  assert.ok(urls.every((u) => !u.includes("thunderbird.net")));
});

test("Cloudflare and Deno IMAP transports frame tagged responses over streams", async () => {
  const makeStreamSocket = () => {
    let controllerRef = null;
    const readable = new ReadableStream({ start(c) { controllerRef = c; } });
    const writable = new globalThis.WritableStream({
      write(chunk) {
        const cmd = new TextDecoder().decode(chunk);
        const tag = cmd.split(" ")[0];
        controllerRef.enqueue(new TextEncoder().encode(`* OK ready\r\n${tag} OK done\r\n`));
      }
    });
    return { readable, writable, opened: Promise.resolve(), close: async () => {} };
  };

  const cfTransport = await createCloudflareImapTransport({
    host: "imap.example.com",
    connect: () => makeStreamSocket()
  });
  assert.ok((await cfTransport.sendCommand("A1", "NOOP")).includes("A1 OK done"));
  await cfTransport.close();

  const denoTransport = await createDenoImapTransport({
    host: "imap.example.com",
    connectTls: async () => makeStreamSocket()
  });
  assert.ok((await denoTransport.sendCommand("B1", "NOOP")).includes("B1 OK done"));
  await denoTransport.close();

  const localXml = '<clientConfig version="1.1"><emailProvider id="lan"><incomingServer type="imap"><hostname>mail.internal.local</hostname><port>993</port><socketType>SSL</socketType></incomingServer></emailProvider></clientConfig>';
  assert.equal(parseAutoconfigXml(localXml), null);
  assert.equal(parseAutoconfigXml(localXml.replace("mail.internal.local", "mail.internal.LOCAL")), null);
  assert.equal(parseAutoconfigXml(localXml.replace("mail.internal.local", "foo.LOCALHOST")), null);

  const preListeners = {};
  let preDestroyed = false;
  const preAbortTransport = await createNodeImapTransport({
    socket: {
      on(evt, fn) { preListeners[evt] = fn; },
      write() {},
      end() {},
      destroy() { preDestroyed = true; }
    }
  });
  const preAc = new AbortController();
  const preStart = Date.now();
  setTimeout(() => preAc.abort(), 15);
  assert.equal(await preAbortTransport.idle(60000, { signal: preAc.signal, doneTimeoutMs: 500 }), false);
  assert.equal(preDestroyed, true);
  assert.ok(Date.now() - preStart < 300);

  const doneListeners = {};
  let doneDestroyed = false;
  const doneTimeoutTransport = await createNodeImapTransport({
    socket: {
      on(evt, fn) { doneListeners[evt] = fn; },
      write(chunk) {
        if (chunk.includes("IDLE\r\n")) {
          doneListeners.data(new TextEncoder().encode("+ idling\r\n* 1 EXISTS\r\n"));
        }
      },
      end() {},
      destroy() { doneDestroyed = true; }
    }
  });
  await assert.rejects(() => doneTimeoutTransport.idle(60000, { doneTimeoutMs: 30 }), /DONE timed out/);
  assert.equal(doneDestroyed, true);

  let hsDestroyed = false;
  const hsTimeoutTransport = await createNodeImapTransport({
    socket: {
      on() {},
      write() {},
      end() {},
      destroy() { hsDestroyed = true; }
    }
  });
  await assert.rejects(() => hsTimeoutTransport.idle(60000, { doneTimeoutMs: 30 }), /handshake timed out/);
  assert.equal(hsDestroyed, true);

  const rejectListeners = {};
  let rejectDestroyed = false;
  const rejectTransport = await createNodeImapTransport({
    socket: {
      on(evt, fn) { rejectListeners[evt] = fn; },
      write(chunk) {
        if (chunk.includes("IDLE\r\n")) rejectListeners.data(new TextEncoder().encode("IDLE1 NO disabled\r\n"));
      },
      end() {},
      destroy() { rejectDestroyed = true; }
    }
  });
  await assert.rejects(() => rejectTransport.idle(60000, { doneTimeoutMs: 500 }), /IDLE rejected by server/);
  assert.equal(rejectDestroyed, true);

  const listeners = {};
  let destroyed = false;
  const abortTransport = await createNodeImapTransport({
    socket: {
      on(evt, fn) { listeners[evt] = fn; },
      write(chunk) {
        if (chunk.includes("IDLE\r\n")) listeners.data(new TextEncoder().encode("+ idling\r\n"));
      },
      end() {},
      destroy() { destroyed = true; }
    }
  });
  const ac = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => ac.abort(), 15);
  const woke = await abortTransport.idle(60000, { signal: ac.signal });
  assert.equal(woke, false);
  assert.equal(destroyed, true);
  assert.ok(Date.now() - startedAt < 300);
});

test("Microsoft OAuth helpers append actionable hints for common AADSTS misconfiguration errors", async () => {
  await assert.rejects(
    () => startMicrosoftDeviceCode({
      clientId: "ms-cid",
      fetch: async () => new Response(JSON.stringify({
        error: "invalid_client",
        error_description: "AADSTS7000218: The request body must contain client_secret."
      }), { status: 400 })
    }),
    /Allow public client flows/
  );

  await assert.rejects(
    () => startMicrosoftDeviceCode({
      clientId: "ms-cid",
      fetch: async () => new Response(JSON.stringify({
        error: "unauthorized_client",
        error_description: "AADSTS50194: Application is not configured as a multi-tenant application."
      }), { status: 400 })
    }),
    /personal Microsoft accounts/
  );

  const badId = await pollMicrosoftDeviceCode({
    clientId: "wrong-id",
    deviceCode: "dc-1",
    fetch: async () => new Response(JSON.stringify({
      error: "unauthorized_client",
      error_description: "AADSTS700016: Application with identifier was not found."
    }), { status: 400 })
  });
  assert.equal(badId.status, "error");
  assert.match(badId.error, /Application \(client\) ID/);

  const publicSecret = await pollMicrosoftDeviceCode({
    clientId: "ms-cid",
    deviceCode: "dc-1",
    fetch: async () => new Response(JSON.stringify({
      error: "invalid_client",
      error_description: "AADSTS700025: Client is public so neither client_assertion nor client_secret should be presented."
    }), { status: 400 })
  });
  assert.equal(publicSecret.status, "error");
  assert.match(publicSecret.error, /must not send a Client Secret/);

  await assert.rejects(
    () => exchangeAuthorizationCode({
      provider: "ms_graph",
      clientId: "ms-cid",
      code: "c1",
      redirectUri: "https://ex.com/cb",
      codeVerifier: "v1",
      fetch: async () => new Response(JSON.stringify({
        error: "invalid_client",
        error_description: "AADSTS7000218: missing client_secret"
      }), { status: 400 })
    }),
    /Allow public client flows/
  );

  await assert.rejects(
    () => exchangeAuthorizationCode({
      provider: "ms_graph",
      clientId: "ms-cid",
      code: "c1",
      redirectUri: "https://ex.com/cb",
      codeVerifier: "v1",
      fetch: async () => new Response(JSON.stringify({
        error: "invalid_request",
        error_description: "AADSTS50011: The redirect URI does not match."
      }), { status: 400 })
    }),
    /Redirect URI[\s\S]*Device Code/
  );

  const vault = createMemorySecretVault();
  const tenant = { orgId: "o1", userId: "u1", accountId: "a1" };
  assert.deepEqual(
    await resolveOAuthAppConfig({}, vault, "ms_graph", tenant, { builtInClientId: "bi-ms-id" }),
    { clientId: "bi-ms-id", clientSecret: "", source: "builtin" }
  );
  assert.deepEqual(
    await resolveOAuthAppConfig({}, vault, "ms_graph", tenant, { allowBuiltIn: false, builtInClientId: "bi-ms-id" }),
    { clientId: "", clientSecret: "", source: "none" }
  );

  await vault.setSecret(
    { tenant, provider: "oauth-app", accountId: "ms_graph", name: "app" },
    { clientId: "vault-ms-id", clientSecret: "vault-ms-sec" }
  );
  assert.deepEqual(
    await resolveOAuthAppConfig({}, vault, "ms_graph", tenant, { allowBuiltIn: false, builtInClientId: "bi-ms-id" }),
    { clientId: "vault-ms-id", clientSecret: "vault-ms-sec", source: "vault" }
  );
  assert.deepEqual(
    await resolveOAuthAppConfig(
      { MS_GRAPH_OAUTH_CLIENT_ID: "env-ms-id", MS_GRAPH_OAUTH_CLIENT_SECRET: "env-ms-sec" },
      vault,
      "ms_graph",
      tenant,
      { allowBuiltIn: false, builtInClientId: "bi-ms-id" }
    ),
    { clientId: "env-ms-id", clientSecret: "env-ms-sec", source: "env" }
  );
});

test("IMAP connector resolves string folders and avoids UID SEARCH ALL stack overflow", async () => {
  const examineFor = async (opts) => {
    const boxes = [];
    const imap = createImapConnector({
      host: "imap.example.com",
      user: "me@example.com",
      password: "pw",
      ...opts,
      transportFactory: async () => ({
        async sendCommand(_t, cmd) {
          const match = cmd.match(/^EXAMINE "([^"]*)"$/);
          if (match?.[1]) boxes.push(match[1]);
          return "* OK [UIDVALIDITY 7]\r\nA OK";
        },
        close() {}
      })
    });
    await imap.connect();
    await imap.disconnect();
    return boxes;
  };

  assert.deepEqual(await examineFor({ folders: "INBOX" }), ["INBOX"]);
  assert.deepEqual(await examineFor({ folders: "Archive, INBOX" }), ["Archive"]);
  assert.deepEqual(await examineFor({ folders: [], mailbox: "CustomBox" }), ["CustomBox"]);

  const uidNextCmds = [];
  const uidNextCursor = createMemorySyncCursorStore();
  const uidNextImap = createImapConnector({
    host: "imap.example.com",
    user: "me@example.com",
    password: "pw",
    cursorStore: uidNextCursor,
    accountId: "uidnext",
    transportFactory: async () => ({
      async sendCommand(_t, cmd) {
        uidNextCmds.push(cmd);
        if (cmd.startsWith("EXAMINE")) return "* 120 EXISTS\r\n* OK [UIDVALIDITY 9]\r\n* OK [UIDNEXT 50001]\r\nA OK";
        return "A OK";
      },
      close() {}
    })
  });
  const uidNextRes = await uidNextImap.bootstrapCursor();
  assert.deepEqual(uidNextRes, { uidValidity: 9, lastUid: 50000 });
  assert.ok(!uidNextCmds.some((c) => c.startsWith("UID SEARCH")));
  await uidNextImap.disconnect();

  const emptyCmds = [];
  const emptyImap = createImapConnector({
    host: "imap.example.com",
    user: "me@example.com",
    password: "pw",
    cursorStore: createMemorySyncCursorStore(),
    accountId: "empty",
    transportFactory: async () => ({
      async sendCommand(_t, cmd) {
        emptyCmds.push(cmd);
        if (cmd.startsWith("EXAMINE")) return "* 0 EXISTS\r\n* OK [UIDVALIDITY 11]\r\nA OK";
        return "A OK";
      },
      close() {}
    })
  });
  const emptyBoot = await emptyImap.bootstrapCursor();
  assert.deepEqual(emptyBoot, { uidValidity: 11, lastUid: 0 });
  const emptyRecent = await emptyImap.fetchRecent(3);
  assert.deepEqual(emptyRecent, []);
  assert.ok(!emptyCmds.some((c) => c.startsWith("UID SEARCH")));
  await emptyImap.disconnect();

  const largeUids = Array.from({ length: 150000 }, (_v, i) => i + 1).join(" ");
  const largeImap = createImapConnector({
    host: "imap.example.com",
    user: "me@example.com",
    password: "pw",
    cursorStore: createMemorySyncCursorStore(),
    accountId: "large",
    transportFactory: async () => ({
      async sendCommand(_t, cmd) {
        if (cmd.startsWith("EXAMINE")) return "* 150000 EXISTS\r\n* OK [UIDVALIDITY 12]\r\nA OK";
        if (cmd === "UID SEARCH ALL") return `* SEARCH ${largeUids}\r\nA OK`;
        return "A OK";
      },
      close() {}
    })
  });
  const largeBoot = await largeImap.bootstrapCursor();
  assert.deepEqual(largeBoot, { uidValidity: 12, lastUid: 150000 });
  await largeImap.disconnect();

  const recentCmds = [];
  const recentImap = createImapConnector({
    host: "imap.example.com",
    user: "me@example.com",
    password: "pw",
    transportFactory: async () => ({
      async sendCommand(_t, cmd) {
        recentCmds.push(cmd);
        if (cmd.startsWith("EXAMINE")) return "* 100 EXISTS\r\n* OK [UIDVALIDITY 15]\r\nA OK";
        if (cmd === "UID SEARCH 98:100") return "* SEARCH 500 501 502\r\nA OK";
        if (cmd.startsWith("UID FETCH")) {
          const uid = Number((cmd.match(/UID FETCH (\d+)/) || [])[1] || 0);
          const mime = `From: s${uid}@ex.com\r\nSubject: S${uid}\r\n\r\nBody ${uid}`;
          const size = new TextEncoder().encode(mime).byteLength;
          return `* ${uid} FETCH (BODY[] {${size}}\r\n${mime})\r\nA OK`;
        }
        return "A OK";
      },
      close() {}
    })
  });
  const recent = await recentImap.fetchRecent(3);
  assert.equal(recent.length, 3);
  assert.equal(recent[0].subject, "S502");
  assert.ok(recentCmds.includes("UID SEARCH 98:100"));
  assert.ok(!recentCmds.includes("UID SEARCH ALL"));
  await recentImap.disconnect();
});

test("Microsoft tenantId validation, endpoints, resolveOAuthAppConfig, and org AADSTS hints", async () => {
  assert.equal(normalizeMicrosoftTenantId(""), "");
  assert.equal(normalizeMicrosoftTenantId("  COMMON "), "");
  assert.equal(normalizeMicrosoftTenantId("3F639A9B-27C8-4403-82B1-EBFB88052D15"), "3f639a9b-27c8-4403-82b1-ebfb88052d15");
  assert.equal(normalizeMicrosoftTenantId("swinburne.edu.my"), "swinburne.edu.my");
  assert.equal(normalizeMicrosoftTenantId("organizations"), "organizations");
  assert.equal(normalizeMicrosoftTenantId("consumers"), "consumers");
  for (const bad of ["evil.com/path", "tenant?x=1", "tenant#frag", "user@org.com", "a..b", "bad tenant", ".lead", "trail."]) {
    assert.throws(() => normalizeMicrosoftTenantId(bad), (err) => Object(err).statusCode === 400, bad);
  }

  const defaultEndpoints = getOAuthEndpoints("ms_graph");
  assert.equal(defaultEndpoints.authorizeUrl, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  assert.equal(defaultEndpoints.tokenUrl, "https://login.microsoftonline.com/common/oauth2/v2.0/token");
  assert.equal(defaultEndpoints.deviceCodeUrl, "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode");

  const orgEndpoints = getOAuthEndpoints("ms_graph", "com", { tenantId: "swinburne.edu.my" });
  assert.equal(orgEndpoints.authorizeUrl, "https://login.microsoftonline.com/swinburne.edu.my/oauth2/v2.0/authorize");
  assert.equal(orgEndpoints.tokenUrl, "https://login.microsoftonline.com/swinburne.edu.my/oauth2/v2.0/token");
  assert.equal(orgEndpoints.deviceCodeUrl, "https://login.microsoftonline.com/swinburne.edu.my/oauth2/v2.0/devicecode");

  const vault = createMemorySecretVault();
  const tenant = { orgId: "o1", userId: "u1", accountId: "a1" };
  assert.deepEqual(
    await resolveOAuthAppConfig(
      { MS_GRAPH_OAUTH_CLIENT_ID: "env-cid", MS_GRAPH_OAUTH_TENANT_ID: "contoso.onmicrosoft.com" },
      vault,
      "ms_graph",
      tenant
    ),
    { clientId: "env-cid", clientSecret: "", source: "env", tenantId: "contoso.onmicrosoft.com" }
  );
  await vault.setSecret(
    { tenant, provider: "oauth-app", accountId: "ms_graph", name: "app" },
    { clientId: "vault-cid", clientSecret: "vault-sec", tenantId: "3f639a9b-27c8-4403-82b1-ebfb88052d15" }
  );
  assert.deepEqual(
    await resolveOAuthAppConfig({}, vault, "ms_graph", tenant, { allowBuiltIn: false }),
    { clientId: "vault-cid", clientSecret: "vault-sec", source: "vault", tenantId: "3f639a9b-27c8-4403-82b1-ebfb88052d15" }
  );

  assert.match(appendMicrosoftErrorHint("AADSTS50194: single-tenant"), /Directory \(tenant\) ID[\s\S]*personal Microsoft accounts/);
  assert.match(appendMicrosoftErrorHint("AADSTS65001: user consent disabled"), /user consent[\s\S]*Directory \(tenant\) ID[\s\S]*Power Automate/);
  assert.match(appendMicrosoftErrorHint("AADSTS90094: admin approval needed"), /user consent[\s\S]*Power Automate/);
  assert.match(appendMicrosoftErrorHint("AADSTS53003: conditional access"), /Conditional Access[\s\S]*connect-outlook/);
  assert.match(appendMicrosoftErrorHint("AADSTS50076: MFA required"), /MFA[\s\S]*interactive/);

  const declinedWithCode = await pollMicrosoftDeviceCode({
    clientId: "ms-cid",
    deviceCode: "dc-1",
    tenantId: "swinburne.edu.my",
    fetch: async (url) => {
      assert.equal(String(url), "https://login.microsoftonline.com/swinburne.edu.my/oauth2/v2.0/token");
      return new Response(JSON.stringify({
        error: "access_denied",
        error_description: "AADSTS65001: The user or administrator has not consented."
      }), { status: 400 });
    }
  });
  assert.equal(declinedWithCode.status, "declined");
  assert.match(declinedWithCode.error, /user consent/);

  const plainDeclined = await pollMicrosoftDeviceCode({
    clientId: "ms-cid",
    deviceCode: "dc-1",
    fetch: async () => new Response(JSON.stringify({ error: "access_denied" }), { status: 400 })
  });
  assert.deepEqual(plainDeclined, { status: "declined", error: "Microsoft sign-in was declined." });

  const badEnvCfg = await resolveOAuthAppConfig(
    { MS_GRAPH_OAUTH_CLIENT_ID: "env-cid", MS_GRAPH_OAUTH_TENANT_ID: "bad/tenant" },
    vault,
    "ms_graph",
    tenant
  );
  assert.equal(badEnvCfg.source, "env");
  assert.equal(badEnvCfg.clientId, "env-cid");
  assert.match(badEnvCfg.tenantIdError, /Invalid Microsoft Directory \(tenant\) ID/);

  await vault.setSecret(
    { tenant, provider: "oauth-app", accountId: "ms_graph", name: "app" },
    { clientId: "vault-cid", clientSecret: "vault-sec", tenantId: "https://evil.example/x" }
  );
  const badVaultCfg = await resolveOAuthAppConfig({}, vault, "ms_graph", tenant, { allowBuiltIn: false });
  assert.equal(badVaultCfg.source, "vault");
  assert.equal(badVaultCfg.clientId, "vault-cid");
  assert.match(badVaultCfg.tenantIdError, /Invalid Microsoft Directory \(tenant\) ID/);
});

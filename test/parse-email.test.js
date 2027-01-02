import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEmail, parseEmailSimple, decodeMimeHeader, stripHtml } from "../src/core/parse-email.js";

test("parseEmail extracts from simple MIME", async () => {
  const raw = "From: sender@test.com\r\nTo: me@test.com\r\nSubject: Test Subject\r\n\r\nHello world";
  const parsed = await parseEmail(raw);
  assert.equal(parsed.from, "sender@test.com");
  assert.equal(parsed.to, "me@test.com");
  assert.equal(parsed.subject, "Test Subject");
  assert.equal(parsed.body, "Hello world");
});

test("parseEmail strips HTML tags, styles, scripts, and decodes entities", async () => {
  const htmlRaw = "Content-Type: text/html\r\n\r\n<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Hi &amp; Welcome</h1><p>Body &lt;ok&gt;</p></body></html>";
  const parsed = await parseEmail(htmlRaw);
  assert.equal(parsed.body, "Hi & Welcome Body <ok>");
});

test("parseEmail handles non-ASCII subject (Q and B encoded words)", async () => {
  const rawQ = "From: sender@ex.com\r\nSubject: =?utf-8?q?Hello_World_=e2=9c=93_Cap?=\r\n\r\nBody";
  const parsedQ = await parseEmail(rawQ);
  assert.equal(parsedQ.subject, "Hello World ✓ Cap");

  const b64 = Buffer.from("Urgent ✓ Alert", "utf8").toString("base64");
  assert.equal(decodeMimeHeader(`=?UTF-8?B?${b64}?=`), "Urgent ✓ Alert");
});

test("parseEmail handles quoted-printable transfer encoding", async () => {
  const raw = "Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHello=20world!";
  const parsed = await parseEmail(raw);
  assert.ok(parsed.body.includes("Hello world!"));
});

test("parseEmail handles CloudMailin JSON webhook payload including HTML fallback", async () => {
  const raw = JSON.stringify({ email: { from: "sender@cloudmailin.net", subject: "CloudMailin Test", html: "<p>Test <b>body</b></p>" } });
  const parsed = await parseEmail(raw);
  assert.equal(parsed.from, "sender@cloudmailin.net");
  assert.equal(parsed.subject, "CloudMailin Test");
  assert.equal(parsed.body, "Test body");
});

test("parseEmail handles Resend Inbound JSON webhook payload", async () => {
  const raw = JSON.stringify({ sender: "sender@resend.app", subject: "Resend Test", text: "Resend body" });
  const parsed = await parseEmail(raw);
  assert.equal(parsed.from, "sender@resend.app");
  assert.equal(parsed.subject, "Resend Test");
  assert.equal(parsed.body, "Resend body");
});

test("stripHtml and maxBodyLength respect custom body limits", async () => {
  assert.equal(stripHtml("<p>One&nbsp;Two</p>"), "One Two");
  assert.equal(stripHtml("&#65;&#x42;&#99999999;&#xFFFFFFFFF;"), "AB&#99999999;&#xFFFFFFFFF;");
  const parsed = await parseEmail("From: a@b.com\r\nSubject: S\r\n\r\n0123456789", { maxBodyLength: 5 });
  assert.equal(parsed.body, "01234");
});

test("parseEmailSimple extracts To header with MIME decoding", () => {
  const b64 = Buffer.from("Recipient", "utf8").toString("base64");
  const parsed = parseEmailSimple(`From: Alice <a@b.com>\r\nTo: =?UTF-8?B?${b64}?= <c@d.com>\r\nSubject: Hi\r\n\r\nBody`);
  assert.equal(parsed.to, "Recipient <c@d.com>");
});

test("parseEmail parses CloudMailin Multipart - Normalized FormData with >3KB headers before plain and skips attachments", async () => {
  const form = new FormData();
  const longReceived = "from mail.example.com by mx.example.com with ESMTPS id " + "x".repeat(900);
  form.append("headers[received][0]", longReceived);
  form.append("headers[received][1]", longReceived);
  form.append("headers[received][2]", longReceived);
  form.append("headers[dkim_signature]", "v=1; a=rsa-sha256; d=google.com; s=2026; b=" + "A".repeat(700));
  form.append("envelope[from]", "patricksim09+SRS=abc=KP=gmail.com=sender@hotmail.com");
  form.append("envelope[to]", "c63e6e25654088b85d58@cloudmailin.net");
  form.append("headers[from]", "Google <no-reply@accounts.google.com>");
  form.append("headers[to]", "Patrick Sim <patricksim09@hotmail.com>");
  form.append("headers[reply_to]", "security@google.com");
  form.append("headers[subject]", "Security alert for taphahablah@gmail.com");
  form.append("headers[date]", "Tue, 29 Dec 2026 01:11:49 +0000");
  form.append("headers[message_id]", "<msg-cm-1@notifications.google.com>");
  form.append("plain", "We noticed a new sign-in on Windows.");
  form.append("attachments[0]", await new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "application/octet-stream" } }).blob(), "note.bin");

  const parsed = await parseEmail(form, { maxBodyLength: 2000 });
  assert.equal(parsed.from, "Google <no-reply@accounts.google.com>");
  assert.equal(parsed.to, "Patrick Sim <patricksim09@hotmail.com>");
  assert.equal(parsed.replyTo, "security@google.com");
  assert.equal(parsed.subject, "Security alert for taphahablah@gmail.com");
  assert.equal(parsed.date, "Tue, 29 Dec 2026 01:11:49 +0000");
  assert.equal(parsed.messageId, "<msg-cm-1@notifications.google.com>");
  assert.equal(parsed.body, "We noticed a new sign-in on Windows.");
});

test("parseEmail parses raw CloudMailin Multipart - Normalized string with >3KB headers and skips filename attachments", async () => {
  const boundary = "----cloudmailinboundry";
  const part = (name, val) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${val}\r\n`;
  const bigHeader = "received-hop-" + "h".repeat(1200);
  const raw = [
    part("headers[received][0]", bigHeader),
    part("headers[received][1]", bigHeader),
    part("headers[received][2]", bigHeader),
    part("envelope[from]", "srs+bounce@hotmail.com"),
    part("envelope[to]", "inbox@cloudmailin.net"),
    part("headers[from]", "HaHaBlah <taphahablah@gmail.com>"),
    part("headers[to]", "Patrick <patricksim09@hotmail.com>"),
    part("headers[subject]", "Re: Test pushover urgent alert"),
    part("headers[date]", "Mon, 28 Dec 2026 12:43:27 +0000"),
    part("headers[message_id]", "<raw-mp-1@gmail.com>"),
    part("plain", "Please reply today regarding pushover delivery."),
    `--${boundary}\r\nContent-Disposition: form-data; name="attachments[0]"; filename="doc.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\r\n`,
    `--${boundary}--\r\n`
  ].join("");

  const parsed = await parseEmail(raw, { maxBodyLength: 2000 });
  assert.equal(parsed.from, "HaHaBlah <taphahablah@gmail.com>");
  assert.equal(parsed.to, "Patrick <patricksim09@hotmail.com>");
  assert.equal(parsed.subject, "Re: Test pushover urgent alert");
  assert.equal(parsed.date, "Mon, 28 Dec 2026 12:43:27 +0000");
  assert.equal(parsed.messageId, "<raw-mp-1@gmail.com>");
  assert.equal(parsed.body, "Please reply today regarding pushover delivery.");
  assert.ok(!parsed.body.includes("cloudmailinboundry"));
  assert.ok(!parsed.body.includes("Content-Disposition"));
});

test("parseEmail handles HTML-only CloudMailin multipart, JSON envelope string, and older capitalized headers", async () => {
  const htmlForm = new FormData();
  htmlForm.append("envelope", JSON.stringify({ from: "bounce@example.com", to: "hook@cloudmailin.net" }));
  htmlForm.append("headers[From]", "Billing <billing@example.com>");
  htmlForm.append("headers[To]", "User <user@example.com>");
  htmlForm.append("headers[Subject]", "Action required: Invoice");
  htmlForm.append("headers[Message-ID]", "<inv-1@example.com>");
  htmlForm.append("plain", "   ");
  htmlForm.append("html", "<html><body><p>Please <b>prepay</b> today.</p></body></html>");

  const parsed = await parseEmail(htmlForm);
  assert.equal(parsed.from, "Billing <billing@example.com>");
  assert.equal(parsed.to, "User <user@example.com>");
  assert.equal(parsed.subject, "Action required: Invoice");
  assert.equal(parsed.messageId, "<inv-1@example.com>");
  assert.equal(parsed.body, "Please prepay today.");
});

test("parseEmail handles CloudMailin json+n, json+ns header arrays, and Raw Format", async () => {
  const jsonN = JSON.stringify({
    envelope: { from: "srs-bounce@hotmail.com", to: "addr@cloudmailin.net" },
    headers: {
      from: "Alice <alice@example.com>",
      to: "Bob <bob@example.com>",
      subject: "JSON Normalized",
      date: "Tue, 29 Dec 2026 02:00:00 +0000",
      message_id: "<json-n-1@example.com>"
    },
    reply_plain: "Short reply body"
  });
  const parsedN = await parseEmail(jsonN);
  assert.equal(parsedN.from, "Alice <alice@example.com>");
  assert.equal(parsedN.to, "Bob <bob@example.com>");
  assert.equal(parsedN.subject, "JSON Normalized");
  assert.equal(parsedN.date, "Tue, 29 Dec 2026 02:00:00 +0000");
  assert.equal(parsedN.messageId, "<json-n-1@example.com>");
  assert.equal(parsedN.body, "Short reply body");

  const jsonNs = JSON.stringify({
    envelope: { from: "bounce@example.com", to: "addr@cloudmailin.net" },
    headers: [
      { key: "From", value: "Carol <carol@example.com>" },
      { key: "To", value: "Dave <dave@example.com>" },
      { key: "Subject", value: "Static Typed" },
      { key: "Message-ID", value: "<json-ns-1@example.com>" },
      { key: "Date", value: "Tue, 29 Dec 2026 03:00:00 +0000" }
    ],
    plain: "Static typed body"
  });
  const parsedNs = await parseEmail(jsonNs);
  assert.equal(parsedNs.from, "Carol <carol@example.com>");
  assert.equal(parsedNs.to, "Dave <dave@example.com>");
  assert.equal(parsedNs.subject, "Static Typed");
  assert.equal(parsedNs.messageId, "<json-ns-1@example.com>");
  assert.equal(parsedNs.body, "Static typed body");

  const rawForm = new FormData();
  rawForm.append("envelope[from]", "bounce@example.com");
  rawForm.append("message", "From: Raw Sender <raw@example.com>\r\nTo: Me <me@example.com>\r\nSubject: Raw MIME\r\nMessage-ID: <raw-1@example.com>\r\n\r\nRaw message text");
  const parsedRaw = await parseEmail(rawForm);
  assert.equal(parsedRaw.from, "Raw Sender <raw@example.com>");
  assert.equal(parsedRaw.subject, "Raw MIME");
  assert.equal(parsedRaw.body, "Raw message text");
});

test("parseEmail handles Mailgun URLSearchParams and guards prototype pollution keys", async () => {
  const params = new URLSearchParams();
  params.append("from", "Alerts <alerts@mailgun.example>");
  params.append("recipient", "ops@example.com");
  params.append("subject", "Mailgun alert");
  params.append("body-plain", "Server CPU high");
  params.append("Message-Id", "<mg-1@example.com>");
  params.append("headers[__proto__]", "polluted");
  params.append("constructor[prototype]", "polluted");

  const parsed = await parseEmail(params);
  assert.equal(parsed.from, "Alerts <alerts@mailgun.example>");
  assert.equal(parsed.to, "ops@example.com");
  assert.equal(parsed.subject, "Mailgun alert");
  assert.equal(parsed.body, "Server CPU high");
  assert.equal(parsed.messageId, "<mg-1@example.com>");
  assert.equal(({}).polluted, undefined);
});

test("parseEmail ignores whitespace-only headers, preserves repeated 2-level bracket keys, and keeps top-level from with message string", async () => {
  const wsForm = new FormData();
  wsForm.append("envelope[from]", "fallback@example.com");
  wsForm.append("headers[from]", "   ");
  wsForm.append("headers[From]", "Real Sender <real@example.com>");
  wsForm.append("headers[message_id]", "<keep-me@example.com>");
  wsForm.append("headers[message_id]", "   ");
  wsForm.append("headers[subject]", "   ");
  wsForm.append("plain", "Body text");

  const parsedWs = await parseEmail(wsForm);
  assert.equal(parsedWs.from, "Real Sender <real@example.com>");
  assert.equal(parsedWs.messageId, "<keep-me@example.com>");
  assert.equal(parsedWs.subject, "(No Subject)");

  const msgOnly = await parseEmail(JSON.stringify({ from: "alice@example.com", message: "Server is down" }));
  assert.equal(msgOnly.from, "alice@example.com");
  assert.equal(msgOnly.body, "Server is down");
});

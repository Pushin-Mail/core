# Connectors & SDK

Embed `@pushin-mail/core` in Node.js, serverless runtimes, or mobile companion apps, and connect direct official-API email, chat, and event sources.

## Package Export Subpaths

| Subpath | Contents |
|---------|----------|
| `@pushin-mail/core` | Root export bundling core, providers, notifiers, connectors, and `handleRequest` |
| `@pushin-mail/core/core` | Envelopes, rules, prompt profiles, conversation buffer, sync stores, secret vault, org policy, auth provider helpers, and triage engine |
| `@pushin-mail/core/providers` | AI provider catalog, LLM invokers, and Stage 1 local decision classifier / cascade |
| `@pushin-mail/core/notifiers` | All 14 notification channel adapters and Telegram chat discovery |
| `@pushin-mail/core/connectors` | Official-API email, chat, and event connectors, OAuth token helper, connector runner, and webhook relay |
| `@pushin-mail/core/app` | Shared Web `Request` / `Response` router (`handleRequest`) |
| `@pushin-mail/core/server` | Node.js HTTP server adapter (`createNodeHandler`, `startNodeServer`, `createFileStore`) |
| `@pushin-mail/core/worker` | Cloudflare Workers handler (`fetch`, `email`) |
| `@pushin-mail/core/stores` | State store adapters (KV, memory, Upstash Redis, SQL) |
| `@pushin-mail/core/types` | Public TypeScript declarations |
| `@pushin-mail/core/runtimes/vercel` | Vercel Web handler adapter |
| `@pushin-mail/core/runtimes/deno` | Deno Deploy & Deno KV adapter |
| `@pushin-mail/core/runtimes/cloudflare-do` | Optional Cloudflare Durable Object conversation buffer |

## Programmatic Node.js Server

```js
import { startNodeServer } from "@pushin-mail/core/server";

await startNodeServer({
  port: 8787,
  dataFile: "./data/settings.json",
  env: {
    ADMIN_TOKEN: process.env.ADMIN_TOKEN,
    INGEST_TOKEN: process.env.INGEST_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY
  }
});
```

## Direct Email, Chat & Event Connectors

Built-in connectors use official APIs and standard protocols only (no reverse-engineered chat bridges, user-token self-bots, or OS notification reading).

### Email Sources

| Source | Hosting Fit | Notes |
|--------|-------------|-------|
| Cloudflare Email Routing | Cloudflare Workers | Native inbound email routing with a custom domain |
| HTTP Webhooks (`POST /inbound/email`) | Any host | CloudMailin, Resend Inbound, Mailgun, or raw MIME |
| Microsoft Graph API (`ms_graph`) | Any host | Read-only OAuth (`Mail.Read`, `offline_access`) via MS Device Code Flow or PKCE. Device Code works with the built-in Pushin Mail client ID, so no Azure account is needed; Microsoft may label the app "Unverified", and a work or school admin may need to approve it. PKCE needs your own Azure App Registration (configured in `/settings` or `MS_GRAPH_OAUTH_CLIENT_ID`), which requires a Microsoft Entra ID directory (an existing org/school directory, or Azure signup with card verification; Entra ID App Registrations are $0). Single-tenant work/school apps can set `Directory (tenant) ID` in `/settings` (or `MS_GRAPH_OAUTH_TENANT_ID`). Microsoft retired Outlook/Hotmail IMAP App Passwords in Sept 2024; to avoid granting mailbox access, use **Outlook.com Forwarding** via HTTP Webhooks or Cloudflare Email Routing. If your workplace blocks device codes, run `npx --yes github:Pushin-Mail/core connect-outlook --server <your-server-url>` on your computer to sign in through its browser (your own Azure app also needs the `http://localhost` redirect under **Mobile and desktop applications**). Auto-registers webhooks on public HTTPS origins + 2-min delta safety net |
| Gmail API (`gmail`) | Any host | Read-only OAuth (`gmail.readonly`, REST only) with 2-min `syncHistory` cron (+ optional Pub/Sub). Requires your own Google Cloud Client ID on remote hosts; Testing mode expires refresh tokens every 7 days. Use Gmail App Password (IMAP) for zero-console non-expiring personal setup |
| JMAP (`jmap`) | Any host | HTTPS JSON (RFC 8620/8621) for Fastmail, Stalwart, and Cyrus; Pushin Mail only reads mail. For Fastmail, use a read-only API token, or run `npx --yes github:Pushin-Mail/core connect-fastmail --server <your-server-url>` to sign in through your browser (Fastmail has no read-only sign-in, so this grants full mailbox access); real-time SSE on Node/Docker, 2-min polling on serverless |
| Zoho Mail API (`zoho`) | Any host | Multi-region read-only OAuth (`ZohoMail.messages.READ`, `.com`/`.eu`/`.in`/`.com.au`/`.jp`/`.ca`) with scheduled polling, or Zoho App Password (IMAP) |
| IMAP (`imap`) | Any host | Read-only `EXAMINE` + `BODY.PEEK[]` for iCloud, Yahoo, AOL, Gmail App Password, Migadu, Mailbox.org, Posteo, GMX, Yandex, Mail.ru, custom domains, and local Proton Mail Bridge (Node/Docker only). Persistent `IMAP/IDLE` on Node/Docker; short-lived TLS cron polling on Workers/Deno/Vercel (some providers may block cloud egress IPs) |

### Chat & Event Sources

| Source | Hosting Fit | Notes |
|--------|-------------|-------|
| Generic webhook (`POST /inbound/message`) | Any host | Normalized `MessageEnvelope` or shorthand JSON for Google Apps Script, Microsoft Power Automate, Apple Shortcuts, n8n, Zapier, Home Assistant, or external webhook relays |
| Telegram Personal Account (`telegram_mtproto`) | Node/Docker or relay | Official MTProto User API (`api_id`/`api_hash`), read-only session stored encrypted in `SecretVault` (optional `telegram` package on Node/Docker) |
| WhatsApp Business Cloud API (`whatsapp_cloud`) | Serverless or Node/Docker | Signed webhook (`X-Hub-Signature-256`) for official Business API numbers |
| Discord Bot API (`discord`) | Node/Docker or relay | Official Bot Token + Gateway v10 WebSocket for invited servers/channels |
| Slack Events API (`slack`) | Serverless or Node/Docker | Signed Events API webhooks (`message.*`, `app_mention`) |
| Microsoft Teams (`teams`) | Serverless or Node/Docker | Microsoft Graph Change Notifications |
| Telegram Bot API (`telegram_bot`) | Serverless or Node/Docker | Bot webhook (`setWebhook`) for chats the bot joins |
| Matrix (`matrix`) | Appservice: serverless; `/sync`: Node/Docker | Native Matrix client-server `/sync` or Appservice push |
| Ops & event webhooks (`ops_webhook`) | Any host | Immediate-mode alerts for GitHub, CI, monitoring, and home automation |

Use `createWebhookRelay()` when running a persistent connector (such as Telegram MTProto, Discord Bot Gateway, or IMAP/IDLE) on a separate host forwarding normalized envelopes to a serverless deployment's `POST /inbound/message`.

## Multi-Source Triage Features

- **`MessageEnvelope` & `EnvelopeBatch`:** Normalize emails, chats, events, and generic notifications into one structure carrying conversation metadata, sender identifiers, reply/mention signals, quoted parent context, and attachment metadata.
- **`ConversationBuffer`:** Coalesces rapid chat bursts using idle debounce (`debounceMs`), max wait (`maxWaitMs`), urgent fast-path flushes, structural noise pre-filters (system events, empty messages, muted chats, unmentioned group chatter with mention/reply/VIP exceptions), sliding context separated from new messages, and alert cooldown with priority escalation. Email bypasses buffering.
- **`PromptProfile`:** Priority-ordered categories (`0` Ignore through `3` Critical) with `notify` policies (`always`, `if_urgent`, `never`), `quietHoursOverride`, and `targetFilter`. Compiles into a single LLM prompt (or discrete label priors for decision classifiers) while still honoring raw `urgencyPrompt` overrides.
- **Two-stage decision cascade:** Optional Stage 1 classifier (`local-decision`, via `createLocalDecisionProvider` and `createModelCascade`) resolves obvious noise or outages locally on built-in categories and escalates custom category profiles, unknown labels, uncertain scores, or errored items to Stage 2 LLM triage.
- **Lifecycle hooks:** Host apps register `beforeRules`, `beforeModel`, `afterTriage`, `beforeNotify`, and `onError` around triage without modifying the library.

## Mobile Runtime SDK Bridge

Native iOS and Android companion apps (built in a separate repository) embed the portable subpaths (`/core`, `/providers`, `/notifiers`, `/connectors`) using official APIs only:

1. **On-device direct sync (recommended for privacy):** Sync email (`ms_graph`, `gmail`, `jmap`, `imap`) and official chat (`telegram_mtproto`, native `matrix`) inside `BGAppRefreshTask` (iOS) or `WorkManager` (Android), keeping tokens and messages on the device.
2. **Stateless silent-push wakeup relay:** Wake background sync via silent APNs (`sendApns` with `silent: true`) or silent FCM (`sendFcm` with `silent: true`) metadata pings instead of continuous polling.

> **Android Doze:** Android throttles background timers under Doze. Persist pending bursts with `createPersistentConversationBuffer` backed by SQLite and schedule deferred flushes through `WorkManager` (`setExpedited` / `OneTimeWorkRequest`).

### OS Port Mapping

| Port | iOS | Android |
|------|-----|---------|
| State & conversation buffer | SQLite (`createSqlStore` + `createPersistentConversationBuffer`) | SQLite (`createSqlStore` + `createPersistentConversationBuffer`) |
| `SecretVault` | Keychain Services (via native bridge) | Android Keystore / EncryptedSharedPreferences |
| Stage 1 decision model | `CoreML` via `createLocalDecisionProvider({ classify })` | `LiteRT` / `ONNX Runtime` via `createLocalDecisionProvider({ classify })` |
| Stage 2 LLM | Local `llama.cpp` / `MLC-LLM`, Ollama, or cloud provider | Local `llama.cpp` / `MLC-LLM`, Ollama, or cloud provider |
| Local notifications | `local-mobile` → `UNUserNotificationCenter` (`threadIdentifier`, `interruptionLevel`) | `local-mobile` → `NotificationManager` (`channelId`, `groupKey`, replace tag) |
| Background wakeup | Silent APNs + `BGAppRefreshTask` | Silent FCM + `WorkManager` |

### Grouping & In-Place Alert Collapsing

Pass `groupKey` or `conversationId` in triage payloads so repeated alerts for one thread collapse or update in place:

- **`local-mobile`:** Sets `id`, `groupKey`, `threadId`, `collapseId`, and `replaceExisting: true`; invokes `target.bridge.notify(notification)`, `globalThis.__TRIAGE_MOBILE_BRIDGE__`, or optional `target.callbackUrl`.
- **`apns`:** Sets `apns-collapse-id` and `aps["thread-id"]` (`content-available: 1` when silent).
- **`fcm`:** Sets `android.collapse_key`, `android.notification.tag`, and APNs headers (`content-available: 1` when silent).
- **External push:** `ntfy` sends `X-Sequence-ID`, `bark` sets `group`, and `telegram` calls `editMessageText` when `replaceMessageId` is supplied.

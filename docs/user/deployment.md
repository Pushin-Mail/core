# Deployment & Configuration

Deploy `@pushin-mail/core` on Cloudflare Workers, self-hosted Node.js/Docker, Vercel, or Deno Deploy, and configure environment variables, channels, monitoring, and backups.

## Deployment Options

### Cloudflare: Zero-GitHub One-Command Deploy (Recommended)

Deploy directly from a terminal with only a Cloudflare account (no GitHub account or Cloudflare GitHub App required):

```bash
npx --yes github:Pushin-Mail/core
```

Or from a local checkout:

```bash
npm install
npm run quick-deploy
```

This authenticates via Wrangler OAuth, deploys the Worker (auto-provisioning `SETTINGS_KV`, `AI`, and the `*/2 * * * *` sync cron), preserves existing secrets on re-deploy, uploads any missing `ADMIN_TOKEN` / `INGEST_TOKEN` / `SECRET_VAULT_KEY` secrets over `stdin`, auto-populates `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_WORKER_NAME` (best-effort), and prints your Settings UI and Webhook Ingest URLs. Pass `--help` to `npm run quick-deploy -- --help` for supported flags (`--name`, `--account-id`, `--cf-api-token`, `--admin-token`, `--ingest-token`, `--secret-vault-key`, `--rotate-tokens`, `--skip-secrets`, `--dry-run`). `--rotate-tokens` preserves `SECRET_VAULT_KEY` so encrypted mailbox credentials remain readable.

### Cloudflare: One-Click Button (Requires GitHub)

Use the **Deploy to Cloudflare Workers** button in [README.md](../../README.md) to provision `SETTINGS_KV` and `AI` from `wrangler.jsonc` with zero required environment variables.

After deploying:

1. Open your Worker URL (`/`).
2. Click **Create Workspace & Open Settings** to generate `ADMIN_TOKEN` and `INGEST_TOKEN` in `SETTINGS_KV` and sign in via an `HttpOnly; SameSite=Strict` session cookie.
3. Copy or bookmark the one-time token shown in the welcome banner and complete the 3-step Quick Start checklist.

> Direct email sign-in requires `SECRET_VAULT_KEY` to encrypt mailbox credentials. On one-click button deploys (or upgrades from older versions), open **Connect your email** in `/settings` to follow the guided setup with a built-in 256-bit key generator and direct Cloudflare Dashboard link — or click **Auto-Generate & Set SECRET_VAULT_KEY** if you have configured Cloudflare API credentials for Software Updates (or supply a scoped token once without storing it).

> Node and Docker create this key on first start and save it as `vault.key` beside your data. Back it up: without it, connected mailboxes must be signed in again. Because it sits beside the data, it doesn't protect against someone who copies the whole folder; to keep it elsewhere, move the file and point `SECRET_VAULT_KEY_FILE` at its new path, or set `SECRET_VAULT_KEY` to the exact text inside it. A different value makes saved credentials unreadable. Servers updated through **Software Updates** create the key the same way.

> Cloudflare KV is eventually consistent globally. If you deploy to a public URL and want to eliminate the brief first-run claim window, prefer the zero-GitHub `npx` / `npm run quick-deploy` flow or pin `ADMIN_TOKEN` via `npx wrangler secret put ADMIN_TOKEN`.

If clicking the button reports `"Your GitHub authorization has expired"`, uninstall **Cloudflare Workers and Pages** under **[GitHub → Settings → Applications → Installed GitHub Apps](https://github.com/settings/installations)** and retry, or use the zero-GitHub flow above.

### Cloudflare: Manual CLI Deploy (`workers.dev` + Webhook Ingest)

```bash
npm install
npm run deploy
```

Optionally pin tokens as Wrangler secrets (otherwise tokens initialize during first-run setup):

```bash
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put INGEST_TOKEN
```

Open `https://<your-worker>.<subdomain>.workers.dev/settings?token=<ADMIN_TOKEN>`, copy the **Webhook Ingest URL**, and point **[CloudMailin](https://www.cloudmailin.com)** (`@cloudmailin.net`) or **[Resend Inbound](https://resend.com/docs/dashboard/receiving/introduction)** (`@<id>.resend.app`) at it.

### Cloudflare: Custom Domain (Email Routing)

1. Enable **Email Routing** on your Cloudflare domain and route an address or catch-all to the `pushin-mail-core` Worker.
2. Deploy (`npm run quick-deploy` or `npm run deploy`) and configure rules and targets in `/settings?token=<ADMIN_TOKEN>`.

### Cloudflare: Optional Durable Object Chat Buffering

Keep `wrangler.jsonc` for KV-only email deployments. To enable stateful multi-request chat burst coalescing on Cloudflare Workers, deploy with `wrangler.do.jsonc`:

```bash
npx wrangler deploy --config wrangler.do.jsonc
```

### Self-Hosted Node.js & Docker

Run the service without Cloudflare bindings:

```bash
npm start
# Or via Docker Compose (add --profile ollama to include a local Ollama sidecar):
docker compose up -d
```

Set `SQLITE_FILE=/data/triage.sqlite` for persistent SQLite storage and `ENABLE_CONVERSATION_BUFFER=true` for persistent chat burst coalescing. Docker Compose reads the [variables below](#environment-variables--secrets) from your shell or a `.env` file beside `docker-compose.yml`, except the ones for other platforms, `DATA_FILE` (Compose uses `SQLITE_FILE`), and the `UPDATE_*` tuning options. To tune updates, add those options to the file's `environment` list. For programmatic Node.js embedding, see [Connectors & SDK](./connectors-and-sdk.md#programmatic-nodejs-server).

#### Running Behind an HTTPS Proxy

If a reverse proxy such as Caddy, nginx, or Traefik handles HTTPS in front of Node.js or Docker, set `PUBLIC_URL` to the address you open in the browser, then restart the server (`docker compose up -d` applies it):

```bash
PUBLIC_URL=https://mail.example.com
```

Include the port if it is not the standard one, and leave out any path. Without `PUBLIC_URL`, the server sees plain `http://` requests, so it refuses to sign you in or save changes, and builds sign-in links for mailboxes with the wrong address. It does not read `X-Forwarded-*` headers, because anyone could send them.

Once it is set, sign in and change settings only at that address. Opening the server directly, such as `http://192.168.1.10:8787`, no longer works for that. Scripts that send a token still work at any address. An invalid value is ignored and reported in the server log.

If you installed this version with **Update to Latest**, your `docker-compose.yml` is still the old one. Add `PUBLIC_URL: "${PUBLIC_URL:-}"` to its `environment` list.

### Vercel (with Upstash Redis)

Deploy with `vercel.json`. Provision an [Upstash Redis](https://upstash.com) database on [Vercel](https://vercel.com) and set `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `ADMIN_TOKEN`, `INGEST_TOKEN`, and your LLM provider key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`).

### Deno Deploy

Deploy `deno.js` with `deno.json` on [Deno Deploy](https://deno.com/deploy). State persists automatically in Deno KV when available.

> **Provider note:** Fresh deployments use `AI_PROVIDER` when set, defaulting to Cloudflare Workers AI when unset, and pick that provider's recommended models unless `AI_MODELS` or a saved model list is set. On Node.js, Docker, Vercel, or Deno, set `AI_PROVIDER` (or open `/settings` to choose `"openai"` including OpenRouter, Groq, or local Ollama, `"anthropic"`, or `"gemini"`). When using OpenRouter, Groq, or Ollama with `AI_PROVIDER=openai` and `OPENAI_BASE_URL`, also set `AI_MODELS` to a model served by that host (the default `gpt-6-luna` targets OpenAI).

## In-App Updates & Auto-Update

Every green push to `main` publishes Ed25519-signed bundles (`worker.mjs`, `node-server.mjs`, `deno-bundle.mjs`, and `manifest.json`) to the rolling `latest` GitHub Release. Unsigned manifests, untrusted signing keys, mismatched repositories, and SHA-256 mismatches are rejected (fail-closed).

Open **Software Updates** in `/settings` (a topbar pill appears when an update is available) to check versions (cached 15 minutes), trigger **Update to Latest**, roll back (Cloudflare Workers and Node.js/Docker; this turns Auto-Update off so the older version stays in place), or opt into **Auto-Update** (off by default, daily cadence, `6h` / `daily` / `weekly`, with failure alerts and a `lastFailedSha` circuit breaker):

- **Cloudflare Workers:** Requires a scoped API token (`Workers Scripts: Edit`), Account ID, and Worker name (auto-populated by `quick-deploy`, or pass `--cf-api-token`). Uploads via the Workers REST API with `keep_bindings` so `SETTINGS_KV`, `AI`, Durable Objects, and secrets stay intact, and automatically provisions `SECRET_VAULT_KEY` if missing (without ever overwriting an existing key). Each version also adds any Cron Trigger it needs (such as the 2-minute mailbox sync) when `/settings` opens or a scheduled run fires, and **Software Updates** shows a notice if it needs credentials to do so. Toggling **Auto-Update** registers or removes a dynamic Cron Trigger via the Schedules API (no extra cron slot used when off).
- **Node.js & Docker:** Downloads and verifies `node-server.mjs` under `UPDATE_DIR` (`/data/updates` in Docker), smoke-tests it, flushes any active chat buffer, and hot-swaps in process while persisting `current.json` (falling back to baked-in `src/` if a bundle fails to boot). Memory guardrails (`UPDATE_MAX_HOT_SWAPS`, `UPDATE_MAX_MEMORY_MB`) trigger a clean restart/exit when limits are reached so long-running processes stay bounded.
- **Vercel:** Provide `VERCEL_DEPLOY_HOOK_URL` (or `VERCEL_TOKEN` + `VERCEL_PROJECT_ID`). For scheduled auto-updates, call `GET`/`POST /system/update/cron` with `Authorization: Bearer <CRON_SECRET>`.
- **Deno Deploy:** Provide `DENO_DEPLOY_TOKEN` and `DENO_DEPLOY_PROJECT_ID`; `Deno.cron()` checks on schedule when Auto-Update is enabled.
- **Custom Webhook fallback:** Set `UPDATE_WEBHOOK_URL` (and optional `UPDATE_WEBHOOK_SECRET` for `X-Pushin-Signature` HMAC-SHA256) to notify Watchtower, Portainer, Coolify, Render, or Fly.io.

Credentials prefer environment/Wrangler secrets over stored UI values and are never exported in `/settings/export` backups. You can also check **Use once — don't save credentials** in `/settings` for ephemeral updates.

## Environment Variables & Secrets

Configure variables via `wrangler.jsonc` (`vars`), `.dev.vars` (local), host environment variables, or `npx wrangler secret put <KEY>` (production):

| Variable | Purpose | Default |
|----------|---------|---------|
| `ADMIN_TOKEN` | Protects `/settings*` and `/test/*` | Auto-generated random token (UUID in store; 48-char hex via `quick-deploy`) |
| `INGEST_TOKEN` | Protects `POST /inbound/email` and `POST /inbound/message` | Auto-generated random token (UUID in store; 48-char hex via `quick-deploy`) |
| `PUBLIC_URL` | Node.js/Docker only: the address people open when the server runs [behind an HTTPS proxy](#running-behind-an-https-proxy), such as `https://mail.example.com` | — |
| `AI_PROVIDER` | Default AI provider when no provider is saved (unknown values fail when AI is invoked and surface in `/settings`) | `cloudflare` |
| `AI_MODELS` | Comma-separated model fallback order (`cloudflare/auto` requires AI Gateway Unified Billing credits) | Selected provider's recommended models (Cloudflare: `@cf/meta/llama-3.3-70b-instruct-fp8-fast,@cf/google/gemma-4-26b-a4b-it,cloudflare/auto`) |
| `AI_GATEWAY_ID` | Optional Cloudflare AI Gateway ID (blank runs direct Workers AI) | `""` |
| `OPENAI_API_KEY` | API key for the host in `OPENAI_BASE_URL`. It is never sent to a different host chosen in `/settings`, so for Groq, OpenRouter, or another host set both variables or save the key in `/settings` | — |
| `OPENAI_BASE_URL` | Base URL for OpenAI-compatible endpoints (OpenRouter, Groq, Ollama). `localhost`, private network addresses, and the Compose host `ollama` need no key | `https://api.openai.com/v1` |
| `OLLAMA_BASE_URL` / `OLLAMA_HOST` | Default base URL for the dedicated `ollama` provider (key optional on `localhost`, private LAN addresses, and Compose host `ollama`) | `http://localhost:11434` |
| `OLLAMA_API_KEY` | API key for the separate `ollama-cloud` provider (`https://ollama.com/v1`) | — |
| `ANTHROPIC_API_KEY` | API key for Anthropic Claude (`https://api.anthropic.com/v1` only; withheld from custom proxy hosts unless saved in `/settings`) | — |
| `GEMINI_API_KEY` | API key for Google Gemini (`https://generativelanguage.googleapis.com/v1beta` only; withheld from custom proxy hosts unless saved in `/settings`) | — |
| `PUSHOVER_APP_TOKEN` | Legacy Pushover app token fallback when no targets are saved | — |
| `PUSHOVER_USER_KEY` | Legacy Pushover user key fallback when no targets are saved | — |
| `UPSTASH_REDIS_REST_URL` | Optional Upstash Redis REST URL | — |
| `UPSTASH_REDIS_REST_TOKEN` | Optional Upstash Redis REST Bearer token | — |
| `UPSTASH_REDIS_PREFIX` | Optional key prefix for Upstash Redis | `""` |
| `SETTINGS_DB` | Optional SQL/D1 binding | — |
| `MAX_INBOUND_BYTES` | Maximum accepted byte size for `POST /inbound/message` | `524288` |
| `SQLITE_FILE` | Path to SQLite database for Node.js/Docker | — |
| `DATA_FILE` | Path to JSON file store for Node.js/Docker | — |
| `ENABLE_CONVERSATION_BUFFER` | Enable persistent chat burst buffering (`true` / `1`) | `false` |
| `SECRET_VAULT_KEY` | Master passphrase for encrypted credential vault (AES-256-GCM; required to store mailbox credentials and pair phones) | Auto-generated by `quick-deploy` |
| `SECRET_VAULT_KEY_FILE` | Node/Docker only: where the automatically created encryption key is kept | `vault.key` beside `SQLITE_FILE` / `DATA_FILE` |
| `MS_GRAPH_OAUTH_CLIENT_ID` / `MS_GRAPH_OAUTH_CLIENT_SECRET` | Optional Microsoft Entra ID public-client / BYO credentials for Outlook & M365 sign-in | Built-in Pushin Mail client ID (Device Code and `connect-outlook`) |
| `MS_GRAPH_OAUTH_TENANT_ID` | Optional Microsoft Entra Directory (tenant) ID or org domain for single-tenant org apps (applies only when `MS_GRAPH_OAUTH_CLIENT_ID` is also set) | `common` |
| `GMAIL_OAUTH_CLIENT_ID` / `GMAIL_OAUTH_CLIENT_SECRET` | Optional BYO Google Cloud OAuth credentials for `gmail.readonly` sign-in | — |
| `ZOHO_OAUTH_CLIENT_ID` / `ZOHO_OAUTH_CLIENT_SECRET` | Optional BYO Zoho Mail OAuth credentials | — |
| `FASTMAIL_OAUTH_CLIENT_ID` / `FASTMAIL_OAUTH_CLIENT_SECRET` | Optional BYO Fastmail OAuth credentials | — |
| `SOURCES_CRON_SECRET` | Optional Bearer / `X-Cron-Secret` token protecting `/sources/cron` (falls back to `CRON_SECRET`) | — |
| `AUTH_PROVIDER` | Optional runtime-injected RBAC auth provider replacing capability tokens | — |
| `BUFFER_DEBOUNCE_MS` | Idle debounce window for persistent chat buffer | `10000` |
| `BUFFER_MAX_WAIT_MS` | Maximum wait before forcing a chat burst flush | `45000` |
| `BUFFER_ALERT_COOLDOWN_MS` | Alert cooldown window per conversation | `0` |
| `UPDATE_REPO` | Env-only override for update source repository (`owner/repo`) | `Pushin-Mail/core` |
| `UPDATE_PUBLIC_KEYS` | Env-only JSON map (`keyId` → base64 SPKI Ed25519 public key) overriding pinned keys | — |
| `DISABLE_UPDATE_CHECK` | Disable automatic background update checks on `/settings` load and schedulers (`true` / `1`) | `false` |
| `CLOUDFLARE_API_TOKEN` | Scoped Cloudflare API token (`Workers Scripts: Edit`) for in-app updates/cron | — |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID for in-app updates (auto-populated by `quick-deploy`) | — |
| `CLOUDFLARE_WORKER_NAME` | Cloudflare Worker script name for in-app updates (auto-populated by `quick-deploy`) | — |
| `VERCEL_DEPLOY_HOOK_URL` | Vercel Deploy Hook URL for in-app updates (capability secret) | — |
| `VERCEL_TOKEN` / `VERCEL_PROJECT_ID` / `VERCEL_TEAM_ID` | Vercel REST API deployment credentials | — |
| `DENO_DEPLOY_TOKEN` / `DENO_DEPLOY_PROJECT_ID` | Deno Deploy REST API credentials | — |
| `UPDATE_WEBHOOK_URL` / `UPDATE_WEBHOOK_SECRET` | Optional custom deploy webhook URL and HMAC-SHA256 secret | — |
| `CRON_SECRET` / `UPDATE_CRON_SECRET` | Bearer / `X-Cron-Secret` token protecting `/system/update/cron` | — |
| `UPDATE_DIR` | Persistent bundle overlay directory for Node.js/Docker | `/data/updates` (Docker), sibling `updates/` next to `SQLITE_FILE`/`DATA_FILE`, or `<cwd>/.pushin-updates` |
| `UPDATE_MAX_HOT_SWAPS` | Max in-process Node.js hot-swaps before a clean restart | `5` |
| `UPDATE_MAX_MEMORY_MB` | RSS MB ceiling before Node.js stages/restarts cleanly (`0` disables) | `256` |
| `UPDATE_KEEP_BUNDLES` | Number of recent verified Node.js bundles retained on disk | `3` |
| `UPDATE_RESTART_MODE` | Node.js restart strategy (`auto`, `exit`, `respawn`, `block`) | `auto` |

**Precedence:** On a fresh store (no saved `aiProvider`), the initial provider is detected in order: `AI_PROVIDER`, the Cloudflare Workers AI binding, an environment API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OLLAMA_API_KEY`), and — when `/settings` runs on Node.js with none of those set — a reachable local Ollama server (`GET /api/tags`, no message content sent). A detected local Ollama is suggested in Quick Start until you select and save it; if nothing is found, Quick Start highlights AI provider setup. Once you save a provider or model list in `/settings`, saved values override env defaults; an empty `aiModels` follows `AI_MODELS` or the selected provider's recommended models. `/settings` shows whether an environment key exists without exposing its value. Conversely, `ADMIN_TOKEN` and `INGEST_TOKEN` set in the environment always override store-persisted tokens — rotate env-pinned tokens through your host secrets (`npx wrangler secret put`) rather than `/settings/rotate-token`.

## Channel Setup Gotchas

Configure rules, quiet hours, and targets directly in `/settings` (live field definitions are served by `GET /notifiers`). Watch for these common quirks:

- **Discord:** Set the destination channel's notification setting to **All Messages** so webhook posts trigger mobile push alerts ([Discord Webhook guide](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks)).
- **Telegram:** Message your bot (created via [@BotFather](https://t.me/BotFather)) once, then click **Detect Chat ID** in `/settings` (or call `POST /test/telegram/chats`) to populate `chatId`.
- **ntfy ([ntfy.sh](https://ntfy.sh)):** On `ntfy.sh`, anyone who knows an unreserved topic name can read its alerts and send fake ones, and the server can read them too. For sensitive email, use a [private ntfy server](#private-ntfy-server). Unauthenticated publishes from Cloudflare Workers share egress IPs and can hit `ntfy.sh`'s daily quota (`42908`). Configure a Bearer token, use a self-hosted/alternate `server`, or choose [Pushover](https://pushover.net)/Telegram. When a token or password is set, the server must use `https://` (except on `localhost`); otherwise alerts are not sent.

- **Paired phone (UnifiedPush or built-in connection):** These channels send encrypted alerts to the companion app, so the push server sees only scrambled text, its size, and when it was sent. [Pair a phone](#pair-a-phone) first, then pick it in `/settings`. Current versions of the app tell the server which connection they use, and alerts go through that one whichever of the two channels you picked. For an older app, choose **UnifiedPush** when the phone has a UnifiedPush app, or the built-in connection when it does not. If a test says the push address has expired, open the app on the phone so it can register a new one. Removing a phone stops its alerts.

### Private ntfy server

1. [Install ntfy](https://docs.ntfy.sh/install/) behind HTTPS and block anonymous access in `server.yml`:

   ```yaml
   base-url: "https://ntfy.example.com"
   auth-file: "/var/lib/ntfy/user.db"
   auth-default-access: "deny-all"
   ```

2. In `/settings`, add an ntfy channel, choose **Private (your server)**, and copy its topic.
3. On the ntfy server, create one account that can only send and one that can only read, so a leaked token cannot expose your alerts. Replace `YOUR_TOPIC` with the topic you copied:

   ```sh
   ntfy user add pushin
   ntfy user add phone
   ntfy access pushin YOUR_TOPIC write-only
   ntfy access phone YOUR_TOPIC read-only
   ntfy token add pushin
   ```

4. Enter your server URL and the `pushin` token in `/settings`, then save.
5. In the ntfy app, sign in to your server as `phone`, subscribe to the topic, then click **Test** in `/settings`.

For prompt alerts on iPhone, also set `upstream-base-url: "https://ntfy.sh"` in `server.yml`. It sends `ntfy.sh` a wake-up signal with a hashed topic and message ID, never the alert text.

## Pair a Phone

Pairing connects the Pushin Mail app on your phone to your server. You need to open `/settings` through an `https://` address, and the server needs a `SECRET_VAULT_KEY`. If the key is missing, **Pair a Phone** shows how to set it up.

1. In `/settings`, under **Mobile devices**, click **Pair a Phone**.
2. Scan the QR code with the Pushin Mail app. The code works once and expires after 10 minutes. If it expires, click **Pair a Phone** again.
3. When the phone appears as **Paired**, click **Add as notification channel**. A paired phone gets no alerts until you do this. If you see two buttons instead, the server does not know how the phone connects, usually because its app is an older version. Choose **Add with UnifiedPush** if the phone uses a UnifiedPush app, or **Add with built-in connection** if it does not.
4. Click **Save All Settings**, then **Test** on the new channel.

If the phone later switches between a UnifiedPush app and the built-in connection, its alerts follow automatically. You do not need to change the channel.

Keep the QR code private. After the phone is paired, the code no longer gives access to your server, but it still shows the key that encrypts that phone's alerts. If someone else saw or photographed it, remove the phone and pair it again.

**Hide Code** only takes the code off the screen. To stop it from working, click **Cancel** next to the waiting phone.

To remove a phone, click **Remove** next to it. It stops getting alerts and loses access to your server. On Cloudflare KV, that can take about a minute to apply everywhere. The app on the phone is not told, so a lost phone keeps the alerts it already has. Remove the phone's entry under **Notification Targets** too, then save.

When `AUTH_PROVIDER` is configured, only an `org_admin` can pair or remove phones. A `member` can see the list and add a listed phone as a channel.

If pairing says the server refused the request and your server runs behind an HTTPS proxy, set [`PUBLIC_URL`](#running-behind-an-https-proxy).

## Alert History

Pushin Mail keeps the newest 200 alerts on your server so the companion app can show them and load alerts too long for a push. Sent alerts keep their text up to your maximum body length. Skipped messages, where kept, have at most 200 characters of body text, plus the sender, subject, and reason.

Choose what to keep under **Alert history** in `/settings`:

| Choice | What is kept |
|--------|--------------|
| Automatic (default) | Sent alerts and skipped messages. On Cloudflare KV, sent alerts only, because the free plan allows 1,000 writes a day |
| Sent alerts only | Sent alerts |
| Sent alerts, plus a short preview of skipped messages | Both, on any storage. On Cloudflare KV this adds a write and a list request for every skipped message. The free plan allows 1,000 of each a day |
| Off | Nothing new. Alerts already saved stay stored. Long alerts to a paired phone are shortened to fit |

To erase what is already saved, click **Delete Saved Alerts** below that setting. It deletes all your saved alerts from the server and cannot be undone. It does not change the setting, and it does not remove alerts already on your phone. On Cloudflare KV, deleted alerts can stay visible for about a minute and an alert saved in the last minute can be missed, so click it again if one remains. Each deleted alert counts toward the free plan's 1,000 deletes a day. When `AUTH_PROVIDER` is configured, only an `org_admin` can delete.

The text is stored unencrypted in your server's own storage, so protect that storage and its backups. Alert history is not part of a settings export.

## Monitoring & Backups

- **Failure alerts:** With `notifyOnError` enabled (default), non-AI unhandled triage errors dispatch an `Email Triage Failed` alert to enabled targets.
- **AI provider errors & outages:** Failures are classified into plain-language categories (`invalid_key`, `no_credit`, `rate_limited`, `unknown_model`, `unreachable`, `timed_out`, `invalid_output`) with API keys redacted from all messages and details. During a provider-wide outage, enabled targets receive one `AI Provider Error` alert when AI stops working and one `AI Provider Recovered` alert when it succeeds again (not one alert per message), across mailbox sync, buffered chats, and direct inbound webhooks. Mailbox sync and buffered chats note that unprocessed mail will be retried; direct inbound webhook alerts include the sender and subject and note that the message was not processed and may need resending. Under **AI Configuration → When AI is unavailable**, choose **Retry later** (default — keeps unprocessed mailbox mail pending for up to 7 days), **Rules only** (skips unclassified messages), or **Send unclassified as low priority**.
- **Ollama & Ollama Cloud:** Use the dedicated **Ollama (Self-Hosted / Local)** provider on Node/Docker (`http://localhost:11434` on Node, `http://ollama:11434` with Docker Compose `--profile ollama`, optional key on localhost/private LAN). Serverless hosts (Cloudflare Workers, Vercel, Deno) warn before saving localhost or private addresses; use an HTTPS tunnel or the separate **Ollama Cloud (Cloud)** provider (`https://ollama.com/v1`, key required). Existing settings saved as `openai` with an Ollama URL continue to work.
- **Stage 1 decision model (off by default):** Under **Skip the LLM for clear emails** in `/settings`, you can put a fast decision model in front of your LLM. It reads your plain-language boxes, stays silent only when confident it does not match (using a stricter cutoff for staying silent than for alerting), and sends uncertain emails or errors to your configured LLM. Decision models write no AI summary, so alerts show the email text instead. In one test of 120 made-up emails with Clef-flash, the **Cautious**, **Balanced**, and **Aggressive** presets missed no wanted emails, raised no false alerts, and settled about 8%, 29%, and 51% of emails without the LLM. That sample is too small to guarantee a miss rate, and the presets have not been measured with the keyword classifier.
  - **Self-hosted System One server (`POST /v1/systemone`):** On Node.js or Docker, you can point Stage 1 at a local/private server without an API key (public hosts require a key; saved keys are bound to the host they were saved for). Cloudflare Workers, Vercel, and Deno cannot reach `localhost` or private LAN addresses — use Node/Docker on the same network or a public HTTPS tunnel with a key. Do not assume different servers give equal results (for example, Ollama's `/v1/systemone` builds a different prompt than OpenDecider).
  - **OpenDecider (`opendecider-nano`):** Apache-2.0 license, ~400M parameters, ~0.8 GB first-use download, ~2.0 GiB runtime RAM, evaluated by its author in English only. In our test on a laptop CPU (Ryzen 5 7535HS) it took about 2 seconds per email. On the same 120 made-up emails it settled only 0% (Cautious), 4% (Balanced), and 13% (Aggressive) without the LLM, never stayed silent on its own, and raised false alerts for 1 (Balanced) and 2 (Aggressive) spam emails containing fake "system override" instructions. Expect little saving from it with these presets; prefer Clef-flash if your host can use it. To run it yourself:
    ```sh
    pip install "opendecider[serve]"
    opendecider serve --model manjunathshiva/opendecider-nano --host 127.0.0.1 --port 8011
    ```
    Then select **Self-hosted System One server** in `/settings` with URL `http://127.0.0.1:8011` and model `opendecider-nano`. If Pushin Mail runs in Docker, `127.0.0.1` means the container itself: start the server on the computer's LAN address instead (such as `--host 192.168.1.25`) and use that address in `/settings` (`http://192.168.1.25:8011`). The server accepts requests without a key by default, so only do this on a network you trust.
- **Changing AI provider:** A saved API key is only used with the provider and host it was entered for, so enter the new provider's key when you switch.
- **Cloudflare live logs:** Run `npm run tail` to stream Worker errors and logs (`observability` is enabled in `wrangler.jsonc`).
- **Backups:** Export settings via `GET /settings/export` before major changes and restore via `POST /settings/import`. For self-hosted Node.js/Docker, back up your `DATA_FILE` or `SQLITE_FILE` with restricted filesystem permissions.

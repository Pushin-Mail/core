# HTTP API & Webhook Reference

All HTTP routes behave identically across Cloudflare Workers, Node.js, Vercel, and Deno Deploy.

## Authentication

Credentials are checked in order:

1. Query parameter: `?token=<TOKEN>`
2. Bearer header: `Authorization: Bearer <TOKEN>`
3. Custom header: `X-Admin-Token: <ADMIN_TOKEN>` (for `/settings*`, `/test/*`) or `X-Ingest-Token: <INGEST_TOKEN>` (for `/inbound/email`, `/inbound/message`)
4. `HttpOnly` session cookie: `et_admin_token` (**admin and diagnostic routes only** — never accepted on `/inbound/email` or `/inbound/message`). Cookie-authenticated non-`GET`/`HEAD` requests require a matching same-origin `Origin` or `Sec-Fetch-Site: same-origin` header (`403 Forbidden` otherwise).

Unauthenticated requests never initialize or mutate tokens in storage. When `ADMIN_TOKEN` and `INGEST_TOKEN` are unset in the environment, initialize them via first-run `POST /setup/init` (or `INGEST_TOKEN` is initialized when an authenticated admin reads `/settings` JSON). Environment-pinned `ADMIN_TOKEN` and `INGEST_TOKEN` always override store-persisted tokens.

When an optional RBAC `AUTH_PROVIDER` is configured, requests return `401 Unauthorized` if unauthenticated or `403 Forbidden` when role requirements fail (for example, `org_admin` is required on `/settings/rotate-token`), and `POST /inbound/message` scopes traffic strictly to the authenticated tenant (ignoring untrusted `payload.tenant` hints).

> Send `Authorization: Bearer <TOKEN>` or `X-Admin-Token` / `X-Ingest-Token` headers from scripts and webhooks so tokens stay out of URL logs and browser history.

## Public Discovery, Health & Setup

| Method | Path | Response |
|--------|------|----------|
| `GET` | `/` | Plain-text health check (`Email triage worker is active.`) for API clients; when `Accept` prefers `text/html`, redirects `302 /settings` if authenticated, otherwise renders the first-run **Setup** or **Sign In** page |
| `POST` | `/setup/init` | One-time workspace claim (only before any admin token or settings exist; otherwise `403`). Rejects cross-origin browser headers (`403`). Accepts optional `{ "adminToken": "..." }` (min 8 chars; `400` if shorter), initializes tokens, sets `HttpOnly; SameSite=Strict` cookie (`Secure` on HTTPS), and returns `{ "success": true, "adminToken": "...", "redirectUrl": "/settings?welcome=1" }` |
| `POST` | `/setup/login` | Rejects cross-origin browser headers (`403`). Verifies `{ "token": "..." }` against `ADMIN_TOKEN`, sets `HttpOnly; SameSite=Strict` cookie, and returns `{ "success": true, "redirectUrl": "/settings" }` (`401` on invalid token) |
| `POST` | `/setup/logout` | Rejects cross-origin browser headers (`403`). Clears `et_admin_token` cookie and returns `{ "success": true }` |
| `GET` | `/providers` | `{ providers: [...] }` metadata for all registered providers (including `kind: "llm" | "decision"`) |
| `GET` | `/notifiers` | `{ notifiers: [...] }` channel schemas and field definitions for all 14 notification channels |

## Webhook Ingest (`INGEST_TOKEN`)

### `POST /inbound/email`

Ingests an incoming email, runs pre-rules and AI triage (with deduplication when `Message-ID` is present), and dispatches push notifications when urgent.

- **Accepted payloads:** Raw RFC 5322 MIME, `multipart/form-data` ([CloudMailin](https://www.cloudmailin.com) Multipart - Normalized / Multipart / Raw Format, Mailgun, or SendGrid — note SendGrid's raw RFC 5322 string `headers` field is not parsed for `messageId`/`date`/`replyTo`), `application/x-www-form-urlencoded` (Mailgun / form webhook relays), [CloudMailin](https://www.cloudmailin.com) JSON (`envelope`, `headers` object or `json+ns` header array, `plain`, `html`, `reply_plain`), [Resend Inbound](https://resend.com/docs/dashboard/receiving/introduction) JSON (`data` wrapper or top-level fields), Mailgun-style JSON (`body-plain`, `body-html`, `stripped-text`), or generic JSON (`from`/`sender`, `subject`, `body`/`text`/`html`, or nested `email`). Real `headers.from` / `headers.to` take precedence over SMTP `envelope.from` / `envelope.to`.
- **Responses:**
  - `200 OK`: `{ "status": "processed", "triage": { ...TriageResult } }`
  - `401 Unauthorized` / `403 Forbidden`: Missing/invalid token or insufficient role
  - `405 Method not allowed`: Non-`POST` request
  - `500 Internal Server Error`: `{ "error": "Email processing failed", "details": "..." }` (triggers failure alert if `notifyOnError !== false`)

### `POST /inbound/message`

Ingests a canonical `MessageEnvelope` (`email | chat | event | notification`) or shorthand JSON payload (Apple Shortcuts, n8n, Zapier, Home Assistant, official or custom webhook relays), applies deduplication, routes chat bursts to the configured conversation buffer when enabled, and dispatches urgent alerts.

- **Size limit:** `MAX_INBOUND_BYTES` (default `524288` bytes; returns `413` if exceeded).
- **Accepted payloads:** Canonical `MessageEnvelope` (or `{ "envelope": ... }`) or shorthand fields (`source`, `provider`, `app`, `appName`, `sourceName`, `channel`, `conversation`, `conversationId`, `conversationName`, `conversationType`, `sender`/`from`, `subject`/`title`, `bodyText`/`body`/`text`/`message`, `signals`, `quotedMessage`, `messageId`, `eventType`, `batchMode`, `attachmentsMeta`).
- **Responses:**
  - `200 OK`: `{ "status": "processed", "triage": { ...TriageResult } }` (immediate mode) or `{ "status": "buffered" | "dropped" | "ignored" | "flushed", ... }` (buffered mode)
  - `400 Bad Request`: Invalid JSON or missing content (`text`/`body`/`subject`/`attachmentsMeta`)
  - `401 Unauthorized` / `403 Forbidden`: Missing/invalid token or insufficient role
  - `405 Method not allowed`: Non-`POST` request
  - `413 Payload Too Large`: Body exceeds `MAX_INBOUND_BYTES`
  - `500 Internal Server Error`: `{ "error": "Message processing failed", "details": "..." }` (triggers failure alert if `notifyOnError !== false`)

## Settings Management (`ADMIN_TOKEN`)

| Method | Path | Behavior |
|--------|------|----------|
| `GET` | `/settings` | Serves the HTML settings app by default (upgrading `?token=` auth to an `HttpOnly` cookie), or `{ ...settings, _meta: { ingestToken, tenant, envPinnedAdmin, envPinnedIngest, hasEnvPushover, envAiModels, aiProviderError, aiModelStatus, runtime, ollamaGuidance, hasSavedAiProvider, envAiKeys, aiDetection, defaultUrgencyPrompt, cascadeLocked, lockedCascadeFields, cascadePresets, cascadeRuntimeWarning } }` when `Accept` includes `application/json` (no network probes; `envAiKeys` contains booleans only; `aiModelStatus` reports the active model, any retired-model or live-list swap, upcoming shutdown dates, and whether live-list selection is allowed; `cascadeRuntimeWarning` warns serverless hosts about private decision server URLs). Unauthenticated browser HTML requests return `401` with the setup/sign-in page; non-HTML requests return `401 Unauthorized` |
| `GET` | `/settings/form-state.js` | Serves the authenticated pure form-state helper script (`application/javascript; charset=utf-8`, `Cache-Control: no-store`) loaded by `/settings` |
| `POST` | `/settings` | Partial merge update (removing a saved `aiApiKey` for any keyed provider — `openai`, `ollama`, `ollama-cloud`, `anthropic`, or `gemini` — when `aiBaseUrl` moves to another host unless a new key is included, removing a saved `cascade.decisionApiKey` when `cascade.decisionBaseUrl` moves to another host unless a new key is included, normalizing `rules` and `cascade`, filtering `notificationTargets` to plain objects with optional `categories` filtering, storing `promptProfile` / `preferPromptProfile` to be normalized during triage, and stripping secret vault keys); returns `200` `{ "success": true, "settings": ... }`, or `400` on invalid JSON / non-object payload |
| `GET` | `/settings/export` | Downloads settings JSON (`email-triage-settings.json`, excluding secret vault keys) |
| `POST` | `/settings/import` | Merges and saves exported settings JSON under the same key rule as `POST /settings`; returns `200` `{ "success": true, "settings": ... }`, or `400` on invalid JSON / non-object payload |
| `POST` | `/settings/reset` | Resets rules, AI settings, and prompt to defaults (`{ "keepTargets": true }` preserves `notificationTargets`); returns `200` `{ "success": true, "settings": ... }` |
| `POST` | `/settings/rotate-token` | Rotates `"INGEST_TOKEN"` (default) or `"ADMIN_TOKEN"` (`{ "key": "ADMIN_TOKEN" }`) in storage (refreshing the `HttpOnly` cookie when rotating non-env-pinned `ADMIN_TOKEN` from a cookie session); returns `200` `{ "success": true, "key": "...", "token": "...", "envPinned": false }`. Rotate env-pinned tokens via your host secrets (`npx wrangler secret put`) |

## Direct Email Sign-In (`/sources/*`)

Admin `/sources*` endpoints return `Cache-Control: no-store`, require `ADMIN_TOKEN` (`org_admin` when `AUTH_PROVIDER` is configured), and enforce same-origin checks on cookie-authenticated mutations. Storing mailbox credentials or BYO OAuth app secrets fails closed with `503` (`code: "vault_required"`) unless `SECRET_VAULT_KEY` is configured.

| Method | Path | Behavior |
|--------|------|----------|
| `GET` | `/sources/catalog` | Provider catalog (`email-providers.json` parity), runtime capabilities, `vaultSetup` metadata (never exposes tokens), and masked BYO OAuth app config |
| `POST` | `/sources/discover` | Offline catalog + direct domain (`.well-known/jmap`, `autoconfig`, MX, SRV) lookup for `{ "email" }` (never queries third-party Mozilla ISPDB) |
| `GET` | `/sources` | Lists sanitized connected mailboxes scoped to the authenticated tenant (no secrets), plus `vaultReady` and `vaultSetup` metadata |
| `POST` | `/sources/connect` | Connects read-only App Password (`imap`), JMAP token (`jmap`), or local Proton Bridge (Node/Docker only), bootstrapping the cursor to "now" |
| `POST` | `/sources/vault/cloudflare-secret` | Generates (or accepts a validated 16–512 char `secretValue`) and uploads `SECRET_VAULT_KEY` via Cloudflare Workers Secrets REST API using saved or ephemeral Cloudflare credentials (never stored). Fails closed with `409` (`code: "vault_already_configured"`) if `SECRET_VAULT_KEY` already exists in env or on the Worker |
| `PATCH` / `DELETE` | `/sources/:id` | Updates metadata (`label`, `folders`, `pollIntervalMinutes`, `paused`, overrides) or deletes the account, encrypted secrets, and cursor |
| `POST` | `/sources/:id/reconnect` | Tests and replaces credentials while preserving existing sync cursor and rules |
| `POST` | `/sources/:id/dry-run` | Triages up to 3 latest `INBOX` emails with `dryRun: true` (zero pushes, zero cursor writes) |
| `POST` | `/sources/sync` / `/sources/:id/sync` | Runs manual sync (tenant-scoped for RBAC principals) |
| `GET` / `POST` | `/sources/cron` | Scheduled sync trigger gated by `SOURCES_CRON_SECRET` / `CRON_SECRET` (or `org_admin` on `POST`) |
| `POST` | `/sources/oauth-apps` | Saves or clears BYO OAuth app `clientId`/`clientSecret` (plus optional `tenantId` for `ms_graph`, validated with `400` on invalid values) inside `SecretVault` |
| `POST` / `GET` | `/sources/oauth/:provider/start`, `/callback` | OAuth 2.0 PKCE start and single-use `state` callback (`gmail`, `ms_graph`, `fastmail`, `zoho`) |
| `POST` | `/sources/oauth/ms_graph/device/start`, `/poll` | Microsoft Entra Device Code Flow (zero redirect URI) |
| `POST` | `/sources/oauth/(ms_graph\|fastmail)/native/start`, `/complete` | Sign-in from a browser on the user's own computer. `start` takes `{ "redirectUri" }` (`http://localhost:<port>` for Microsoft, `http://127.0.0.1:<port>/` for Fastmail) and returns `authorizeUrl` and `state`; `complete` takes `{ "state", "code" }` once, plus the returned `iss` as `issuer` for Fastmail. Tokens stay on the server |
| `POST` | `/sources/webhook/(ms-graph\|gmail\|jmap)/:accountId` | Fail-closed provider webhook receivers validating per-account secrets from `SecretVault` |

## Paired Phones (`/mobile/*`)

These endpoints connect the companion app. To pair from a browser instead, see [Pair a Phone](./deployment.md#pair-a-phone). They return JSON with `Cache-Control: no-store`. Admin calls use `ADMIN_TOKEN` and enforce same-origin checks on cookie-authenticated changes. When `AUTH_PROVIDER` is configured, pairing and removing a phone need `org_admin` (`403` otherwise), and listing phones also allows `member`. Each call covers only phones under the signed-in person's own tenant and user. Pairing needs `SECRET_VAULT_KEY` and returns `503` (`code: "vault_required"`) without it.

Each phone gets its own token, sent only as `Authorization: Bearer <token>`. It works only on the routes that say so below and is rejected with `401` everywhere else, including `/settings`.

| Method | Path | Behavior |
|--------|------|----------|
| `POST` | `/mobile/pair` (admin) | Starts pairing. Optional body: `{ "name", "serverUrl", "pushEndpointHint" }`. `serverUrl` must be an `https://` origin and defaults to the address of the request. Behind an HTTPS proxy on Node.js or Docker, set [`PUBLIC_URL`](deployment.md#running-behind-an-https-proxy) or send it. Returns `201` with `{ "v": 1, "type": "pairing", "serverUrl", "deviceId", "apiToken", "e2eeKey", "pushEndpointHint?" }`. The result contains secrets, can be claimed once, and expires after 10 minutes |
| `POST` | `/mobile/pair` (phone token) | Claims the pairing with `{ "pushEndpoint", "connectionType?", "name?" }` and returns `{ "deviceId", "status": "claimed", "apiToken" }`. The new `apiToken` replaces the one from pairing, which stops working. Later calls with the new token replace the push endpoint and connection type and return no token. `connectionType` is `"unifiedpush"` or `"mobile-e2ee"`; when it is missing or not usable, the type counts as unknown. `pushEndpoint` must be an `https://` URL of at most 1,000 bytes without a username or password. Returns `401` when the pairing is expired, already claimed, or removed |
| `GET` | `/mobile/devices` (admin) | `{ "devices": [{ "deviceId", "name", "status", "createdAt", "claimedAt", "expiresAt", "pushHost", "connectionType" }], "canManage" }`. `status` is `pending` or `claimed`. `connectionType` is `null` when unknown. `canManage` is `true` when the caller may also pair and remove phones. Never returns tokens, keys, or full push endpoints |
| `DELETE` | `/mobile/devices/:id` (admin) | Removes the phone, its token, its push endpoint, and its encryption key. Returns `{ "success": true }`, or `404` if the phone is unknown |

On Cloudflare KV, other locations can see a change up to about a minute late. A removed phone's token can keep working there for that long, and two claims at the same moment can both succeed.

## Alert History (`/alerts`)

The newest 200 alerts, newest first. These routes return JSON with `Cache-Control: no-store`. Reading accepts `ADMIN_TOKEN` (`org_admin` or `member` when `AUTH_PROVIDER` is configured) or a claimed phone's token. Deleting needs `ADMIN_TOKEN` (`org_admin` when `AUTH_PROVIDER` is configured) and enforces same-origin checks on cookie-authenticated requests. `INGEST_TOKEN` is rejected.

| Method | Path | Behavior |
|--------|------|----------|
| `GET` | `/alerts` | `{ "alerts": [...], "nextCursor": "..." }`. Optional `limit` (default 50; higher values return 50) and `cursor` (the previous page's `nextCursor`, which is `null` on the last page). `body` is cut to 200 characters. Returns `400` for an invalid cursor or limit |
| `GET` | `/alerts/:id` | One alert with its full stored text, or `404` if it is unknown or no longer kept |
| `DELETE` | `/alerts` | Deletes every saved alert for the signed-in tenant and user and returns `{ "success": true }`. Returns `500` if some could not be deleted, and can be repeated. Does not change the `alertHistory` setting |

Each alert has `type`, `alertId`, `sentAt`, `sourceKind`, `title`, `subtitle`, `body`, `summary`, `reason`, `accountType`, `priority`, `categoryId`, `quietHoursOverride`, `isUrgent`, `summarized`, `groupKey`, `conversationId`, `collapseId`, `suppressed`, and `suppressedReason` (`not_urgent`, `quiet_hours`, `cooldown`, `hook`, or `null` for an alert that was sent). A skipped message keeps at most 200 characters of its text.

An alert is saved just before it is sent, so it stays in the history even if every channel fails. On Cloudflare KV, a new alert can return `404` from another location for up to about a minute, so retry before giving up.

The `alertHistory` setting chooses what is kept: `auto` (default), `sent`, `all`, or `off`. See [Alert history](./deployment.md#alert-history).

## Software Updates (`ADMIN_TOKEN` / `org_admin`)

All `/system/update/*` endpoints return `Cache-Control: no-store`, require `ADMIN_TOKEN` (`org_admin` role when `AUTH_PROVIDER` is configured), and enforce same-origin checks for cookie-authenticated mutations. `/system/update/cron` accepts `CRON_SECRET` / `UPDATE_CRON_SECRET` via `Authorization: Bearer <secret>` or `X-Cron-Secret` (or `org_admin` on `POST`).

| Method | Path | Behavior |
|--------|------|----------|
| `GET` | `/system/update/status` | Returns current build info, cached (15 min) or fresh (`?refresh=1`) Ed25519-verified latest release metadata, runtime adapter telemetry, auto-update config, and masked credential status. On Cloudflare Workers running a released build, also adds required Cron Triggers not yet recorded as present (`?refresh=1` re-checks them) and reports the outcome in `provisioning` |
| `POST` | `/system/update/check` | Forces a fresh manifest fetch and Ed25519 signature verification |
| `POST` | `/system/update/config` | Saves `autoUpdate`, `cadence` (`6h` / `daily` / `weekly`), `notifyOnSuccess`, and optional `credentials` (or `clearCredentials: true` / `useOnce: true`); dynamically syncs Cloudflare Cron Triggers when supported |
| `POST` | `/system/update/credentials` | Saves updater credentials in a dedicated non-exported store key (vault-encrypted when `SECRET_VAULT_KEY` is set) or clears them (`{ "clear": true }`) |
| `POST` | `/system/update/apply` | Verifies the signed manifest and SHA-256 artifact checksum, then applies the update via the active runtime adapter. Optional `{ "credentials": { ... } }` is used ephemerally and never persisted |
| `POST` | `/system/update/rollback` | Rolls back to the previous working version on Cloudflare Workers or Node.js/Docker and turns Auto-Update off, reported as `autoUpdatePaused` (returns `supported: false` with `dashboardUrl` on Vercel/Deno) |
| `GET` / `POST` | `/system/update/cron` | Runs the scheduled auto-update check (respecting `autoUpdate` and the `lastFailedSha` circuit breaker) |

## Pipeline Diagnostics (`ADMIN_TOKEN`)

| Method | Path | Behavior |
|--------|------|----------|
| `GET` / `POST` | `/test/inbound` | Runs a built-in synthetic email (`GET`) or supplied JSON, raw MIME, `multipart/form-data`, or `application/x-www-form-urlencoded` payload (`POST`) through full parse → triage → dispatch. Returns `TriageResult` (`200`) or `{ "status": "error", "error": "..." }` (`502`) |
| `POST` | `/test/ai` | Dry-runs pre-rules and AI classification (`dryRun: true`) for `{ "sender", "to?", "subject", "body", "date?" }`. Returns `TriageResult` (`200`) or `{ "status": "error", "error": "...", "aiError": { ... } }` (`502`) |
| `POST` | `/test/preview` | Previews unsaved plain-language or priority boxes (`promptProfile?` including explicit `null`, `preferPromptProfile?`, `urgencyPrompt?`, `limit?` capped at `3`) against the latest emails from a connected mailbox (`sourceId`, requires `org_admin`) or built-in synthetic samples when omitted. Cookie-authenticated calls enforce same-origin CSRF checks. Sends no notifications, stores no message content, and does not move cursors or dedupe state. Returns `{ sourceId, usedSamples, maxEmails, emailCount, modelCount, decisionCallCap, aiCallCap, overriddenBySourceProfile, count, emails }` (`200`), where each email item includes `source`, `model`, and `escalated`, with per-email error isolation (`Cache-Control: no-store`) |
| `POST` | `/test/ai/connection` | Tests unsaved AI provider fields (`aiProvider`, `aiBaseUrl`, `aiApiKey`, `aiModels`/`model`, `aiGatewayId`, `aiTemperature`) with a tiny synthetic triage prompt without saving settings or returning any key. Saved and environment keys are only sent to their matching provider and origin. Returns `{ ok, provider, model, durationMs, validTriageJson, sample? }` (`200`), invalid config (`400`), or `{ ok: false, aiError }` (`200` for invalid JSON, `502` on provider failure) |
| `POST` | `/test/ai/models` | Lists available models from the provider (`/models` or Ollama `/api/tags`) using the same unsaved config and host-bound key rules, bounded response size, and timeout. Returns `{ ok: true, supported, provider, models, fallbackModels?, message? }` (`200`), invalid config (`400`), or `{ ok: false, aiError }` (`502`). Never saves settings or echoes raw HTML error bodies |
| `GET` / `POST` | `/test/ai/detect` | Runs first-run AI provider detection without saving anything or sending message content (`AI_PROVIDER` → Workers AI binding → env key → local Ollama `/api/tags` on Node when no provider is saved). Returns `{ hasSavedAiProvider, runtime, envAiKeys, detection }` with booleans only for env keys |
| `POST` | `/test/message` | Tests a canonical `MessageEnvelope` or shorthand message payload (`dryRun` defaults to `true`). Returns `TriageResult` (`200`), `400` on invalid payload, or `502` on triage failure |
| `POST` | `/test/notify` | Sends a test alert to an unsaved target JSON payload (e.g., `{ "type": "ntfy", "topic": "..." }`). Returns `200` (`status: "sent"`), `400` on missing `type`, or `502` on delivery error |
| `GET` / `POST` | `/test/notify/:targetId` | Sends a test alert to a saved target matched by `id` or `type`. Returns `200`, `404` if not found, or `502` on delivery error |
| `POST` | `/test/telegram/chats` | Calls Telegram's `getUpdates` API with `{ "botToken": "..." }` to list recent `chatId` values (`200` or `400`) |

## `TriageResult` Schema

```json
{
  "is_urgent": true,
  "account_type": "WORK",
  "reason": "Direct request requiring approval today.",
  "summary": "Sender asked for contract approval before 5pm.",
  "priority": 2,
  "category_id": "work_blocker",
  "confidence": 0.92,
  "_meta": {
    "model": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "provider": "cloudflare",
    "source": "ai",
    "matchedRule": null,
    "suppressedByQuietHours": false,
    "suppressedByCooldown": false,
    "deduplicated": false,
    "quietHoursOverride": false,
    "categoryId": "work_blocker",
    "priority": 2,
    "dispatched": true,
    "summarized": true,
    "fallbackAttempts": 0,
    "durationMs": 412,
    "tenant": { "orgId": "default", "userId": "default", "accountId": "default" },
    "dispatch": {
      "total": 1,
      "sent": 1,
      "failed": 0,
      "skipped": 0,
      "results": [{ "id": "target-1", "type": "ntfy", "status": "sent" }]
    }
  }
}
```

`_meta.source` is `"ai"`, `"decision"` (resolved by Stage 1 cascade — built-in local classifier, Cloudflare Workers AI Clef, or a self-hosted System One server), `"rule"`, `"hook"` (short-circuited by `beforeModel`), `"fallback"`, or `"dedupe"`. When cascade is enabled, `_meta.cascade` reports `{ stage, escalated, decisionScore, decisionLabel, escalationReason? }`. With legacy raw prompts (no `PromptProfile`), `category_id` is `null`, `confidence` is `null` unless supplied by the model, and `priority` falls back to rule priority or `defaultPriority` (`0` when non-urgent).

## Sanitized `curl` Examples

```bash
curl -sS https://your-worker.workers.dev/settings \
  -H "Accept: application/json" \
  -H "X-Admin-Token: test-admin-token"

curl -sS -X POST https://your-worker.workers.dev/test/ai \
  -H "Authorization: Bearer test-admin-token" \
  -H "Content-Type: application/json" \
  -d '{"sender":"billing@example.com","subject":"Action required today","body":"Please confirm before 5pm."}'

curl -sS -X POST https://your-worker.workers.dev/inbound/email \
  -H "X-Ingest-Token: test-ingest-token" \
  -H "Content-Type: application/json" \
  -d '{"from":"alice@example.com","subject":"Urgent follow-up","text":"Can you review the contract?"}'
```

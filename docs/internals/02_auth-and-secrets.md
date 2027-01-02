# Auth and Secrets

Trust boundaries and security invariants for `@pushin-mail/core`. For vulnerability reporting, see [SECURITY.md](../../.github/SECURITY.md).

## Single authorization gate

Every `/settings*`, `/test/*`, and `/inbound/*` route authorizes through `authorizeRequest()` ([src/routes/auth.js](../../src/routes/auth.js)), comparing capability tokens with `constantTimeEqual()` so secret checks stay uniform and timing-safe.

## Env-pinned token precedence

When `env.ADMIN_TOKEN` or `env.INGEST_TOKEN` is set, it always overrides store-persisted tokens in [src/core/config.js](../../src/core/config.js). Consequently, `/settings/rotate-token` rotates only store-persisted tokens and never replaces env-pinned secrets — rotate those via Wrangler secrets or runtime env vars.

## No silent mutation on unauthenticated reads

`verifyToken()` and `authorizeRequest()` look up `getExistingToken()` rather than `getOrInitToken()`, ensuring unauthenticated traffic never silently writes new tokens to the store. First-run browser deploys claim the workspace explicitly via `POST /setup/init` ([src/routes/setup.js](../../src/routes/setup.js)), allowed only while `isSetupPending()` is true.

> **KV claim window:** Cloudflare KV is eventually consistent globally. For public deployments where eliminating the brief first-run claim window matters, pin `ADMIN_TOKEN` via `npx wrangler secret put ADMIN_TOKEN` or use `npm run quick-deploy`.

## Cookie and CSRF boundary

`ADMIN_SESSION_COOKIE` (`et_admin_token`, `HttpOnly; SameSite=Strict`, plus `Secure` on HTTPS) is accepted on admin and diagnostic routes only — **never** on `/inbound/email` or `/inbound/message` ([src/routes/auth.js](../../src/routes/auth.js)). Cookie-authenticated non-`GET`/`HEAD` requests and `/setup/*` mutations enforce `isSameOriginRequest()` so cross-origin browsers cannot trigger settings changes or token claims.

Node builds every request URL as `http://`, so behind a TLS proxy the browser's `https://` `Origin` never matches. The operator states the real address in `PUBLIC_URL`, and [node-public-url.js](../../src/runtimes/node-public-url.js) replaces the request's origin with it before routing, whatever `Host` says. The origin check, `Secure` cookies, OAuth redirect URIs, Graph webhook URLs, and the default pairing `serverUrl` all follow from that one value. Never derive it from `X-Forwarded-*` or `Host`: any client can send those. The bundle entry applies it too, because an in-app update keeps the old `src/server.js`.

## Pluggable `AUTH_PROVIDER` and tenant pinning

When `env.AUTH_PROVIDER` is configured, `authorizeRequest()` delegates auth and returns `401` when unauthenticated or `403` when role checks fail (such as requiring `org_admin` on `/settings/rotate-token`). For non-capability/RBAC principals (`isCapabilityToken: false`, e.g., `createRbacAuthProvider()`), [src/routes/settings.js](../../src/routes/settings.js) hides global `_meta.ingestToken` unless the principal holds `org_admin`, and [src/routes/inbound.js](../../src/routes/inbound.js) pins `POST /inbound/message` strictly to `auth.tenant` — ignoring any untrusted `payload.tenant` hint (whereas `isCapabilityToken: true` permits payload tenant hints).

## Paired phone tokens

A paired phone authenticates with its own bearer token ([mobile-devices.js](../../src/core/mobile-devices.js)). `authorizeRequest()` recognizes the token format before it compares admin tokens or calls `AUTH_PROVIDER`, and rejects it unless the route passes `deviceAccess`. A new route is therefore closed to phones by default.

- **The device record decides.** Only a hash of the token is stored. The hash index only locates the record, and the token is valid only while the record holds the same hash. Deleting the record revokes the phone even if the index entry survives a partial failure.
- **The tenant comes from the device record**, never from the request.
- **An unclaimed pairing token can only claim.** A photo of the pairing code cannot read alerts.
- **Cloudflare KV limits.** KV has no atomic claim and can serve stale reads for about a minute in other locations, so simultaneous claims can both succeed and a revoked token can briefly keep working. Do not describe revocation as instant on KV-only deployments.
- **The registry lock is per process.** `withStoreLock()` does not coordinate separate isolates or server instances on any store. A claim racing a removal on another instance can restore the device record, and so can an endpoint update racing a removal that failed partway. Pushes still stop once the key is gone, but the token works until the phone is removed again.

## `SecretVault` and export hygiene

[src/core/secret-vault.js](../../src/core/secret-vault.js) encrypts stored credentials with Web Crypto AES-256-GCM. `sanitizeSettingsForExport()` recursively strips vault, session, and updater credential keys on `GET /settings`, `GET /settings/export`, `POST /settings`, and `POST /settings/import`. Settings backup fields (`aiApiKey`, `notificationTargets`) remain gated behind `ADMIN_TOKEN`.

## Self-update credential and supply-chain boundary

- **Admin + CSRF gate.** All `/system/update/*` routes require `org_admin` via `authorizeRequest()` and enforce `isSameOriginRequest()` on cookie-authenticated mutations ([src/routes/update.js](../../src/routes/update.js)). `GET /system/update/status` deliberately provisions missing platform state without that same-origin check, so whatever it provisions must stay additive, idempotent, and independent of request input. `/system/update/cron` accepts `CRON_SECRET` / `UPDATE_CRON_SECRET` via `constantTimeEqual()` (or `org_admin` on `POST`).
- **Env-first, non-exported credentials.** Updater tokens (`cloudflareApiToken`, `vercelDeployHookUrl`, `vercelToken`, `denoDeployToken`, `updateWebhookSecret`) live in a dedicated store key (`system:update:credentials`, encrypted via `SecretVault` when configured) and never appear in `/settings`, `/settings/export`, or `/system/update/status`. Precedence is strictly `env > ephemeral > stored` ([src/core/update-store.js](../../src/core/update-store.js)).
- **Pinned source & mandatory Ed25519 signing.** `UPDATE_REPO` and `UPDATE_PUBLIC_KEYS` are env-only (never editable from `/settings`). Manifests fail closed unless signed by a trusted Ed25519 key in [src/core/update-keys.js](../../src/core/update-keys.js) (or `UPDATE_PUBLIC_KEYS`), and downloaded bundles must match exact byte size and SHA-256 digest before execution or upload ([src/core/update-verify.js](../../src/core/update-verify.js)).

## Inbound and connector trust boundaries

- **Fail-closed webhooks.** Webhook connectors (`slack`, `whatsapp_cloud`, `telegram_bot`, `ms_graph`, `teams`, `matrix` appservice) reject missing or invalid signatures/secrets with `401` unless `allowUnsigned: true` is explicitly supplied.
- **Read-only connectors.** `telegram_mtproto` ([src/connectors/chat/telegram-mtproto.js](../../src/connectors/chat/telegram-mtproto.js)) and `imap` ([src/connectors/email/imap.js](../../src/connectors/email/imap.js)) remain strictly read-only.
- **Untrusted prompt surface.** External email, chat, and webhook payloads pass through `parseEmail()` or `normalizeInboundMessagePayload()` (bounded by `MAX_INBOUND_BYTES` in [src/routes/inbound.js](../../src/routes/inbound.js)) before prompt interpolation, and deterministic deny rules run before AI invocation.

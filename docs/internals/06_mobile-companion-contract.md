# Mobile Companion and Conformance Contract

Cross-repo contract between `@pushin-mail/core` and `Pushin-Mail-mobile`. For core pipeline invariants, see [01_architecture.md](./01_architecture.md); for vault and auth invariants, see [02_auth-and-secrets.md](./02_auth-and-secrets.md).

## Status

`conformance/` JSON vectors and [test/conformance.test.js](../../test/conformance.test.js) are implemented in this repository. The companion HTTP routes and `mobile-e2ee` / `unifiedpush` notifier specified below are the agreed contract for companion implementation; update [http-api.md](../user/http-api.md) only when those routes ship.

## Cross-repo conformance fixtures (`conformance/`)

`@pushin-mail/core` owns the canonical offline JSON vector suites listed in [conformance/manifest.json](../../conformance/manifest.json): `rules.json`, `conversation-buffer.json`, `prompt-profile.json`, `notification-format.json`, `mobile-e2ee.json`, and `email-providers.json`.

- `Pushin-Mail-mobile` copies these files byte-for-byte and SHA-256 pins them in its `conformance/conformance-version.json` so offline CI and F-Droid builds avoid submodules and network fetches.
- Any change to deterministic behavior in [rules.js](../../src/core/rules.js), [conversation-buffer.js](../../src/core/conversation-buffer.js), [prompt-profile.js](../../src/core/prompt-profile.js), [notification-format.js](../../src/core/notification-format.js), [provider-catalog.js](../../src/connectors/email/provider-catalog.js), or [discovery.js](../../src/connectors/email/discovery.js) must keep `test/conformance.test.js` **green**, updating the canonical fixture (and flagging the mobile repo to re-pin) whenever semantics intentionally change.

## Companion E2EE push wire format (`mobile-e2ee` / `unifiedpush`)

Treat UnifiedPush distributors and public relays (such as `ntfy.sh`) as untrusted transport. Send ciphertext only — never plaintext alert subjects, summaries, or bodies:

- **Cipher:** AES-256-GCM with raw 32-byte per-device key, cryptographically random 12-byte IV per push, UTF-8 AAD `v1:<deviceId>`, and 128-bit auth tag appended to the ciphertext.
- **Wire envelope JSON:** `{ "v": 1, "alg": "AES-256-GCM", "deviceId": "<id>", "iv": "<base64>", "data": "<base64>" }`.
- **Direct alert vs. oversized wakeup:** When the serialized wire envelope is `<= 3800` bytes, encrypt the full `type: "alert"` JSON payload (`alertId`, `sentAt`, `sourceKind`, `title`, `subtitle`, `body`, `summary`, `reason`, `accountType`, `priority`, `categoryId`, `quietHoursOverride`, `isUrgent`, `summarized`, `groupKey`, `conversationId`, `collapseId`). Otherwise encrypt a compact `type: "wakeup"` frame (`alertId`, `sentAt`, `priority`, `groupKey`, `conversationId`, `reason: "payload_exceeds_limit"`) so the client fetches the full record via `GET /alerts/:id`.
- Exact known-answer ciphertext and negative test vectors live in [conformance/mobile-e2ee.json](../../conformance/mobile-e2ee.json).

## QR pairing and paired device registry

- **Planned routes:** `POST /mobile/pair`, `GET /mobile/devices`, and `DELETE /mobile/devices/:id`.
- **Authorization:** Gate every route through `authorizeRequest()` ([auth.js](../../src/routes/auth.js)), enforcing `auth.tenant` when `AUTH_PROVIDER` is configured.
- **QR payload:** `/settings` renders a short-lived, single-use pairing payload `{ "v": 1, "serverUrl": "<https-origin>", "deviceId": "<id>", "apiToken": "<per-device-token>", "e2eeKey": "<base64-32-bytes>", "pushEndpointHint?": "<url>" }`, where `apiToken` is a dedicated revocable per-device token (distinct from `ADMIN_TOKEN` / `INGEST_TOKEN`, including env-pinned tokens).
- **Secret isolation:** Store per-device `e2eeKey` entries in `SecretVault` ([secret-vault.js](../../src/core/secret-vault.js)), outside settings JSON. When shipping pairing or notifier routes, add `"e2eeKey"` to `FORBIDDEN_EXPORT_KEYS` in `secret-vault.js` (or store under an existing forbidden key) so `sanitizeSettingsForExport()` strips it from `/settings` and `/settings/export` automatically.
- **Revocation:** Deleting a device immediately stops push dispatch and invalidates its per-device `apiToken`.

## Bounded alert history and KV quota guard

- **Planned routes:** `GET /alerts` (cursor-paginated) and `GET /alerts/:id`, gated by `authorizeRequest()` and scoped to `auth.tenant`.
- **Retention:** Bounded rolling cap (default `200` items). SQL, SQLite, Upstash Redis, and Durable Object deployments store both urgent and suppressed entries.
- **Cloudflare KV trap:** KV free tier caps at 1,000 writes/day. KV-only Cloudflare Workers deployments must default `GET /alerts` persistence to **urgent-only** (or opt-in) so suppressed newsletters cannot exhaust daily write quota.

## Priority scale evolution

`@pushin-mail/core`'s integer priorities (`0..3`) are not finalized. Always include `priority`, `categoryId`, `quietHoursOverride`, and `isUrgent` in companion alert payloads so mobile maps them onto stable semantic notification channels without channel-ID churn.

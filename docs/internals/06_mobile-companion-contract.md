# Mobile Companion and Conformance Contract

Cross-repo contract between `@pushin-mail/core` and `Pushin-Mail-mobile`. For core pipeline invariants, see [01_architecture.md](./01_architecture.md); for vault and auth invariants, see [02_auth-and-secrets.md](./02_auth-and-secrets.md).

## Status

`conformance/` JSON vectors and [test/conformance.test.js](../../test/conformance.test.js) are implemented in this repository. The push encryption format, the `/mobile/*` pairing routes, the `/settings` pairing screen, `GET /alerts`, and the `mobile-e2ee` and `unifiedpush` notifiers are implemented; see [http-api.md](../user/http-api.md) for the routes. Alert history in Durable Objects, localized alert fields, and the configuration handoff are planned.

## Cross-repo conformance fixtures (`conformance/`)

`@pushin-mail/core` owns the canonical offline JSON vector suites listed in [conformance/manifest.json](../../conformance/manifest.json): `rules.json`, `conversation-buffer.json`, `prompt-profile.json`, `notification-format.json`, `mobile-e2ee.json`, and `email-providers.json`.

- `Pushin-Mail-mobile` copies these files byte-for-byte and SHA-256 pins them in its `conformance/conformance-version.json` so offline CI and F-Droid builds avoid submodules and network fetches.
- Any change to deterministic behavior in [rules.js](../../src/core/rules.js), [conversation-buffer.js](../../src/core/conversation-buffer.js), [prompt-profile.js](../../src/core/prompt-profile.js), [notification-format.js](../../src/core/notification-format.js), [provider-catalog.js](../../src/connectors/email/provider-catalog.js), or [discovery.js](../../src/connectors/email/discovery.js) must keep `test/conformance.test.js` **green**, updating the canonical fixture (and flagging the mobile repo to re-pin) whenever semantics intentionally change.

## Companion E2EE push wire format (`mobile-e2ee` / `unifiedpush`)

Treat UnifiedPush distributors and public relays (such as `ntfy.sh`) as untrusted transport. Send ciphertext only — never plaintext alert subjects, summaries, or bodies:

- **Cipher:** AES-256-GCM with raw 32-byte per-device key, cryptographically random 12-byte IV per push, UTF-8 AAD `v1:<deviceId>`, and 128-bit auth tag appended to the ciphertext.
- **Wire envelope JSON:** `{ "v": 1, "alg": "AES-256-GCM", "deviceId": "<id>", "iv": "<base64>", "data": "<base64>" }`.
- **Direct alert vs. oversized wakeup:** When the serialized wire envelope is `<= 3800` bytes, encrypt the full `type: "alert"` JSON payload (`alertId`, `sentAt`, `sourceKind`, `title`, `subtitle`, `body`, `summary`, `reason`, `accountType`, `priority`, `categoryId`, `quietHoursOverride`, `isUrgent`, `summarized`, `groupKey`, `conversationId`, `collapseId`). Otherwise encrypt a compact `type: "wakeup"` frame (`alertId`, `sentAt`, `priority`, `groupKey`, `conversationId`, `reason: "payload_exceeds_limit"`) so the client fetches the full record via `GET /alerts/:id`.
- **When the full record is not stored,** core shortens the text to fit and sends a `type: "alert"` frame instead of a wakeup. This covers history turned off, a failed save, test sends, and operational alerts such as a mailbox that needs reconnecting, which are never in the history and use `sourceKind: "notification"`.
- **Absent values:** Plaintext fields are always present, in the order listed. Missing text is `""`; a missing `categoryId`, `groupKey`, `conversationId`, or `collapseId` is `null`.
- Exact known-answer ciphertext and negative test vectors live in [conformance/mobile-e2ee.json](../../conformance/mobile-e2ee.json).

### Two channels, one envelope

- **`unifiedpush`** posts to the endpoint the phone registered, which its UnifiedPush distributor supplied.
- **`mobile-e2ee`** posts the same envelope to an ntfy-compatible topic URL (`https://<server>/<topic>`), for the app's built-in WebSocket connection when no distributor is installed. The phone registers that topic URL as its push endpoint. The topic must be random, because anyone who knows it can subscribe to or send to it.

A private ntfy server can take its access token in the registered URL (`?auth=<value>`), since core sends no other credentials.

A saved notification target names only a `deviceId`. Core looks up the endpoint, connection type, and key for every send.

### The phone reports its connection type

The phone sends `connectionType` with every `pushEndpoint`: `"unifiedpush"` or `"mobile-e2ee"`, the same names as the channels. A wrong channel loses alerts: ntfy answers `507` to a `unifiedpush` request when the topic has had no recent subscriber.

- **The type belongs to one endpoint.** Core keeps it with the endpoint it arrived with. An update without a type makes it unknown, and a type saved for an older endpoint is ignored, so an address change handled by a server that does not know the field cannot leave a wrong type behind.
- **An unusable type is unknown, not an error.** This covers a name core does not recognize, and `mobile-e2ee` with an address that is not an ntfy topic. Rejecting the request would stop a newer app from pairing with an older server.
- **Unknown means the admin decides.** `/settings` then offers both channels, and the saved channel is used as is. This is how phones that never report a type keep working.
- **A known type wins over the saved channel.** When the phone switches, its saved target follows it, whichever of the two channels it names. Adding the target is the admin's permission to alert that phone, and the phone already chooses the endpoint, so the type grants it nothing new: it only selects one of two fixed sets of request headers.
- **Version mismatch.** Servers without this field ignore it. A phone paired by an older app sends its type once after the app is updated. Apart from that, it sends the type only when its address changes. If a server ignored the type and is updated later, the type therefore stays unknown until the next change.
- **Rolling back core.** A server without this field sends through the saved channel again. For a phone that switched after its channel was added, change that channel by hand, or its alerts can fail.

### Alerts localize on the device

The server does not know the phone's language, so the encrypted payload carries structured fields and mobile renders its own labels, channel names, and action text.

- `title`, `subtitle`, `body`, `summary`, and `reason` are message content or AI output. Mobile shows them verbatim.
- Rule matches and local fallbacks produce English `reason` and `summary` text today. Send their codes as additional optional fields so mobile can render them in its own language, and keep the English text for older clients. Clients ignore fields they do not recognize.
- Send codes, not translated copies: every added byte counts toward the 3,800-byte limit and turns more alerts into wakeups.

## QR pairing and paired device registry

- **Routes:** `POST /mobile/pair`, `GET /mobile/devices`, and `DELETE /mobile/devices/:id`, gated through `authorizeRequest()` ([auth.js](../../src/routes/auth.js)) and scoped to `auth.tenant`.
- **Roles:** With `AUTH_PROVIDER`, creating a pairing and removing a phone need `org_admin`. `member` can list phones, because a member can edit notification targets in `/settings` and the picker there needs the names. Tenant scope includes the user, so an admin pairs and removes phones only in the scope `AUTH_PROVIDER` returns for that admin.
- **`POST /mobile/pair` has two callers.** An admin call creates a pending pairing. The phone then calls it with that pairing's `apiToken`, its `pushEndpoint`, and its `connectionType` to claim it. The same phone calls again later to replace its endpoint and type, because UnifiedPush endpoints can change and the user can switch push apps.
- **Claiming replaces the token.** The claim response carries a new `apiToken` and the original stops working, so a photo of the QR code gives no API access afterwards. The photo still shows `e2eeKey`, which the claim does not replace: someone who has it and can also read the relay traffic can decrypt alerts. Remove the phone and pair again if the code was exposed.
- **If the claim response is lost,** neither token is usable by the phone. Start a new pairing.
- **Device token scope:** Claim or update its own pairing, and read `/alerts` once claimed. Nothing else, including `/settings`.
- **Stale reads:** On Cloudflare KV a new token can return `401` from another location for about a minute after a claim. Retry before treating the phone as unpaired.
- **QR payload:** An admin `POST /mobile/pair` returns a short-lived, single-use pairing payload, which `/settings` shows as a QR code holding exactly that JSON (UTF-8 byte mode, error correction level M): `{ "v": 1, "type": "pairing", "serverUrl": "<https-origin>", "deviceId": "<id>", "apiToken": "<per-device-token>", "e2eeKey": "<base64-32-bytes>", "pushEndpointHint?": "<url>" }`, where `apiToken` is a dedicated revocable per-device token (distinct from `ADMIN_TOKEN` / `INGEST_TOKEN`, including env-pinned tokens).
- **The payload has no expiry field.** `/settings` counts down from just before its request, so its code disappears no later than the server stops accepting it. Mobile learns that a code expired from the `401`.
- **Secret isolation:** Store per-device `e2eeKey` entries in `SecretVault` ([secret-vault.js](../../src/core/secret-vault.js)), outside settings JSON. `"e2eeKey"` is in `FORBIDDEN_EXPORT_KEYS` in `secret-vault.js` so `sanitizeSettingsForExport()` already strips it from `/settings` and `/settings/export` automatically.
- **Revocation:** Deleting a device stops push dispatch and invalidates its per-device `apiToken`. On Cloudflare KV, other locations can keep accepting both for about a minute.

## Agent-prepared configuration handoff

An agent can prepare the config bundle defined in [07_i18n-and-agent-interface.md](./07_i18n-and-agent-interface.md#declarative-config-bundle) for a phone in three ways: apply it to a paired server, which mobile then reads as that server's own settings; export it as a file; or show it as a QR code when it is small enough.

- **Two kinds of QR code.** A config QR (`"type": "config-bundle"`) contains no secrets, so an agent may create one. The pairing QR (`"type": "pairing"`) contains `apiToken` and `e2eeKey`, so only a signed-in person opens it in `/settings`. Keeping the `type` discriminator distinct ensures neither can be scanned as the other.
- **The phone decides.** Mobile treats every bundle as untrusted, validates it, shows the changes, and applies them only after the user confirms. A bundle from a paired server gets no exemption.

## Bounded alert history and KV quota guard

- **Routes:** `GET /alerts` and `GET /alerts/:id`, scoped to the caller's tenant. A claimed device token can read both.
- **Retention:** The newest 200 entries per tenant.
- **What is stored by default:** Sent alerts keep their full text, limited by `maxBodyLength`. SQL, SQLite, Upstash Redis, Deno KV, memory, and file stores also keep suppressed entries with at most 200 characters of the body. The `alertHistory` setting overrides this or turns history off. Turning it off does not erase saved entries; `DELETE /alerts` does, for the caller's tenant only. It needs `ADMIN_TOKEN`, or `org_admin` with `AUTH_PROVIDER`, and device tokens are rejected, so a lost phone cannot erase the history. Phones are not told about a deletion: a later fetch for a deleted entry returns `404`.
- **IDs sort newest first,** so a page cursor is the last ID seen, and alerts that arrive while a client pages never shift or repeat entries.
- **Fetch after a wakeup:** On Cloudflare KV the entry can be missing from another location for about a minute. Retry a `404` before showing the alert as unavailable.
- **Cloudflare KV trap:** KV free tier caps at 1,000 writes/day. KV-only Cloudflare Workers deployments store sent alerts only by default, so suppressed newsletters cannot exhaust the daily write quota. KV `list` has its own 1,000/day free-tier cap: each stored alert and each `GET /alerts` page uses at least one, so clients should not poll the list.

## Priority scale evolution

`@pushin-mail/core`'s integer priorities (`0..3`) are not finalized. Always include `priority`, `categoryId`, `quietHoursOverride`, and `isUrgent` in companion alert payloads so mobile maps them onto stable semantic notification channels without channel-ID churn.

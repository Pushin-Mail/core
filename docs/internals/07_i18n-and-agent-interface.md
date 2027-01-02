# Internationalization and Agent Interface

Design contract for translating `@pushin-mail/core` and for letting external AI agents (Claude Code, Codex, OpenClaw, MCP clients, scripts) set it up and manage it. Both depend on the same rule: the core emits stable codes and structured data, and prose belongs to whoever displays it. For auth invariants, see [02_auth-and-secrets.md](./02_auth-and-secrets.md); for the mobile side, see [06_mobile-companion-contract.md](./06_mobile-companion-contract.md).

## Status

**Planned, not shipped.** Locale catalogs, `responseLanguage`, the discovery document, the full error envelope, the config bundle, scoped agent tokens, the MCP adapter, and the `--json` / `--non-interactive` CLI flags specified below do not exist in `src/` or `scripts/` yet. Update [http-api.md](../user/http-api.md) and the other user docs only when each one ships. Statements about current behavior say "today" and link to source.

## Codes in the core, prose at the edge

- **Semantic output.** `src/core/` and route errors identify outcomes by stable code (category ID, source health, error code, triage source, suppression reason, priority, quiet-hours override). `/settings`, `/setup`, and notifier renderers turn codes into text. Triage results already carry most of these codes in `_meta` today ([triage.js](../../src/core/triage.js)); derive any new field from that data instead of computing it a second time.
- **Rule verdicts mix both today.** `evaluatePreRules()` ([rules.js](../../src/core/rules.js)) returns English `reason` and `summary` text beside the structured `_ruleMatch`. Localized renderers must build their text from `_ruleMatch`; keep the English strings for backward compatibility with existing notifiers and callers (`conformance/rules.json` asserts only the structured verdict fields).
- **User text is never translated.** Custom category labels, prompt guidance, rules, and message content render verbatim.

### Strings that look translatable but are identifiers

Translating a stored or compared value changes triage behavior without raising an error:

- **Preset category labels.** `isBuiltinCategory()` ([decision.js](../../src/providers/decision.js)) compares a category's label and guidance with the English preset. One translated label makes the whole profile count as custom, so the built-in heuristic escalates every message to the LLM. Localize a preset by category `id` at render time only, and make the editable `/settings` fields save the original English value unless the user actually changed it.
- **The default `urgencyPrompt`.** `shouldUsePromptProfile()` ([triage.js](../../src/core/triage.js)) detects an uncustomized prompt by exact text, so saving a translated default turns automatic `PromptProfile` selection off (unless `preferPromptProfile: true` is set with a `promptProfile`).
- **`Unknown Sender`.** [notification-format.js](../../src/core/notification-format.js) and [rules.js](../../src/core/rules.js) treat this text as a marker for "no sender". Localize the displayed fallback, never the value.

## Locale catalogs without a build step

- **Static ESM modules.** Each locale is a flat map of semantic keys to strings in an ESM module that is imported statically. Workers has no filesystem, and in-app updates ship only the code bundle, so a catalog read from disk or from a computed path would be missing after an update. Keep the maps JSON-shaped so translation tools can round-trip them.
- **Resolution.** `en` is the source of truth. Fall back from the full BCP-47 tag to its base language to `en` for each key, so a partial translation still works. Use whole-sentence messages with named variables, `Intl.PluralRules` for plural forms, and `Intl.DateTimeFormat` for dates.
- **Catalog text is untrusted markup.** `/settings` and `/setup` embed data in inline scripts, so a translation containing `</script>` would break out of the page. Escape `<` when embedding a catalog, and have `data-i18n` and `t(key, vars)` write through `textContent` or vetted attributes, never `innerHTML`.
- **Conformance stays English.** [conformance/notification-format.json](../../conformance/notification-format.json) pins the default output. Localized notifier rendering is opt-in by locale and leaves that default byte-identical.

## Triage language is separate from UI language

`responseLanguage` controls only the language of the generated `reason` and `summary`. It either follows the message's language or names an explicit BCP-47 locale, and it is never inferred from the UI locale.

- **The schema does not change.** JSON keys, `account_type` values, and category IDs stay ASCII tokens in every language. State this in the prompt, because models asked to reply in another language also tend to translate keys and enum values, which fails validation and uses up the fallback models.
- **Unset changes nothing.** Without the setting, the compiled prompt stays byte-identical to today's output (keeping [conformance/prompt-profile.json](../../conformance/prompt-profile.json) green). Setting it adds a directive that needs its own shared vectors.
- **Validate before interpolation.** Accept only `"auto"` (follow the message's language) or a canonical BCP-47 tag, because the value becomes part of the prompt.
- **Local classifiers need language evidence.** The built-in heuristic knows English terms only; it escalates text with no matches, which is the safe result for other languages today. Any replacement classifier must also report an unsupported language as uncertain, never as a low urgency score.

## Agent interface contract

### Discovery and errors

- **Discovery document.** A versioned `GET /openapi.json` describes routes, the config bundle schema, and error codes, next to the existing public `/providers` and `/notifiers` routes. It is public and static: it must not reveal tenant, vault, or configuration state, which stays behind authenticated routes (including `GET /sources/catalog`, which stays admin-authenticated because it exposes `vaultSetup` and masked `oauthApps` state). Generate provider and notifier parts from the same registries that serve those routes so they cannot disagree.
- **Error envelope.** Failures return `{ error, code, retryable?, nextAction? }`. `code` is the contract and `error` is English display text that may change. Today only some routes return a `code` (such as `vault_required`), diagnostics routes vary in shape, and `authorizeRequest()` failures are plain text. Add fields without removing existing ones, and keep plain text for callers that do not accept JSON.
- **`nextAction` hands off to a person.** It names a typed step (for example, finish OAuth sign-in, configure the vault, or ask an org admin) plus the URL or opaque flow ID needed to resume. It never contains a credential or a `?token=` URL.

### Declarative config bundle

A versioned bundle describes the desired rules, quiet hours, `PromptProfile`, AI provider and model preferences, and non-secret source and notifier definitions. `POST /settings/bundle` previews it and applies it.

- **Preview by default.** A request writes only when it sends `dryRun: false`, matching `POST /test/message` today. The preview returns the planned changes, unmet prerequisites, and a digest that the apply request echoes, so a plan made against older state is rejected.
- **Not a settings export.** `GET /settings/export` is an administrator backup that can contain `aiApiKey` and notifier credentials ([02_auth-and-secrets.md](./02_auth-and-secrets.md#secretvault-and-export-hygiene)). The bundle carries no secret values: it marks where one is required, and apply reports it as outstanding. Reject unknown keys, because `saveSettings()` keeps any key it receives.
- **Idempotent by stable key.** Each source and notifier has a bundle-chosen key mapped to its persisted record `id` (`source.id` / `target.id`), so applying twice does not add a second mailbox. Entries missing from the bundle are left alone unless removal is requested explicitly. Merge notifiers by key, because `POST /settings` replaces the whole `notificationTargets` array and would drop saved credentials.
- **Resumable, not transactional.** Settings, sources, and vault entries live under separate store keys with no shared transaction, and Cloudflare KV reads can be stale. Apply must be safe to re-run after a partial failure and report a result for each entry. On KV the digest check is best effort.
- **Same authority as the individual routes.** Settings accept `member` while `/sources*` requires `org_admin`, so authorize each bundle section by its own rule. Fields under `orgLockedPolicies` fail with `org_policy_locked`, and locked values are never copied into user settings.

### Thin MCP adapter and CLI

- **Adapters call HTTP.** The MCP server (stdio) and the CLI run on the user's machine from `scripts/` and use the documented routes. Auth, validation, and triage logic stay in the portable core, and nothing is added to the Worker bundle.
- **Few, task-shaped tools.** Expose inspect, dry-run, apply, and start-sign-in tools rather than one per route, with read-only and mutating tools clearly separated. Return selected fields, never raw `GET /settings` output, which includes `aiApiKey`, notifier credentials, and, for admins, `_meta.ingestToken`.
- **Dry-run means no push.** `/test/inbound`, `/test/notify*`, `/test/telegram/chats`, and `POST /test/message` with `dryRun: false` perform live outbound calls today. Preview tools must use `/test/ai` or `/test/message` with `dryRun: true`, which skip pushes while still spending the user's AI quota.
- **Version skew is normal.** In-app updates replace the server but not a locally installed CLI or MCP adapter. Adapters check the discovery document's version and fail with a clear code instead of guessing.
- **Automation output.** `--json` writes exactly one JSON document to stdout and diagnostics to stderr. `--non-interactive` never prompts; it exits with a `nextAction`. Secrets arrive by environment variable, stdin, or file, never as arguments (which leak through process lists and shell history), and are never echoed.

## Agent trust boundary

Assume anything an agent reads may reach a model provider, a transcript, or a log, and anything it reads from a mailbox may be an attack.

- **Opaque IDs only.** Agents work with persisted record IDs (`source.id` / `target.id`). OAuth tokens, mailbox passwords, `SECRET_VAULT_KEY`, and `e2eeKey` never appear in tool input or output. This includes the pairing QR payload, which a person opens in `/settings`.
- **Sign-in stays with the user.** PKCE, Device Code, and loopback flows return `oauth_interactive_required` with a `nextAction`. The user completes sign-in in a browser, the server exchanges the code, and tokens go straight to `SecretVault` (as [connect-mailbox.js](../../scripts/connect-mailbox.js) already does for loopback flows today, while flow-ID polling currently exists only for `ms_graph` device code). The agent polls by flow ID.
- **Scoped, revocable tokens enforced on the server.** Agent tokens are tenant-bound, limited to inspect, dry-run, or configure, and distinct from `ADMIN_TOKEN`, `INGEST_TOKEN`, and device tokens. Authenticate them with `isCapabilityToken: false`: today `true` exposes `_meta.ingestToken` on `GET /settings` and lets a payload choose its own tenant on `POST /inbound/message` (the same applies to per-device tokens). Because `isCapabilityToken: false` alone does not hide `aiApiKey` or notifier credentials on `GET /settings`, the **server** itself — not just the MCP adapter — must deny agent tokens on token rotation, `GET /settings/export`, `POST /settings`, `/settings/import`, `/settings/reset`, `/system/update/*`, and side-effectful `/test/*` routes (`/test/inbound`, `/test/notify*`, `/test/telegram/chats`, or `/test/message` with `dryRun: false`), and redact `aiApiKey` and notifier credentials from any agent-readable settings view. An agent given `ADMIN_TOKEN` has full control, and no adapter can limit that.
- **Changes that redirect data need a person.** Adding or changing a notification destination or AI base URL can send every future message to a new host. An agent token may propose these changes, but they take effect only after an administrator confirms them in `/settings`. Enforce this on the server, not in the MCP client.
- **Message content is data, never instruction.** Alerts, dry-run results, and sender-controlled fields such as subjects, display names, and attachment names are returned bounded, in fields marked as untrusted. AI-written `reason` and `summary` are untrusted too, since they are derived from the message. No inbound content may trigger or approve a configuration change.

## Offline gates

New gates extend `npm run check` and follow [05_testing-and-review.md](./05_testing-and-review.md#offline-test-bar). Keep `createMemoryStore()` and injectable `fetch` / `env.AI` as the harness, so agents can verify changes without accounts, credentials, or a browser. Each gate lands with its feature:

- **Catalogs:** every locale's keys exist in `en`, placeholders match, and plural messages cover the categories `Intl.PluralRules` reports for that locale.
- **Identifiers:** rendering `/settings` in another locale and saving without edits leaves stored settings unchanged.
- **Schemas:** the discovery document matches the registered routes and registries, and every emitted error `code` is declared.
- **Agent safety:** synthetic secrets seeded in settings and the vault never appear in agent-facing output, previews write nothing, and re-applying a bundle changes nothing.

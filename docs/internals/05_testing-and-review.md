# Testing and Review

Rules for **offline** tests, CI runtime compatibility, **clean-context review**, and the incident-to-rule feedback loop.

## Offline test bar

- Run every automated test 100% **offline** using `node:test`, **synthetic** inputs (`example.com`, dummy tokens), `createMemoryStore()`, and mocked `fetch` / `env.AI`. Keep real credentials and network calls inside **live** **canary** runs ([01_live-e2e.md](../operations/01_live-e2e.md)).
- **Zero `devDependencies` in `test/`.** CI runs `npm ci --omit=dev && npm test` on Ubuntu Node 24 (in the consolidated Ubuntu `test` job) and Windows Node 22 (`node-compat`) ([.github/workflows/ci.yml](../../.github/workflows/ci.yml)), so importing dev-only packages in tests breaks CI.
- **Extend before adding.** Add new cases to the matching domain suite under `test/` rather than creating a standalone test file per bug fix. Leave formatting, `_`-prefixed unused variables, `local/no-comments`, and type checks to `npm run lint` and `npm run typecheck`.
- **Regression proof.** For bug fixes, confirm the new **offline** regression test goes **red** before the fix and **green** after.

## Author self-check

Most blocking review findings answer one of these questions, and fixes for findings often add new ones. Answer them for each changed path before review and after every fix:

1. **Twice:** what happens if this runs twice, or two runs overlap?
2. **Halfway:** what is lost or repeated if it fails, or the process stops, between any two writes or requests?
3. **Bad reply:** what happens on an error status, an empty or malformed body, or an error inside a `200`?
4. **Secrets:** which hosts, logs, exports, and error messages can each key or token reach?
5. **Every runtime:** does it behave the same on Workers (bundled, KV limits), Node/Docker, Vercel, and Deno?
6. **Words:** which doc, UI text, or error message does this make false?
7. **Proof:** which test fails without this? For each fix and each guard (a lock, a version check, an ownership check, a limit), remove it, see a test fail, and put it back. If nothing fails, add the test or drop the guard.

Extend the shared failure tests when a change touches their area: [connector-contract.test.js](../../test/connector-contract.test.js) breaks each reply of a mailbox sync in turn, [delivery-contract.test.js](../../test/delivery-contract.test.js) covers chat buffers and outage alerts, [ai-key-host.test.js](../../test/ai-key-host.test.js) tracks where a saved key is sent, and [settings-late-replies.test.js](../../test/settings-late-replies.test.js) runs the real settings page and holds a reply back while the user does something else. A settings request whose reply changes the page needs a case there. A new email connector, buffer adapter, or keyed AI provider joins the matching table.

## Three-layer verification

1. **Layer 1 — Deterministic gates:** `npm run check` locally and [.github/workflows/ci.yml](../../.github/workflows/ci.yml) in CI (consolidated Ubuntu job running clean-checkout Deno check, Node 24 `--omit=dev` tests, Node 22 lint/page-script check/typecheck/tests/Wrangler dry-runs, and Docker build/smoke test; plus Windows Node 22 `node-compat`). [docs.yml](../../.github/workflows/docs.yml) also runs on docs-only PRs, which `ci.yml` skips.
2. **Layer 2 — Clean-context review:** Independent read-only pass against [REVIEW.md](../../REVIEW.md) (creator ≠ reviewer), confirming the **risk tier**, invariants, and doc accuracy.
3. **Layer 3 — Human review:** Maintainer reviews the **evidence packet** ([CONTRIBUTING.md](../../CONTRIBUTING.md)), **risk tier**, and design trade-offs (Tier 2 requires `@HaHaBlah` approval and an explicit rollback plan).

## Incident-to-rule loop

When a bug reaches production or fails a **live** **canary** probe:

1. Mitigate via [Rollback and Recovery](../operations/00_development.md#rollback-and-recovery) (`npx wrangler rollback` or `git revert`).
2. Add an **offline** regression test in `test/` that fails before the fix and passes after.
3. For any recurring failure class, append a 1-line check to [REVIEW.md#learned-rules](../../REVIEW.md#learned-rules) (or add a deterministic lint/type check when automatable).

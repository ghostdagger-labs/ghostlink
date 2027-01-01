---
description: "Review the trust boundaries, request limits, dependency findings and incident response steps for hosted desktop sign-in and checkout."
updated: '2027-01-01'
---
# Desktop security review and incident response

**Source preview.** This implementation review covers the [desktop integration](../integration/desktop.md) and its merchant-controlled HTTPS service. The [recorded CI results](../testing/desktop-acceptance.md#recorded-ci-results) cover three hosted platforms. Independent review, acceptance of signed installations and production distribution remain open. The examples have no release keys, update channel or production guest credential delivery.

## Trust boundaries and regression coverage

| Boundary | Protection and evidence | Residual risk |
| --- | --- | --- |
| External browser → native app | The [authorization protocol](../protocol/desktop-authorization-v1.md) follows the external-browser and loopback patterns in [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252). The [listener](../../crates/ghostlink-desktop/src/callback.rs) checks the literal loopback host, port, path, state and response shape. The server binds a single-use code to the client, redirect and S256 challenge. Test denial, expiry, replay, interrupted exchange and a dropped caller. | A client ID is public. Neither PKCE nor a wallet signature attests to the installed binary. A copied link can disclose the request to another person. Only approve locally initiated requests. |
| Trusted origin → wallet | Isolate the proof cookie from the website session. Require a fresh signature and explicit consent. Recheck wallet, operation and network before claim. The [hosted tests](../../tests/desktop/hosted.test.ts) exercise lost reports, denial, changed capabilities, keyboard navigation and accessibility. Login HTTP requests have individual 15-second deadlines. | All code on the HTTPS origin and the extension itself are trusted. A timeout cannot dismiss a wallet or prove a send failed. Keep the hosted origin free of analytics and third-party scripts. |
| Local renderer → privileged process | Tauri tests the compiled permissions for every allowed command, including remote and other-window denial. Electron pins the sender, top frame, URL, IPC methods, local asset map and helper digest. [Bridge tests](../../examples/electron/test/bridge.test.cjs) cover malformed calls, missing or modified helpers and secret projection. | Renderer compromise can still invoke permitted actions. Keep browser review, payment details and final wallet approval separate. Protect native code and resources with OS signing and installation privileges. |
| Native process → credential store | The [Rust tests](../../crates/ghostlink-desktop/src/tests.rs) cover scope isolation, failed writes, cancellation, invalid session metadata, cleanup and revocation. Test trust roots have distinct storage scopes. Clipboard handles stop yielding a sign-in link after callback, cancellation, expiry or drop. Payment copy checks current receipt ownership and status. | A same-user process may read clipboard contents or local credentials. Clipboard history exclusions are best effort. Revoking a link cannot recall earlier clipboard entries. [Windows enterprise credentials](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw) may roam with the user's profile. |
| Merchant → chain and fulfillment | [Verification](../protocol/desktop-verification-v1.md) uses dedicated recipient history, exact value, timing, depth, uniqueness and fresh evidence. Recheck access on every protected request. Database tests cover duplicate workers, conflicting evidence, outage and reorg. | Indexer trust, worker availability and application-level idempotency remain operator responsibilities. A historical grant cannot undo external delivery. |

## Source hardening review

This internal review covers newer source checkouts with the Tauri plugin and staged verification. The earlier [platform evidence](../testing/desktop-acceptance.md#recorded-ci-results) applies to its recorded revision. Independent assessment of the release candidate remains open.

| Finding | Change and regression check | Operating requirement |
| --- | --- | --- |
| A dropped sign-in result or locked credential store could interrupt cleanup. | The Rust client serializes handles for the same storage scope, completes outstanding revocation after a caller drops and revalidates the session after keyring delays. Fixtures cover unreadable stores, failed deletes and interrupted exchanges. | Keep the runtime alive for cleanup. Run one process per credential. Retry pending logout before restoring access. A lost token response or process termination can leave a grant until revocation or expiry. |
| An Electron reload can replace a trusted document at the same URL. Helper work may finish after window close. | The main process retires calls on navigation and checks the sender again before returning results. Helper tests cover closure during payment work. The Tauri example compares the protected account response with the current native identity. | Limit renderer privileges, protect installed resources, verify the helper digest after signing and require explicit browser consent. Cancellation cannot recall a submitted transaction. |
| A merchant can rotate access during a slow order lookup, source check or browser claim. | The server rechecks guest authority at handoff boundaries, checks credentials again during entitlement lookup and denies access if verification changed during that check. Fixtures cover overlapping logout, rotation and a concurrent suspension. | Validate recovery outside the SDK, suspend a lost credential promptly, and only issue a [read-only replacement](../protocol/desktop-guest-v1.md#recover-a-guest-purchase-in-the-source-preview) after verifying ownership. |
| A backlog of historical purchases can starve new confirmations. | [Staged verification](../protocol/desktop-verification-v1.md#staged-verification-in-newer-source-checkouts) caps the lifetime of each observation. SQLite and Postgres tests cover competing claims, abandoned leases and stale writes. Installed-package tests exercise 1,000 synthetic grants. | Approve the maximum reversal detection delay, monitor the oldest overdue checks and reconcile affected purchases on rollback. A settled purchase can still lose access. |
| A worker can lose the acknowledgment after the database commits a grant. | Recovery tests read the original grant and preserve the transaction and idempotency key. | Enforce uniqueness in the merchant delivery ledger. Coordinate irreversible delivery with a durable outbox. Never use a cached receipt as approval. |

For an independent review, supply the exact commit, host manifests, permission files, lockfiles, migration and rollback plan, chosen confirmation policy and sanitized test evidence. Include the loopback callback, public client impersonation, browser consent, guest reissuance, order ownership and provider failure cases. Record reviewer, scope, findings, owners and retest evidence. Repeat on the signed application with its actual update mechanism. No client ID or login signature authenticates the installed binary or authorizes a payment.

## Abuse controls

The [server](../../packages/ghostlink-server/src/server.ts) uses atomic storage counters in 60-second windows. Pass the trusted peer address from the server adapter. Applications behind a proxy must validate the proxy chain and normalize the client address. Omission puts all callers into a shared peer budget.

| Scope | Requests per minute |
| --- | ---: |
| General authentication routes per peer | 180 |
| CSRF-protected requests per browser | 30 |
| Account and guest payment starts combined per peer | 30 |
| Guest payment status per peer | 60 |
| New orders per origin, client and verified account or authorized guest owner | 12 |

The two payment peer limits run before the general budget. Failed order preparation consumes creation quota, including failed indexer checks. Signing in again with the same account does not reset that quota. Existing receipts bypass it, including repeated starts for an existing order. A repeated start still counts against the payment start limit. An invalid guest credential never spends a valid owner's creation quota.

[HTTP 429](https://www.rfc-editor.org/rfc/rfc6585#section-4) includes `Retry-After: 60` and disables caching. Wait and check the original order before another action. Never retry consent or broadcast automatically.

Set ingress limits for connections, body size and duration. Bound resolver and indexer concurrency, monitor verification lag and alert on stale observations. Apply application-level limits to custom APIs including guest entitlement lookups. Rate limits cannot prevent distributed abuse or guarantee availability behind a shared NAT.

## Dependency review

Run `pnpm audit` and `pnpm audit:desktop` with cargo-audit 0.23.0. The latter checks the standalone Electron lockfile and the Cargo lockfiles for the native client and both hosts, including the separate Tauri plugin lockfile in checkouts that provide it. The workspace uses patched cross-spawn, node-forge, tar, ws, minimatch and glob dependencies. The website's NFT tracer and Electron ASAR builder require narrow glob 15 overrides while they request glob 14. Recheck these overrides when upgrading. The [tar compatibility tests](../../tests/release/build-dependencies.test.mjs) still apply.

At the [reviewed revision](../testing/desktop-acceptance.md#recorded-ci-results), RustSec reported [0724](https://rustsec.org/advisories/RUSTSEC-2026-0724.html), [0740](https://rustsec.org/advisories/RUSTSEC-2026-0740.html) and [0741](https://rustsec.org/advisories/RUSTSEC-2026-0741.html) plus maintenance warnings in keyring 3's optional asynchronous Secret Service dependencies. Linux uses the synchronous `dbus-secret-service` implementation. The [audit check](../../tools/audit-desktop.mjs) prints the findings and verifies absence of the exact affected versions from each locked, all-target, all-feature Cargo tree. Activating any affected dependency, a new vulnerability or an active warning fails the check. Remove the exceptions once upstream drops the affected entries. Repeat the review for the final product dependency graph.

The subsequent Tauri plugin review also checked [RUSTSEC-2026-0752](https://rustsec.org/advisories/RUSTSEC-2026-0752.html) for `zbus` 4.4.0. All four lockfiles contain this version. The all-target, all-feature trees for the client, plugin and both hosts select `dbus-secret-service` 4.2.0 and omit `zbus`. The audit reports this finding and fails if the affected version becomes active. Recheck after changes to credential storage or host features.

## Incident response

1. **Contain.** Assign an incident lead. Pause affected downloads, updates, new authorizations, new orders and fulfillment at the service boundary as appropriate. Keep revocation, receipt lookup, late reports and independent reconciliation available where safe. Treat interrupted sends as possibly broadcast.
2. **Preserve evidence.** Record UTC window, affected build hashes, wallet and network versions, aggregate errors, order references and verification transitions under access control. Preserve the ledger, receipt history and duplicate guards. Redact URLs, callback queries, authentication headers, cookies, signatures, credential identifiers, browser profiles, clipboard, IPC and request bodies. Never ask for a recovery phrase.
3. **Invalidate.** Revoke affected desktop sessions in the authoritative store, invalidate pending requests and withdraw guest credentials in the merchant resolver. Website sign-out alone cannot revoke desktop access. If a signer or hosted origin is affected, isolate it and rotate compromised keys through the publisher's incident process.
4. **Reconcile.** Suspend delivery on stale or conflicting evidence. Review original orders against independent history and external delivery records. Do not reset a claim or issue replacement payments based on a timeout. Restore only from a verified ledger with deduplication intact.
5. **Recover.** Rebuild from a reviewed revision, repeat acceptance, verify signer and update provenance, and restore traffic gradually. Notify affected operators and users through a trusted channel. Document impact, remediation, regression coverage and the decision to resume.

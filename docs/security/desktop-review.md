# Desktop security review and incident response

**Source preview.** This is an implementation review. Independent review, signed distribution and [platform acceptance](../testing/desktop-acceptance.md) are open. The SDK requires a merchant-controlled HTTPS service. The examples have no release keys, update channel or production guest credential delivery.

## Trust boundaries and regression coverage

| Boundary | Protection and evidence | Residual risk |
| --- | --- | --- |
| External browser → native app | The [authorization protocol](../protocol/desktop-authorization-v1.md) follows the external-browser and loopback patterns in [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252). The [listener](../../crates/ghostlink-desktop/src/callback.rs) checks the literal loopback host, port, path, state and response shape. The server binds a single-use code to the client, redirect and S256 challenge. Test denial, expiry, replay, interrupted exchange and a dropped caller. | A client ID is public. Neither PKCE nor a wallet signature attests to the installed binary. A copied link can disclose the request to another person. Only approve locally initiated requests. |
| Trusted origin → wallet | Isolate the proof cookie from the website session. Require a fresh signature and explicit consent. Recheck wallet, operation and network before claim. The [hosted tests](../../tests/desktop/hosted.test.ts) exercise lost reports, denial, changed capabilities, keyboard navigation and accessibility. Login HTTP requests have individual 15-second deadlines. | All code on the HTTPS origin and the extension itself are trusted. A timeout cannot dismiss a wallet or prove a send failed. Keep the hosted origin free of analytics and third-party scripts. |
| Local renderer → privileged process | Tauri tests the compiled permissions for all 13 methods, including remote and other-window denial. Electron pins the sender, top frame, URL, IPC methods, local asset map and helper digest. [Bridge tests](../../examples/electron/test/bridge.test.cjs) cover malformed calls, missing or modified helpers and secret projection. | Renderer compromise can still invoke permitted actions. Keep browser review, payment details and final wallet approval separate. Protect native code and resources with OS signing and installation privileges. |
| Native process → credential store | The [Rust tests](../../crates/ghostlink-desktop/src/tests.rs) cover scope isolation, failed writes, cancellation, invalid session metadata, cleanup and revocation. Test trust roots have distinct storage scopes. Clipboard handles stop yielding a sign-in link after callback, cancellation, expiry or drop. Payment copy checks current receipt ownership and status. | A same-user process may read clipboard contents or local credentials. OS clipboard exclusions are best effort. Copying a link cannot recall earlier clipboard entries. Storage policy and unlock prompts vary by OS. |
| Merchant → chain and fulfillment | [Verification](../protocol/desktop-verification-v1.md) uses dedicated recipient history, exact value, timing, depth, uniqueness and fresh evidence. Recheck access on every protected request. Database tests cover duplicate workers, conflicting evidence, outage and reorg. | Indexer trust, worker availability and application-level idempotency remain operator responsibilities. A historical grant cannot undo external delivery. |

## Abuse controls

The [server](../../packages/ghostlink-server/src/server.ts) uses atomic storage counters in 60-second windows. Pass the trusted peer address from the server adapter. Applications behind a proxy must validate the proxy chain and normalize the client address. Omission puts all callers into a shared peer budget.

| Scope | Requests per minute |
| --- | ---: |
| General authentication routes per peer | 180 |
| CSRF-protected requests per browser | 30 |
| Account and guest payment starts combined per peer | 30 |
| Guest payment status per peer | 60 |
| New orders per origin, client and verified account or authorized guest owner | 12 |

The two payment peer limits run before the general budget. Failed order preparation consumes creation quota. Existing receipts bypass that quota. An invalid guest credential never spends a valid owner's quota. Each applicable limit still applies independently. [HTTP 429](https://www.rfc-editor.org/rfc/rfc6585#section-4) includes `Retry-After: 60` and disables caching. Wait and check the original order before another action. Never retry consent or broadcast automatically.

Set ingress limits for connections, body size and duration. Bound resolver and indexer concurrency, monitor verification lag and alert on stale observations. Apply application-level limits to custom APIs including guest entitlement lookups. Rate limits cannot prevent distributed abuse or guarantee availability behind a shared NAT.

## Dependency review

Run `pnpm audit` and `pnpm audit:desktop` with cargo-audit 0.23.0. The latter checks the standalone Electron lockfile and all three Cargo lockfiles. The workspace uses patched cross-spawn, node-forge, tar, ws, minimatch and glob dependencies. The website's NFT tracer and Electron ASAR builder require narrow glob 15 overrides while they request glob 14. Recheck these overrides when upgrading. The [tar compatibility tests](../../tests/release) still apply.

RustSec reports [0724](https://rustsec.org/advisories/RUSTSEC-2026-0724.html), [0740](https://rustsec.org/advisories/RUSTSEC-2026-0740.html) and [0741](https://rustsec.org/advisories/RUSTSEC-2026-0741.html) plus maintenance warnings in keyring 3's optional asynchronous Secret Service dependencies. Linux uses the synchronous `dbus-secret-service` implementation. The [audit check](../../tools/audit-desktop.mjs) prints the findings and verifies absence of the exact affected versions from each locked, all-target, all-feature Cargo tree. Activating any affected dependency, a new vulnerability or an active warning fails the check. Remove the exceptions once upstream drops the affected entries. Repeat the review for the final product dependency graph.

## Incident response

1. **Contain.** Assign an incident lead. Pause affected downloads, updates, new authorizations, new orders and fulfillment at the service boundary as appropriate. Keep revocation, receipt lookup, late reports and independent reconciliation available where safe. Treat interrupted sends as possibly broadcast.
2. **Preserve evidence.** Record UTC window, affected build hashes, wallet and network versions, aggregate errors, order references and verification transitions under access control. Preserve the ledger, receipt history and duplicate guards. Redact URLs, callback queries, authentication headers, cookies, signatures, credential identifiers, browser profiles, clipboard, IPC and request bodies. Never ask for a recovery phrase.
3. **Invalidate.** Revoke affected desktop sessions in the authoritative store, invalidate pending requests and withdraw guest credentials in the merchant resolver. Website sign-out alone cannot revoke desktop access. If a signer or hosted origin is affected, isolate it and rotate compromised keys through the publisher's incident process.
4. **Reconcile.** Suspend delivery on stale or conflicting evidence. Review original orders against independent history and external delivery records. Do not reset a claim or issue replacement payments based on a timeout. Restore only from a verified ledger with deduplication intact.
5. **Recover.** Rebuild from a reviewed revision, repeat acceptance, verify signer and update provenance, and restore traffic gradually. Notify affected operators and users through a trusted channel. Document impact, remediation, regression coverage and the decision to resume.

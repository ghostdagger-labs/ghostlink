# Desktop SDK roadmap

Ghostlink's desktop SDK targets applications that control an HTTPS origin and a backend. The system browser hosts the wallet interaction. Native code manages the return to the app and its credentials. **Standalone apps without a hosted service are deferred** and would need a separate security design.

## Unified SDK follow-up

The follow-up work unified the desktop client, added Vue and React bindings across Tauri and Electron, hardened credential and payment recovery, and introduced application and platform acceptance checks. The fifth pass adds guided setup and a [distribution rehearsal](../releases/desktop-preview.md) for five npm packages and two Rust crates. Interactive acceptance and independent review remain open. The desktop components are still a source preview.

## Original protocol roadmap

| Pass | Scope | Completion check |
| --- | --- | --- |
| 1 · Authentication | Implemented as a source preview. Hosted approval, PKCE, one-time loopback callback, desktop sessions, SQLite and Postgres storage, Rust client and Tauri example. | A verified account can restore access, call a protected endpoint and sign out. Denied, expired, replayed and mismatched requests fail. Website sessions stay separate. |
| 2 · Desktop payments | Implemented as a source preview. The server fixes the order, account, network, recipient and amount. The hosted page shows KAS and exact sompi. The wallet presents the final fee and asks for approval on every send. | Each order allows one wallet handoff. Durable receipts preserve all reported IDs. Interrupted requests stay unknown and cannot trigger another send. No fulfillment is enabled. |
| 3 · Payment verification | Implemented as a source preview. A server worker reconciles claimed orders against independent Kaspa history, including lost wallet responses. | Record one entitlement per order and network transaction under the [confirmation policy](../protocol/desktop-verification-v1.md). Test duplicate claims, ambiguous broadcasts, reorgs, outages and recovery after restart. |
| 4 · Compatibility | Implemented as a source preview. Hosted guest checkout, a sandboxed Electron host, wallet eligibility checks and opt-in KCC-12 discovery diagnostics. | Test each supported wallet, network and host combination. Reject unsupported operations explicitly. Keep guest checkout separate from account login. |
| 5 · Production hardening | Source hardening implemented. [Security review and response](../security/desktop-review.md), [platform acceptance and packaging](../testing/desktop-acceptance.md) and CI checks are available. Production approval remains open. | Record real-platform acceptance, adversarial tests and independent security review before publishing a support matrix or recommending production use. |

## Phase 1 evidence

The [protocol](../protocol/desktop-authorization-v1.md) documents the trust boundaries. The [Tauri walkthrough](../../examples/desktop/README.md) includes test commands and manual acceptance steps.

- The browser and server suites cover request binding, CSRF, account changes, stale proof, denial, expiry, session isolation and replay. Storage tests include concurrent access through independent SQLite and Postgres clients and the Neon driver against a local Postgres instance.
- The Rust client and Chromium exercised the HTTPS service, a real loopback socket, restoration, a protected API and logout with simulated Kasten, KasWare and Kastle providers. Denial passed both before and after signing.
- A separate Chromium run used the checksum-verified [Kasten 0.3.0 release ZIP](../releases/0.1.0-beta.4-publication.md) and a disposable Testnet 10 account. The test used in-memory credentials. It performed no transaction.
- The Tauri example built on macOS. Interactive OS credential storage, packaged builds, real KasWare and Kastle handoffs, store-delivered extensions and Windows and Linux acceptance remain open. No desktop package has been published or independently audited.

## Phase 2 evidence

See the [payment protocol and migration](../protocol/desktop-payments-v1.md) and [Testnet 10 walkthrough](../../examples/desktop/README.md#review-an-order-on-testnet-10).

- Automated tests cover concurrent starts and claims, denial, stale sessions, logout, expiry, late reports, lost acknowledgments, persistence after restart, receipt isolation and the 10,000-ID limit. The storage contract runs against SQLite, PostgreSQL and the Neon driver.
- Rust and Chromium exercised simulated submissions through all three wallet adapters, including multiple IDs from Kasten, wallet rejection, an interrupted send, a lost receipt report and reuse of a spent link. The bundled desktop UI ran with simulated native commands.
- A disposable, unfunded wallet in the checksum-pinned Kasten 0.3.0 ZIP displayed the Testnet 10 transaction request. The test checked the recipient and network, rejected in the extension and retrieved the rejection through the native client. No funds moved.

## Phase 3 evidence

- The [verifier](../protocol/desktop-verification-v1.md) checks network, accepting block, exact sompi, dedicated recipient, timing, depth and transaction reuse. Tests cover conflicting payments, stale data, outages, reorganization, suspended and restored access, restart and concurrent workers. The storage contract runs on SQLite, Postgres and the Neon driver.
- Rust and Chromium exercised a submitted wallet receipt and a lost report with simulated chain evidence. The protected endpoint denied access before confirmation and returned the matching account and transaction after the worker recorded the entitlement. The UI displays wallet reports and network observations separately.
- The [Kaspa REST adapter](../protocol/kaspa-rest-source.md#testnet-10-evidence) was tested with a saved funded receipt and read-only Testnet 10 queries. A new funded desktop approval through live settlement remains untested. External delivery requires application-level deduplication.

## Phase 4 evidence

- [Guest checkout](../protocol/desktop-guest-v1.md) uses an expiring merchant credential and separate browser and native routes. SQLite, Postgres and the Neon driver enforce isolation, one-time claims and shared verification constraints. A guest grant cannot authorize an account request.
- The [wallet eligibility matrix](../protocol/desktop-wallets.md) covers KasWare on Mainnet, Testnet 10 and Testnet 11, plus Kastle and Kasten on Mainnet and Testnet 10. The shared Rust client and hosted Chromium page exercised simulated account and guest submissions on all seven pairs. Both host bridges have receipt tests for all nine combinations, including explicit rejection of the two unsupported pairs. The pinned Kasten 0.3.0 extension exercised Testnet 10 login and **rejection** with an unfunded wallet.
- The [Tauri example](../../examples/desktop/README.md) built on macOS. Chromium exercised the bundled UI with simulated Tauri commands. The [Electron example](../../examples/electron/README.md) ran in a real hidden Electron 45.8.3 window on macOS ARM with an isolated fixture for the wallet, OS credentials and clipboard. Tests covered IPC isolation, guest checkout, PKCE login, cancellation, protected access and logout.
- KCC-12 discovery is opt-in and diagnostic only. No announced provider is trusted to sign or send. Real-provider conformance, funded desktop settlement, packaged app acceptance, production keyring and clipboard integration, and full Windows and Linux testing remain open for Phase 5.

## Phase 5 evidence

- The [security review](../security/desktop-review.md) covers cancellation during exchange, malformed responses, keyring failures, rate limits, clipboard expiry, Tauri permissions, Electron helper integrity and incident response. Server tests exercised SQLite and the PostgreSQL and Neon drivers on PostgreSQL 16 and 18.
- The macOS ARM64 run built both release-mode previews and started packaged Electron with configuration-only IPC. Chromium exercised simulated account and guest handoffs and 11 automated accessibility scans. The pinned Kasten 0.3.0 ZIP completed a disposable Testnet 10 login and payment rejection. No funds moved.
- The [desktop workflow](../../.github/workflows/desktop.yml) covers macOS, Windows and Ubuntu. The [acceptance guide](../testing/desktop-acceptance.md) separates these automated checks from signed installation, interactive credential and clipboard behavior, assistive technology, real wallet coverage, funded Testnet settlement, updates and independent security review. These remain release gates. No production support matrix is published.

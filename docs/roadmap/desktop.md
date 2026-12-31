# Desktop SDK roadmap

Ghostlink's desktop SDK targets applications that control an HTTPS origin and a backend. The system browser hosts the wallet interaction. Native code manages the return to the app and its credentials. **Standalone apps without a hosted service are deferred** and would need a separate security design.

| Pass | Scope | Completion check |
| --- | --- | --- |
| 1 · Authentication | Implemented as a source preview. Hosted approval, PKCE, one-time loopback callback, desktop sessions, SQLite and Postgres storage, Rust client and Tauri example. | A verified account can restore access, call a protected endpoint and sign out. Denied, expired, replayed and mismatched requests fail. Website sessions stay separate. |
| 2 · Desktop payments | Implemented as a source preview. The server fixes the order, account, network, recipient and amount. The hosted page shows KAS and exact sompi. The wallet presents the final fee and asks for approval on every send. | Each order allows one wallet handoff. Durable receipts preserve all reported IDs. Interrupted requests stay unknown and cannot trigger another send. No fulfillment is enabled. |
| 3 · Payment verification | Implemented as a source preview. A server worker reconciles claimed orders against independent Kaspa history, including lost wallet responses. | Record one entitlement per order and network transaction under the [confirmation policy](../protocol/desktop-verification-v1.md). Test duplicate claims, ambiguous broadcasts, reorgs, outages and recovery after restart. |
| 4 · Compatibility | Planned. Evaluate guest checkout, Electron and additional wallet capabilities, including KCC-12 as support permits. | Test each supported wallet, network and host combination. Reject unsupported operations explicitly. Keep guest checkout separate from account login. |
| 5 · Production hardening | Planned. Review native distribution, OS credential storage, browser and wallet compatibility, abuse controls, accessibility, failure recovery and incident response. | Record real-platform acceptance, adversarial tests and independent security review before publishing a support matrix or recommending production use. |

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

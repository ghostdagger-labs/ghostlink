# Desktop SDK roadmap

Ghostlink's desktop SDK targets applications that control an HTTPS origin and a backend. The system browser hosts the wallet interaction. Native code manages the return to the app and its credentials. **Standalone apps without a hosted service are deferred** and would need a separate security design.

| Pass | Scope | Completion check |
| --- | --- | --- |
| 1 · Authentication | Implemented as a source preview. Hosted approval, PKCE, one-time loopback callback, desktop sessions, SQLite and Postgres storage, Rust client and Tauri example. | A verified account can restore access, call a protected endpoint and sign out. Denied, expired, replayed and mismatched requests fail. Website sessions stay separate. |
| 2 · Desktop payments | Planned. Create an immutable, expiring payment intent for a signed-in account. Show the recipient, exact amount in sompi, network and fees for review. Require a fresh wallet approval for every send. | Record a durable receipt or an explicit unknown outcome. Retrying after interruption must never silently resubmit a transaction. Keep fulfillment disabled pending verification. |
| 3 · Payment verification | Planned. Reconcile submitted transactions against an independent Kaspa network source. Check acceptance, network, recipient, exact amount and attribution to the intended order. | Deliver once under a documented confirmation policy. Test duplicate claims, ambiguous broadcasts, reorgs, outages and recovery after restart. |
| 4 · Compatibility | Planned. Evaluate guest checkout, Electron and additional wallet capabilities, including KCC-12 as support permits. | Test each supported wallet, network and host combination. Reject unsupported operations explicitly. Keep guest checkout separate from account login. |
| 5 · Production hardening | Planned. Review native distribution, OS credential storage, browser and wallet compatibility, abuse controls, accessibility, failure recovery and incident response. | Record real-platform acceptance, adversarial tests and independent security review before publishing a support matrix or recommending production use. |

## Phase 1 evidence

The [protocol](../protocol/desktop-authorization-v1.md) documents the trust boundaries. The [Tauri walkthrough](../../examples/desktop/README.md) includes test commands and manual acceptance steps.

- The browser and server suites cover request binding, CSRF, account changes, stale proof, denial, expiry, session isolation and replay. Storage tests include concurrent access through independent SQLite and Postgres clients and the Neon driver against a local Postgres instance.
- The Rust client and Chromium exercised the HTTPS service, a real loopback socket, restoration, a protected API and logout with simulated Kasten, KasWare and Kastle providers. Denial passed both before and after signing.
- A separate Chromium run used the checksum-verified [Kasten 0.3.0 release ZIP](../releases/0.1.0-beta.4-publication.md) and a disposable Testnet 10 account. The test used in-memory credentials. It performed no transaction.
- The Tauri example built on macOS. Interactive OS credential storage, packaged builds, real KasWare and Kastle handoffs, store-delivered extensions and Windows and Linux acceptance remain open. No desktop package has been published or independently audited.

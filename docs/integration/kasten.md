---
description: "Native Kasten website login and balances on Mainnet and Testnet 10."
updated: '2026-12-02'
---
# Kasten

Kasten is the third default wallet after KasWare and Kastle. To restrict an application to Kasten, pass `adapters: [kastenAdapter()]` to `createGhostlink`. Import both functions from `@ghostdagger/ghostlink-core`.

Use [Kasten 0.2.0 or later from the Chrome Web Store](https://chromewebstore.google.com/detail/kasten-%E2%80%94-kaspa-wallet/lahpnjkpkmpnoiamcciajffkgpjgjfoi) on a **top-level HTTPS page**, with Mainnet or Testnet 10 selected in both the wallet and application. The public Chrome update service delivered 0.2.0 on December 2, 2026; its runtime files match the approved release. An older Store build cannot sign in. The integration checks for native `signIn`, rather than confusing provider API version `1.1.0` with extension version `0.2.0`.

Connection grants and login approval are separate. Selecting Kasten requests account permission; each login then opens an extension-owned approval showing the website, account, network, expiry, and exact message. The user approves with their wallet password. Ghostlink never receives the password or private keys, and login requires no funds or broadcasting.

The adapter exclusively calls `signIn({ message })` and requires the exact challenge message and 64-byte Schnorr hex signature in the response. The existing Ghostlink backend verifies that proof and establishes the usual HttpOnly session. There is no fallback to generic message signing. The adapter advertises native authentication only when available; arbitrary message and transaction signing remain unsupported. Wallet payments are enabled only with the new payment-outcome contract described below.

`getBalance()` returns **mature** balance as bigint sompi, preserving precision beyond JavaScript's safe integer range. Pending and outgoing values are validated but not added. A restored connected session refreshes the balance. Wallet connectivity and the backend session remain separate; a locked or temporarily unavailable provider does not prove that an existing server session is invalid.

Kasten has no programmatic network switch. The modal explains how to select Mainnet or Testnet 10 in Kasten, then offers **Reconnect wallet**. Testnet 11 is rejected before prompting. Missing extensions show installation guidance; installed extensions without native login show update guidance.

Account reads never request permission. Delayed `kasten#initialized` discovery refreshes the chooser and retries connection restoration. Repeated unchanged lifecycle events are ignored; account/network changes or revoked grants cancel active work and invalidate the local session. Listener cleanup and the controller's stale-operation checks prevent late approvals from creating a session after cancellation.

## Native KAS payments

Extension **0.3.0 / provider API 1.2.0** adds `capabilities.paymentOutcomes: true`. Ghostlink feature-detects this contract and `sendKaspa`; provider 1.1.0's older transfer method alone is not enough. Kasten 0.3.0 is approved and submitted for Google review with automatic publication enabled. Until Google distributes it, the public 0.2.0 build supports login and balances; payments show update guidance.

After login, call `client.sendPayment({ toAddress, amountSompi })`. The adapter sends `{ address: toAddress, amountSompi: amountSompi.toString(), network }` to Kasten. Kasten selects fees, validates the recipient, shows the website/account/network/amount/fee/total, requests the wallet password, and signs/broadcasts inside its privileged runtime. No password or key enters Ghostlink. All returned IDs are preserved. See [payments](../concepts/transactions.md).

For payments, `4001` means rejection/cancellation before submission. `-32010`, runtime/transport loss, unexpected provider errors, and invalid responses become `PAYMENT_OUTCOME_UNKNOWN`. A wrong password or SDK error after handoff is conservatively unknown; do not parse an error message to decide it is safe to resend. Inspect Activity first. Account/network changes before handoff prevent sending; a known receipt after handoff still resolves the original promise with its original identity. No automatic retry is performed.

Three human-approved Testnet 10 payments passed, including an additional account and a return after address rotation/reopening. Six final production-ZIP framework cases and the cancellation/session checks also passed. See the [acceptance evidence](../testing/kasten-payments.md). Mainnet payments have not been tested and remain gated on separate approval; Store-delivered 0.3.0 verification is outstanding.

## Login and provider error behavior

| Provider error | Ghostlink result |
| --- | --- |
| `4001` | `USER_REJECTED` (declined, cancelled, wrong password, or expired approval) |
| `4100` | `UNAUTHENTICATED`; passive reads return no account |
| `4200` | `UNSUPPORTED` with update guidance |
| `4900` | `UNAVAILABLE` for login/reads; `PAYMENT_OUTCOME_UNKNOWN` after payment handoff |
| `-32010` | `PAYMENT_OUTCOME_UNKNOWN`; check Activity before deliberately sending again |
| `4901` | `NETWORK_MISMATCH` with manual selection guidance |
| `-32600`, `-32602` | `INVALID_REQUEST` |
| `-32002`, `-32005` | `BUSY` |

## Local acceptance

Run against the exact reviewed production ZIP, loaded unpacked in a disposable Chromium profile. The harness checks its SHA-256 before launch, serves HTTPS with a temporary certificate trusted only by the test browser, creates disposable wallets, and uses the unchanged backend verifier. Vue and React use SQLite; Nuxt uses its production server; Next.js uses its production build with isolated local Postgres schemas and the existing Neon test transport.

```sh
pnpm build
pnpm build:vercel
KASTEN_RELEASE_ZIP=/absolute/path/kasten-chrome-0.2.0.zip \
GHOSTLINK_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:5432/isolated_test_db \
pnpm test:kasten
```

Use an isolated test database. Tests never save wallet secrets, profiles, cookies, traces, or videos. Public interoperability records are written under `artifacts/kasten/`. This verifies runtime interoperability before Store approval; Store installation, update delivery, and the public distributed build must still be checked after Google review. See the [compatibility record](../testing/compatibility-v1.json).

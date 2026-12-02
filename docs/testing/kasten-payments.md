# Kasten payments — acceptance and release gates

Scope: native KAS payments on Mainnet and Testnet 10, wallet-managed fees, one explicit approval per payment. No merchant settlement, automatic retry, general signing, tokens or mobile support.

## Prepared versions

- Kasten extension 0.3.0 / provider API 1.2.0. Private SDK remains `rusty-kaspa-2.0.1-kasten.1`; key access and signing stay inside the existing Rust/WASM SDK.
- Ghostlink 0.1.0-beta.4 across core, server, Vue and React. Authentication protocol and backend session behavior are unchanged.
- Nothing is approved for publication. Mainnet test payments require separate explicit human approval. Current Mainnet acceptance is login only.

## Automated checks

Core/adapter tests cover exact bigint amounts, input/fee/network validation, old-provider capability gating, current-session/account checks, duplicate requests, pre-handoff cancellation, full receipts after closing/disconnecting/destroying, malformed receipts, typed rejection and unknown outcomes. Extension tests cover permission/quote/password boundaries, submission checkpoints/restart, account/network changes, cancellation during submission, metadata/refresh failure and no replay. SDK, storage/encryption and MV3 CSP regressions remain required.

`tests/browser/payments.spec.ts` verifies Vue and React review, wallet-managed fees, all IDs, unknown/rejected states, login retention and mobile-width receipt layout. `tests/kasten/payments.spec.ts` uses the exact checksum-pinned 0.3.0 ZIP with disposable empty wallets; it exercises real approval/rejection through Vue, React, Nuxt and Next.js. It never approves a payment or makes a Mainnet payment request.

## Funded Testnet 10 checklist — first payment passed; remaining cases pending

Use the separately prepared **Kasten Dev — Testnet Payments** unpacked build. It has the light icon and enforces `VITE_BROADCAST_NETWORK=testnet-10` inside the wallet runtime; the store candidate remains a separate artifact. Update the existing development code directory and reload the same extension ID, preserving browser wallet storage. Keep a backup of the previous extension code. For a new installation, load the unpacked build into a dedicated test profile. Never paste a wallet password or recovery phrase into chat or the harness.

1. Start `pnpm harness:payments`. Open the printed HTTPS URL in Brave. The temporary local certificate must be trusted by the browser before connecting. The harness uses the real unchanged authentication server and in-memory sessions; it does not send payments on load.
2. Select Testnet 10 in both app and Kasten Dev. Connect and log in. Agree the dedicated receiving address and small test amount before any payment. Fund the sender with enough Testnet 10 KAS for that amount plus the wallet's displayed fee.
3. Review the full recipient, selected account, Testnet 10, amount, fee and total in Kasten. First reject; confirm nothing is sent and login remains active.
4. Make one deliberately approved test payment. Record **all** returned IDs, recipient/amount, selected account, approved fee/total, resulting balances and independent Testnet 10 history/confirmation. `submitted` alone does not prove confirmation.
5. Repeat with an additional account and a rotated address after reopening. Exercise insufficient funds, wrong password, expired quote, changed network/account and a declined approval. Check Activity before starting any new attempt following an unknown result.
6. Exercise disconnect, navigation and worker restart around approval in a controlled test wallet. Confirm no automatic send/retry. Record known receipts and any partial/unknown outcome honestly; never infer failure from a missing page result.
7. Test app reload/restoration and logout/API 401. Save only public receipts and screenshots with secrets absent.

A human must provide the funded test wallet, approve the recipient/amount, and perform wallet password approval. The initial funded payment passed; the full funded checklist is not yet complete.

### Current manual run — December 2, 2026

The existing Brave Kasten Dev installation was updated to 0.3.0 with the same extension ID and stored wallet. The user unlocked it; the UI showed Test Wallet 2, account `main`, 5,000 KAS and a connected Testnet-10 wallet. The user authorized preparing exactly 1 KAS to another receiving address in that wallet. The user performed password/payment approval in Kasten. Transaction `74e7c2881c4f75559a531f349e6628f30e235d309b03bb12dd31b1b726bd80ca` paid exactly 1 KAS to the generated receiving address, with a quoted and independently calculated fee of 0.002036 KAS. Kasten Activity reported confirmed, and the independent Testnet API reported acceptance. After the received output matured, the final wallet balance was 4999.997964 KAS. Login and protected API access survived a page reload. [Public receipt and verification](evidence/kasten-0.3.0/funded-testnet-10.json).

The user approved before the planned funded rejection check, so that manual check was not performed and no second request was opened. Unfunded rejection checks passed separately. Additional-account, reopen, expiry and submission-interruption funded scenarios remain pending. A visually misleading disabled Sign in button was corrected after this run; the payment runtime and SDK were unchanged by that UI correction. Publication and Mainnet test payments remain unapproved.

## Publication gate

After funded acceptance and source review, present source revisions, exact ZIP/tarballs/checksums, provider contract, screenshots, SDK provenance, tests and known dependency findings. Request separate approval for Kasten Store submission and Ghostlink's coordinated npm/site release. Recheck versions/dist-tags and Store status immediately before publication. Build/pack/check commands do not publish. Do not push deployment-triggering branches, tags, npm packages or the website without approval.

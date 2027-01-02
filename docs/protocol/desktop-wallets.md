---
description: "Check which browser wallets, networks and amounts the desktop adapters accept for sign-in, account orders and guest checkout."
updated: '2027-01-02'
---
# Desktop wallet compatibility

**Source preview.** The [Tauri and Electron examples](../integration/desktop.md) use the same three adapters on the hosted browser page. This table describes **adapter eligibility**. An eligible combination can still fail because of the installed wallet version, account type, network configuration, missing funds or the wallet's transaction limits.

| Browser provider | Eligible networks | Login | Account or guest payment |
| --- | --- | --- | --- |
| [KasWare](https://github.com/kasware-wallet/extension/blob/main/src/content-script/pageProvider/index.ts) | Mainnet, Testnet 10, Testnet 11 | `signMessage` with Schnorr selection | `sendKaspa` with safe integer sompi, one transaction ID |
| [Kastle](https://docs.kastle.cc/readme/how-to-integrate/kastle-wallet-api) | Mainnet, Testnet 10 | `signMessage` | `sendKaspa` with safe integer sompi, one transaction ID |
| [Kasten](https://chromewebstore.google.com/detail/kasten-%E2%80%94-kaspa-wallet/lahpnjkpkmpnoiamcciajffkgpjgjfoi) | Mainnet, Testnet 10 | Native `signIn` | `sendKaspa` with decimal sompi and the `paymentOutcomes` capability, all transaction IDs |

KasWare's [network table](https://github.com/kasware-wallet/extension/blob/main/src/shared/constant/index.ts) contains additional networks outside Ghostlink's allowlist. Although the Kastle API lists Testnet 11, the [2.60.0 switch screen](https://github.com/forbole/kastle/blob/v2.60.0/components/screens/browser-api/kaspa/SwitchKaspaNetwork.tsx) lacks that selection and [live testing](../testing/live-wallets.md) recorded a crash. The browser blocks that combination before requesting access. A shared `kaspatest:` prefix cannot identify a specific testnet. The provider must return the expected network explicitly.

## What has been exercised

The [desktop CI runs](../testing/desktop-acceptance.md#recorded-ci-results) use simulated providers for account and guest submissions on all seven eligible wallet and network pairs. The [2027-01-02 macOS checks](../testing/desktop-acceptance.md#macos-acceptance-on-2027-01-02) exercised login and separate account and guest rejections with the Kasten 0.3.0 ZIP on Testnet 10. The KasWare sign-in in Brave encountered a certificate warning and the extension version was unverified. Kastle still needs a desktop run with a real extension. The [wallet evidence records](../testing/compatibility-v1.json) also cover browser-only use. A browser record alone cannot establish compatibility with an installed desktop app.

## Check before each prompt

<!-- docs-check: desktop-wallet-eligibility.ts -->
```ts
import { desktopWalletEligibility } from '@ghostdagger/ghostlink-core';
import type { DesktopWalletOperation, Network, WalletDescriptor } from '@ghostdagger/ghostlink-core';

export function canChoose(wallet: WalletDescriptor, network: Network, operation: DesktopWalletOperation,
  amountSompi?: bigint) {
  return desktopWalletEligibility(wallet, network, operation, amountSompi).eligible;
}
```

Use `login`, `payment` or `guest-payment`. Pass an exact positive bigint amount for a specific payment. Omitting the amount checks general eligibility only. Login takes no amount. Numeric provider APIs are capped at 9,007,199,254,740,991 sompi. Kasten uses a decimal string and the Ghostlink limit of 2,870,000,000,000,000,000 sompi.

The helper accepts three forms of input.

- A wallet ID checks static policy for the server. It cannot establish that anyone installed or used a wallet.
- A descriptor from `flow.wallets()` reflects discovery at that instant. Refresh when the page regains focus or a wallet initializes.
- A live built-in adapter checks its current methods and capabilities without requesting permission. The browser repeats the checks on handoff. The wallet can still change or reject a request, so enforce the expected account and network at use time.

When `eligible` is false, `reason` identifies `wallet`, `operation`, `network`, `amount`, `unavailable` (provider absent) or `capability` (provider present but missing a required method or contract). Detection alone grants no authority. The [login flow](desktop-authorization-v1.md) requires a fresh challenge, a verified signature and separate desktop consent. Kasten's native failure never falls back to generic signing. KasWare and Kastle use compatibility signing without a wallet-side domain binding guarantee.

The [payment flow](desktop-payments-v1.md) checks a live account even for guests. Guests grant wallet access for the order without creating an account session. Neither payment route asks for a login signature. Kasten requires the [native-capable provider build and payment outcome contract](../integration/kasten.md). KasWare and Kastle need their account and payment methods independently of message signing. The desktop bridge does not offer arbitrary messages, transaction construction, signing-only requests, tokens, manual Kaspium signing or fallback broadcasts. Handle uncertain submissions through [server reconciliation](desktop-verification-v1.md).

## Optional KCC-12 discovery

[KCC-12](https://github.com/kaspanet/kccs/blob/main/kcc-0012.md) is a draft as of 2026-12-31. Its [discovery protocol](https://github.com/kaspanet/kccs/blob/main/kcc-0012.md#3-provider-discovery) uses window events. The [RPC table](https://github.com/kaspanet/kccs/blob/main/kcc-0012.md#6-rpc-methods) makes `kaspa_signMessage` and `kaspa_sendTransaction` optional. The draft detects unsupported methods when invoked, with error code `4200`. Probing these optional calls could prompt the user.

<!-- docs-check: desktop-kcc12-discovery.ts -->
```ts
import { discoverKcc12Providers } from '@ghostdagger/ghostlink-core';

// Only from an explicit diagnostics action in a top-level HTTPS browser page.
export function readProviderDiagnostics() {
  return discoverKcc12Providers();
}
```

The first call installs a page-lifetime `kaspa:announceProvider` listener before dispatching `kaspa:requestProvider`. Each call returns a frozen snapshot. Call again for later arrivals. In frames, on HTTP or during server rendering, the helper returns an empty list. The standard hosted chooser never turns diagnostics on automatically.

Each record contains the advertised UUID, name, reverse-domain identifier and a conflict flag. Treat every label as untrusted text. The helper bounds retained announcements to 16 UUIDs, names to 80 characters, reverse-domain identifiers to 253 characters and image data URIs to 65,536 characters. It checks the data URI form without loading or rendering icons. It preserves the original metadata and flags conflicting UUID or reverse-domain claims. No provider reference or icon is returned. Discovery makes no RPC calls, reads no accounts and leaves `signMessage` and `sendTransaction` as `unknown`.

The `kcc-12` wallet ID and arbitrary announced IDs are ineligible. A matching vendor name or reverse-domain label cannot activate a built-in route. Enabling an adapter would require testing actual providers against the [draft vectors](https://github.com/kaspanet/kccs/tree/main/kcc-0012/vectors), including permission and network changes, exact challenge verification, per-send consent, and recovery of partial submissions.

The [automated tests](../../packages/ghostlink-core/src/desktop-capabilities.test.ts) exercise mock provider discovery and the built-in operation matrix. In an isolated Chromium smoke test, two requests to a simulated announcer produced one record and zero provider calls. These checks do not certify any wallet's KCC-12 conformance.

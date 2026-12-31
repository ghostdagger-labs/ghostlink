---
description: "Choose a supported network and distinguish runtime capabilities from recorded real-wallet compatibility."
updated: '2026-12-31'
---
# Networks and wallet capabilities

## Configure a network

Ghostlink accepts `mainnet`, `testnet-10`, and `testnet-11`. The core defaults to Testnet 11; the server defaults to allowing all three. Set these explicitly in an application so users know which network they are using.

Mainnet addresses begin with `kaspa:`; both testnets use `kaspatest:`. The address prefix alone cannot distinguish Testnet 10 from Testnet 11.

`client.setNetwork(network)` signs out the current session when the application network changes. `switchWalletNetwork()` asks a capable provider to change its own network; it is a separate action.

## Default browser adapters

| Wallet | Networks accepted by Ghostlink | Signing-only format | Wallet method for KAS payments |
| --- | --- | --- | --- |
| KasWare | Mainnet, Testnet 10, Testnet 11 | `pskt-json` | `sendKaspa` |
| Kastle | Mainnet, Testnet 10 | `kaspa-transaction-json` | `sendKaspa` |
| Kasten | Mainnet, Testnet 10 | Unavailable | `sendKaspa` with `paymentOutcomes` |

The default chooser includes KasWare, Kastle, and Kasten. Provider methods are detected at runtime; availability is not permission to access an account.

Kastle 2.60.0's Testnet 11 switch screen failed in the recorded live check. Ghostlink rejects that route before invoking the wallet. A future wallet release must be verified before this guard changes.

Kasten requires extension 0.2.0 or later and HTTPS for native login and mature balances. Payments require the `capabilities.paymentOutcomes` contract introduced in extension 0.3.0 / provider API 1.2.0. Select the network manually in the wallet, then reconnect. See [Kasten](../integration/kasten.md).

## Read capabilities

Each discovered wallet exposes `messageSigning`, `transactionFormats`, `transfer`, `authentication`, `domainBinding`, and optional `networkSwitching`. Use these to decide which actions to offer. The controller still rechecks identity and capability when an action runs.

A missing transaction capability must not block login. `authentication: 'compatibility'` means generic message signing. A native (`native` or legacy `caip122`) adapter must implement `signIn`; failures do not silently fall back to generic signing.

## What has been verified

The [compatibility record](../testing/compatibility-v1.json) includes KasWare 0.10.0 and Kastle 2.60.0 browser login evidence from September 16, 2026. The [Kasten payment checks](../testing/kasten-payments.md) covered three funded Testnet 10 payments with the web SDK. Mainnet payments and funded payments through the other adapters remain unverified.

Automated provider fixtures exercise Ghostlink behavior but are not real-wallet certification. No evidence of wallet-side domain enforcement or independent audit is implied by the capability flags.

## Desktop wallet eligibility

The [desktop source preview](../integration/desktop.md) checks the extension in the external browser for each operation. A wallet may qualify for login while lacking the payment method needed for an account or guest order. The desktop bridge only offers login and merchant-defined KAS orders. Review the [wallet and network checks](../protocol/desktop-wallets.md) and [desktop acceptance requirements](../testing/desktop-acceptance.md) for the specific host, browser and wallet version you plan to use.

## Optional and future adapters

Kaspium is a manually configured message-signing integration. It is absent from `defaultAdapters()` and the public demo, and provides no automated transaction provider. Read the [adapter guide](../integration/wallet-adapters.md) before opting in.

WalletConnect pairing, mobile deep links, and additional wallet adapters are not supplied by this release.

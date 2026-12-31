---
description: "Request message signatures, sign native transaction payloads, and distinguish approval from broadcasting."
updated: '2026-12-31'
---
# Signing and transfers

## Before requesting a wallet action

For the published web SDK, authenticate first, then require a live matching provider account and network. The controller checks identity around approvals, serializes approval requests, and rejects unsupported capabilities.

A restored backend session alone is insufficient for automated wallet signing. Connect the wallet again when necessary and complete login for that account.

Building a desktop app? Start with [desktop payment orders](#desktop-payment-orders). The desktop bridge accepts an order ID and keeps wallet prompts in the external browser.

## Sign a message

`client.signMessage(message)` returns a signature string after wallet approval. Messages must contain 1–2000 characters. This is an application signing operation; use `authenticate()` for Ghostlink login instead.

When a modal host is attached, Ghostlink also presents an application review before opening the wallet approval. A headless app owns its equivalent review.

## Sign a transaction without broadcasting

`signTransaction()` accepts a tagged native payload, not an outputs builder:

| Property | Requirement |
| --- | --- |
| `format` | `pskt-json` or `kaspa-transaction-json`, supported by the selected wallet |
| `payload` | Serialized transaction JSON, no more than 1,000,000 characters |
| `network` | Must match the authenticated network |
| `address` | Must match the current wallet account |

Build a valid payload using the appropriate wallet/Kaspa tooling. Ghostlink does not convert between transaction formats or substitute a broadcasting call for a signing-only call. The result is the wallet's signed serialized transaction string.

## Pay KAS with wallet-managed fees

`sendPayment({ toAddress, amountSompi })` asks the wallet to sign and broadcast a native KAS payment. Fees are calculated and reviewed in the wallet. No fee override is accepted. Use bigint sompi; 100,000,000 sompi equals 1 KAS.

<!-- docs-check: payment.ts -->
```ts
import { GhostlinkError, parseKasAmount, type Ghostlink } from '@ghostdagger/ghostlink-core';

export async function payReviewedRecipient(client: Ghostlink, recipient: string) {
  try {
    const receipt = await client.sendPayment({
      toAddress: recipient,
      amountSompi: parseKasAmount('0.25'),
    });
    // Keep ALL IDs: a wallet can create multiple transactions for one payment.
    // This acknowledges submission, not network confirmation or merchant payment.
    return receipt;
  } catch (error) {
    if (error instanceof GhostlinkError && error.code === 'PAYMENT_OUTCOME_UNKNOWN') {
      // Show the error and ask the user to check wallet Activity/network history.
      // Never automatically send again.
    }
    throw error;
  }
}
```

The immutable `PaymentResult` contains `status: 'submitted'`, `transactionIds`, `network`, `walletId`, `fromAddress`, `toAddress`, and bigint `amountSompi`. `fromAddress` is the authorized account address, not a claim that every UTXO input spends that single address. Kasten may use the selected account's additional receiving/change addresses.

The controller checks the current server session and live account/network before review and again before handing off. It serializes requests. Closing Ghostlink before handoff cancels the request. After handoff, closing the dialog cannot cancel a submitted transaction. The original promise preserves a known receipt even if the account changes, the client disconnects, or the component is destroyed. A receipt from an old lifecycle is not attached to a new session. Hosts should retain the returned receipt in their own application state; Ghostlink does not persist payment receipts across reloads.

Kasten payments require extension **0.3.0 / provider 1.2.0** and its `capabilities.paymentOutcomes` contract on Mainnet or Testnet 10. Earlier native-login versions keep login/balance support but have payment disabled with update guidance. KasWare/Kastle normalize their single returned ID into the same receipt; their provider numeric limits still apply. Arbitrary signing remains unavailable for Kasten.

Unknown submission includes transport loss, timeout, malformed receipts, worker restart during submission, and SDK errors after handoff (including possible partial submission). Check wallet Activity and network history before any deliberate new payment. No automatic retry, merchant settlement, confirmation polling, or transfer replay is provided.

## Legacy transfer API

`sendTransaction()` remains available for existing KasWare/Kastle callers and custom legacy adapters; Kasten uses `sendPayment()` exclusively. `sendTransaction()` asks the wallet to sign **and broadcast**, and returns a transaction ID. Use integer bigint sompi: 100,000,000 sompi equals 1 KAS.

<!-- docs-check: transfer.ts -->
```ts
import { parseKasAmount, type Ghostlink } from '@ghostdagger/ghostlink-core';

// Call only after your UI has reviewed the recipient, network, amount, and fee.
export async function sendReviewedTransfer(client: Ghostlink, recipient: string) {
  return client.sendTransaction({
    toAddress: recipient,
    amountSompi: parseKasAmount('0.25'),
    priorityFeeSompi: 0n,
  });
}
```

The amount must be positive and the optional priority fee nonnegative. Values must fit provider safe-integer limits. Never calculate decimal KAS amounts using floating-point multiplication.

## Rejection and cancellation

User rejection is an expected outcome. A concurrent approval can produce `BUSY`. An account/network change invalidates the operation. Cancellation prevents late results from updating the current lifecycle; it cannot reverse a transaction already broadcast by a wallet.

Do not automatically repeat a transfer after a timeout or ambiguous result. Check the wallet's transaction history and network state first.

> [!WARNING]
> Kasten completed three funded Testnet 10 payments, including additional-account and address-rotation checks. Mainnet payments and real transaction validation for the other adapters remain unverified. Enabled APIs and automated fixtures do not establish broader certification. Review the [compatibility record](../testing/compatibility-v1.json).

## Desktop payment orders

The [desktop source preview](../integration/desktop.md) supports [signed-in orders](../protocol/desktop-payments-v1.md) and [guest checkout](../protocol/desktop-guest-v1.md) with a merchant-issued credential for one order. The server sets the recipient, network and exact amount. The customer reviews those terms in the browser and approves the payment and fee in the wallet. Desktop clients cannot request arbitrary signatures.

If the browser closes during approval, read the original order status before taking further action. Never resend automatically. For paid access, configure [independent verification](../protocol/desktop-verification-v1.md) before creating orders. Each order needs an unused merchant address. Check the current entitlement on the server before granting access, even if the wallet reported transaction IDs.

## Next

See [Core API](../reference/core.md) for method contracts and [Errors](../reference/errors.md) for recovery guidance.

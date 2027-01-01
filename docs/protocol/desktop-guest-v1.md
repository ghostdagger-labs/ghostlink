---
description: "Provision a single-order credential for guest checkout, request browser wallet approval and verify access without creating a desktop session."
updated: '2027-01-01'
---
# Hosted desktop guest checkout v1

**Source preview.** A customer can pay a merchant order through a browser wallet without signing in. Use the [desktop integration guide](../integration/desktop.md) to set up the native host and HTTPS service. The merchant gives the host a secret for one order. A guest credential cannot read a desktop session, open an account order or establish the payer's identity. Guest checkout does not create an account or sign a login message.

Use this for order-specific purchases. Anyone holding the credential can read the order, initiate its review and request access to its verified purchase until expiry or revocation. For account-bound products, use [signed-in payments](desktop-payments-v1.md). Both paths require explicit wallet approval for every send.

## Provision an order

Configure the same [hosted HTTPS service, registered clients and persistent storage](desktop-authorization-v1.md#enable-the-hosted-service). Guest checkout requires `desktop.payments.resolveGuestOrder`. An account checkout also requires `resolveOrder`. Either resolver can be omitted when its route should be disabled.

1. Create an invoice on the merchant backend. Reserve a stable client ID and order ID pair across both checkout modes. Choose the network, checksummed recipient, exact bigint sompi amount and payment deadline. For verified purchases, allocate a new, merchant-controlled address per order.
2. Call `createDesktopGuestCredential()` once on the trusted server. Store only `tokenHash` with that order and an absolute `tokenExpiresAt` in Unix milliseconds. Choose a lifetime long enough for confirmation, recovery and your delivery policy. Use an independent random token for every order.
3. Deliver the 256-bit `token` to the native host through your protected merchant checkout channel. The SDK does not distribute these credentials. Store them in native memory or secure OS storage. Keep them out of launch links, deep links, query parameters, renderer state, source control, analytics and logs.
4. Resolve orders read-only. Return null for revoked or unavailable orders. The SDK can consult the resolver more than once per request, including after an indexer check or storage read. Retain the original digest and terms after payment so the customer can still recover their receipt. Changing the digest alone invalidates access to an existing order.

The following example takes the invoice store and delivery channel as application dependencies. Make `reserve` atomic and reject duplicate client and order pairs. Configure the returned payment options under `desktop.payments`.

<!-- docs-check: desktop-guest-orders.ts -->
```ts
import {
  createDesktopGuestCredential, type DesktopGuestOrder,
  type DesktopPaymentConfig, type DesktopVerificationConfig,
} from '@ghostdagger/ghostlink-server';

type Invoice = Omit<DesktopGuestOrder, 'tokenHash'> & { clientId: string; orderId: string };
interface Invoices {
  reserve(row: Invoice & { tokenHash: string }): Promise<void>;
  findGuest(clientId: string, orderId: string): Promise<(DesktopGuestOrder & { revoked: boolean }) | null>;
}

export async function provision(invoices: Invoices, invoice: Invoice,
  deliverToNativeHost: (orderId: string, token: string) => Promise<void>) {
  const { token, tokenHash } = createDesktopGuestCredential();
  await invoices.reserve({ ...invoice, tokenHash });
  await deliverToNativeHost(invoice.orderId, token);
}

export function guestPayments(invoices: Invoices, verification: DesktopVerificationConfig): DesktopPaymentConfig {
  return {
    verification,
    async resolveGuestOrder({ clientId, orderId, network }) {
      const row = await invoices.findGuest(clientId, orderId);
      if (!row || row.revoked || row.network !== network) return null;
      const { toAddress, amountSompi, expiresAt, tokenHash, tokenExpiresAt } = row;
      return { network, toAddress, amountSompi, expiresAt, tokenHash, tokenExpiresAt };
    },
  };
}
```

The [verification setup](desktop-verification-v1.md) defines the source and confirmation policy. Without verification, guest receipts remain wallet reports and the entitlement helper always denies access. Keep the payment deadline (`expiresAt`) separate from the credential deadline (`tokenExpiresAt`). The customer needs a valid credential to read an old receipt.

### Recover a guest purchase in the source preview

The published beta.5 server requires the original credential. The pinned source walkthrough also supports merchant-authorized recovery. The following recovery option requires a server checkout where `DesktopGuestOrder` includes `originalTokenHash`. Upgrade every server instance before enabling recovery. The native request and receipt formats stay the same.

1. Verify the customer's right to recover the specific purchase through a trusted merchant process. An order ID or a wallet transaction ID alone is insufficient. Return null from the resolver to suspend a lost credential.
2. On the server, call `createDesktopGuestCredential()` for a fresh replacement. Atomically store its digest as `tokenHash` and set a new `tokenExpiresAt`. Keep the **first** credential's digest as `originalTokenHash`, including after later rotations. Never accept either digest from a browser or renderer.
3. For this order only, return all three fields from `resolveGuestOrder` with the original network, recipient and exact bigint amount. Add `originalTokenHash` explicitly to the resolver projection in the example above. Omit it entirely for ordinary checkout. Deliver the new token privately to the native host and request `guestPaymentStatus(orderId)`.

This replacement is read-only. It can retrieve a claimed, denied or expired receipt, and the entitlement helper still checks independent confirmation for each access. The order, original grant and delivery idempotency key stay unchanged. The previous token stops working. A replacement cannot create a new order, obtain a pending receipt or use the original review link.

If the server detects rotation while saving a claim, it withholds the wallet handoff and the order stays `unknown`. A browser that already received a report token can still report the outcome within the reporting window. After an interruption, reconcile that same order and avoid any automatic resend.

## Hand off to the browser

The [Tauri](../../examples/desktop/README.md#try-guest-checkout) and [Electron](../../examples/electron/README.md) examples keep the credential in the trusted host. The shared TypeScript client exposes `startGuestPayment(orderId)`, `guestPaymentStatus(orderId)` and `copyGuestPaymentLink(orderId)`. These methods accept only the order ID. A host without guest operations rejects them. A guest order is never retried through account methods.

- The Rust client calls `start_guest_payment(order_id, token)` or `guest_payment_status(order_id, token)`. It sends a JSON POST to `/auth/ghostlink/desktop/guest-payments/start` or `/status` with exactly `{clientId, orderId, network}` and the `Authorization: Ghostlink-Guest <token>` header. Browser credentials, browser origins and account bearer tokens are rejected.
- Only the first successful start returns an HTTPS review URL ending in `/desktop#guest=<requestId>`. The random handle is separate from the credential. The review expires at the earliest of five minutes, the merchant payment deadline and credential expiry. Duplicate starts return the receipt alone. Keep the link private and allow explicit copy only while the original handoff is pending.
- On the top-level HTTPS page, call `openDesktopGuestPayment()`. It removes the fragment and uses the same browser binding, exact Origin and CSRF checks as [account checkout](desktop-payments-v1.md#wire-contract). Guest browser POSTs use the `guest-payments` prefix and distinct review and report token hashes. Inspect and deny accept `{requestId}`. Claim accepts only `{requestId, walletId}`. The report contains `{reportToken, status, transactionIds}`.
- The customer chooses an [eligible wallet](desktop-wallets.md) and checks the selected sender, full recipient, order, network, amount and wallet fee. The page rechecks the live account and network around the single-use claim. Approval signs and broadcasts through the wallet. No payer address or account identifier is required in the guest receipt.
- A lost claim or report can leave the wallet status unknown. Always check the original order. Never automatically resend. Once a handoff is claimed, the browser can submit one report for up to 30 minutes. Revocation cannot cancel a broadcast. If verification is enabled, the server continues independent reconciliation.

## Access and storage

The public `DesktopGuestPayment` has `kind: 'guest'`, the frozen order, timestamps, wallet status, reported IDs and optional verification. Parsers reject extra fields, including `accountId` and `fromAddress`. Use the separate guest helper on a merchant-protected resource. The native Rust `get_guest` method accepts only same-origin paths. Keep the route and credential out of renderer control.

<!-- docs-check: desktop-guest-access.ts -->
```ts
import type { createGhostlinkServer } from '@ghostdagger/ghostlink-server';

export async function guestPurchase(
  auth: ReturnType<typeof createGhostlinkServer>, request: Request, orderId: string,
  serve: (orderId: string, idempotencyKey: string) => Promise<Response>,
) {
  const grant = await auth.getDesktopGuestPaymentEntitlement(
    request, 'ghostlink-desktop', orderId, 'testnet-10',
  );
  if (!grant) return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  return serve(grant.orderId, grant.idempotencyKey);
}
```

Bind the resource to the expected merchant, order and network. Apply [application rate limits](../security/desktop-review.md#abuse-controls) before each lookup and set `Cache-Control: no-store` on protected responses. The helper requires a valid guest credential and a fresh independent confirmation. It returns no account ID. Use the [same durable delivery ledger](desktop-verification-v1.md#read-the-result-and-gate-access) for both modes. A worker notification or cached UI snapshot cannot authorize access.

SQLite and Postgres reuse the [verification schema and grants](desktop-verification-v1.md#storage-upgrade). No additional migration is needed on an up-to-date database. The guest storage path uses a reserved non-session marker, a private owner digest and no sender. The paths share order IDs, recipient reservations and transaction uniqueness. Custom adapters must provide `guestPayments` alongside `payments` and enforce the [guest storage contract](../../tests/postgres/guest-payment-contract.ts).

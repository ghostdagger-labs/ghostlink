---
description: "Verify exact KAS payments against an independent indexer, track reorganization risk and gate access on current server-side evidence."
updated: '2026-12-31'
---
# Independent desktop payment verification v1

**Source preview.** In the [desktop integration](../integration/desktop.md), a merchant can grant an account access after an independent Kaspa indexer shows the exact payment to a dedicated invoice address. Only a trusted server worker can record that grant. An order keeps its original [wallet report](desktop-payments-v1.md) even if the independent evidence disagrees.

[Guest checkout](desktop-guest-v1.md) uses the same independent evidence and duplicate protection. Check the guest entitlement separately. The signed-in account example below applies only to account orders.

## Enable verification

Use the [hosted payment setup](desktop-payments-v1.md#configure-your-order-service) with persistent storage. Upgrade the server, Core, and native and WebView clients together before enabling the optional receipt field. Strict older clients may reject new receipts. Existing orders created without verification remain report-only. They cannot acquire a grant retroactively.

1. Allocate an **unused, merchant-controlled receiving address for every order** in your order database before checkout. Retain the allocation across restarts. Never reuse that address for another invoice, account, network environment or payment channel, even after denial or expiry. Keep keys outside Ghostlink. The SDK checks history and database reservations but cannot prove ownership.
2. Operate a [trusted Kaspa REST indexer](kaspa-rest-source.md) with complete address history, synchronized clocks and the correct network. This trust boundary is independent of the wallet. The operator sees the queried addresses. No private key, credential or wallet transaction ID goes to the indexer. A dishonest or incomplete source can mislead the service.
3. Set a positive integer blue score depth appropriate for your risk policy. There is no default. The order freezes this threshold and the preflight blue score. Changing the configuration affects the threshold for future orders only.
4. Run the worker independently of app activity. Use one writable database for every client and worker in the same deployment.

In the [server configuration](desktop-payments-v1.md#configure-your-order-service), supply these payment options. Here `resolveOrder` looks up the authenticated account's reserved invoice, and `merchantDepth` comes from trusted deployment settings.

<!-- docs-check: desktop-verification-options.ts -->
```ts
import { createKaspaRestSource, type DesktopPaymentConfig } from '@ghostdagger/ghostlink-server';

export function verifiedPayments(
  resolveOrder: NonNullable<DesktopPaymentConfig['resolveOrder']>, merchantDepth: number,
): DesktopPaymentConfig {
  return {
    resolveOrder,
    verification: {
      source: createKaspaRestSource({ origin: 'https://indexer.example', network: 'testnet-10' }),
      requiredBlueScoreDepth: merchantDepth,
    },
  };
}
```

A custom `KaspaPaymentSource.inspect({ network, address, signal })` must independently validate the network, sync, complete history and output scripts. Return a current `KaspaPaymentSnapshot` with exact bigint sompi, acceptance data, block times in Unix milliseconds and the virtual selected parent blue score. Reject incomplete data and honor cancellation. Never return an empty list on an error. The verifier accepts up to 100 transactions with at most 10,000 outputs each.

### Storage upgrade

SQLite migrates on open. For [Postgres or Neon](../integration/postgres.md), rerun `migratePostgresStorage(pool)` before serving traffic. The migration adds verification columns, a unique grant index and a recipient registry backfilled from existing orders. In addition to the desktop sign-in grants, apply the following to the runtime role, adjusting the schema and role names. The reservation trigger runs on **all** new payment inserts after migration.

```sql
GRANT SELECT, INSERT, UPDATE
  ON ghostlink.desktop_payments, ghostlink.desktop_payment_recipients
  TO ghostlink_runtime;
```

A custom store must implement `DesktopVerificationStorage` alongside payment storage. Atomically reserve recipients against verified and ordinary orders, compare versions on writes, and enforce one grant per order and per network/transaction pair across clients. Protect and back up all order, grant and address records together. Deletion or a stale restore can defeat duplicate protection.

## Reconcile orders

Run `await auth.paymentVerification!.reconcileDue()` from a trusted, supervised job. The method processes up to 20 due orders serially by default and accepts a batch size from 1 through 100. For targeted operator recovery use `reconcile(clientId, orderId)`. Neither method sends funds. Do not expose either method to a browser or native client. See the [example scheduler](../../examples/desktop/dev.ts).

- Before issuing a new link, the server checks for zero history and rejects the signed-in account's own address. Any prior activity, including an outgoing spend or unaccepted transaction, disqualifies the recipient. Prior activity returns HTTP 400. An unavailable indexer returns HTTP 503. Neither result creates an order. Failed preparations count toward the [creation limit](../security/desktop-review.md#abuse-controls).
- Only a claimed wallet handoff becomes due. A missing, forged or rejected wallet report cannot suppress a real payment. The worker checks `unknown`, `submitted` and `rejected` orders even after logout or link expiry. It never retries a wallet request.
- The default per-inspection timeout is 10 seconds. Each completed observation schedules another check after 15 seconds, including after a grant or conflict. If a positive observation reaches 60 seconds of age, the server withholds access until refreshed. Configure `timeoutMs`, `recheckMs` and `maxAgeMs` on the server. Monitor backlog and failed jobs. Keep enough capacity for **all** claimed orders to be checked within the freshness window. This preview retains and rechecks them indefinitely.
- Access follows the most recent committed observation within that window. Source failures recorded by the worker suspend access immediately. If the worker stops or cannot write, the freshness cutoff limits how long the previous result can be used. Treat any database error as a denial.

## Evidence and confirmation policy

Require exactly one accepted transaction with incoming outputs to the dedicated address. Sum all matching outputs in that transaction as integers. The total must equal the frozen sompi amount exactly. Ignore unrelated outputs, unaccepted transactions and spends with no incoming value. A second incoming payment, even dust, requires review. Multiple payments are never combined. One transaction can settle at most one order in this database, even when it pays multiple invoice addresses.

The accepting block must have a blue score above the preflight value. Its timestamp must be between order creation and 30 minutes after link expiry, inclusive. The grace period allows time for a wallet prompt and acceptance. A later observation can still recover an on-time payment. Late payments, clock discrepancies, reused addresses, overpayments and split payments need operator review. Do not request a resend on the strength of a missing receipt.

The server attributes the payment to the order's **beneficiary** through the reserved destination. Anyone can fund the order. Input addresses can rotate, so this does not prove that the signed-in account funded the transaction. Use a separate policy if your application needs proof of payer identity.

The depth is the virtual selected parent blue score minus the accepting block's blue score, following the [Kaspa integration guide, pages 14–17](https://kaspa.org/wp-content/uploads/2023/03/Integration_Guide_for_Kaspa_BlockDAG.pdf#page=17). Block inclusion alone is insufficient. Acceptance and the required depth must both hold. A reorganization can change acceptance after the first grant.

## Read the result and gate access

Native start and status responses can include `payment.verification`. The wallet fields `payment.status` and `payment.transactionIds` retain their original meaning. Status reads use storage and do not trigger public network requests.

| Verification status | Meaning |
| --- | --- |
| `pending` | No qualifying transfer observed yet. A null `checkedAt` means no worker check yet. |
| `confirming` | The exact transfer was accepted but its blue score depth is too low. |
| `confirmed` | A fresh check meets the frozen policy and the durable grant is recorded. |
| `reorged` | A previously observed payment disappeared, lost acceptance or changed accepting block. Access is suspended pending another qualifying observation. |
| `conflict` | Evidence is ambiguous, violates the terms, differs from a prior grant or belongs to another grant. Investigate before taking action. |
| `unavailable` | The source failed, evidence was inconsistent or the last positive check is stale. Access is suspended. |

Only `confirming` and `confirmed` expose the independently observed `transactionId`, `acceptingBlockHash` and measured `blueScoreDepth`. The receipt also includes `requiredBlueScoreDepth`, `checkedAt` and `grantedAt`. The original grant time survives a later outage or reorganization. A cached receipt or grant time is never authority to deliver.

Check entitlement on each protected server request. Supply the registered client ID from server configuration and bind the order to the resource requested.

<!-- docs-check: desktop-account-access.ts -->
```ts
import type { createGhostlinkServer } from '@ghostdagger/ghostlink-server';

export async function accountPurchase(
  auth: ReturnType<typeof createGhostlinkServer>, request: Request, orderId: string,
  serve: (accountId: string, orderId: string, idempotencyKey: string) => Promise<Response>,
) {
  const grant = await auth.getDesktopPaymentEntitlement(request, 'ghostlink-desktop', orderId);
  if (!grant) return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  return serve(grant.accountId, grant.orderId, grant.idempotencyKey);
}
```

The helper verifies the native credential and checks the account, client, order, allowed network, transaction and current confirmation. Apply application rate limits and set `Cache-Control: no-store` on protected responses. A single database update records the first grant and assigns the transaction. Concurrent workers and restarts cannot grant it twice. Only the same transaction can restore access after suspension. The example [protected endpoint](../../examples/desktop/server.ts) demonstrates this read.

**External delivery needs its own durable deduplication.** The entitlement is repeatable. Use its stable `idempotencyKey` as a unique key in your own delivery ledger or transactional outbox, with a separate namespace per deployment. A worker result with `newlyGranted: true` is only a notification. The worker can crash after commit, and an external effect can succeed before its acknowledgment arrives. Recover from the durable grant and your delivery records. Ghostlink cannot undo an external shipment or guarantee exactly-once processing by another service.

---
description: "Verify exact KAS payments against an independent indexer, track reorganization risk and gate access on current server-side evidence."
updated: '2027-01-01'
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
- The default per-inspection timeout is 10 seconds. Each completed observation schedules another check after 15 seconds, including after a grant or conflict. If a positive observation reaches 60 seconds of age, the server withholds access until refreshed. Configure `timeoutMs`, `recheckMs` and `maxAgeMs` on the server. Monitor backlog and failed jobs. Keep enough capacity for **all** claimed orders to be checked within the freshness window. The default schedule retains and rechecks them indefinitely.
- Access follows the most recent committed observation within that window. Source failures recorded by the worker suspend access immediately. If the worker stops or cannot write, the freshness cutoff limits how long the previous result can be used. Treat any database error as a denial.

### Staged verification in newer source checkouts

The published beta.5 server uses the fixed schedule above. The pinned source walkthrough preserves that default. A server checkout that exports `DesktopSettlementPolicy` can opt into slower checks for established purchases. Omit `desktop.payments.verification.settlement` to keep the fixed schedule. The guest and account receipts, entitlement responses and original invoice depth stay the same.

**Select a risk budget first.** A longer interval can delay detection of a reversal. A longer freshness window can let the last positive result authorize access during a worker outage. Keep the fixed schedule if those delays are unacceptable. Settlement is a polling policy. A merchant must still check the current server entitlement for every access.

This example shows the `settlement` object in milliseconds for a **synthetic scheduling test** with an invoice depth of 10. Choose production depths, durations and capacity for your own risk and delivery model.

```json
{
  "extended": { "afterMs": 30000, "recheckMs": 60000, "maxAgeMs": 120000 },
  "settled": { "afterMs": 90000, "recheckMs": 3600000, "maxAgeMs": 7200000, "requiredBlueScoreDepth": 100 },
  "recoveryRecheckMs": 300000,
  "concurrency": 4
}
```

| Worker phase | When it applies | Next inspection in this example |
| --- | --- | --- |
| `active` | Fresh claims, transfers awaiting depth and unresolved observations within the acceptance window | 15 seconds |
| `recent` | First confirmation, or confirmation after an interruption | 15 seconds |
| `extended` | At least 30 seconds of continuous eligible observations | 1 minute |
| `settled` | A previous extended observation, at least 90 seconds of stability and depth of at least 100 | 1 hour |
| `recovery` | Unresolved orders past the 30-minute grace period, including missing reports, outages, reversals and conflicts. Transfers still gaining depth stay active. | 5 minutes |

- Measure both `afterMs` values from the start of an uninterrupted run of confirmations. An observation can advance the phase. Reading an order or letting time pass cannot. A freshness gap, falling depth or interruption restarts the run. Existing grants begin with a new observation when adopting this policy.
- Increasing `recheckMs` values must fit inside their respective `maxAgeMs` windows. Maximum ages must stay level or increase, up to seven days. The extended phase must allow at least one initial recheck and the settled phase at least one extended recheck. The settled depth must meet or exceed the configured invoice depth. The recovery interval ranges from the initial recheck interval to one day.
- Source errors, a changed accepting block, insufficient invoice depth and conflicts suspend access when observed. Only a qualifying observation of the original granted transaction can restore it. The first grant and delivery key survive. Recheck the original order with `reconcile(clientId, orderId)` for urgent recovery, including after a missed worker run.
- Successful scheduled writes return a server-only `schedule` alongside `verification` and `newlyGranted`. It contains `phase`, `nextCheckAt` and `validUntil` as Unix millisecond deadlines. The latter is null without positive evidence. A lost version race can return a result without a schedule. Always check the entitlement separately.

### Deploying and recovering workers

1. Back up payment rows, grants, recipient reservations and your fulfillment ledger together. SQLite adds `verification_window` on open. Rerun `migratePostgresStorage(pool)` before enabling the option on Postgres or Neon. A custom adapter must implement `verification.scheduling.claimDue` and `save` atomically, return the persisted confirmation window with its version, and reject superseded leases and version conflicts.
2. Upgrade all readers and workers before enabling the option. Use one policy and synchronized clocks. Size capacity for new orders, older purchases, catch-up after downtime and source rate limits. For example, 1,000 settled orders on an hourly interval target 1,000 inspections per hour, compared with 240,000 at 15 seconds. Inspections can involve multiple HTTP calls and can cluster. This calculation does not measure indexer throughput.
3. Run supervised batches. `concurrency` defaults to one and permits up to 16 simultaneous inspections per batch. Each worker reserves a due order for the source timeout plus five seconds. A crash releases work through lease expiry. Other workers can take different rows while the first checks the source. The database never holds a transaction open over that network call.
4. Monitor overdue work, unavailable observations, conflicts, suspended access and missing deliveries. An ambiguous database failure can mean a grant already committed. Read the original order and deduplicate fulfillment. Never retry the wallet send.
5. When shortening intervals or rolling back, pause workers, apply the policy consistently and reconcile affected order IDs promptly. Existing due times can be much later than the new freshness cutoff. A shorter policy can suspend access immediately. A longer policy cannot extend an already recorded deadline without a new check. Keep the additive database column and the grant history.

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

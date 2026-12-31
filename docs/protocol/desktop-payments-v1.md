---
description: "Request an account-bound KAS payment in a browser wallet, track its receipt and recover from an interrupted handoff without resending."
updated: '2026-12-31'
---
# Hosted desktop payments v1

**Source preview.** The [desktop integration](../integration/desktop.md) lets a signed-in client request a single wallet approval for a native KAS order. The backend owns the terms. The user reviews them in the system browser and approves or rejects in the extension. The native app reads a persistent order record over HTTPS. No callback from a browser can mark an invoice paid.

**Never fulfill from a wallet report.** The browser can misreport a transaction ID, an outcome or even the wallet used. Enable [independent verification](desktop-verification-v1.md) for new orders to check acceptance, attribute a transaction once and gate access on the server. When enabled, native start and status receipts include a separate `payment.verification` observation.

Use [guest checkout](desktop-guest-v1.md) for customers without an account. The two modes use separate credentials, links and endpoints. Both hosts share the [wallet eligibility policy](desktop-wallets.md).

## Configure your order service

Follow [desktop sign-in](desktop-authorization-v1.md) first. Omit `desktop.payments` to leave the payment endpoints disabled. Use a persistent database and the same HTTPS origin and client registry for login and checkout. Supply your own read-only order lookup and a configured Ghostlink storage adapter. This example records wallet reports only.

<!-- docs-check: desktop-account-orders.ts -->
```ts
import { createGhostlinkServer, type DesktopOrder, type GhostlinkStorage } from '@ghostdagger/ghostlink-server';

type Invoice = DesktopOrder & { accountId: string; state: 'open' | 'closed' };
type FindOrder = (clientId: string, orderId: string) => Promise<Invoice | null>;

export function createOrderServer(storage: GhostlinkStorage, findOrder: FindOrder) {
  return createGhostlinkServer({
    origin: 'https://app.example',
    loginUri: 'https://app.example/desktop',
    storage,
    networks: ['testnet-10'],
    desktop: {
      clients: [{ clientId: 'ghostlink-desktop', name: 'Ghostlink Desktop' }],
      payments: {
        async resolveOrder({ clientId, orderId, session }) {
          const order = await findOrder(clientId, orderId);
          if (!order || order.accountId !== session.accountId ||
              order.network !== session.network || order.state !== 'open') return null;
          const { network, toAddress, amountSompi, expiresAt } = order;
          return { network, toAddress, amountSompi, expiresAt };
        },
      },
    },
  });
}
```

- Assign a stable, unique order ID within each client. Use 1–96 ASCII letters, digits, underscores or hyphens. Do not put personal information or secrets in IDs. Persist the ID in your app so a user can check the same order after a restart.
- Resolve only orders the caller owns and is eligible to pay. The resolver can run concurrently. Make it read-only and return null for unavailable orders. The server freezes the first accepted terms. Subsequent reads and claims use that snapshot. Reserve the order in your own application for the duration of the authorization window if it can be paid elsewhere. Do not reuse an order ID for a different invoice.
- Supply a canonical, checksummed Schnorr address and a positive bigint amount in sompi. Preserve amounts as decimal strings across JSON. The wallet computes and presents the final fee for approval. No fee override or arbitrary transaction payload is accepted.
- SQLite installs `desktop_payments` automatically. For Postgres or Neon, rerun `migratePostgresStorage(pool)` with the migration role and grant the runtime role `SELECT, INSERT, UPDATE` on both `desktop_payments` and `desktop_payment_recipients` in your chosen schema. The [recipient reservation trigger](desktop-verification-v1.md#storage-upgrade) applies to all payment inserts after migration. Custom adapters must implement `DesktopPaymentStorage` with atomic transitions across processes.
- Order records survive logout, restart and authentication pruning. They include both public addresses, amount, status and reported IDs. Plan access controls, backup and retention accordingly. Deleting records or restoring an old backup can remove duplicate protection. Keep order IDs reserved through any archival or recovery.

## Order lifecycle

| Status | Meaning | What the app should do |
| --- | --- | --- |
| `pending` | A review link was issued and the wallet handoff has yet to be claimed. | Finish the original review. The native client can copy an available link on explicit user action. |
| `denied` | The user denied the hosted request before the wallet prompt. | Close the request. |
| `expired` | The review window or originating session ended before the claim. | Close the request. No link can be reissued. |
| `unknown` | The browser claimed the handoff. A wallet prompt may still be open, the order may have been sent, or the result may be lost. | Check the same order, wallet Activity and network. Never resend automatically. |
| `rejected` | The browser reported explicit wallet rejection. | Display the report. The order stays closed. |
| `submitted` | The browser reported one or more transaction IDs. | Display every ID as unverified. Check the server entitlement separately. |

The **claim** is the point of no automatic retry. One atomic update moves an eligible order from `pending` to `unknown` before a wallet call. If the response is lost, no second caller can claim the order. An on-time report can refine that outcome once. Closing the browser, revoking a session or losing a connection cannot undo a wallet broadcast. If a claim response never reaches the page, even an unsent order may remain unknown.

## Wire contract

All routes below are JSON POSTs under `/auth/ghostlink/desktop/payments` by default. The native routes require the registered client's bearer credential and the [native request restrictions](desktop-authorization-v1.md#session-lifecycle). The browser endpoints require the exact application Origin, desktop browser binding and CSRF header.

1. **Start** from a user action with `client.startPayment(orderId)` or Rust `client.start_payment(order_id)`. The native client sends `{clientId, orderId}` to `/start`. The response contains `payment` and, only on creation, `authorizationUrl`. The link uses the hosted approval path and a random 256-bit `#payment=<requestId>` fragment. The limit is five minutes, shortened by the optional merchant deadline and current session expiry. Only one insert can issue a URL. Duplicate starts for the owner return the current order.
2. **Inspect** with `openDesktopPayment()` on the top-level HTTPS page. It removes the fragment, bootstraps CSRF via the desktop-scoped session endpoint, and POSTs `{requestId}` to `/inspect` for `{clientName, payment}`. Show the client, order, network, full sender and recipient, exact amount and fee policy. `connect(walletId)` checks the live account. `deny()` calls `/deny` with `{requestId}` before the wallet handoff.
3. **Claim** on a separate user action with `sendPayment()`. The helper submits `{requestId, walletId, accountId}` to `/claim`. The server checks the active originating desktop session and updates the order atomically before returning a one-use `reportToken`. Only then may the helper recheck the live account and request wallet approval for the frozen terms. A disconnect, network change or malformed receipt can leave the outcome unknown.
4. **Report** by posting `{reportToken, status, transactionIds}` to `/report`. The reporting secret is bound to the claiming browser. It can be used for up to 30 minutes after claim, including after logout. A submitted report carries 1–10,000 distinct 64-digit hexadecimal transaction IDs. Rejected and unknown reports carry an empty array. Reports allow up to 768 KiB of JSON. Other requests retain the 16 KiB limit. A lost acknowledgment leaves the browser uncertain even if the server recorded the report. Retain any known IDs.
5. **Check status** with `client.paymentStatus(orderId)` or Rust `client.payment_status(order_id)`. The native client POSTs `{clientId, orderId}` to `/status`. It receives `{payment}` for that account, or `{payment: null}` for no matching order. A newly authenticated session for the same account can read history. Status checks never launch a browser or send funds.

The browser review link and report token are private capabilities. Anyone who obtains a valid link could read an order or interfere with the attempt. Do not log them, expose them to analytics or send them across WebView IPC. Keep the original hosted page free of third-party scripts.

If a request reaches a [rate limit](../security/desktop-review.md#abuse-controls), respect `Retry-After` and check the original order ID. A failed claim or report response can leave the result uncertain. The browser helper returns `reported: false` and `status: 'unknown'` when it lacks an acknowledgment, preserving any known IDs. Follow the [Testnet 10 walkthrough](../../examples/desktop/README.md#review-an-order-on-testnet-10) for an unfunded rejection test.

# @ghostdagger/ghostlink-desktop

Private workspace preview for a desktop WebView. The [Rust client](../../crates/ghostlink-desktop) owns the browser handoff, loopback callback, session exchange and OS credential store. The WebView receives public identity and order metadata.

## Tauri v2

Build the core package first, then build this package. Follow the [desktop example](../../examples/desktop) to mount the native commands and serve the hosted HTTPS approval page. The example enables `app.withGlobalTauri` for its local UI and restricts commands to the main window.

```ts
import { createTauriDesktopClient } from '@ghostdagger/ghostlink-desktop';

const client = createTauriDesktopClient();
const session = await client.restoreSession();

// Call from a sign-in button when session is null.
async function signIn() {
  return client.login(({ opened, expiresAt }) => {
    // Show the expiry and offer Copy sign-in link and Cancel while waiting.
    // If opened is false, ask the user to copy the link into another browser.
  });
}
```

- Call `client.copyLink()` only after a user click. The native host copies the pending sign-in URL to the clipboard. Keep it private.
- Call `client.cancel()` to stop waiting. Await the original login promise even after cancellation. Recheck the session if the outcome is unclear.
- Call `client.restoreSession()` at startup and when returning to the app. A null result means signed out. A rejected promise leaves the session unresolved.
- Call `client.logout()` to revoke desktop access. If the app is offline, reconnect and call `restoreSession()` to complete pending revocation.

## Electron

Use `createElectronDesktopClient()` with the [sandboxed Electron preload and Rust helper](../../examples/electron/README.md). The renderer calls the same typed methods as Tauri. Keep the IPC sender checks, local-only renderer, CSP and fixed commands when adapting the host. Do not expose generic IPC, shell or HTTP methods.

## Guest orders

When the merchant has provisioned a native guest credential, call `client.startGuestPayment(orderId)` on a user action. Read `client.guestPaymentStatus(orderId)` and offer `client.copyGuestPaymentLink(orderId)` only for an existing pending link. The guest receipt has `kind: 'guest'` and omits account identity. Keep guest and account state separate. See the [guest protocol](../../docs/protocol/desktop-guest-v1.md) and [wallet eligibility checks](../../docs/protocol/desktop-wallets.md).

## Payment orders

Enable the [hosted payment service](../../docs/protocol/desktop-payments-v1.md) first. Call `client.startPayment(orderId)` on a signed-in user's explicit action. The backend resolves the order and sets the amount and destination. The first call can open the browser. Subsequent calls return the recorded order without issuing another link.

```ts
// In the review click handler
const { payment, opened } = await client.startPayment(orderId);
// If pending and the browser did not open, offer a user-initiated client.copyPaymentLink(orderId).
// On return or restart, check the same order.
const latest = await client.paymentStatus(orderId);
```

`latest` can be null if this account has no matching order. Display every transaction ID for `submitted` as unverified. For `unknown`, check the wallet and network before attempting any further payment. Never resubmit or fulfill automatically.

With [independent payment verification](../../docs/protocol/desktop-verification-v1.md), `latest?.verification` shows the server's latest observation. Show its status, time, depth and network transaction separately from the wallet report. A lost wallet report can coexist with a confirmed payment. Only the protected backend should authorize access, using `getDesktopPaymentEntitlement` on each request.

The three optional transport operations use Tauri commands `start_payment`, `payment_status` and `copy_payment_link` with `{ orderId }`. They return `{ payment, opened }`, `{ payment }` and a void result respectively. Private launch URLs stay in native memory and can only be copied through an explicit action.

## Other UI frameworks

`createGhostlinkDesktop(transport)` accepts a `DesktopTransport` implementing the same native operations. The Tauri adapter maps these to `login` with a progress channel, `session`, `copy_link`, `cancel_login` and `logout`. Successful login returns a read-only Ghostlink `AuthSession`. Progress contains only `opened` and `expiresAt`. Void commands return null or undefined.

Keep the trusted origin, client ID, network and authenticated API calls in native code. Never return a token, sign-in link, signature or wallet secret to the WebView. The wrapper rejects unexpected response fields, but the native host must enforce this boundary before sending any data. Check permissions on the backend for each protected operation.

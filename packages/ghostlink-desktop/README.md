# @ghostdagger/ghostlink-desktop

Use this TypeScript client in the local UI of a Tauri v2 or Electron app. Users sign in or approve an order in their usual browser wallet. The [Rust client](../../crates/ghostlink-desktop/README.md) owns the browser handoff, loopback callback, session exchange and OS credential store. The UI receives progress, identity and order metadata. Sign-in grants no spending permission.

**Source preview.** The `0.1.0-beta.5` prerelease adds Core browser handoff helpers and Server desktop APIs. This private TypeScript bridge, the Rust client and native examples remain source-only.

Follow the [desktop integration guide](../../docs/integration/desktop.md) and build all components from [tested revision `19000ab`](https://github.com/ghostdagger-labs/ghostlink/tree/19000ab4d134b8866e04f883ec6c25aab8a14f1f) to reproduce the walkthrough. That checkout predates the version bump. The [published `0.1.0-beta.4` archives](../../docs/releases/0.1.0-beta.4-publication.md) lack its desktop APIs.

Both hosts need your HTTPS service and a supported extension in an external browser on the same computer. With Node 24 and pnpm 11.7.0 installed, run these commands from the repository root to build the TypeScript packages and UIs.

```sh
pnpm install --frozen-lockfile
pnpm build:desktop
```

Install stable Rust with Cargo and follow the [Tauri](../../examples/desktop/README.md) or [Electron](../../examples/electron/README.md) prerequisites to build and launch the native host. Begin with an unfunded Testnet 10 account. Review [desktop acceptance](../../docs/testing/desktop-acceptance.md) before planning distribution.

## Tauri v2

The [Tauri example](../../examples/desktop/README.md) enables `app.withGlobalTauri` for its local UI and restricts commands to the main window.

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
- Call `client.restoreSession()` at startup and when returning to the app for account access. A null result means signed out. A rejected promise leaves the session unresolved. For guest-only checkout, skip session restoration.
- Call `client.logout()` to revoke desktop access. If the app is offline, reconnect and call `restoreSession()` to complete pending revocation.

## Electron

Use `createElectronDesktopClient()` with the [sandboxed Electron preload and Rust helper](../../examples/electron/README.md). The renderer calls the same typed methods as Tauri. Keep the IPC sender checks, local-only renderer, CSP and fixed commands when adapting the host. Do not expose generic IPC, shell or HTTP methods.

## Guest orders

When the merchant has provisioned a native guest credential, call `client.startGuestPayment(orderId)` on a user action. Read `client.guestPaymentStatus(orderId)` and offer `client.copyGuestPaymentLink(orderId)` only for an existing pending link. The guest receipt has `kind: 'guest'` and omits account identity. Keep guest and account state separate. See the [guest protocol](../../docs/protocol/desktop-guest-v1.md) and [wallet eligibility checks](../../docs/protocol/desktop-wallets.md).

## Payment orders

Enable the [hosted payment service](../../docs/protocol/desktop-payments-v1.md) first. Call `client.startPayment(orderId)` on a signed-in user's explicit action. The backend resolves the order and sets the amount and destination. The first call can open the browser. Subsequent calls return the recorded order without issuing another link.

```ts
import type { DesktopClient } from '@ghostdagger/ghostlink-desktop';

// Call from the review button. Keep the original order ID for recovery.
export async function reviewOrder(client: DesktopClient, orderId: string) {
  const { payment, opened } = await client.startPayment(orderId);
  return { payment, opened, offerCopy: payment.status === 'pending' };
}

// Check the same order when returning to the app or recovering after restart.
export async function checkOrder(client: DesktopClient, orderId: string) {
  return client.paymentStatus(orderId);
}
```

On a separate user click, `client.copyPaymentLink(orderId)` can copy a pending link while the original native process still holds it. If the link is unavailable, check the original order. A null status result means this account has no matching order. Display every transaction ID for `submitted` as unverified. For `unknown`, check the wallet and network before attempting any further payment. Never resubmit automatically.

With [independent payment verification](../../docs/protocol/desktop-verification-v1.md), the receipt's optional `verification` field shows the server's latest observation. Show its status, time, depth and network transaction separately from the wallet report. A lost wallet report can coexist with a confirmed payment. On each protected request, the backend checks `getDesktopPaymentEntitlement` for an account order or `getDesktopGuestPaymentEntitlement` for a guest order. Never grant access from a cached receipt.

The optional account operations use Tauri commands `start_payment`, `payment_status` and `copy_payment_link` with `{ orderId }`. Guest operations use `start_guest_payment`, `guest_payment_status` and `copy_guest_payment_link`. Both sets return `{ payment, opened }`, `{ payment }` and a void result respectively. Private launch URLs stay in native memory and can only be copied through an explicit action.

## Other UI frameworks

`createGhostlinkDesktop(transport)` accepts a `DesktopTransport` implementing the same native operations. The Tauri adapter maps these to `login` with a progress channel, `session`, `copy_link`, `cancel_login` and `logout`. Successful login returns a read-only Ghostlink `AuthSession`. Progress contains only `opened` and `expiresAt`. Void commands return null or undefined.

Keep the trusted origin, client ID, network and authenticated API calls in native code. Never return a token, sign-in link, signature or wallet secret to the WebView. The wrapper rejects unexpected response fields, but the native host must enforce this boundary before sending any data. Check permissions on the backend for each protected operation.

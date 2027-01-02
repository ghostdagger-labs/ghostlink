# @ghostdagger/ghostlink-desktop

Use this TypeScript client in the local UI of a Tauri v2 or Electron app. Users sign in or approve an order in their usual browser wallet. The [Rust client](../../crates/ghostlink-desktop/README.md) owns the browser handoff, loopback callback, session exchange and OS credential store. The UI receives progress, identity and order metadata. Sign-in grants no spending permission.

**Source preview.** The `0.1.0-beta.5` prerelease adds Core browser handoff helpers and Server desktop APIs. This private TypeScript bridge, the Rust client and native examples remain source-only.

Follow the [desktop integration guide](../../docs/integration/desktop.md) and build all components from [tested revision `9ab2341`](https://github.com/ghostdagger-labs/ghostlink/tree/9ab2341c34b5236439eedc16c35f19b227fcf042) to reproduce the walkthrough. The [published `0.1.0-beta.4` archives](../../docs/releases/0.1.0-beta.4-publication.md) lack its desktop APIs.

Both hosts need your HTTPS service and a supported extension in an external browser on the same computer. With Node 24 and pnpm 11.7.0 installed, run these commands from the repository root to build the TypeScript packages and UIs.

```sh
pnpm install --frozen-lockfile
pnpm build:desktop
```

Install stable Rust with Cargo and follow the [Tauri](../../examples/desktop/README.md) or [Electron](../../examples/electron/README.md) prerequisites to build and launch the native host. Begin with an unfunded Testnet 10 account. Review [desktop acceptance](../../docs/testing/desktop-acceptance.md) before planning distribution.

## Reactive clients in the current checkout

Build the private package, Core and native host from the same revision. The new `GhostlinkClient` interface and IPC version check postdate npm beta.5. The published beta.5 React and Vue providers still require the web client. The providers in this checkout support both desktop hosts. After `pnpm build:desktop`, build your chosen framework package with `pnpm --filter @ghostdagger/ghostlink-vue build` or `pnpm --filter @ghostdagger/ghostlink-react build`.

| Environment | Factory | Import |
| --- | --- | --- |
| Web | `createGhostlink(config)` | `@ghostdagger/ghostlink-core` |
| Tauri v2 plugin | `createTauriClient({ plugin: true, core })` | `@ghostdagger/ghostlink-desktop/tauri` |
| Electron renderer | `createElectronClient()` | `@ghostdagger/ghostlink-desktop/electron` |
| Custom native host | `createDesktopClient(transport)` | `@ghostdagger/ghostlink-desktop` |

### Choose a host, then a UI

- **Tauri**. Register the [Rust plugin](../../crates/tauri-plugin-ghostlink/README.md) with the trusted client. Grant the local main webview `ghostlink:sign-in` for account access and opt into each payment path separately. Guest-only UIs need just `ghostlink:allow-desktop-capabilities` and `ghostlink:guest-payments`. Import `* as core` from `@tauri-apps/api/core` or omit `core` when the host enables the Tauri global. `plugin: true` selects `plugin:ghostlink|` commands. Both Tauri factories default to the original app-owned command names. Errors never trigger a retry in another namespace.
- **Electron**. Follow the [main and preload setup](electron/README.md) to bind one trusted window with `@ghostdagger/ghostlink-desktop/electron/main` and resolve `@ghostdagger/ghostlink-desktop/electron/preload` as its sandboxed preload. Keep both Node-only entry points out of the renderer. Use `createElectronClient()` in the local UI.
- **React or Vue**. Give one stable reactive client to [React](../ghostlink-react/README.md#desktop-source-preview) or [Vue](../ghostlink-vue/README.md#desktop-source-preview). `GhostlinkProvider` or the Vue plugin owns attachment. Render `GhostlinkConnectButton` and one `GhostlinkModal` for login, cancellation, session recovery and sign-out. Call `useDesktopGhostlink()` in a descendant to build order controls. The existing `useGhostlink()` hook, React children and Vue web slots keep their web types. The imperative factories below have a different lifecycle and cannot be passed to a provider.

### Custom UI

The root entry point also exports both renderer factories. Without a framework provider, subscribe and attach directly.

```ts
import type { GhostlinkClient } from '@ghostdagger/ghostlink-core';
import { createTauriClient } from '@ghostdagger/ghostlink-desktop/tauri';

function observe(client: GhostlinkClient, display: (label: string) => void) {
  const update = () => {
    const state = client.getSnapshot();
    display(state.initialization === 'ready'
      ? state.session?.address ?? 'Signed out'
      : state.initializationError?.message ?? 'Checking session…');
  };
  const unsubscribe = client.subscribe(update);
  const release = client.attach();
  update();
  return () => { unsubscribe(); release(); };
}

// With the plugin and app.withGlobalTauri enabled.
const client = createTauriClient({ plugin: true });
const stop = observe(client, label => { document.title = label; });
// Call stop() on unmount. Keep the same client across renders.
```

- Construction and server rendering are passive. In the local UI, the first attachment checks the host and restores the session. The last release cancels unfinished login and preserves an established native session. Use `destroy()` for permanent shutdown. The [example UI](../../examples/desktop/ui/main.js) manages its own focus and expiry checks and calls the controller directly without attaching.
- `open()` and `close()` control presentation. Call `login()` from a user action after a ready, signed-out check. Show `snapshot.waiting` while the user approves in the browser. `copyLink()` and `cancel()` apply to the pending login. Await the original promise even after requesting cancellation. After a failure call `restoreSession()` to resolve identity before retrying.
- `onAuthenticated()` observes fresh login only. `restoreSession()` resolves to void. Read `getSnapshot().session` only when initialization is ready. Use `disconnect()` to sign out. Retry pending revocation with `restoreSession()` after reconnecting. Handle `BUSY` by waiting for the pending action.
- For guest-first checkout use `{ restoreOnAttach: false }`. An attachment or explicit `checkCapabilities()` can discover guest support without opening the account keyring. Call `restoreSession()` only when the user chooses the account path.
- Check `client.capabilities.accountPayments` and `guestPayments` before offering checkout. The order methods below also work with the reactive client. `snapshot.accountPayment` and `snapshot.guestPayment` are independent display records. Save the original order ID and check its status after an interrupted handoff. Never start a payment in a subscriber or retry a send automatically.

### Native bridge contract

The first operation calls Tauri's `desktop_capabilities` or Electron's `ghostlinkDesktop.capabilities()`. Custom transports implement `capabilities()`. Return exactly `{ protocolVersion: 1, accountPayments: boolean, guestPayments: boolean }`. Version 1 requires the five login operations. Each enabled payment path requires start, status and copy methods. Advertise guest support only with a provisioned native credential. The flags describe the host. The merchant service, wallet and current entitlement still decide which actions are available. Missing or incompatible versions fail before account or order calls. The hosted HTTPS payloads are unchanged.

Reject with a bare fixed code from [the Rust client](../../crates/ghostlink-desktop/src/lib.rs) or a [host error code](src/errors.ts). The renderer maps codes to local messages. Catch `DesktopError` and use its inherited Core `code` for shared recovery and `desktopCode` for specifics such as `REVOCATION_PENDING` or `UNSUPPORTED_PROTOCOL`. Unknown host errors are redacted. Never include a URL, token or native exception in a rejection.

## Existing imperative clients

The original factories below retain their direct return values, progress callbacks, `logout()` and support for hosts without the version probe. They accept the previous fixed error messages. Choose one client per native host. To migrate, update the host and renderer together, observe progress through the snapshot, read the session after restoration and replace `logout()` with `disconnect()`.

### Tauri v2

The [Tauri example](../../examples/desktop/README.md) enables `app.withGlobalTauri` for its local UI and restricts commands to the main window.

```ts
import { createTauriDesktopClient } from '@ghostdagger/ghostlink-desktop';

// Omit the options for the original application-owned commands.
const client = createTauriDesktopClient({ plugin: true });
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

### Electron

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

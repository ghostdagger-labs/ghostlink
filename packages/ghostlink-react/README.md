# @ghostdagger/ghostlink-react

Native React 18.3/19 components for Ghostlink. Requires `@ghostdagger/ghostlink-core` and a configured authentication backend.

The hook and component render props expose the same read-only snapshot type, including nested session, wallet, error, and capability data. Use client methods to change state. Packaged declarations preserve hover documentation for lifecycle behavior and component props.

Start with the [complete React integration guide](https://github.com/ghostdagger-labs/ghostlink/blob/main/docs/integration/react.md) for copyable app and backend files, login, protected requests, session restoration, and logout.

```tsx
import { createGhostlink } from '@ghostdagger/ghostlink-core';
import { GhostlinkProvider, GhostlinkConnectButton, GhostlinkModal } from '@ghostdagger/ghostlink-react';
import '@ghostdagger/ghostlink-core/styles.css';
import '@ghostdagger/ghostlink-core/fonts.css';
import { useState } from 'react';
export function Login() {
  const [client] = useState(() => createGhostlink({ app: { name: 'Your dApp', url: 'https://app.example' } }));
  return <GhostlinkProvider client={client}>
    <GhostlinkConnectButton />
    <GhostlinkModal />
  </GhostlinkProvider>;
}
```

`useGhostlink()` returns `{ client, snapshot }`. The button and modal accept `theme` and a `variables` map for scoped `--ghostlink-*` overrides. Render-function children receive `snapshot` plus `open` for the button or `client` for the modal. Keep one modal per controller.

The provider initializes the client after mounting, even when you use only `useGhostlink()` and custom UI. It releases its attachment on cleanup and supports React Strict Mode's setup/cleanup replay. It never destroys an externally supplied client or signs out an established session. Keep the provider near the app root and use a stable client for its lifetime; use a new provider `key` to replace it deliberately. Ordinary rerenders must not create new clients.

Gate identity-dependent UI on `snapshot.initialization === 'ready'`. `idle` and `restoring` are unresolved; `error` exposes `snapshot.initializationError`, with retry through `client.restoreSession()`. A retained `snapshot.session` alone does not establish readiness. Button mounting has no initialization side effect; the standard button is disabled while the initial check is pending.

The creator owns final destruction. Normal provider cleanup releases active resources without needing `destroy()`; call it only when permanently retiring the instance, never from a reusable React effect cleanup. Imports, construction and server rendering are passive and safe without `window`/`document`. Create a separate client per SSR request; browser initialization runs after hydration.

Pre-release. The repository documents security, the proposed Kaspa authentication profile, theming and outstanding real-wallet acceptance. Generic compatibility signing does not claim wallet-side phishing resistance.

The [funded Kasten Testnet 10 checks](https://www.ghostlinksdk.com/docs/kasten) cover web payments. The [desktop preview](https://www.ghostlinksdk.com/docs/desktop-acceptance) still requires funded settlement tests, real platform acceptance and independent review. See the [compatibility record](https://github.com/ghostdagger-labs/ghostlink/blob/main/docs/testing/compatibility-v1.json).

## Desktop source preview

Build the framework package and [desktop integration](../ghostlink-desktop/README.md#reactive-clients-in-the-current-checkout) from one checkout. The published beta.5 provider only supports web clients. In a trusted local renderer, use the same components with either Tauri or Electron.

```tsx
import { useState } from 'react';
import { GhostlinkProvider, GhostlinkConnectButton, GhostlinkModal, useDesktopGhostlink } from '@ghostdagger/ghostlink-react';
import { createElectronClient } from '@ghostdagger/ghostlink-desktop/electron';
import '@ghostdagger/ghostlink-core/styles.css';

export function DesktopApp() {
  const [client] = useState(() => createElectronClient());
  return <GhostlinkProvider client={client}>
    <GhostlinkConnectButton />
    <GhostlinkModal />
    <Account />
  </GhostlinkProvider>;
}

function Account() {
  const { snapshot } = useDesktopGhostlink();
  return snapshot.initialization === 'ready' && snapshot.session
    ? <p>Signed in as {snapshot.session.address}</p> : null;
}
```

For Tauri, import `createTauriClient` from `@ghostdagger/ghostlink-desktop/tauri` and `* as core` from `@tauri-apps/api/core`. Use `createTauriClient({ plugin: true, core })` with the Rust plugin. The provider owns attachment. The optional `desktopContent` render prop on the button and modal receives `{ client, snapshot }`. Existing web children and `useGhostlink()` retain their web types.

For checkout, get `client` from the same hook. Check the corresponding capability and busy state. Start `client.startPayment(orderId)` only for a ready signed-in user or `client.startGuestPayment(orderId)` for a guest, each from a separate review button. For guest-first startup pass `{ restoreOnAttach: false }`. Handle failures and recheck the original order after interruptions. Each payment requires separate wallet approval and the server must check current entitlement for delivery.

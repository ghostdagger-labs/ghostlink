---
description: "Run a Tauri or Electron app with a Kaspa browser wallet, then add account or guest checkout and independent payment verification."
updated: '2027-01-02'
api:
  "@ghostdagger/ghostlink-core": ["openDesktopAuthorization", "openDesktopPayment", "openDesktopGuestPayment"]
  "@ghostdagger/ghostlink-server": ["createGhostlinkServer", "createNodeHandler", "DesktopPaymentConfig", "GhostlinkStorage", "createDesktopGuestCredential"]
  "@ghostdagger/ghostlink-desktop": ["createTauriDesktopClient", "createElectronDesktopClient"]
---
# Desktop SDK

Ghostlink opens the user's system browser so a wallet extension can sign a login challenge or approve a KAS payment. The user returns to the desktop app to see the result. **Signing in grants no spending authority.** Each payment needs its own wallet approval. Guest checkout skips sign-in entirely.

> [!NOTE]
> **Source preview.** The `0.1.0-beta.5` prerelease adds browser handoff helpers to Core and hosted desktop APIs to Server. The private TypeScript desktop bridge, Rust client and native host examples remain source-only. Every flow requires an HTTPS service you control. There is no standalone mode or production release.

Use [guided setup](/setup?platform=tauri) to select the host, framework and operations for your app. For a native Rust UI, use the [Rust client](../../crates/ghostlink-desktop/README.md) with the same HTTPS service and external browser. No renderer package is required.

## Run a Testnet 10 sign-in

Build the entire walkthrough from [tested revision `9ab2341`](https://github.com/ghostdagger-labs/ghostlink/tree/9ab2341c34b5236439eedc16c35f19b227fcf042). The checkout includes the Tauri plugin and reactive desktop clients for Vue and React. Some workspace versions match published packages with different APIs. Keep the native host, UI, approval page and backend on this revision.

Use Node 24, pnpm 11.7.0, stable Rust with Cargo, OpenSSL and a separate browser profile with an unfunded Testnet 10 wallet. For Tauri install the [platform prerequisites](https://v2.tauri.app/start/prerequisites/). Electron uses npm and a separate lockfile. Linux also needs D-Bus headers and a Secret Service provider.

```sh
git clone https://github.com/ghostdagger-labs/ghostlink.git
cd ghostlink
git switch --detach 9ab2341c34b5236439eedc16c35f19b227fcf042
pnpm install --frozen-lockfile
pnpm build:desktop
```

**Terminal 1.** Start the HTTPS service from the repository root and leave it running. These shell commands assume you already trust a local mkcert development CA. If you have a trusted localhost certificate and key, skip mkcert and use their paths.

```sh
mkdir -p .data/desktop
mkcert -cert-file .data/desktop/localhost.pem -key-file .data/desktop/localhost-key.pem localhost 127.0.0.1 ::1
GHOSTLINK_TLS_CERT=.data/desktop/localhost.pem \
GHOSTLINK_TLS_KEY=.data/desktop/localhost-key.pem \
pnpm dev:desktop:host
```

Open `https://localhost:3443/desktop` in the test browser profile before signing in. Without a launch link the page cannot start a request. Stop if the browser warns about the certificate. Trust configured for the native client does not establish browser trust.

**Terminal 2.** From the same checkout, choose one host. The examples share the client ID `ghostlink-desktop` and OS credential scope. Sign out and quit before switching.

| Host | Launch command |
| --- | --- |
| [Tauri v2](../../examples/desktop/README.md) | `pnpm dev:desktop` |
| [Electron](../../examples/electron/README.md) | `npm --prefix examples/electron ci` once, then `npm --prefix examples/electron start` |

1. Choose **Continue in browser**. Check the origin `https://localhost:3443`, app name and network. If the wallet is in another browser, use **Copy sign-in link** and paste it there on the same computer. Keep the link private.
2. Select a wallet, confirm the address and exact challenge, then sign. Choose **Deny** to verify the desktop stays signed out. Start again and choose **Approve sign-in** after signing.
3. Compare the address in the app and select **Test protected API**. Reopen the app to test restoration, then **Sign out**. The sign-in-only server loses its in-memory sessions when it stops.

KasWare, Kastle and Kasten have built-in adapters. Check [wallet eligibility](../protocol/desktop-wallets.md) for the specific operation, network, version and amount. Only KasWare is eligible on Testnet 11. To exercise simulated wallets without installing an extension, run `pnpm exec playwright install chromium` followed by `pnpm test:desktop`.

## What runs where

| Component | Responsibility |
| --- | --- |
| [Local UI](../../examples/desktop/ui/main.js) | Request fixed actions and display public session and receipt data. Keep arbitrary HTTP, shell and wallet RPC out of the bridge. |
| [Native host and Rust client](../../crates/ghostlink-desktop/README.md) | Open validated links from native code. Rust handles the login callback, code exchange and OS credential storage. Tauri embeds the client. Electron uses a Rust helper. |
| [Hosted page](../../examples/desktop/browser/main.ts) | Run Core in a top-level HTTPS tab. Use `openDesktopAuthorization()`, `openDesktopPayment()` or `openDesktopGuestPayment()` for the incoming request. Show the terms before each prompt. |
| [Merchant backend](../../examples/desktop/server.ts) | Verify proofs, issue sessions, resolve orders, check network evidence and authorize delivery. |

Register the native client on the backend. This example keeps sign-in available when you omit `payments`. Pass persistent storage and mount `handle` under `/auth/ghostlink`. Serve the approval page at `/desktop` on the same origin. The Rust client expects these paths.

<!-- docs-check: desktop-host.ts -->
```ts
import {
  createGhostlinkServer, createNodeHandler,
  type DesktopPaymentConfig, type GhostlinkStorage,
} from '@ghostdagger/ghostlink-server';

export function createDesktopService(storage: GhostlinkStorage, payments?: DesktopPaymentConfig) {
  const origin = 'https://localhost:3443';
  const clientId = 'ghostlink-desktop';
  const auth = createGhostlinkServer({
    origin, loginUri: origin + '/desktop', storage, networks: ['testnet-10'],
    desktop: { clients: [{ clientId, name: 'Ghostlink Desktop' }], payments },
  });
  return {
    auth,
    handle: createNodeHandler(auth),
    account: (request: Request) => auth.getDesktopSession(request, clientId),
  };
}
```

Use `account(request)` on protected native routes. Deny missing sessions and enforce your own permissions. Match the native build's `GHOSTLINK_ORIGIN`, `GHOSTLINK_NETWORK` and client ID to the registration. Keep the hosted page free of third-party scripts and analytics. See [registration, storage migrations and redirect checks](../protocol/desktop-authorization-v1.md).

The native app briefly listens on loopback for a one-time login code or denial with matching state. It redeems the code over HTTPS using S256 PKCE. The public client ID cannot authenticate the installed binary. Approve only requests initiated on this computer.

## Connect the desktop UI

The [desktop package](../../packages/ghostlink-desktop/README.md) supports plain TypeScript and the source versions of the Vue and React providers. Build the selected provider after `pnpm build:desktop`. Pass one stable reactive client to the provider and call `useDesktopGhostlink()` in a descendant. Wait for `initialization === 'ready'` before reading the session. For guest-first checkout use `restoreOnAttach: false`. The published beta.5 providers support web clients only.

| Host | Reactive client for a provider | Imperative client for custom controls |
| --- | --- | --- |
| [Tauri plugin](../../crates/tauri-plugin-ghostlink/README.md) | `createTauriClient({ plugin: true, core })` | `createTauriDesktopClient({ plugin: true, core })` |
| [Electron](../../packages/ghostlink-desktop/electron/README.md) | `createElectronClient()` | `createElectronDesktopClient()` |

For Tauri, import the `@tauri-apps/api/core` namespace as `core`, or omit it if the example's global Tauri API is enabled. Register the [native plugin](../../examples/desktop/src-tauri/src/main.rs) and grant only the required main webview permissions. Existing apps with their own command names can omit `plugin`. For Electron, keep [preload](../../packages/ghostlink-desktop/electron/preload.cjs) and main-process imports out of the renderer.

The following imperative example assumes the Tauri example's global API. In Electron use `createElectronDesktopClient()` instead.

<!-- docs-check: desktop-ui.ts -->
```ts
import { createTauriDesktopClient } from '@ghostdagger/ghostlink-desktop';

export const desktop = createTauriDesktopClient({ plugin: true });

// Call from a sign-in button after restoreSession() returned null.
export function signIn(hint: HTMLElement) {
  return desktop.login(({ opened, expiresAt }) => {
    const action = opened ? 'Continue in your browser.' : 'Copy the sign-in link.';
    hint.textContent = action + ' Link expires at ' + new Date(expiresAt).toLocaleTimeString();
  });
}

// On return or restart, read the original order without opening another prompt.
export async function checkOrder(orderId: string, mode: 'account' | 'guest') {
  const payment = mode === 'guest'
    ? await desktop.guestPaymentStatus(orderId)
    : await desktop.paymentStatus(orderId);
  if (!payment) return null;
  return {
    walletReport: payment.status,
    reportedIds: payment.transactionIds,
    networkCheck: payment.verification,
  };
}
```

For accounts, call `desktop.restoreSession()` at startup. A null result means signed out. If it rejects, hide protected content and offer a retry. The login promise resolves with the verified session. `opened` only describes the browser launch. Offer `desktop.copyLink()` and `desktop.cancel()` on explicit clicks while waiting. After cancellation, await the original promise.

Use `desktop.logout()` to revoke desktop access. Website logout and wallet disconnection leave the desktop session independent. After an offline logout, reconnect and retry restoration to finish revocation. If the credential store also failed, retry before quitting because an in-memory block cannot survive restart.

## Add checkout

The demo starts with login only. Restart the host with either the [account order settings](../../examples/desktop/README.md#review-an-order-on-testnet-10) or the [guest settings](../../examples/desktop/README.md#try-guest-checkout). Keep the resulting `.data/desktop/orders.sqlite` across restarts. For a no-funds walkthrough, choose **Review in browser**, inspect the full recipient, network, amount and fee, then **reject in the wallet**. Return to **Check status**.

| Mode | Merchant setup | User-initiated review |
| --- | --- | --- |
| [Account](../protocol/desktop-payments-v1.md) | `resolveOrder` checks ownership against the verified desktop session. | `desktop.startPayment(orderId)` |
| [Guest](../protocol/desktop-guest-v1.md) | Issue a per-order secret with `createDesktopGuestCredential()`. Deliver it securely to native code. Persist its hash and expiry for `resolveGuestOrder`. | `desktop.startGuestPayment(orderId)` |

Keep one unique order ID per invoice across restarts. The merchant fixes the network, recipient, exact bigint sompi amount and deadline. Only the first start can issue a link. If launch fails, offer `copyPaymentLink(orderId)` or `copyGuestPaymentLink(orderId)` on a click while the original link is pending. Keep guest credentials out of the renderer, URLs and logs. Guest receipts omit payer identity.

> [!WARNING]
> Wallet approval can sign and broadcast immediately. A lost response or `unknown` outcome may mean funds moved. Check the original order, wallet Activity and network. Never resend automatically. Even `submitted` and a list of transaction IDs are unverified wallet reports.

## Verify before granting access

Enable [independent verification](../protocol/desktop-verification-v1.md) **before creating orders**. Reserve a fresh merchant-controlled address per invoice, configure a trusted [Kaspa indexer](../protocol/kaspa-rest-source.md) and choose a positive blue score depth. Run `await auth.paymentVerification?.reconcileDue()` on a server schedule to check acceptance, exact sompi and depth. Status reads only retrieve the latest observation.

On every protected purchase request, require a current grant from `auth.getDesktopPaymentEntitlement` or `auth.getDesktopGuestPaymentEntitlement`. Deny access on missing, stale or conflicting evidence and during a reorganization. Use the grant's `idempotencyKey` in your own durable delivery ledger. A cached receipt cannot authorize fulfillment.

Before distributing an app, review the [security boundaries](../security/desktop-review.md) and [platform acceptance checklist](../testing/desktop-acceptance.md). Signed installation and updates, real wallet and OS coverage, funded desktop settlement and independent security review remain release gates.

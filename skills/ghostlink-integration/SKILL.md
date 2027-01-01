---
name: ghostlink-integration
description: Integrate or review Ghostlink Kaspa wallet login in TypeScript, Vue, React or Nuxt, and hosted wallet login, account payments, guest checkout and payment verification for Tauri or Electron.
---

# Ghostlink integration

Inspect the target app, package versions, server routes and authentication model. Identify whether the user wants a web session, desktop login, an account order, a guest order, or a combination. Preserve unrelated web flows. A connected wallet, a verified session, a wallet submission and permission to deliver a purchase are different states.

## Choose one compatible build

- **Web apps** use matching `@ghostdagger/ghostlink-core`, `@ghostdagger/ghostlink-server` and optional `@ghostdagger/ghostlink-vue` or `@ghostdagger/ghostlink-react` packages. The [web guides](https://www.ghostlinksdk.com/docs/installation.md) target the exact `0.1.0-beta.5` prerelease. Inspect installed declarations and check availability before changing dependencies.
- **Hosted desktop APIs** in the `0.1.0-beta.5` prerelease include Core's browser handoff helpers and Server's desktop authorization, order and verification APIs. The published `0.1.0-beta.4` archives lack these exports.
- **Complete desktop apps** require a hosted HTTPS service and system browser. Build Core, Server, the private `@ghostdagger/ghostlink-desktop` UI bridge, Rust client and host examples from one matching checkout. The [tested native walkthrough revision](https://github.com/ghostdagger-labs/ghostlink/tree/19000ab4d134b8866e04f883ec6c25aab8a14f1f) predates the version bump and includes desktop code despite its beta.4 workspace labels. Never substitute npm beta.4 for that source or assume a desktop npm or crates.io release. A standalone app without a backend is outside this preview.

Use the matching source checkout as the reference. From its root use Node 24, pnpm 11.7.0, stable Rust, OpenSSL and the host's native prerequisites. Run `pnpm install --frozen-lockfile` then `pnpm build:desktop` for desktop work. In another application, adapt the workspace packages together and use the path dependency in the matching host example. Verify actual dependency resolution, including the server's core dependency.

## Web login

Use the framework provider and one modal or a single attached headless controller. Authenticate only after the user reviews a fresh challenge. Render protected content only after session initialization succeeds. Use same-origin browser routes under `/auth/ghostlink` and the server's `getSession(request)` on every protected request. Enforce application permissions separately. Use persistent SQLite or migrate Postgres before serving traffic. Keep Node, the verifier and storage credentials out of browser bundles.

## Desktop with Vue or React in newer source checkouts

First verify that the checkout exports `useDesktopGhostlink()` and has `crates/tauri-plugin-ghostlink`. These features postdate the pinned walkthrough and npm beta.5. Build the chosen framework package after `pnpm build:desktop`. See `packages/ghostlink-desktop/README.md` in that checkout.

- For Tauri, follow `crates/tauri-plugin-ghostlink/README.md`. Grant the local main webview `ghostlink:sign-in`, opt into each payment set in Rust and permissions, and use `createTauriClient({ plugin: true, core })` from `@ghostdagger/ghostlink-desktop/tauri` with the `@tauri-apps/api/core` module. The default command names are for app-owned hosts.
- For Electron, follow `packages/ghostlink-desktop/electron/README.md`. Use the desktop package's `/electron/main` and `/electron/preload` entry points only in their respective processes. Use `createElectronClient()` from `@ghostdagger/ghostlink-desktop/electron` in the isolated renderer.
- Use one stable reactive client with the existing provider or Vue plugin, connect button and modal. Read `useDesktopGhostlink()` in a descendant. Preserve web `useGhostlink()` call sites. Reactive `restoreSession()` resolves to void. Read the snapshot (Vue `snapshot.value`) only at ready for identity. Use `disconnect()` for logout. For guest-first checkout set `restoreOnAttach: false`. Check capabilities and start orders only from user actions. Keep the same service, consent, recovery and fulfillment checks below.

## Hosted desktop integration

Start with the [desktop walkthrough](https://www.ghostlinksdk.com/docs/desktop.md) or its local copy in `docs/integration/desktop.md`. Read the relevant implementation files below in the Ghostlink checkout. If working from a standalone copy of this skill, resolve those paths from the linked source revision. The [documentation index](https://www.ghostlinksdk.com/llms.txt) lists the current Markdown guides.

1. **Host.** Start with `examples/desktop/README.md` for Tauri or `examples/electron/README.md` for Electron. The pinned walkthrough uses the imperative `createTauriDesktopClient()` or `createElectronDesktopClient()` in the local UI. The Rust client owns the trusted origin, client ID, network, callback, PKCE, OS credentials and authenticated HTTP. Retain the local-only permissions and fixed IPC methods. Never expose a raw URL opener, arbitrary request method, launch links or credentials to the renderer.
2. **Service.** Adapt `examples/desktop/server.ts` and `examples/desktop/browser/`. Register the client under `desktop.clients` in `createGhostlinkServer()`. Configure `desktop.payments` only for checkout. Serve the top-level approval page at `/desktop` on the same HTTPS origin as the auth endpoints. Keep the default paths for the Rust client. The extension runs there. Preserve the SDK's origin, CSRF, state and one-use checks.
3. **Sign-in.** Follow `docs/protocol/desktop-authorization-v1.md`. Use `restoreSession()` on the account path. With the imperative API, null means signed out and failure means unresolved. Start `login()` from user input. Use `openDesktopAuthorization()` in the browser for the fresh signature and explicit app consent. Await completion even after `cancel()`. Check `getDesktopSession(request, clientId)` on protected account routes. Retry unfinished revocation after reconnecting. Website logout and desktop logout are separate.
4. **Orders.** Follow the table below. Persist one stable order ID. Resolve terms on the merchant backend with exact bigint sompi, recipient, network, owner and expiry. Pass only the order ID from the UI. Check `desktopWalletEligibility` for the operation, network and amount. Require a separate review and explicit wallet approval for each send. Never request a seed phrase, automate a wallet approval or initiate a live payment as a test.

| Path | Merchant resolver | Local UI | Hosted browser |
| --- | --- | --- | --- |
| Account | `resolveOrder` checks the verified account | `startPayment`, `paymentStatus` | `openDesktopPayment()` |
| Guest | `resolveGuestOrder` returns terms and the token hash | `startGuestPayment`, `guestPaymentStatus` | `openDesktopGuestPayment()` |

See `docs/protocol/desktop-payments-v1.md` and `docs/protocol/desktop-guest-v1.md`. Guest checkout needs no login. Use `createDesktopGuestCredential()` on the merchant server, persist the hash and expiry, and deliver the token privately to the native host. Do not put it in URLs, UI state or logs. Keep guest requests separate from account credentials.

Keep both resolvers read-only. Return only documented fields. Never spread a database row into a resolver result. `resolveGuestOrder({ clientId, orderId, network })` returns `{ network, toAddress, amountSompi, expiresAt?, tokenHash, tokenExpiresAt }` or null. Ghostlink checks the guest credential and expiry. Keep the terms and digest available after purchase. Plan for credential expiry separately from invoice expiry. Both timestamps use Unix milliseconds.

The Electron example loads one demo credential at startup. Implement private provisioning and a narrow native action for protected content in your app. The sample does not provide a playback API. Rust `get_guest` reads bounded JSON.

## Recovery and delivery

- Lost response, rejection or uncertain broadcast? Read the original order. Retain all transaction IDs. Use `copyPaymentLink` or `copyGuestPaymentLink` only while the original pending link remains in native memory. Reconcile claimed or uncertain orders. Never automatically resend, issue a replacement order or unlock from a wallet report.
- For fulfillment follow `docs/protocol/desktop-verification-v1.md`. Before issuing orders, reserve a fresh merchant address per invoice, configure an independent trusted history source and a positive confirmation depth, and run `paymentVerification.reconcileDue()` on a supervised server worker. Status reads do not reconcile. Orders created without verification cannot gain grants later.
- Bind each protected resource to its server-side order. Check `getDesktopPaymentEntitlement(request, clientId, orderId)` or `getDesktopGuestPaymentEntitlement(request, clientId, orderId, network)` on every access. Deny missing, stale, conflicted or unavailable evidence. Deduplicate external delivery durably with the grant's idempotency key. Keep secrets, full handoff URLs and headers out of diagnostics.

### Newer server checkouts

Inspect the installed declarations first. Published beta.5 and the pinned walkthrough use fixed polling and the original guest credential. In newer checkouts:

- If `DesktopSettlementPolicy` exists, keep fixed polling unless the merchant has chosen the risk windows and depths. Follow `docs/protocol/desktop-verification-v1.md` for the storage migration, supervised batches and rollback. Check server entitlement even for settled orders. Never increase freshness to hide an outage.
- If `DesktopGuestOrder.originalTokenHash` exists, use it only for a merchant-authorized read-only replacement after an independent ownership check. Store the first digest and the new credential digest separately. Follow `docs/protocol/desktop-guest-v1.md`. Recovery cannot initiate another payment.
- Keep the Rust runtime alive during cleanup. Retry unresolved logout after unlocking the credential store. Verify interruption, conflicting observations, missed reports, revoked guest credentials and duplicate fulfillment with fixtures.

## Verify changes

Run the target app's typecheck and tests. In the source checkout use `pnpm exec playwright install chromium` then `pnpm test:desktop` after the desktop build. For Electron run `npm --prefix examples/electron ci`, `npm --prefix examples/electron test` and `npm --prefix examples/electron run smoke` with a display. Exercise denial, cancellation, restart, credential isolation, lost reports, stale observations and duplicate delivery with fixtures. Identify mocked checks separately from real wallet, signed install and independent security acceptance. Report outstanding release gates from `docs/testing/desktop-acceptance.md`.

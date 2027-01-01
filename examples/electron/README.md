# Ghostlink Desktop for Electron

Run the shared desktop UI in Electron with a local Rust helper. The helper signs in through the system browser, retains credentials in the OS keyring and requests a separate wallet approval for each order. Guest checkout works without a sign-in. All flows require the hosted HTTPS application. This source preview does not include an installer or a standalone wallet.

## Build and test

Use Node 24 with npm, pnpm 11.7.0, stable Rust with Cargo and OpenSSL. On Linux install Electron's desktop prerequisites, D-Bus headers and a Secret Service provider. Run these commands at the repository root. The example has its own npm lockfile and Cargo project.

```sh
pnpm install --frozen-lockfile
pnpm build:desktop
npm --prefix examples/electron ci
npm --prefix examples/electron test
npm --prefix examples/electron run smoke
```

The Rust tests check the helper's behavior after the host closes its pipe. The Node tests use temporary HTTPS and loopback sockets to exercise the IPC boundary, sign-in, PKCE, cancellation, protected requests, guest and account orders, and copying only while an order is pending. The smoke test requires a graphical login session. It opens a hidden Electron window with a temporary profile, loads the compiled renderer and checks isolation, real IPC and cancellation across a reload. Electron downloads its pinned runtime on first use. The Node and smoke suites run a separate test executable with simulated browser and clipboard actions and in-memory credentials. No wallet or funds are required.

## Run against the local service

Follow the [desktop HTTPS setup](../desktop/README.md#run-the-app-with-your-own-test-wallet) to provide a trusted certificate and start `pnpm dev:desktop:host`. In another terminal run the following command **instead of launching Tauri**. Both samples use the same desktop client ID and OS credential scope. Run one at a time and sign out before switching hosts.

```sh
npm --prefix examples/electron start
```

The command builds the Rust binary, then starts Electron. The build reads `GHOSTLINK_CLIENT_ID`, `GHOSTLINK_ORIGIN` and `GHOSTLINK_NETWORK`. They default to `ghostlink-desktop`, `https://localhost:3443` and `testnet-10`. Keep the client registration on the HTTPS service in sync. Debug builds accept `GHOSTLINK_DEV_CA` as an absolute path to a development CA's public PEM for loopback only. The external browser must trust the site separately.

- **Sign in** with a Testnet 10 account in the system browser. If the browser has no wallet, copy the pending link into a browser on the same computer. Keep the link private. Cancel or decline to test recovery. After sign-in, try **Test protected API** and **Sign out**.
- **Payment orders** uses the [account order walkthrough](../desktop/README.md#review-an-order-on-testnet-10). Use an unfunded test wallet and reject the prompt. Check the original order ID again to see the receipt. A wallet submission alone cannot authorize fulfillment.
- **Guest checkout** appears when the demo receives a merchant-issued 64-character lowercase hex `GHOSTLINK_GUEST_TOKEN` in the native app's environment. Configure the corresponding order and `GHOSTLINK_GUEST_TOKEN_HASH` on the [guest checkout walkthrough](../desktop/README.md#try-guest-checkout). Supply the original secret only to the app. Keep it out of command arguments, source, renderer state and logs. Replace environment-based provisioning with a per-order native credential delivery mechanism in deployed apps.

## Reuse the bridge

Follow the [Electron SDK guide](../../packages/ghostlink-desktop/electron/README.md) to use the same package in your own application.

1. Build the trusted [local UI](../desktop/ui/main.js) with `createElectronClient()` from the [matching source checkout](../../packages/ghostlink-desktop/README.md#reactive-clients-in-the-current-checkout). The [sandboxed preload](../../packages/ghostlink-desktop/electron/preload.cjs) exposes only `window.ghostlinkDesktop` methods. The controller checks IPC compatibility before session or order calls. No raw IPC object, general HTTP command or URL opener is available.
2. Use [the window setup](window.cjs) before app readiness to register the custom scheme. A dedicated in-memory session serves only a fixed map of compiled HTML, JS and CSS files. A restrictive CSP, denied permissions, blocked navigation, disabled webviews and denied new windows keep hosted wallet pages out of Electron. See Electron's [security checklist](https://www.electronjs.org/docs/latest/tutorial/security), [protocol API](https://www.electronjs.org/docs/latest/api/protocol) and [context bridge](https://www.electronjs.org/docs/latest/api/context-bridge).
3. The [main process](main.cjs) calls `bindElectronHost()` for one local window. The [package resolver](bridge.cjs) uses the same SDK entry points in development and in the ASAR. The bridge checks the sender, frame, origin, URL and arguments and projects public fields before replying. The [Rust command loop](../../packages/ghostlink-desktop/electron/native/host.rs) accepts bounded JSON lines over private child-process pipes. Only cancellation and link copy may interrupt a pending sign-in. Closing the pipe cancels the wait.
4. The [production-path helper](native/src/main.rs) uses the [Rust desktop client](../../crates/ghostlink-desktop/README.md). Sign-in credentials, PKCE and private links stay native. The optional guest secret is removed from the app environment and sent once through the private pipe. The browser link is never returned to Electron. The clipboard is shared OS state, so copy only on explicit action.
5. For packaged apps the helper lives directly under `process.resourcesPath`. The main process verifies its SHA-256 against the value in the archive before starting it. A missing or mismatched helper stops startup. Run `pnpm check:desktop:distribution` from the repository root to exercise the release helper, bundled UI, archive inventory and fuse settings. The [acceptance guide](../../docs/testing/desktop-acceptance.md) explains the inert origin and signing requirements.

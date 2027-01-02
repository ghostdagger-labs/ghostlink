# Sign in from Tauri through a browser wallet

This source preview has two independent processes. A Tauri v2 app opens the system browser. An HTTPS service displays wallet selection, verifies a fresh Kaspa login and asks for separate consent. The desktop app listens briefly on loopback to receive a one-time code. In a deployed integration, the app developer hosts the HTTPS service. Here you run it locally for development.

The sample uses **Testnet 10**. Sign-in is enabled by default. Payment requests require an explicitly configured order and a separate wallet approval. The test suite and rejection walkthrough need no funds. Standalone operation remains [deferred](../../docs/roadmap/desktop.md).

## Build and test

The current [local UI](ui/main.js) uses the [reactive desktop client](../../packages/ghostlink-desktop/README.md#reactive-clients-in-the-current-checkout). It sets `plugin: true` for the [Tauri plugin](../../crates/tauri-plugin-ghostlink/README.md). Grant `ghostlink:sign-in` to the local main webview. Add `ghostlink:account-payments` and `ghostlink:guest-payments` only alongside the corresponding native configuration. Keep all desktop commands unavailable to remote content.

Use one matching source checkout for Core, Server, the private TypeScript desktop bridge, Rust client and host examples. The [tested walkthrough](../../docs/integration/desktop.md#run-a-testnet-10-sign-in) pins [revision `e4b68b6`](https://github.com/ghostdagger-labs/ghostlink/tree/e4b68b6c7a4caeb11d9343d0091b9dee0d4b6c53). The `0.1.0-beta.5` prerelease adds the browser and server parts of the handoff to the web SDK. The published `0.1.0-beta.4` packages lack them.

Run from the repository root with Node 24, pnpm 11.7.0, current stable Rust with Cargo, OpenSSL and the [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/). Linux also needs D-Bus headers and a Secret Service provider for the app's credential store.

```sh
pnpm install --frozen-lockfile
pnpm build:desktop
pnpm exec playwright install chromium
pnpm test:desktop
cargo test --locked --manifest-path examples/desktop/src-tauri/Cargo.toml
cargo test --locked --manifest-path crates/tauri-plugin-ghostlink/Cargo.toml --target-dir examples/desktop/src-tauri/target
```

See [desktop acceptance](../../docs/testing/desktop-acceptance.md) for the isolated OS credential probe, preview bundles and release requirements. The Tauri tests check the compiled permission grants for the local main window and rejection of other windows and remote origins.

The automated suite runs Rust unit tests and a native client against a temporary HTTPS server in Chromium. It exercises three simulated wallet providers, denial before and after signing, session restoration, a protected request and logout. A separate test runs the bundled desktop UI in Chromium with simulated Tauri commands, including browser launch failure, copy, cancel and retry. The suite uses in-memory credentials and trusts the temporary certificate only in test processes. It leaves system certificate trust and personal browser profiles alone.

The payment tests simulate wallet sends, denial, rejection, interrupted requests, lost reporting and replay. To add a real extension run, provide the approved [Kasten 0.3.0 ZIP](../../docs/releases/0.1.0-beta.4-publication.md). The test checks its SHA-256, creates a disposable wallet in a fresh profile, signs in on Testnet 10, rejects an account payment, signs out and rejects a guest payment. It requires an empty wallet and disabled payment approval. Both links must resist replay and neither order may grant access. Run it during an active desktop session. Kasten can lock the disposable wallet if Chromium reports the system is idle.

```sh
KASTEN_RELEASE_ZIP=/absolute/path/to/kasten-chrome-0.3.0.zip pnpm test:desktop
```

## Run the app with your own test wallet

1. Have a browser extension ready on Testnet 10. Use a separate development profile with a test account.
2. Provide a locally trusted certificate for `localhost`. If you already trust a local mkcert development CA, you can create a certificate in the ignored `.data` directory.

   ```sh
   mkdir -p .data/desktop
   mkcert -cert-file .data/desktop/localhost.pem -key-file .data/desktop/localhost-key.pem localhost 127.0.0.1 ::1
   ```

3. Start the HTTPS service in one terminal. Adjust the paths for your certificate and private key.

   ```sh
   GHOSTLINK_TLS_CERT=.data/desktop/localhost.pem \
   GHOSTLINK_TLS_KEY=.data/desktop/localhost-key.pem \
   pnpm dev:desktop:host
   ```

4. Open `https://localhost:3443/desktop` in the intended browser profile first. An unavailable request without a sign-in link is expected. Stop on any certificate warning and fix trust before using the wallet. Run `pnpm dev:desktop` in another terminal. This builds and runs the native app. Keep the host running while testing. Its in-memory SQLite database resets on restart.
5. Click **Continue in browser**. Check the site is `https://localhost:3443` and the app is Ghostlink Desktop. **Copy sign-in link** lets you continue in another browser on the same computer. Keep the link private. Opening `/desktop` directly or refreshing the page requires a new request.
6. Select the wallet, review the full address and login message, then sign. Try **Deny** first. The app should stay signed out. Start again and choose **Approve sign-in**. Compare the address in the app and click **Test protected API**.
7. Quit and reopen the app with the server still running. Check that the session restores. **Sign out** and reopen to verify revocation. If the server was unreachable during logout, reconnect and retry to finish revocation.

The native app reads `GHOSTLINK_ORIGIN` and `GHOSTLINK_NETWORK` at compile time, defaulting to `https://localhost:3443` and `testnet-10`. Its client ID is `ghostlink-desktop`. For a debug build on loopback, `GHOSTLINK_DEV_CA` can point to an absolute path to the development CA's public PEM certificate. The browser must still trust the site. Never supply the CA private key.

## Review an order on Testnet 10

For a rejection walkthrough, use an unfunded Testnet 10 wallet. Set `TEST_PAYER` to its full public address and `TEST_RECIPIENT` to a Testnet 10 receiving address you control. Start the HTTPS service with one example order in place of the sign-in-only command above.

```sh
GHOSTLINK_TLS_CERT=.data/desktop/localhost.pem \
GHOSTLINK_TLS_KEY=.data/desktop/localhost-key.pem \
GHOSTLINK_ORDER_ID=example-001 \
GHOSTLINK_ORDER_FROM="$TEST_PAYER" \
GHOSTLINK_ORDER_TO="$TEST_RECIPIENT" \
GHOSTLINK_ORDER_KAS=0.01 \
pnpm dev:desktop:host
```

1. Sign in with the payer address. Select **Payment orders**, enter `example-001` and select **Review in browser**. The server supplies the payment terms. Check the app, order, network, full addresses, KAS and sompi.
2. Choose the payer's wallet and select **Continue in wallet**. Check the details in the wallet and **reject** for this walkthrough. Approving a funded transaction would sign and broadcast it.
3. Return to the desktop app and select **Check status**. A wallet rejection should read **Wallet declined**. Restart the desktop app and check the same order. A repeat review returns the receipt. There is no second wallet prompt.

The example uses `.data/desktop/orders.sqlite` when payments are configured. Keep this file across restarts to retain sessions, order history and duplicate protection. Changing the environment does not change an existing order. The initial link lasts at most five minutes. If your browser fails to launch, use **Copy payment link** while the original native app is running. Treat an unknown outcome as potentially sent. A submitted receipt alone cannot establish payment. See [receipt states and recovery](../../docs/protocol/desktop-payments-v1.md).

## Check the payment independently

Choose a new order ID and a fresh merchant-controlled receiving address. Set `TEST_INDEXER` to the canonical HTTPS origin of a [trusted Testnet 10 indexer](../../docs/protocol/kaspa-rest-source.md) with complete address history. Set `TEST_DEPTH` to a positive integer under your [confirmation policy](../../docs/protocol/desktop-verification-v1.md). Add both settings to the order command above or export them before launching the host.

```sh
export GHOSTLINK_KASPA_REST_ORIGIN="$TEST_INDEXER"
export GHOSTLINK_REQUIRED_BLUE_SCORE_DEPTH="$TEST_DEPTH"
```

The host checks the address before issuing a link and runs the verification worker in the background. If the indexer fails or disagrees with its own history count, the host refuses to start that order. Existing orders keep their original policy. In the unfunded walkthrough, rejecting the wallet prompt leaves the independent result pending. **Check status** reads the server's last observation. It never sends again.

The example protects `GET /api/orders/{orderId}/entitlement` with the native bearer credential. Access requires a current confirmation for the signed-in account. `pnpm test:desktop` exercises both denial and access with simulated evidence, including an interrupted wallet report. See the [server integration guide](../../docs/protocol/desktop-verification-v1.md#read-the-result-and-gate-access) before connecting fulfillment.

## Try guest checkout

Guest checkout lets a customer approve a single order without a sign-in. Complete the HTTPS setup and build the desktop UI first. Use a new order ID and an unfunded Testnet 10 wallet. The same host service works with the [Electron example](../electron/README.md).

In the **native app terminal** at the repository root, generate a disposable secret in a shell variable. Run these commands in a private shell with tracing disabled. Only the digest is printed.

```sh
guest_secret=$(openssl rand -hex 32)
printf %s "$guest_secret" | node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { desktopGuestTokenHash } from "./packages/ghostlink-server/dist/index.js";
  console.log(desktopGuestTokenHash(readFileSync(0, "utf8")));
'
```

In the **server terminal**, set `TEST_GUEST_HASH` to the printed digest and `TEST_RECIPIENT` to a Testnet 10 receiving address you control. Leave `GHOSTLINK_ORDER_FROM` unset. Start the host in place of the account checkout command.

```sh
GHOSTLINK_TLS_CERT=.data/desktop/localhost.pem \
GHOSTLINK_TLS_KEY=.data/desktop/localhost-key.pem \
GHOSTLINK_ORDER_ID=guest-001 \
GHOSTLINK_ORDER_TO="$TEST_RECIPIENT" \
GHOSTLINK_ORDER_KAS=0.01 \
GHOSTLINK_GUEST_TOKEN_HASH="$TEST_GUEST_HASH" \
pnpm dev:desktop:host
```

Return to the **native app terminal**. For Tauri on macOS or Linux with Cargo's default target directory, use the following commands. For Electron, build the [native helper](../electron/README.md) first and launch `GHOSTLINK_GUEST_TOKEN="$guest_secret" ./examples/electron/node_modules/.bin/electron examples/electron` in place of the Tauri executable.

```sh
cargo build --locked --manifest-path examples/desktop/src-tauri/Cargo.toml
GHOSTLINK_GUEST_TOKEN="$guest_secret" ./examples/desktop/src-tauri/target/debug/ghostlink-desktop-example
unset guest_secret
```

Choose **Guest checkout**, enter `guest-001` and review it in the browser. Check the account shown after connecting the wallet, recipient, amount and network. Reject in the extension and check the order again. No login signature or OS credential-store access is needed for this path. With guest provisioning enabled, account restoration waits until the user chooses the account option.

The example gives the credential one hour from host startup. A restart resets this demo deadline. Keep the original credential to recover an existing receipt. Use a new order and secret for another attempt. Deployed applications need persistent expiry, revocation and secure provisioning through the [merchant integration](../../docs/protocol/desktop-guest-v1.md). The environment variable is for local development only.

## Adapt this example

- [server.ts](server.ts) serves the hosted page at `/desktop`, mounts the Ghostlink endpoints, sets security headers and authorizes `/api/private`. Replace the example server with your own HTTPS application and persistent storage. Follow the [registration and migration guide](../../docs/protocol/desktop-authorization-v1.md).
- [browser/main.ts](browser/main.ts) uses `openDesktopAuthorization()` from Ghostlink Core. Keep the page top-level and the wallet and approval actions separate.
- [src-tauri/src/main.rs](src-tauri/src/main.rs) uses the [Rust client](../../crates/ghostlink-desktop/README.md) to own the credentials and make authenticated API requests. Register only the native actions your local window needs.
- [ui/main.js](ui/main.js) uses the [TypeScript desktop wrapper](../../packages/ghostlink-desktop/README.md). The WebView receives session metadata and progress. All desktop components in this example build from the workspace.

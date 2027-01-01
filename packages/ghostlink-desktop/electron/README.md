# Electron integration

This source preview adds two privileged entry points to the private [desktop package](../README.md). Build the renderer, helper, Core and hosted HTTPS service from one revision. The published web SDK does not include this host.

| Process | Entry point | Responsibility |
| --- | --- | --- |
| Main | `@ghostdagger/ghostlink-desktop/electron/main` | Verify and start the helper, restrict IPC to one app document and own cleanup |
| Sandboxed preload | `@ghostdagger/ghostlink-desktop/electron/preload` | Expose fixed methods on `window.ghostlinkDesktop` |
| Renderer | `@ghostdagger/ghostlink-desktop/electron` | Use `createElectronClient()` with your UI |
| Rust helper | [host.rs](native/host.rs) and [system.rs](native/system.rs) | Own HTTPS requests, callback, system browser, OS credentials and clipboard |

## Build the native helper

Start with the [example Cargo manifest](../../../examples/electron/native/Cargo.toml), [lockfile](../../../examples/electron/native/Cargo.lock) and [main function](../../../examples/electron/native/src/main.rs). Keep the path dependency on the matching [Rust client](../../../crates/ghostlink-desktop/README.md). Include the two modules above as siblings in your Rust binary. The paths in the example are relative to its source directory. Set your registered client ID, exact HTTPS origin and network at build time.

```sh
GHOSTLINK_CLIENT_ID=music-desktop \
GHOSTLINK_ORIGIN=https://music.example \
GHOSTLINK_NETWORK=testnet-10 \
cargo build --locked --release --manifest-path examples/electron/native/Cargo.toml
```

Use your own registered values. Pass `None` as the final argument of `host::serve` in an app that does not use the example's protected account check. The helper requires a single running app instance. Use Electron's single-instance lock. Do not enable the fixture feature or a development certificate in a distributed build.

Place the final helper directly under `process.resourcesPath`, outside the ASAR. The main entry point exports its platform filename as `helperName`. Verify your publisher signature, calculate the lowercase SHA-256 **after** any signing changes and pin it in your protected application bundle. Keep the installation directory protected against replacement. See [the packaging rehearsal](../../../examples/electron/package-preview.mjs) and [distribution checklist](../../../docs/testing/desktop-acceptance.md) for the remaining signing and acceptance work.

## Bind the main window

Register a custom scheme as standard and secure before Electron is ready. Serve only an allowlist of local bundled assets on an isolated session. Use a restrictive CSP, deny other requests, permissions, downloads and popups, and block navigation away from the entry document. The [working example](../../../examples/electron/window.cjs) shows these steps. Review [Electron's security guidance](https://www.electronjs.org/docs/latest/tutorial/security).

Use these imports in the **main process** once the desktop package is available to your application. The [source example](../../../examples/electron/bridge.cjs) resolves the same package exports directly from the checkout. Keep the CommonJS preload as a [single sandbox script](https://www.electronjs.org/docs/latest/tutorial/sandbox#preload-scripts). Resolve its absolute path without executing it in the main process.

```js
const { ipcMain } = require('electron');
const { bindElectronHost } = require('@ghostdagger/ghostlink-desktop/electron/main');
const preload = require.resolve('@ghostdagger/ghostlink-desktop/electron/preload');

// Supply this object as BrowserWindow's webPreferences along with your local session.
const webPreferences = {
  preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
  nodeIntegrationInSubFrames: false, webSecurity: true, webviewTag: false,
};

// Call after installing the window's navigation policy, before the first load.
async function loadMusicWindow(win, helperSha256, guestToken) {
  const documentUrl = 'music-app://desktop/index.html';
  const dispose = bindElectronHost({
    ipcMain, webContents: win.webContents, documentUrl,
    resourcesPath: process.resourcesPath, helperSha256, guestToken,
  });
  try {
    await win.loadURL(documentUrl);
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
```

The main process registers one set of fixed channels. Bind one trusted window at a time. Use the exact canonical URL without credentials, port, query or fragment. A browser history change that alters this URL blocks subsequent calls. The host checks the window, current main frame, origin and URL on requests, progress and results. The returned cleanup function is idempotent. Closing the window or losing its renderer also removes the handlers and closes the helper pipe, which cancels an unfinished sign-in. An established session survives window cleanup. Use `disconnect()` to revoke it.

When the renderer reloads, the main process discards replies destined for the prior document and requests cancellation of its pending login. The replacement UI should recheck the session and original orders. If the host is still completing cancellation, wait for the pending work to finish before retrying a read. Closing the helper pipe also suppresses new browser or clipboard actions once the helper observes disconnection. A closure cannot recall a copied URL or reverse a wallet transaction.

The optional `guestToken` must come privately from the merchant service to the trusted main process. Supply a 64-character lowercase hex credential once when binding. Omit it for account-only use. The helper receives it over a private pipe and keeps it in memory. On restart, provide the original, still-valid credential through the trusted host and query the original order ID. A lost or revoked guest credential needs merchant-assisted recovery. Never pass it through renderer state, URLs, logs, command arguments or preload arguments.

## Use the renderer

```ts
import { createElectronClient } from '@ghostdagger/ghostlink-desktop/electron';

const desktop = createElectronClient();
const release = desktop.attach();
// Observe desktop.getSnapshot() via subscribe() and call release() on unmount.
```

When using a framework provider that owns attachment, let the provider attach and release the client. For guest-first checkout use `{ restoreOnAttach: false }` and check the account only after the user chooses sign-in. The [desktop client guide](../README.md#reactive-clients-in-the-current-checkout) covers session checks and cancellation. A login grants no spending authority. Each payment needs separate user approval. Resolve the original order on the server and require a current server entitlement before delivery.

The example's **Test protected API** button is optional. It requires `enableAccountCheck: true` in the main binding, `additionalArguments: ['--ghostlink-account-check']` in the window preferences and a fixed trusted path in Rust. The helper checks that the returned account ID matches the current session. No renderer caller can select a path or send an arbitrary HTTP request.

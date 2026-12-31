# @ghostdagger/ghostlink-desktop

Private workspace preview for a desktop WebView. The [Rust client](../../crates/ghostlink-desktop) owns the browser handoff, loopback callback, session exchange and OS credential store. This package returns public identity metadata and supports sign-in only.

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

## Other UI frameworks

`createGhostlinkDesktop(transport)` accepts a `DesktopTransport` implementing the same native operations. The Tauri adapter maps these to `login` with a progress channel, `session`, `copy_link`, `cancel_login` and `logout`. Successful login returns a read-only Ghostlink `AuthSession`. Progress contains only `opened` and `expiresAt`. Void commands return null or undefined.

Keep the trusted origin, client ID, network and authenticated API calls in native code. Never return a token, sign-in link, signature or wallet secret to the WebView. The wrapper rejects unexpected response fields, but the native host must enforce this boundary before sending any data. Check permissions on the backend for each protected operation.

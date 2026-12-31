# Ghostlink desktop client for Rust

This local crate handles sign-in through a hosted Ghostlink approval page and a loopback callback. It requires a Tokio runtime with I/O and timers enabled. See the [Tauri example](../../examples/desktop/README.md) for a complete app and local HTTPS setup. This version supports sign-in only.

Create one client in the native process and share its clones. Use the registered desktop client ID and exact public HTTPS origin, without a trailing slash. The browser page lives at `/desktop` and the native endpoints at `/auth/ghostlink/desktop`.

```rust
use ghostlink_desktop::{AuthSession, DesktopClient};

fn client() -> ghostlink_desktop::Result<DesktopClient> {
    DesktopClient::new("https://app.example", "ghostlink-desktop", "testnet-10")
}

async fn sign_in(
    client: &DesktopClient,
    open_in_browser: impl FnOnce(&str) -> std::io::Result<()>,
) -> Result<AuthSession, Box<dyn std::error::Error>> {
    let pending = client.start().await?;
    open_in_browser(pending.authorization_url())?;
    Ok(pending.finish().await?)
}
```

- At startup, call `client.session().await?`. Only `Ok(Some(session))` indicates a verified identity. Show a retry action if the session cannot be checked.
- Start a new sign-in on explicit user action while signed out. The native client binds an ephemeral loopback port before requesting the hosted URL. It generates a fresh state and PKCE verifier and sends the S256 challenge. Only the authorization code and state return via the local socket.
- Launch the validated URL in the system browser and immediately await `pending.finish()`. A copy-link fallback should copy only this URL on explicit request, directly from Rust. Do not log it. The URL is private and short-lived.
- Keep a `pending.cancellation()` handle for a cancel button. Call `cancel()` on the handle and continue awaiting `finish()` so an exchange already in progress can be revoked. Dropping the pending request before exchange closes the listener. A desktop cancellation does not dismiss a wallet prompt or cancel the hosted browser session.
- For protected data, call `client.get_authenticated::<ResponseType>("/api/private").await?` with an application-owned path. The helper expects same-origin HTTP 200 JSON up to 64 KiB and follows no redirects. Expose specific application actions to the WebView. Keep credential handling, URL selection and arbitrary HTTP access in native code.
- Call `client.logout().await?` to revoke desktop access. An offline revocation leaves a pending record that blocks access. Retry with `logout()` or `session()` after reconnecting. A storage error means the requested credential change could not be verified.

The client uses macOS Keychain, Windows Credential Manager or Linux Secret Service. Linux builds require D-Bus development headers and a running Secret Service provider for credential access. The credential is scoped by client ID, origin and network. Run one application instance per credential. Cloned handles serialize operations within the native process.

System certificate trust is the default. Debug builds can supply a local HTTPS trust root with `DesktopClient::with_local_ca` for localhost or literal loopback origins only. The optional `test-support` feature exposes a separate `for_testing` constructor that uses an in-memory credential store for the HTTPS integration harness.

Run `cargo test --locked` from this directory. The tests use temporary loopback sockets and an in-memory credential store. They require no wallet, funds or live account.

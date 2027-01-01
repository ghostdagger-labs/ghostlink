# Ghostlink desktop client for Rust

This local crate handles wallet sign-in and separate payment approvals through a hosted Ghostlink page. It requires a Tokio runtime with I/O and timers enabled. See the [Tauri example](../../examples/desktop/README.md) for a complete app and local HTTPS setup.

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
- Launch the validated URL in the system browser and immediately await `pending.finish()`. For clipboard fallback, obtain `let link = pending.copy_link();` before calling `finish()`. On an explicit copy action use `link.authorization_url()` directly in Rust. It returns `None` after callback, expiry, cancellation or drop. Do not cache or log the URL. The URL is private and short-lived.
- Keep a `pending.cancellation()` handle for a cancel button. Call `cancel()` on the handle and continue awaiting `finish()` so an exchange already in progress can be revoked. Dropping the pending request before exchange closes the listener. A desktop cancellation does not dismiss a wallet prompt or cancel the hosted browser session.
- For protected data, call `client.get_authenticated::<ResponseType>("/api/private").await?` with an application-owned path. The helper expects same-origin HTTP 200 JSON up to 64 KiB and follows no redirects. Expose specific application actions to the WebView. Keep credential handling, URL selection and arbitrary HTTP access in native code.
- Call `client.logout().await?` to revoke desktop access. A persisted pending record blocks restoration after offline logout. Retry with `logout()` or `session()` after reconnecting. If both the keyring write and server revocation fail, `Error::Storage` indicates unresolved sign-out. Only live clones of this client block access in that case. Unlock the store and retry before quitting.
- On `Error::RateLimited`, wait a minute and check the original session or order. Avoid automatic retries of consent or payments.

## Connect a renderer

Use the [versioned renderer contract](../../packages/ghostlink-desktop/README.md#native-bridge-contract) when integrating the reactive TypeScript client. Serialize `DesktopCapabilities::new(account_payments, guest_payments)` from the trusted host. A capability describes installed commands. Only enable guest payments when the native host has a merchant credential. Send `error.code()` as a fixed IPC rejection string and reserve `Display` for native messages. This contract is separate from the HTTPS service protocol.

## Request a payment

Enable desktop payments on the backend with a trusted order resolver. The native app provides a stable order ID. The server chooses the recipient, network, amount and deadline for the verified account. Keep the same order ID across retries and restarts.

```rust
use ghostlink_desktop::{DesktopClient, DesktopPayment};

async fn review_order(
    client: &DesktopClient,
    order_id: &str,
    open_in_browser: impl FnOnce(&str) -> std::io::Result<()>,
) -> Result<DesktopPayment, Box<dyn std::error::Error>> {
    let start = client.start_payment(order_id).await?;
    if let Some(url) = start.authorization_url() {
        open_in_browser(url)?;
    }
    Ok(start.payment)
}
```

Call this only in response to a payment action. The server issues a private launch URL once. A repeat call returns the existing order without reopening the browser. The Tauri example keeps the original link in native memory for an explicit copy action and verifies the order is still pending before writing to the clipboard. The browser asks the user for a separate wallet approval. Payments use no loopback callback.

Call `client.payment_status(order_id).await?` to retrieve the latest public order metadata, including after restart. `Ok(None)` means there is no matching order for this identity. If a request fails, check the same order again. Never create a replacement payment automatically. `PaymentStatus::Unknown` means the wallet may have broadcast already. `PaymentStatus::Submitted` means a wallet reported transaction IDs. Preserve all IDs for reconciliation.

## Guest payments

`start_guest_payment(order_id, token)` and `guest_payment_status(order_id, token)` take the merchant-issued guest credential directly. These methods never use an account session. A `GuestPaymentStart` exposes the public `GuestPayment` and a private, expiring `authorization_url()` only for the first start. Keep the credential and URL out of WebView IPC. Launch the review in the system browser after a user action.

Use `get_guest::<T>(path, token)` for a trusted same-origin resource such as `/api/guest-orders/{order_id}/entitlement`. Restrict both arguments to native code. HTTP 403 means the service withheld access. See [guest checkout](../../docs/protocol/desktop-guest-v1.md) and the [Electron Rust helper](../../packages/ghostlink-desktop/electron/native/host.rs).

## Read verification and request access

The wallet report stays in `payment.status`, `wallet_id` and `transaction_ids`. The optional `payment.verification` field holds the server's latest independent network observation. If it is absent, the client has no verification result for this order. An order can reach `VerificationStatus::Confirmed` even if the wallet reported an unknown outcome or rejection. Display both results separately.

| Verification status | What to show |
| --- | --- |
| `Pending` | No matching payment yet. A missing `checked_at` means the first check is pending. |
| `Confirming` | A matching transaction is below the required blue score depth. |
| `Confirmed` | The transaction reached the required depth at the last check. |
| `Reorged` | Earlier acceptance changed or disappeared. |
| `Conflict` | The payment evidence conflicts with the order. |
| `Unavailable` | Verification failed or the observation is stale. |

Show the observation time and refresh through `payment_status`. A status read does not trigger a network scan. The backend runs those checks and decides whether access is currently allowed. A historical `granted_at` can persist after a reorganization and does not establish current access or delivery.

For protected content, have the backend enforce the current entitlement at request time. The example server exposes `GET /api/orders/{order_id}/entitlement` for a validated order ID. Request it through `get_authenticated` in native code. HTTP 403 maps to `Error::Forbidden`. Keep access closed on any failure and never unlock content from a cached receipt, transaction ID or WebView event.

## Runtime and testing

The client uses macOS Keychain, Windows Credential Manager or Linux Secret Service. Linux builds require D-Bus development headers and a running Secret Service provider for credential access. The credential is scoped by client ID, origin and network. Run one application instance per credential. Cloned handles serialize operations within the native process.

System certificate trust is the default. Debug builds can supply a local HTTPS trust root with `DesktopClient::with_local_ca` for localhost or literal loopback origins only. Debug credentials using a custom CA are now isolated by the PEM digest. Existing debug sessions in the old scope are not migrated. Revoke them on the service or let them expire. Builds without debug assertions reject `test-support`. In debug builds this feature exposes a separate `for_testing` constructor that uses an in-memory credential store for the HTTPS integration harness.

Run `cargo test --locked` from this directory. The tests use temporary loopback sockets and an in-memory credential store. They require no wallet, funds or live account.

# Ghostlink for Tauri v2

**Source preview for desktop apps.** Build the Rust plugin, [native client](../ghostlink-desktop/README.md), [TypeScript bridge](../../packages/ghostlink-desktop/README.md) and [hosted HTTPS service](../../docs/integration/desktop.md) from the same revision. The published npm beta.5 packages and earlier walkthrough predate this plugin. The [example app](../../examples/desktop/src-tauri/src/main.rs) shows the full registration.

Use Rust 1.92 or later with the Tauri 2.13 prerequisites. The locked plugin compiles with Rust 1.92 on macOS ARM64. The [acceptance record](../../docs/testing/desktop-acceptance.md) covers macOS ARM64, Windows x64 and Linux x64. The plugin and client carry the MIT license and both keep publication disabled. No crates.io install is required.

## Register the native host

Add the path dependency to your app's existing Tauri 2.13 project. Adjust the path relative to the app's Cargo manifest.

```toml
[dependencies]
tauri-plugin-ghostlink = { path = "../../../crates/tauri-plugin-ghostlink" }
```

Create one client using the exact registered HTTPS origin, client ID and network. Keep these inputs in trusted native code. The plugin uses the OS credential store and opens the validated handoff URL in the system browser.

```rust
use tauri_plugin_ghostlink::DesktopClient;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let client = DesktopClient::new("https://merchant.example", "music-desktop", "testnet-10")?;
    tauri::Builder::default()
        .plugin(tauri_plugin_ghostlink::init(client))
        .run(tauri::generate_context!())?;
    Ok(())
}
```

For checkout, replace `init(client)` with a configured plugin. Enable only the paths your service supports. This example takes an optional guest credential from the app's private native provisioning step.

```rust
use tauri_plugin_ghostlink::{Builder, DesktopClient};

fn checkout<R: tauri::Runtime>(
    client: DesktopClient,
    guest_token: Option<String>,
) -> Result<tauri::plugin::TauriPlugin<R>, Box<dyn std::error::Error>> {
    let mut builder = Builder::new(client).account_payments(true);
    if let Some(token) = guest_token {
        builder = builder.guest_credential(token)?;
    }
    Ok(builder.build())
}
```

If you need app-specific protected requests, clone the client before registration. Expose a narrow native action for each protected resource. Use a fixed route and check the current server entitlement on each access. Keep HTTP requests, launch URLs, guest tokens and credentials out of renderer IPC. The demo's environment variable is for local testing.

## Grant local permissions

Add this capability to `app.security.capabilities` in `tauri.conf.json` or a loaded capability file. Keep your main webview and window labeled `main`, serve trusted bundled assets and restrict the app's content security policy. The [example configuration](../../examples/desktop/src-tauri/tauri.conf.json) also grants two app-specific commands.

```json
{
  "identifier": "desktop-wallet",
  "webviews": ["main"],
  "permissions": ["ghostlink:sign-in"]
}
```

There are no default permissions. For account access use the sign-in set and grant each checkout set only alongside its native option. For guest-only checkout grant just `ghostlink:allow-desktop-capabilities` and `ghostlink:guest-payments`, supply the guest credential in Rust and set `restoreOnAttach: false` in the UI.

| Permission set | Native configuration | Operations |
| --- | --- | --- |
| `ghostlink:sign-in` | `init(client)` or `Builder::new(client)` | Capability discovery, login, cancellation, copy pending sign-in link, session check, logout |
| `ghostlink:account-payments` | `.account_payments(true)` | Start, check and copy an account order |
| `ghostlink:guest-payments` | `.guest_credential(token)?` | Start, check and copy a guest order |

Keep the default local origin restriction. The plugin also checks both labels and the resolved Tauri execution context. No shell, opener, generic HTTP or clipboard permissions are required. A copied link enters the shared OS clipboard, so offer copy only on explicit user action.

## Connect the local UI

```ts
import * as core from '@tauri-apps/api/core';
import { createTauriClient } from '@ghostdagger/ghostlink-desktop/tauri';

const client = createTauriClient({ plugin: true, core });
```

The [example UI](../../examples/desktop/ui/main.js) enables `app.withGlobalTauri` and uses `createTauriClient({ plugin: true })`. The explicit plugin option selects `plugin:ghostlink|` commands. Omit that option for the previous application-owned command names. Migrate the host and UI together. Keep one stable client, attach it through your framework provider or call `client.attach()` and retain its cleanup function. For guest-first checkout, set `restoreOnAttach: false` to avoid checking the account store at startup.

Use a separate user action for sign-in and each order. After cancelling, await the login promise so any exchange and revocation can finish before shutting down. Reload, window destruction and app exit signal cancellation and drop cached links. These events leave established sessions intact and cannot cancel a wallet broadcast. Persist each order ID, recheck the original order after interruptions, and require separate wallet approval for each payment.

## Verify the integration

Run from the repository root with the [desktop prerequisites](../../docs/testing/desktop-acceptance.md). The plugin tests exercise payment selection, malformed credentials and interrupted operations. The example tests use Tauri's mock runtime with compiled permissions to check the actual command namespace, local access, input shapes and disabled operations.

```sh
pnpm build:desktop
cargo test --locked --manifest-path examples/desktop/src-tauri/Cargo.toml
cargo test --locked --manifest-path crates/tauri-plugin-ghostlink/Cargo.toml --target-dir examples/desktop/src-tauri/target
pnpm test:desktop
```

Signed installation, OS clipboard behavior and real wallet acceptance require separate checks before distribution.

### Verify the packaged plugin

Run the [two-crate rehearsal](../ghostlink-desktop/README.md#verify-both-crate-archives) from the repository root with `node tools/check-crates.mjs`. The local path dependency on the native client also pins its exact version. Cargo normalizes it to a version-only dependency in the archive. The rehearsal uses a temporary Cargo patch so that the external consumer resolves the unpacked client while it remains unpublished.

The archive includes the reviewed permission sets from `permissions/ghostlink.toml`. Tauri generates the individual command permissions and schemas under Cargo's `OUT_DIR`. No pre-existing generated permission files are needed. Run the compiled permission tests above after adding or removing any command.

For disposable acceptance builds only, the optional `test-support` feature provides `Builder::for_testing`. It pairs a loopback-only HTTPS client with in-memory credentials and a native test browser callback. The feature requires debug assertions. Keep the callback inside the test process and never log the handoff or expose it to the WebView. The [external consumer rehearsal](../../tests/desktop/kassette/README.md) uses this path. Normal builds continue to use the system browser and OS credential store.

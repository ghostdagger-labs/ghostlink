#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use ghostlink_desktop::DesktopClient;
use serde::{Deserialize, Serialize};
use tauri::State;
use tauri_plugin_ghostlink::Builder as Ghostlink;

const CLIENT_ID: &str = "ghostlink-desktop";
const GUEST_TOKEN_ENV: &str = "GHOSTLINK_GUEST_TOKEN";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Configuration {
    origin: &'static str,
    network: &'static str,
    guest_checkout: bool,
}

// App-owned configuration. The WebView cannot choose a destination or network.
#[tauri::command]
fn configuration(config: State<'_, Configuration>) -> Configuration {
    config.inner().clone()
}

fn client(config: &Configuration) -> ghostlink_desktop::Result<DesktopClient> {
    let Configuration {
        origin, network, ..
    } = *config;
    #[cfg(debug_assertions)]
    if let Some(path) = option_env!("GHOSTLINK_DEV_CA") {
        use ghostlink_desktop::Error;
        if !std::path::Path::new(path).is_absolute() {
            return Err(Error::Configuration);
        }
        let pem = std::fs::read(path).map_err(|_| Error::Configuration)?;
        return DesktopClient::with_local_ca(origin, CLIENT_ID, network, &pem);
    }
    DesktopClient::new(origin, CLIENT_ID, network)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Account {
    account_id: String,
}

// Return only the ID from the validated desktop session. A response for another
// account or a malformed server value must never be passed on to the webview.
impl Account {
    fn verify(self, expected: String) -> Result<String, &'static str> {
        if self.account_id != expected {
            return Err(ghostlink_desktop::Error::InvalidResponse.code());
        }
        Ok(expected)
    }
}

#[tauri::command]
async fn check_api(client: State<'_, DesktopClient>) -> Result<String, &'static str> {
    let session = client
        .session()
        .await
        .map_err(|e| e.code())?
        .ok_or_else(|| ghostlink_desktop::Error::Unauthorized.code())?;
    client
        .get_authenticated::<Account>("/api/private")
        .await
        .map_err(|e| e.code())?
        .verify(session.account_id)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let token = std::env::var_os(GUEST_TOKEN_ENV).and_then(|value| {
        // SAFETY: This binary is still single-threaded, before initializing Tauri or
        // any runtimes. The WebView and browser must never inherit the capability.
        unsafe { std::env::remove_var(GUEST_TOKEN_ENV) };
        value.into_string().ok()
    });
    let mut config = Configuration {
        origin: option_env!("GHOSTLINK_ORIGIN").unwrap_or("https://localhost:3443"),
        network: option_env!("GHOSTLINK_NETWORK").unwrap_or("testnet-10"),
        guest_checkout: false,
    };
    let client = client(&config)?;
    // This demo disables guest checkout when no valid credential is installed.
    // Native commands and the plugin share the same lock and credential state.
    let guest = token.and_then(|token| Ghostlink::new(client.clone()).guest_credential(token).ok());
    config.guest_checkout = guest.is_some();
    let plugin = guest
        .unwrap_or_else(|| Ghostlink::new(client.clone()))
        .account_payments(true);
    tauri::Builder::default()
        .manage(client)
        .manage(config)
        .plugin(plugin.build())
        .invoke_handler(tauri::generate_handler![configuration, check_api])
        .run(tauri::generate_context!())?;
    Ok(())
}

#[cfg(test)]
mod tests;

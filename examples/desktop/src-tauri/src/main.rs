#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use arboard::Clipboard;
use ghostlink_desktop::{AuthSession, DesktopClient};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{State, ipc::Channel};
use tokio_util::sync::CancellationToken;

const CLIENT_ID: &str = "ghostlink-desktop";

#[derive(Serialize)]
struct Configuration {
    origin: &'static str,
    network: &'static str,
}

// App-owned configuration. The WebView cannot choose a destination or network.
#[tauri::command]
fn configuration() -> Configuration {
    Configuration {
        origin: option_env!("GHOSTLINK_ORIGIN").unwrap_or("https://localhost:3443"),
        network: option_env!("GHOSTLINK_NETWORK").unwrap_or("testnet-10"),
    }
}

fn client() -> ghostlink_desktop::Result<DesktopClient> {
    let Configuration { origin, network } = configuration();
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

#[derive(Default)]
struct Handoff {
    pending: Option<(String, CancellationToken)>,
    // On Linux the clipboard owner must stay alive while the user pastes the link.
    clipboard: Option<Clipboard>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Waiting {
    opened: bool,
    expires_at: String,
}

#[tauri::command]
async fn login(
    client: State<'_, DesktopClient>,
    handoff: State<'_, Mutex<Handoff>>,
    progress: Channel<Waiting>,
) -> Result<AuthSession, String> {
    let pending = client.start().await.map_err(|e| e.to_string())?;
    let url = pending.authorization_url().to_owned();
    let opened = open::that_detached(&url).is_ok();
    handoff.lock().unwrap().pending = Some((url, pending.cancellation()));
    let waiting = Waiting {
        opened,
        expires_at: pending.expires_at().to_owned(),
    };
    if progress.send(waiting).is_err() {
        pending.cancellation().cancel();
    }
    let result = pending.finish().await;
    handoff.lock().unwrap().pending = None;
    result.map_err(|e| e.to_string())
}

#[tauri::command]
fn cancel_login(handoff: State<'_, Mutex<Handoff>>) {
    if let Some((_, cancel)) = handoff.lock().unwrap().pending.take() {
        cancel.cancel();
    }
}

// Only this particular pending link may be copied, following a user gesture.
#[tauri::command]
fn copy_link(handoff: State<'_, Mutex<Handoff>>) -> Result<(), &'static str> {
    #[cfg(target_os = "macos")]
    use arboard::SetExtApple;
    #[cfg(target_os = "linux")]
    use arboard::SetExtLinux;
    #[cfg(target_os = "windows")]
    use arboard::SetExtWindows;

    let mut handoff = handoff.lock().unwrap();
    let Handoff { pending, clipboard } = &mut *handoff;
    let (url, _) = pending.as_ref().ok_or("Start a new sign-in request.")?;
    let unavailable = "Clipboard unavailable. Open the wallet in your default browser.";
    if clipboard.is_none() {
        *clipboard = Some(Clipboard::new().map_err(|_| unavailable)?);
    }
    let set = clipboard.as_mut().ok_or(unavailable)?.set();
    #[cfg(target_os = "windows")]
    let set = set.exclude_from_monitoring();
    #[cfg(not(target_os = "windows"))]
    let set = set.exclude_from_history();
    set.text(url.as_str()).map_err(|_| unavailable)
}

#[tauri::command]
async fn session(client: State<'_, DesktopClient>) -> Result<Option<AuthSession>, String> {
    client.session().await.map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    account_id: String,
}

#[tauri::command]
async fn check_api(client: State<'_, DesktopClient>) -> Result<String, String> {
    client
        .get_authenticated::<Account>("/api/private")
        .await
        .map(|account| account.account_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn logout(client: State<'_, DesktopClient>) -> Result<(), String> {
    client.logout().await.map_err(|e| e.to_string())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tauri::Builder::default()
        .manage(client()?)
        .manage(Mutex::new(Handoff::default()))
        .invoke_handler(tauri::generate_handler![
            configuration,
            login,
            cancel_login,
            copy_link,
            session,
            check_api,
            logout
        ])
        .run(tauri::generate_context!())?;
    Ok(())
}

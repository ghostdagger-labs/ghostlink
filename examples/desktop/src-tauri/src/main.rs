#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use arboard::Clipboard;
use ghostlink_desktop::{AuthSession, DesktopClient, DesktopPayment, PaymentStart};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex};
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
    // Never persisted or returned over IPC. Only pending, unexpired links are usable.
    payments: HashMap<String, PaymentStart>,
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
    handoff.lock().unwrap().payments.clear();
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
    let mut handoff = handoff.lock().unwrap();
    let Handoff {
        pending, clipboard, ..
    } = &mut *handoff;
    let (url, _) = pending.as_ref().ok_or("Start a new sign-in request.")?;
    copy_to_clipboard(clipboard, url)
}

fn copy_to_clipboard(clipboard: &mut Option<Clipboard>, url: &str) -> Result<(), &'static str> {
    #[cfg(target_os = "macos")]
    use arboard::SetExtApple;
    #[cfg(target_os = "linux")]
    use arboard::SetExtLinux;
    #[cfg(target_os = "windows")]
    use arboard::SetExtWindows;

    let unavailable = "Clipboard unavailable. Open the wallet in your default browser.";
    if clipboard.is_none() {
        *clipboard = Some(Clipboard::new().map_err(|_| unavailable)?);
    }
    let set = clipboard.as_mut().ok_or(unavailable)?.set();
    #[cfg(target_os = "windows")]
    let set = set.exclude_from_monitoring();
    #[cfg(not(target_os = "windows"))]
    let set = set.exclude_from_history();
    set.text(url).map_err(|_| unavailable)
}

#[tauri::command]
async fn session(
    client: State<'_, DesktopClient>,
    handoff: State<'_, Mutex<Handoff>>,
) -> Result<Option<AuthSession>, String> {
    let session = client.session().await.map_err(|e| e.to_string())?;
    if session.is_none() {
        handoff.lock().unwrap().payments.clear();
    }
    Ok(session)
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
async fn logout(
    client: State<'_, DesktopClient>,
    handoff: State<'_, Mutex<Handoff>>,
) -> Result<(), String> {
    handoff.lock().unwrap().payments.clear();
    client.logout().await.map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct Started {
    payment: DesktopPayment,
    opened: bool,
}

#[derive(Serialize)]
struct PaymentLookup {
    payment: Option<DesktopPayment>,
}

impl Handoff {
    fn refresh_links(&mut self, order_id: &str, latest: Option<&DesktopPayment>) {
        self.payments.retain(|key, start| {
            start.authorization_url().is_some()
                && (key != order_id || Some(&start.payment) == latest)
        });
    }
}

#[tauri::command]
async fn start_payment(
    client: State<'_, DesktopClient>,
    handoff: State<'_, Mutex<Handoff>>,
    order_id: String,
) -> Result<Started, String> {
    let start = client
        .start_payment(&order_id)
        .await
        .map_err(|e| e.to_string())?;
    let mut handoff = handoff.lock().unwrap();
    handoff.refresh_links(&order_id, Some(&start.payment));
    // Existing orders receive only a receipt. A failed browser launch leaves the
    // original link available for an explicit copy, never an automatic retry.
    if let Some(url) = start.authorization_url()
        && !handoff.payments.contains_key(&order_id)
    {
        let opened = open::that_detached(url).is_ok();
        let payment = start.payment.clone();
        handoff.payments.insert(order_id, start);
        return Ok(Started { payment, opened });
    }
    Ok(Started {
        payment: start.payment,
        opened: false,
    })
}

#[tauri::command]
async fn payment_status(
    client: State<'_, DesktopClient>,
    handoff: State<'_, Mutex<Handoff>>,
    order_id: String,
) -> Result<PaymentLookup, String> {
    let payment = client
        .payment_status(&order_id)
        .await
        .map_err(|e| e.to_string())?;
    handoff
        .lock()
        .unwrap()
        .refresh_links(&order_id, payment.as_ref());
    Ok(PaymentLookup { payment })
}

#[tauri::command]
async fn copy_payment_link(
    client: State<'_, DesktopClient>,
    handoff: State<'_, Mutex<Handoff>>,
    order_id: String,
) -> Result<(), String> {
    // Recheck the order under the current desktop session before any clipboard write.
    let payment = client
        .payment_status(&order_id)
        .await
        .map_err(|e| e.to_string())?;
    let mut handoff = handoff.lock().unwrap();
    handoff.refresh_links(&order_id, payment.as_ref());
    let Handoff {
        payments,
        clipboard,
        ..
    } = &mut *handoff;
    let url = payments
        .get(&order_id)
        .and_then(PaymentStart::authorization_url)
        .ok_or("This payment link is unavailable. Check the order status.")?;
    copy_to_clipboard(clipboard, url).map_err(str::to_owned)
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
            start_payment,
            payment_status,
            copy_payment_link,
            logout
        ])
        .run(tauri::generate_context!())?;
    Ok(())
}

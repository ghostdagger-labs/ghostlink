#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use arboard::Clipboard;
use ghostlink_desktop::{
    AuthSession, DesktopCapabilities, DesktopClient, DesktopPayment, GuestPayment,
    GuestPaymentStart, LoginLink, PaymentStart,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex};
use tauri::{State, ipc::Channel};
use tokio_util::sync::CancellationToken;

const CLIENT_ID: &str = "ghostlink-desktop";
const GUEST_TOKEN_ENV: &str = "GHOSTLINK_GUEST_TOKEN";

// Only fixed, credential-free error codes cross the bridge.
type IpcResult<T> = Result<T, &'static str>;

// Demo provisioning only. The merchant-issued capability stays in native state.
struct GuestCheckout(Option<String>);

impl GuestCheckout {
    fn new(token: Option<String>) -> Self {
        Self(token.filter(|token| {
            token.len() == 64
                && token
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
        }))
    }

    fn token(&self) -> IpcResult<&str> {
        self.0.as_deref().ok_or("GUEST_UNAVAILABLE")
    }

    fn capabilities(&self) -> DesktopCapabilities {
        DesktopCapabilities::new(true, self.token().is_ok())
    }
}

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

#[tauri::command]
fn desktop_capabilities(guest: State<'_, GuestCheckout>) -> DesktopCapabilities {
    guest.capabilities()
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

#[derive(Default)]
struct Handoff {
    pending: Option<(LoginLink, CancellationToken)>,
    // Never persisted or returned over IPC. Only pending, unexpired links are usable.
    payments: HashMap<String, PaymentStart>,
    guest_payments: HashMap<String, GuestPaymentStart>,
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
) -> IpcResult<AuthSession> {
    let pending = client.start().await.map_err(|e| e.code())?;
    handoff.lock().unwrap().payments.clear();
    let opened = open::that_detached(pending.authorization_url()).is_ok();
    handoff.lock().unwrap().pending = Some((pending.copy_link(), pending.cancellation()));
    let waiting = Waiting {
        opened,
        expires_at: pending.expires_at().to_owned(),
    };
    if progress.send(waiting).is_err() {
        pending.cancellation().cancel();
    }
    let result = pending.finish().await;
    handoff.lock().unwrap().pending = None;
    result.map_err(|e| e.code())
}

#[tauri::command]
fn cancel_login(handoff: State<'_, Mutex<Handoff>>) {
    if let Some((_, cancel)) = handoff.lock().unwrap().pending.take() {
        cancel.cancel();
    }
}

// Only this particular pending link may be copied, following a user gesture.
#[tauri::command]
fn copy_link(handoff: State<'_, Mutex<Handoff>>) -> IpcResult<()> {
    let mut handoff = handoff.lock().unwrap();
    let Handoff {
        pending, clipboard, ..
    } = &mut *handoff;
    let url = pending
        .as_ref()
        .and_then(|(link, _)| link.authorization_url())
        .ok_or("LOGIN_LINK_UNAVAILABLE")?;
    copy_to_clipboard(clipboard, url)
}

fn copy_to_clipboard(clipboard: &mut Option<Clipboard>, url: &str) -> IpcResult<()> {
    #[cfg(target_os = "macos")]
    use arboard::SetExtApple;
    #[cfg(target_os = "linux")]
    use arboard::SetExtLinux;
    #[cfg(target_os = "windows")]
    use arboard::SetExtWindows;

    let unavailable = "CLIPBOARD_UNAVAILABLE";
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
) -> IpcResult<Option<AuthSession>> {
    let session = client.session().await.map_err(|e| e.code())?;
    if session.is_none() {
        handoff.lock().unwrap().payments.clear();
    }
    Ok(session)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Account {
    account_id: String,
}

#[tauri::command]
async fn check_api(client: State<'_, DesktopClient>) -> IpcResult<String> {
    client
        .get_authenticated::<Account>("/api/private")
        .await
        .map(|account| account.account_id)
        .map_err(|e| e.code())
}

#[tauri::command]
async fn logout(
    client: State<'_, DesktopClient>,
    handoff: State<'_, Mutex<Handoff>>,
) -> IpcResult<()> {
    handoff.lock().unwrap().payments.clear();
    client.logout().await.map_err(|e| e.code())
}

#[derive(Serialize)]
struct Started<Receipt> {
    payment: Receipt,
    opened: bool,
}

#[derive(Serialize)]
struct PaymentLookup<Receipt> {
    payment: Option<Receipt>,
}

impl Handoff {
    fn refresh_links(&mut self, order_id: &str, latest: Option<&DesktopPayment>) {
        self.payments.retain(|key, start| {
            start.authorization_url().is_some()
                && (key != order_id || Some(&start.payment) == latest)
        });
    }

    fn refresh_guest_links(&mut self, order_id: &str, latest: Option<&GuestPayment>) {
        self.guest_payments.retain(|key, start| {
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
) -> IpcResult<Started<DesktopPayment>> {
    let start = client
        .start_payment(&order_id)
        .await
        .map_err(|e| e.code())?;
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
) -> IpcResult<PaymentLookup<DesktopPayment>> {
    let payment = client
        .payment_status(&order_id)
        .await
        .map_err(|e| e.code())?;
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
) -> IpcResult<()> {
    // Recheck the order under the current desktop session before any clipboard write.
    let payment = client
        .payment_status(&order_id)
        .await
        .map_err(|e| e.code())?;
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
        .ok_or("PAYMENT_LINK_UNAVAILABLE")?;
    copy_to_clipboard(clipboard, url)
}

#[tauri::command]
async fn start_guest_payment(
    client: State<'_, DesktopClient>,
    guest: State<'_, GuestCheckout>,
    handoff: State<'_, Mutex<Handoff>>,
    order_id: String,
) -> IpcResult<Started<GuestPayment>> {
    let start = client
        .start_guest_payment(&order_id, guest.token()?)
        .await
        .map_err(|e| e.code())?;
    let mut handoff = handoff.lock().unwrap();
    handoff.refresh_guest_links(&order_id, Some(&start.payment));
    if let Some(url) = start.authorization_url()
        && !handoff.guest_payments.contains_key(&order_id)
    {
        let opened = open::that_detached(url).is_ok();
        let payment = start.payment.clone();
        handoff.guest_payments.insert(order_id, start);
        return Ok(Started { payment, opened });
    }
    Ok(Started {
        payment: start.payment,
        opened: false,
    })
}

#[tauri::command]
async fn guest_payment_status(
    client: State<'_, DesktopClient>,
    guest: State<'_, GuestCheckout>,
    handoff: State<'_, Mutex<Handoff>>,
    order_id: String,
) -> IpcResult<PaymentLookup<GuestPayment>> {
    let payment = client
        .guest_payment_status(&order_id, guest.token()?)
        .await
        .map_err(|e| e.code())?;
    handoff
        .lock()
        .unwrap()
        .refresh_guest_links(&order_id, payment.as_ref());
    Ok(PaymentLookup { payment })
}

#[tauri::command]
async fn copy_guest_payment_link(
    client: State<'_, DesktopClient>,
    guest: State<'_, GuestCheckout>,
    handoff: State<'_, Mutex<Handoff>>,
    order_id: String,
) -> IpcResult<()> {
    let payment = client
        .guest_payment_status(&order_id, guest.token()?)
        .await
        .map_err(|e| e.code())?;
    let mut handoff = handoff.lock().unwrap();
    handoff.refresh_guest_links(&order_id, payment.as_ref());
    let Handoff {
        guest_payments,
        clipboard,
        ..
    } = &mut *handoff;
    let url = guest_payments
        .get(&order_id)
        .and_then(GuestPaymentStart::authorization_url)
        .ok_or("PAYMENT_LINK_UNAVAILABLE")?;
    copy_to_clipboard(clipboard, url)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let token = std::env::var_os(GUEST_TOKEN_ENV).and_then(|value| {
        // SAFETY: This binary is still single-threaded, before initializing Tauri or
        // any runtimes. The WebView and browser must never inherit the capability.
        unsafe { std::env::remove_var(GUEST_TOKEN_ENV) };
        value.into_string().ok()
    });
    let guest = GuestCheckout::new(token);
    let config = Configuration {
        origin: option_env!("GHOSTLINK_ORIGIN").unwrap_or("https://localhost:3443"),
        network: option_env!("GHOSTLINK_NETWORK").unwrap_or("testnet-10"),
        guest_checkout: guest.token().is_ok(),
    };
    tauri::Builder::default()
        .manage(client(&config)?)
        .manage(config)
        .manage(guest)
        .manage(Mutex::new(Handoff::default()))
        .invoke_handler(tauri::generate_handler![
            configuration,
            desktop_capabilities,
            login,
            cancel_login,
            copy_link,
            session,
            check_api,
            start_payment,
            payment_status,
            copy_payment_link,
            start_guest_payment,
            guest_payment_status,
            copy_guest_payment_link,
            logout
        ])
        .run(tauri::generate_context!())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{DesktopCapabilities, GuestCheckout};

    #[test]
    fn compiled_acl_only_grants_wallet_actions_to_the_local_main_window() {
        use tauri::ipc::Origin;
        let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let authority = context.runtime_authority_mut();
        let remote = Origin::Remote {
            url: "https://wallet.example/desktop".parse().unwrap(),
        };
        for command in [
            "configuration",
            "desktop_capabilities",
            "login",
            "cancel_login",
            "copy_link",
            "session",
            "check_api",
            "logout",
            "start_payment",
            "payment_status",
            "copy_payment_link",
            "start_guest_payment",
            "guest_payment_status",
            "copy_guest_payment_link",
        ] {
            assert!(
                authority
                    .resolve_access(command, "main", "main", &Origin::Local)
                    .is_some(),
                "{command}"
            );
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command}"
            );
            assert!(
                authority
                    .resolve_access(command, "other", "other", &Origin::Local)
                    .is_none(),
                "{command}"
            );
        }
        for command in [
            "get_authenticated",
            "get_guest",
            "plugin:shell|open",
            "plugin:opener|open_url",
            "plugin:clipboard-manager|read_text",
            "plugin:clipboard-manager|write_text",
        ] {
            assert!(
                authority
                    .resolve_access(command, "main", "main", &Origin::Local)
                    .is_none(),
                "{command}"
            );
        }
    }

    #[test]
    fn guest_checkout_requires_a_canonical_runtime_capability() {
        let valid = "ab09".repeat(16);
        let guest = GuestCheckout::new(Some(valid.clone()));
        assert_eq!(guest.token(), Ok(valid.as_str()));
        assert_eq!(guest.capabilities(), DesktopCapabilities::new(true, true));
        for token in [
            None,
            Some(valid.to_uppercase()),
            Some("a".repeat(63)),
            Some("a".repeat(65)),
            Some("g".repeat(64)),
            Some(format!("{valid}\n")),
        ] {
            let guest = GuestCheckout::new(token);
            assert_eq!(guest.token(), Err("GUEST_UNAVAILABLE"));
            assert_eq!(guest.capabilities(), DesktopCapabilities::new(true, false));
        }
    }
}

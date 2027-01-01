use super::Builder;
use arboard::Clipboard;
use ghostlink_desktop::{
    AuthSession, DesktopCapabilities, DesktopPayment, GuestPayment, GuestPaymentStart, LoginLink,
    PaymentStart,
};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard},
};
use tauri::{State, ipc::Channel};
use tokio_util::sync::CancellationToken;

// Only fixed, credential-free error codes cross the bridge.
type IpcResult<T> = Result<T, &'static str>;

pub(super) struct Host {
    config: Builder,
    handoff: Mutex<Handoff>,
}

impl Host {
    pub(super) fn new(config: Builder) -> Self {
        Self {
            config,
            handoff: Mutex::default(),
        }
    }

    fn state(&self) -> IpcResult<MutexGuard<'_, Handoff>> {
        self.handoff.lock().map_err(|_| "UNAVAILABLE")
    }

    // Keep the native request and the subsequent launch or clipboard action
    // atomic with respect to other renderer operations. Never hold a mutex
    // across an await. Only login can be interrupted by cancel or copy.
    fn begin(&self, action: Action) -> IpcResult<Operation<'_>> {
        let mut state = self.state()?;
        if state.action.is_some() {
            return Err("BUSY");
        }
        state.action = Some(action);
        Ok(Operation(self))
    }

    fn account_payment(&self) -> IpcResult<Operation<'_>> {
        if !self.config.account_payments {
            return Err("UNSUPPORTED_PAYMENT");
        }
        self.begin(Action::Request)
    }

    fn guest_payment(&self) -> IpcResult<(Operation<'_>, &str)> {
        let token = self.config.guest.as_ref().ok_or("GUEST_UNAVAILABLE")?;
        Ok((self.begin(Action::Request)?, token.as_str()))
    }

    pub(super) fn reset(&self) {
        let mut state = self
            .handoff
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.cancel_login();
        if state.action.is_some() {
            state.action = Some(Action::Interrupted);
        }
        state.payments.clear();
        state.guest_payments.clear();
        state.clipboard = None;
    }
}

enum Action {
    StartingLogin,
    Waiting(LoginLink, CancellationToken),
    Request,
    Interrupted,
}

struct Operation<'a>(&'a Host);

impl Operation<'_> {
    fn state(&self) -> IpcResult<MutexGuard<'_, Handoff>> {
        let state = self.0.state()?;
        if matches!(state.action, Some(Action::Interrupted)) {
            return Err("CANCELLED");
        }
        Ok(state)
    }
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.state() {
            state.cancel_login();
            state.action = None;
        }
    }
}

#[derive(Default)]
struct Handoff {
    action: Option<Action>,
    payments: HashMap<String, PaymentStart>,
    guest_payments: HashMap<String, GuestPaymentStart>,
    // On Linux the clipboard owner must stay alive while the user pastes the link.
    clipboard: Option<Clipboard>,
}

impl Handoff {
    fn cancel_login(&mut self) {
        match &self.action {
            Some(Action::Waiting(_, cancel)) => cancel.cancel(),
            Some(Action::StartingLogin) => (),
            _ => return,
        }
        self.action = Some(Action::Interrupted);
    }
}

#[tauri::command]
pub(super) fn desktop_capabilities(host: State<'_, Host>) -> DesktopCapabilities {
    host.config.capabilities()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Waiting {
    opened: bool,
    expires_at: String,
}

#[tauri::command]
pub(super) async fn login(
    host: State<'_, Host>,
    progress: Channel<Waiting>,
) -> IpcResult<AuthSession> {
    let operation = host.begin(Action::StartingLogin)?;
    let pending = host.config.client.start().await.map_err(|e| e.code())?;
    let opened = {
        // A cancellation or reload during start() must suppress browser launch.
        let mut state = operation.state()?;
        state.payments.clear();
        state.action = Some(Action::Waiting(pending.copy_link(), pending.cancellation()));
        open::that_detached(pending.authorization_url()).is_ok()
    };
    let waiting = Waiting {
        opened,
        expires_at: pending.expires_at().to_owned(),
    };
    if progress.send(waiting).is_err() {
        pending.cancellation().cancel();
    }
    // Cancellation during exchange can require revocation. Keep the guard
    // until finish() has completed, even when the renderer has gone away.
    pending.finish().await.map_err(|e| e.code())
}

#[tauri::command]
pub(super) fn cancel_login(host: State<'_, Host>) -> IpcResult<()> {
    host.state()?.cancel_login();
    Ok(())
}

#[tauri::command]
pub(super) fn copy_link(host: State<'_, Host>) -> IpcResult<()> {
    let mut state = host.state()?;
    let Handoff {
        action, clipboard, ..
    } = &mut *state;
    let Some(Action::Waiting(link, _)) = action else {
        return Err("LOGIN_LINK_UNAVAILABLE");
    };
    let url = link.authorization_url().ok_or("LOGIN_LINK_UNAVAILABLE")?;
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
pub(super) async fn session(host: State<'_, Host>) -> IpcResult<Option<AuthSession>> {
    let operation = host.begin(Action::Request)?;
    let session = host.config.client.session().await.map_err(|e| e.code())?;
    let mut state = operation.state()?;
    if session.is_none() {
        state.payments.clear();
    }
    Ok(session)
}

#[tauri::command]
pub(super) async fn logout(host: State<'_, Host>) -> IpcResult<()> {
    let operation = host.begin(Action::Request)?;
    operation.state()?.payments.clear();
    host.config.client.logout().await.map_err(|e| e.code())
}

#[derive(Serialize)]
pub(super) struct Started<Receipt> {
    payment: Receipt,
    opened: bool,
}

#[derive(Serialize)]
pub(super) struct PaymentLookup<Receipt> {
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
pub(super) async fn start_payment(
    host: State<'_, Host>,
    order_id: String,
) -> IpcResult<Started<DesktopPayment>> {
    let operation = host.account_payment()?;
    let start = host
        .config
        .client
        .start_payment(&order_id)
        .await
        .map_err(|e| e.code())?;
    let mut handoff = operation.state()?;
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
pub(super) async fn payment_status(
    host: State<'_, Host>,
    order_id: String,
) -> IpcResult<PaymentLookup<DesktopPayment>> {
    let operation = host.account_payment()?;
    let payment = host
        .config
        .client
        .payment_status(&order_id)
        .await
        .map_err(|e| e.code())?;
    operation
        .state()?
        .refresh_links(&order_id, payment.as_ref());
    Ok(PaymentLookup { payment })
}

#[tauri::command]
pub(super) async fn copy_payment_link(host: State<'_, Host>, order_id: String) -> IpcResult<()> {
    // Recheck the order under the current desktop session before any clipboard write.
    let operation = host.account_payment()?;
    let payment = host
        .config
        .client
        .payment_status(&order_id)
        .await
        .map_err(|e| e.code())?;
    let mut handoff = operation.state()?;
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
pub(super) async fn start_guest_payment(
    host: State<'_, Host>,
    order_id: String,
) -> IpcResult<Started<GuestPayment>> {
    let (operation, token) = host.guest_payment()?;
    let start = host
        .config
        .client
        .start_guest_payment(&order_id, token)
        .await
        .map_err(|e| e.code())?;
    let mut handoff = operation.state()?;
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
pub(super) async fn guest_payment_status(
    host: State<'_, Host>,
    order_id: String,
) -> IpcResult<PaymentLookup<GuestPayment>> {
    let (operation, token) = host.guest_payment()?;
    let payment = host
        .config
        .client
        .guest_payment_status(&order_id, token)
        .await
        .map_err(|e| e.code())?;
    operation
        .state()?
        .refresh_guest_links(&order_id, payment.as_ref());
    Ok(PaymentLookup { payment })
}

#[tauri::command]
pub(super) async fn copy_guest_payment_link(
    host: State<'_, Host>,
    order_id: String,
) -> IpcResult<()> {
    let (operation, token) = host.guest_payment()?;
    let payment = host
        .config
        .client
        .guest_payment_status(&order_id, token)
        .await
        .map_err(|e| e.code())?;
    let mut handoff = operation.state()?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use ghostlink_desktop::{DesktopClient, Error};

    fn builder() -> Builder {
        let client =
            DesktopClient::new("https://merchant.example", "fixture", "testnet-10").unwrap();
        Builder::new(client)
    }

    #[test]
    fn payment_paths_are_independent_and_opt_in() {
        for account in [false, true] {
            for guest in [false, true] {
                let mut config = builder().account_payments(account);
                if guest {
                    config = config.guest_credential("ab09".repeat(16)).unwrap();
                }
                assert_eq!(
                    config.capabilities(),
                    DesktopCapabilities::new(account, guest)
                );
                let host = Host::new(config);
                assert_eq!(host.account_payment().is_ok(), account);
                assert_eq!(host.guest_payment().is_ok(), guest);
            }
        }
    }

    #[test]
    fn malformed_guest_credentials_fail_configuration() {
        for token in [
            "a".repeat(63),
            "a".repeat(65),
            "A".repeat(64),
            "g".repeat(64),
            format!("{}\n", "a".repeat(64)),
        ] {
            assert!(matches!(
                builder().guest_credential(token),
                Err(Error::Configuration)
            ));
        }
    }

    #[test]
    fn cancel_before_browser_launch_keeps_operations_serial_until_login_settles() {
        let host = Host::new(builder().account_payments(true));
        let login = host.begin(Action::StartingLogin).unwrap();
        host.state().unwrap().cancel_login();
        assert!(matches!(login.state(), Err("CANCELLED")));
        assert!(matches!(host.account_payment(), Err("BUSY")));
        drop(login);
        assert!(host.account_payment().is_ok());
    }

    #[test]
    fn lifecycle_reset_interrupts_pending_launch_but_login_cancel_does_not_cancel_a_payment() {
        let host = Host::new(builder().account_payments(true));
        let payment = host.account_payment().unwrap();
        host.state().unwrap().cancel_login();
        assert!(payment.state().is_ok());
        host.reset();
        host.reset();
        assert!(matches!(payment.state(), Err("CANCELLED")));
        assert!(matches!(host.begin(Action::StartingLogin), Err("BUSY")));
        drop(payment);
        let login = host.begin(Action::StartingLogin).unwrap();
        host.reset();
        assert!(matches!(login.state(), Err("CANCELLED")));
    }
}

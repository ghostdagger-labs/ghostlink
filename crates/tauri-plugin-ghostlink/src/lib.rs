//! Tauri v2 commands for Ghostlink's versioned desktop bridge.
//!
//! Register [init] for sign-in or use [Builder] to opt into hosted checkout.
//! Scope the corresponding permissions to the bundled main webview. Each
//! transaction still requires separate browser review and wallet approval.
mod commands;

use commands::Host;
pub use ghostlink_desktop::DesktopClient;
use ghostlink_desktop::{DesktopCapabilities, Error};
use tauri::{
    Manager, RunEvent, Runtime, WindowEvent,
    ipc::{Invoke, InvokeBody, JavaScriptChannelId},
    plugin::TauriPlugin,
    utils::acl::ExecutionContext,
    webview::PageLoadEvent,
};
use zeroize::Zeroizing;

/// Install login support only. Clone the same client for protected native calls.
pub fn init<R: Runtime>(client: DesktopClient) -> TauriPlugin<R> {
    Builder::new(client).build()
}

/// Native configuration. The renderer cannot choose the service, network,
/// credentials, payment destination or amount.
#[must_use]
pub struct Builder {
    client: DesktopClient,
    account_payments: bool,
    guest: Option<Zeroizing<String>>,
    #[cfg(feature = "test-support")]
    fixture_browser: Option<fn(&str) -> bool>,
}

impl Builder {
    /// Start with both payment paths disabled.
    pub fn new(client: DesktopClient) -> Self {
        Self {
            client,
            account_payments: false,
            guest: None,
            #[cfg(feature = "test-support")]
            fixture_browser: None,
        }
    }

    /// Debug-only fixture. The alternate browser is restricted to a loopback
    /// service, test certificate and memory credentials. The companion client
    /// lets the fixture exercise protected requests without exposing secrets.
    #[cfg(feature = "test-support")]
    pub fn for_testing(
        origin: &str,
        client_id: &str,
        network: &str,
        ca_pem: &[u8],
        launch: fn(&str) -> bool,
    ) -> ghostlink_desktop::Result<(Self, DesktopClient)> {
        let client = DesktopClient::for_testing(origin, client_id, network, ca_pem)?;
        let mut builder = Self::new(client.clone());
        builder.fixture_browser = Some(launch);
        Ok((builder, client))
    }

    fn launch(&self, url: &str) -> bool {
        #[cfg(feature = "test-support")]
        if let Some(launch) = self.fixture_browser {
            return launch(url);
        }
        open::that_detached(url).is_ok()
    }

    /// Allow browser review of merchant-defined orders for the signed-in account.
    pub fn account_payments(mut self, enabled: bool) -> Self {
        self.account_payments = enabled;
        self
    }

    /// Enable guest checkout using a merchant-issued token from trusted native code.
    /// Provision it before registration and keep it out of the renderer and logs.
    pub fn guest_credential(mut self, token: String) -> ghostlink_desktop::Result<Self> {
        let token = Zeroizing::new(token);
        if token.len() != 64
            || !token
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
        {
            return Err(Error::Configuration);
        }
        self.guest = Some(token);
        Ok(self)
    }

    /// Read the public host flags without accessing credentials or the network.
    pub fn capabilities(&self) -> DesktopCapabilities {
        DesktopCapabilities::new(self.account_payments, self.guest.is_some())
    }

    /// Register once per app. Grant only the corresponding permission sets to
    /// the local `main` webview in the `main` window.
    pub fn build<R: Runtime>(self) -> TauriPlugin<R> {
        let handler = dispatch::<R>();
        tauri::plugin::Builder::new("ghostlink")
            .setup(move |app, _| {
                if !app.manage(Host::new(self)) {
                    return Err("Ghostlink is already registered".into());
                }
                Ok(())
            })
            .invoke_handler(move |invoke: Invoke<R>| {
                let view = invoke.message.webview_ref();
                // Tauri matches window OR webview patterns. Require both labels
                // and a local origin even if another capability grants more.
                let local = invoke.acl.as_deref().is_some_and(|rules| {
                    !rules.is_empty() && rules.iter().all(|rule| rule.context == ExecutionContext::Local)
                });
                if !local || view.label() != "main" || view.window_ref().label() != "main" {
                    invoke.resolver.reject("FORBIDDEN");
                    return true;
                }
                if !valid_args(invoke.message.command(), invoke.message.payload()) {
                    invoke.resolver.reject("REJECTED");
                    return true;
                }
                handler(invoke)
            })
            .on_page_load(|view, payload| {
                if view.label() == "main" && matches!(payload.event(), PageLoadEvent::Started) {
                    view.state::<Host>().reset();
                }
            })
            .on_event(|app, event| {
                if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit)
                    || matches!(event, RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } if label == "main")
                {
                    app.state::<Host>().reset();
                }
            })
            .on_drop(|app| {
                if let Some(host) = app.try_state::<Host>() {
                    host.reset();
                }
            })
            .build()
    }
}

fn dispatch<R: Runtime>() -> impl Fn(Invoke<R>) -> bool {
    tauri::generate_handler![
        commands::desktop_capabilities,
        commands::login,
        commands::cancel_login,
        commands::copy_link,
        commands::session,
        commands::logout,
        commands::start_payment,
        commands::payment_status,
        commands::copy_payment_link,
        commands::start_guest_payment,
        commands::guest_payment_status,
        commands::copy_guest_payment_link,
    ]
}

// The command macro accepts extra fields. Reject them before deserialization
// so the versioned bridge never accepts raw URLs, secrets or payment terms.
fn valid_args(command: &str, body: &InvokeBody) -> bool {
    let InvokeBody::Json(value) = body else {
        return false;
    };
    let key = match command {
        "login" => "progress",
        "start_payment"
        | "payment_status"
        | "copy_payment_link"
        | "start_guest_payment"
        | "guest_payment_status"
        | "copy_guest_payment_link" => "orderId",
        "desktop_capabilities" | "session" | "logout" | "cancel_login" | "copy_link" => {
            return value.is_null() || value.as_object().is_some_and(|fields| fields.is_empty());
        }
        _ => return false,
    };
    let Some(fields) = value.as_object() else {
        return false;
    };
    let Some(value) = value[key].as_str() else {
        return false;
    };
    fields.len() == 1 && (key != "progress" || value.parse::<JavaScriptChannelId>().is_ok())
}

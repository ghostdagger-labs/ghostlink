// Compiled in the external app only. No product services or user credentials.
#[cfg(any(not(debug_assertions), feature = "companion", feature = "smoke"))]
compile_error!("The offline pilot requires a separate debug app.");

use serde_json::Value;
use std::io::{self, IsTerminal, Write};
use tauri::{AppHandle, State};
use tauri_plugin_ghostlink::{Builder, DesktopClient};

struct Order {
    client: DesktopClient,
    guest: Option<String>,
    id: String,
}

fn receive() -> String {
    let mut line = String::new();
    assert!(io::stdin().read_line(&mut line).unwrap() > 0);
    line.trim().to_owned()
}

fn send(value: &str) -> bool {
    // The runner captures stdout in a private pipe and never logs its contents.
    let mut pipe = io::stdout().lock();
    writeln!(pipe, "{value}").and_then(|_| pipe.flush()).is_ok()
}

#[tauri::command]
async fn step() -> String {
    assert!(send("ready"));
    tauri::async_runtime::spawn_blocking(receive).await.unwrap()
}

#[tauri::command]
fn order(state: State<'_, Order>) -> (String, bool) {
    (state.id.clone(), state.guest.is_some())
}

#[tauri::command]
async fn delivery(state: State<'_, Order>) -> Result<bool, ()> {
    let path = format!("/delivery/{}", state.id);
    let result = match &state.guest {
        Some(token) => state.client.get_guest::<Value>(&path, token).await,
        None => state.client.get_authenticated::<Value>(&path).await,
    };
    match result {
        Ok(receipt) if receipt["orderId"] == state.id && receipt["delivered"] == true => Ok(true),
        Err(err) if err.code() == "FORBIDDEN" => Ok(false),
        _ => Err(()),
    }
}

#[tauri::command]
fn finish(app: AppHandle, ok: bool) {
    app.exit(if ok { 0 } else { 1 });
}

pub fn run() {
    // The renderer cannot supply the origin, certificate, credential or order.
    assert!(!io::stdin().is_terminal() && !io::stdout().is_terminal());
    let origin = receive();
    let cert = std::fs::read(receive()).unwrap();
    let id = uuid::Uuid::parse_str(&receive()).unwrap().to_string();
    let token = receive();
    let guest = (!token.is_empty()).then_some(token);
    assert_eq!(crate::api::NETWORK, "testnet-10");
    let (builder, client) =
        Builder::for_testing(&origin, "kassette-pilot", crate::api::NETWORK, &cert, send)
            .expect("Local fixture configuration");
    let mut plugin = builder.account_payments(guest.is_none());
    if let Some(token) = &guest {
        plugin = plugin.guest_credential(token.clone()).unwrap();
    }
    let context = tauri::generate_context!();
    assert_eq!(
        context.config().identifier,
        "invalid.ghostlink.kassette.pilot"
    );
    assert!(send(context.config().version.as_deref().unwrap()));
    tauri::Builder::default()
        .plugin(plugin.build())
        .manage(Order { client, guest, id })
        .invoke_handler(tauri::generate_handler![order, step, delivery, finish])
        .run(context)
        .expect("Pilot startup");
}

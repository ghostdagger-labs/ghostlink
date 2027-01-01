use super::*;
use serde_json::{Value, json};
use tauri::{
    WebviewWindow, WebviewWindowBuilder,
    ipc::{CallbackFn, Origin},
    test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder},
    webview::InvokeRequest,
};

const LOCAL: &str = if cfg!(windows) {
    "http://tauri.localhost/"
} else {
    "tauri://localhost/"
};
const REMOTE: &str = "https://wallet.example/desktop";

#[test]
fn protected_probe_returns_only_the_validated_account() {
    let expected = "fixture-account".to_owned();
    let account = |id: &str| Account {
        account_id: id.to_owned(),
    };
    assert_eq!(
        account(&expected).verify(expected.clone()),
        Ok(expected.clone())
    );
    for other in ["different-account", "private diagnostic", ""] {
        assert_eq!(
            account(other).verify(expected.clone()),
            Err("INVALID_RESPONSE")
        );
    }
}

#[test]
fn compiled_acl_only_grants_wallet_actions_to_the_local_main_webview() {
    let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    let authority = context.runtime_authority_mut();
    let remote = Origin::Remote {
        url: REMOTE.parse().unwrap(),
    };
    for command in [
        "configuration",
        "check_api",
        "plugin:ghostlink|desktop_capabilities",
        "plugin:ghostlink|login",
        "plugin:ghostlink|cancel_login",
        "plugin:ghostlink|copy_link",
        "plugin:ghostlink|session",
        "plugin:ghostlink|logout",
        "plugin:ghostlink|start_payment",
        "plugin:ghostlink|payment_status",
        "plugin:ghostlink|copy_payment_link",
        "plugin:ghostlink|start_guest_payment",
        "plugin:ghostlink|guest_payment_status",
        "plugin:ghostlink|copy_guest_payment_link",
    ] {
        assert!(
            authority
                .resolve_access(command, "main", "main", &Origin::Local)
                .is_some(),
            "{command}"
        );
        for (window, webview, origin) in [
            ("main", "main", &remote),
            ("main", "other", &Origin::Local),
            ("other", "other", &Origin::Local),
        ] {
            assert!(
                authority
                    .resolve_access(command, window, webview, origin)
                    .is_none(),
                "{command}"
            );
        }
        if let Some(alias) = command.strip_prefix("plugin:ghostlink|") {
            assert!(
                authority
                    .resolve_access(alias, "main", "main", &Origin::Local)
                    .is_none(),
                "{alias}"
            );
        }
    }
    for command in [
        "get_authenticated",
        "get_guest",
        "plugin:ghostlink|configuration",
        "plugin:ghostlink|check_api",
        "plugin:ghostlink|get_authenticated",
        "plugin:ghostlink|get_guest",
        "plugin:ghostlink|open_url",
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

fn invoke(
    view: &WebviewWindow<MockRuntime>,
    url: &str,
    command: &str,
    args: Value,
) -> Result<Value, Value> {
    get_ipc_response(
        view,
        InvokeRequest {
            cmd: format!("plugin:ghostlink|{command}"),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().unwrap(),
            body: args.into(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_owned(),
        },
    )
    .map(|value| value.deserialize().unwrap())
}

#[test]
fn plugin_enforces_native_options_and_exact_ipc_shapes_with_the_compiled_permissions() {
    // No account calls, OS store, system clipboard, external browser or network.
    let client = DesktopClient::new("https://merchant.example", CLIENT_ID, "testnet-10").unwrap();
    let app = mock_builder()
        .plugin(tauri_plugin_ghostlink::init(client))
        .build(tauri::generate_context!())
        .unwrap();
    let main = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let other = WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .unwrap();
    assert_eq!(
        invoke(&main, LOCAL, "desktop_capabilities", json!({})),
        Ok(json!({"protocolVersion": 1, "accountPayments": false, "guestPayments": false}))
    );
    assert!(invoke(&other, LOCAL, "desktop_capabilities", json!({})).is_err());
    assert!(invoke(&main, REMOTE, "desktop_capabilities", json!({})).is_err());
    assert_eq!(
        invoke(&main, LOCAL, "cancel_login", json!({})),
        Ok(Value::Null)
    );
    assert_eq!(
        invoke(&main, LOCAL, "copy_link", json!({})),
        Err(json!("LOGIN_LINK_UNAVAILABLE"))
    );
    for (command, args) in [
        ("login", json!({"progress": "invalid"})),
        (
            "desktop_capabilities",
            json!({"url": "https://other.example"}),
        ),
        ("start_payment", json!({"orderId": "example", "amount": 2})),
        (
            "start_guest_payment",
            json!({"orderId": "example", "token": "secret"}),
        ),
    ] {
        assert_eq!(invoke(&main, LOCAL, command, args), Err(json!("REJECTED")));
    }
    for (command, expected) in [
        ("start_payment", "UNSUPPORTED_PAYMENT"),
        ("payment_status", "UNSUPPORTED_PAYMENT"),
        ("copy_payment_link", "UNSUPPORTED_PAYMENT"),
        ("start_guest_payment", "GUEST_UNAVAILABLE"),
        ("guest_payment_status", "GUEST_UNAVAILABLE"),
        ("copy_guest_payment_link", "GUEST_UNAVAILABLE"),
    ] {
        assert_eq!(
            invoke(&main, LOCAL, command, json!({"orderId": "example"})),
            Err(json!(expected))
        );
    }
}

#[test]
fn configured_payment_paths_report_public_flags_and_native_validation_codes() {
    let client = DesktopClient::new("https://merchant.example", CLIENT_ID, "testnet-10").unwrap();
    let plugin = Ghostlink::new(client)
        .account_payments(true)
        .guest_credential("ab09".repeat(16))
        .unwrap();
    let app = mock_builder()
        .plugin(plugin.build())
        .build(tauri::generate_context!())
        .unwrap();
    let main = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    assert_eq!(
        invoke(&main, LOCAL, "desktop_capabilities", json!({})),
        Ok(json!({"protocolVersion": 1, "accountPayments": true, "guestPayments": true}))
    );
    // The native client rejects a malformed order before keyring or HTTP access.
    for command in [
        "start_payment",
        "payment_status",
        "copy_payment_link",
        "start_guest_payment",
        "guest_payment_status",
        "copy_guest_payment_link",
    ] {
        assert_eq!(
            invoke(&main, LOCAL, command, json!({"orderId": "invalid/fixture"})),
            Err(json!("INVALID_ORDER"))
        );
    }
}

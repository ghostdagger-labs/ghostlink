fn main() {
    let commands = tauri_build::AppManifest::new().commands(&[
        "configuration",
        "desktop_capabilities",
        "login",
        "cancel_login",
        "copy_link",
        "session",
        "check_api",
        "start_payment",
        "payment_status",
        "copy_payment_link",
        "start_guest_payment",
        "guest_payment_status",
        "copy_guest_payment_link",
        "logout",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("build Tauri desktop example");
}

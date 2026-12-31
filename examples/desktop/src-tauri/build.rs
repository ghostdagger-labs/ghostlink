fn main() {
    let commands = tauri_build::AppManifest::new().commands(&[
        "configuration",
        "login",
        "cancel_login",
        "copy_link",
        "session",
        "check_api",
        "logout",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("build Tauri desktop example");
}

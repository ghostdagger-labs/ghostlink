fn main() {
    let commands = tauri_build::AppManifest::new().commands(&["configuration", "check_api"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("build Tauri desktop example");
}

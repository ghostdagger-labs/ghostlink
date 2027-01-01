fn main() {
    println!("cargo:rerun-if-changed=permissions/ghostlink.toml");
    // Tauri generates command permissions, a schema and reference docs relative
    // to the build script's working directory. Registry sources are immutable.
    // Rebuild only this plugin's generated inputs, including after a command
    // is removed, and let Tauri pass their paths to the consuming application.
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo OUT_DIR"));
    let permissions = out.join("permissions");
    if permissions.exists() {
        std::fs::remove_dir_all(&permissions).expect("reset generated Ghostlink permissions");
    }
    std::fs::create_dir_all(&permissions).expect("prepare Ghostlink permissions");
    std::fs::copy(
        "permissions/ghostlink.toml",
        permissions.join("ghostlink.toml"),
    )
    .expect("copy Ghostlink permission sets");
    std::env::set_current_dir(&out).expect("generate Ghostlink permissions under OUT_DIR");
    tauri_plugin::Builder::new(&[
        "desktop_capabilities",
        "login",
        "cancel_login",
        "copy_link",
        "session",
        "logout",
        "start_payment",
        "payment_status",
        "copy_payment_link",
        "start_guest_payment",
        "guest_payment_status",
        "copy_guest_payment_link",
    ])
    .build();
}

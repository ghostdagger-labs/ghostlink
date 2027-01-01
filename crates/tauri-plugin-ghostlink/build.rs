fn main() {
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

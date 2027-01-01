//! Only this process opens browser links, touches the clipboard and uses the OS keyring.
#[path = "../../../../packages/ghostlink-desktop/electron/native/host.rs"]
mod host;
#[path = "../../../../packages/ghostlink-desktop/electron/native/system.rs"]
mod system;

use ghostlink_desktop::{DesktopClient, Error};

const CLIENT: &str = match option_env!("GHOSTLINK_CLIENT_ID") {
    Some(client) => client,
    None => "ghostlink-desktop",
};
const ORIGIN: &str = match option_env!("GHOSTLINK_ORIGIN") {
    Some(origin) => origin,
    None => "https://localhost:3443",
};
const NETWORK: &str = match option_env!("GHOSTLINK_NETWORK") {
    Some(network) => network,
    None => "testnet-10",
};

fn client() -> ghostlink_desktop::Result<DesktopClient> {
    #[cfg(debug_assertions)]
    if let Some(path) = option_env!("GHOSTLINK_DEV_CA") {
        if !std::path::Path::new(path).is_absolute() {
            return Err(Error::Configuration);
        }
        let cert = std::fs::read(path).map_err(|_| Error::Configuration)?;
        return DesktopClient::with_local_ca(ORIGIN, CLIENT, NETWORK, &cert);
    }
    DesktopClient::new(ORIGIN, CLIENT, NETWORK)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    host::serve(
        client()?,
        ORIGIN,
        NETWORK,
        system::System::default(),
        Some("/api/private"),
    )
    .await;
    Ok(())
}

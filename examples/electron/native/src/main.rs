//! Only this process opens browser links, touches the clipboard and uses the OS keyring.
mod host;

use arboard::Clipboard;
use ghostlink_desktop::{DesktopClient, Error};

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
        return DesktopClient::with_local_ca(ORIGIN, host::CLIENT, NETWORK, &cert);
    }
    DesktopClient::new(ORIGIN, host::CLIENT, NETWORK)
}

struct System(Option<Clipboard>);

impl host::Actions for System {
    fn open(&mut self, url: &str) -> bool {
        open::that_detached(url).is_ok()
    }

    fn copy(&mut self, url: &str) -> bool {
        #[cfg(target_os = "macos")]
        use arboard::SetExtApple;
        #[cfg(target_os = "linux")]
        use arboard::SetExtLinux;
        #[cfg(target_os = "windows")]
        use arboard::SetExtWindows;

        if self.0.is_none() {
            self.0 = Clipboard::new().ok();
        }
        let Some(clipboard) = self.0.as_mut() else {
            return false;
        };
        let set = clipboard.set();
        #[cfg(target_os = "windows")]
        let set = set.exclude_from_monitoring();
        #[cfg(not(target_os = "windows"))]
        let set = set.exclude_from_history();
        set.text(url).is_ok()
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    host::serve(client()?, ORIGIN, NETWORK, System(None)).await;
    Ok(())
}

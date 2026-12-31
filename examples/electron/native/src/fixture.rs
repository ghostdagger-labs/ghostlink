//! Only this test binary accepts an ephemeral loopback origin at runtime.
//! It has no browser, keyring or clipboard side effects.
mod host;
use ghostlink_desktop::DesktopClient;

struct Simulated;

impl host::Actions for Simulated {
    fn open(&mut self, _: &str) -> bool {
        false
    }
    fn copy(&mut self, _: &str) -> bool {
        true
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let origin = std::env::var("TEST_ORIGIN")?;
    let pem = std::fs::read(std::env::var("TEST_CA")?)?;
    let client = DesktopClient::for_testing(&origin, host::CLIENT, "testnet-10", &pem)?;
    host::serve(client, &origin, "testnet-10", Simulated).await;
    Ok(())
}

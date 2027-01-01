//! Private companion to tests/desktop/restart.test.ts. Each CI process runs
//! one step. Local checks keep the same in-memory client across steps.
use ghostlink_desktop::{DesktopClient, Error};
use serde_json::Value;
use std::io::{self, Write};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().collect();
    let origin = &args[1];
    let cert = std::fs::read(&args[2])?;
    let account = &args[3];
    let client_id = "ghostlink-desktop";
    let network = "testnet-10";
    let client = match args[4].as_str() {
        "memory" => DesktopClient::for_testing(origin, client_id, network, &cert)?,
        "keyring"
            if std::env::var("GHOSTLINK_RUN_KEYRING_PROBE").as_deref() == Ok("1")
                && std::env::var("GITHUB_ACTIONS").as_deref() == Ok("true") =>
        {
            DesktopClient::with_local_ca(origin, client_id, network, &cert)?
        }
        _ => return Err("OS credential check requires explicit opt-in on disposable CI".into()),
    };

    for line in io::stdin().lines() {
        match line?.as_str() {
            "login" => {
                assert!(client.session().await?.is_none());
                let pending = client.start().await?;
                // The runner consumes this one-use URL over a private pipe.
                println!("{}", pending.authorization_url());
                io::stdout().flush()?;
                assert!(&pending.finish().await?.account_id == account);
            }
            "restore" => {
                let session = client.session().await?.ok_or("missing restored session")?;
                assert!(&session.account_id == account);
                let profile: Value = client.get_authenticated("/api/private").await?;
                assert!(profile["accountId"] == session.account_id);
            }
            "offline" => {
                assert!(matches!(
                    client.logout().await,
                    Err(Error::RevocationPending)
                ));
                assert!(matches!(
                    client.get_authenticated::<Value>("/api/private").await,
                    Err(Error::RevocationPending)
                ));
            }
            "retry" => {
                // The durable marker must block access even after reconnection.
                assert!(matches!(
                    client.get_authenticated::<Value>("/api/private").await,
                    Err(Error::RevocationPending)
                ));
                assert!(matches!(
                    client.start().await,
                    Err(Error::RevocationPending)
                ));
                assert!(client.session().await?.is_none());
            }
            "absent" => {
                // Here the service is offline again. Even a stale credential
                // would require an attempted HTTP exchange and fail the test.
                assert!(client.session().await?.is_none());
                assert!(matches!(
                    client.get_authenticated::<Value>("/api/private").await,
                    Err(Error::Unauthorized)
                ));
            }
            "cleanup" => client.logout().await?,
            _ => return Err("unknown test step".into()),
        }
        println!("ok");
        io::stdout().flush()?;
    }
    Ok(())
}

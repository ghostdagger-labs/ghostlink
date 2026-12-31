//! Private driver for tests/desktop. One-time URLs and a public payment receipt
//! travel only over the test runner's pipe. No browser launch, keychain access or real funds.
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use ghostlink_desktop::{DesktopClient, Error};
    use std::io::Write;
    let args: Vec<String> = std::env::args().collect();
    let client = DesktopClient::for_testing(
        &args[1],
        "ghostlink-desktop",
        "testnet-10",
        &std::fs::read(&args[2])?,
    )?;
    assert!(client.session().await?.is_none());
    let pending = client.start().await?;
    assert!(matches!(client.start().await, Err(Error::Busy)));
    println!("{}", pending.authorization_url());
    std::io::stdout().flush()?;
    if args[3] == "deny" {
        assert!(matches!(pending.finish().await, Err(Error::Denied)));
    } else {
        let session = pending.finish().await?;
        if args[3] == "extension" {
            let mut expected = String::new();
            std::io::stdin().read_line(&mut expected)?;
            assert_eq!(session.account_id, expected.trim());
        } else {
            assert_eq!(session.account_id, args[3]);
        }
        let restored = client.session().await?.unwrap();
        assert_eq!(session.account_id, restored.account_id);
        let resource: serde_json::Value = client.get_authenticated("/api/private").await?;
        assert_eq!(resource["accountId"], session.account_id);
        if let Some(order_id) = args.get(4) {
            assert!(client.payment_status(order_id).await?.is_none());
            let start = client.start_payment(order_id).await?;
            assert_eq!(start.payment.account_id, session.account_id);
            let repeated = client.start_payment(order_id).await?;
            assert!(repeated.authorization_url().is_none());
            assert_eq!(repeated.payment, start.payment);
            println!(
                "{}",
                start
                    .authorization_url()
                    .ok_or("Expected a new payment link")?
            );
            std::io::stdout().flush()?;
            let mut action = String::new();
            std::io::stdin().read_line(&mut action)?;
            assert_eq!(action.trim(), "status");
            let payment = client
                .payment_status(order_id)
                .await?
                .ok_or("Missing payment")?;
            println!("{}", serde_json::to_string(&payment)?);
            std::io::stdout().flush()?;
        }
        client.logout().await?;
        assert!(matches!(
            client
                .get_authenticated::<serde_json::Value>("/api/private")
                .await,
            Err(Error::Unauthorized)
        ));
    }
    assert!(client.session().await?.is_none());
    Ok(())
}

//! Private driver for tests/desktop. One-time URLs and a public payment receipt
//! travel only over the test runner's pipe. No browser launch, keychain access or real funds.
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use ghostlink_desktop::{DesktopClient, DesktopPayment, Error, VerificationStatus};
    use std::io::Write;
    let args: Vec<String> = std::env::args().collect();
    let client = DesktopClient::for_testing(
        &args[1],
        "ghostlink-desktop",
        &std::env::var("GHOSTLINK_TEST_NETWORK").unwrap_or_else(|_| "testnet-10".into()),
        &std::fs::read(&args[2])?,
    )?;
    assert!(client.session().await?.is_none());
    if args[3] == "guest" {
        let order_id = &args[4];
        let mut token = zeroize::Zeroizing::new(String::new());
        std::io::stdin().read_line(&mut token)?;
        let token = token.trim();
        assert!(
            client
                .guest_payment_status(order_id, token)
                .await?
                .is_none()
        );
        let first = client.start_guest_payment(order_id, token).await?;
        let duplicate = client.start_guest_payment(order_id, token).await?;
        assert!(duplicate.authorization_url().is_none());
        assert_eq!(first.payment, duplicate.payment);
        println!("{}", first.authorization_url().ok_or("missing guest link")?);
        std::io::stdout().flush()?;
        for _ in 0..if args.get(5).is_some_and(|v| v == "recheck") {
            2
        } else {
            1
        } {
            let mut action = String::new();
            std::io::stdin().read_line(&mut action)?;
            assert_eq!(action.trim(), "status");
            let receipt = client
                .guest_payment_status(order_id, token)
                .await?
                .ok_or("missing guest receipt")?;
            let path = format!("/api/guest-orders/{order_id}/entitlement");
            let grant = client.get_guest::<serde_json::Value>(&path, token).await;
            if let Some(observation) = receipt.verification.as_ref()
                && observation.status == VerificationStatus::Confirmed
            {
                let grant = grant?;
                assert_eq!(grant["kind"], "guest");
                assert_eq!(grant["orderId"], order_id.as_str());
                assert_eq!(
                    grant["transactionId"].as_str(),
                    observation.transaction_id.as_deref()
                );
                assert!(grant.get("accountId").is_none());
            } else {
                assert!(matches!(grant, Err(Error::Forbidden)));
            }
            println!("{}", serde_json::to_string(&receipt)?);
            std::io::stdout().flush()?;
        }
        assert!(client.session().await?.is_none());
        assert!(matches!(
            client.start_payment(order_id).await,
            Err(Error::Unauthorized)
        ));
        return Ok(());
    }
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
            let reads = if args.get(5).is_some_and(|value| value == "recheck") {
                2
            } else {
                1
            };
            let mut report = None;
            for index in 0..reads {
                let mut action = String::new();
                std::io::stdin().read_line(&mut action)?;
                assert_eq!(action.trim(), "status");
                let payment = client
                    .payment_status(order_id)
                    .await?
                    .ok_or("Missing payment")?;
                let path = format!("/api/orders/{order_id}/entitlement");
                let result = client.get_authenticated::<serde_json::Value>(&path).await;
                if reads == 2 {
                    let snapshot = payment
                        .verification
                        .as_ref()
                        .ok_or("Missing verification")?;
                    if index == 0 {
                        assert_ne!(snapshot.status, VerificationStatus::Confirmed);
                        assert!(matches!(result, Err(Error::Forbidden)));
                    } else {
                        let grant = result?;
                        assert_eq!(snapshot.status, VerificationStatus::Confirmed);
                        assert_eq!(grant["orderId"], order_id.as_str());
                        assert_eq!(grant["accountId"], session.account_id);
                        assert_eq!(
                            grant["transactionId"].as_str(),
                            snapshot.transaction_id.as_deref()
                        );
                    }
                } else {
                    // Verify denial with a valid session, before logout can mask a grant.
                    assert!(matches!(result, Err(Error::Forbidden)));
                }
                let receipt = serde_json::to_string(&payment)?;
                let wallet = DesktopPayment {
                    verification: None,
                    ..payment
                };
                if let Some(first) = report.as_ref() {
                    assert_eq!(&wallet, first, "Network checks changed the wallet report");
                }
                report = Some(wallet);
                println!("{receipt}");
                std::io::stdout().flush()?;
            }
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

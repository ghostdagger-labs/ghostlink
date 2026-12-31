use super::*;
use serde_json::Value;

const ORIGIN: &str = "https://app.example";
const CLIENT: &str = "ghostlink-desktop";
const ORDER: &str = "test-order";

fn iso(t: OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z",
        t.year(),
        t.month() as u8,
        t.day(),
        t.hour(),
        t.minute(),
        t.second()
    )
}

fn session() -> AuthSession {
    let address = "qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes5z8rkmpd";
    let now = OffsetDateTime::now_utc();
    AuthSession {
        account_id: format!("kaspa:testnet-10:{address}"),
        address: format!("kaspatest:{address}"),
        network: "testnet-10".into(),
        chain_id: "kaspa:testnet-10".into(),
        issued_at: iso(now - Duration::from_secs(10)),
        expires_at: iso(now + Duration::from_secs(600)),
        idle_expires_at: iso(now + Duration::from_secs(600)),
    }
}

fn order() -> Value {
    let session = session();
    let now = OffsetDateTime::now_utc();
    json!({
        "clientId": CLIENT, "orderId": ORDER, "network": session.network,
        "accountId": session.account_id, "fromAddress": session.address,
        "toAddress": session.address, "amountSompi": "25000000",
        "createdAt": iso(now), "updatedAt": iso(now),
        "expiresAt": iso(now + Duration::from_secs(300)),
        "status": "pending", "walletId": null, "transactionIds": [],
    })
}

fn parse(value: Value) -> Result<PaymentStart> {
    serde_json::from_value::<StartResponse>(value)
        .map_err(|_| Error::InvalidPayment)?
        .validate(ORIGIN, CLIENT, ORDER, &session())
}

#[test]
fn accepts_one_exact_launch_link_only_for_pending_orders() {
    let payment = order();
    let handle = "b".repeat(64);
    let url = format!("{ORIGIN}/desktop#payment={handle}");
    let mut start = parse(json!({"payment": payment, "authorizationUrl": url})).unwrap();
    assert_eq!(start.authorization_url(), Some(url.as_str()));
    assert_eq!(serde_json::to_value(&start.payment).unwrap(), payment);
    start.payment.expires_at = "2001-01-01T00:00:00.000Z".into();
    assert!(start.authorization_url().is_none());
    let repeated = parse(json!({"payment": payment})).unwrap();
    assert!(repeated.authorization_url().is_none());
    for bad in [
        url.replace(ORIGIN, "https://app.example@evil.example"),
        url.replace("https:", "http:"),
        url.replace("#payment", "#request"),
        url.replace("#payment", "?payment"),
        url.replace(&handle, &handle.to_uppercase()),
        url.clone() + "&order=test",
        url.clone() + "\n",
    ] {
        assert!(parse(json!({"payment":payment,"authorizationUrl":bad})).is_err());
    }
    let mut denied = payment.clone();
    denied["status"] = json!("denied");
    assert!(parse(json!({"payment":denied,"authorizationUrl":url})).is_err());
    assert!(parse(json!({"payment":payment,"authorizationUrl":null})).is_err());
    assert!(parse(json!({"payment":null})).is_err());
    assert!(
        serde_json::from_value::<StatusResponse>(json!({"payment":null}))
            .unwrap()
            .payment
            .is_none()
    );
    assert!(serde_json::from_value::<StatusResponse>(json!({})).is_err());
    assert!(
        serde_json::from_value::<StatusResponse>(json!({"payment":payment,"authorizationUrl":url}))
            .is_err()
    );
}

#[test]
fn rejects_changed_identity_amount_network_and_private_projection_fields() {
    let now = OffsetDateTime::now_utc();
    let payment = order();
    for (field, replacement) in [
        ("orderId", json!("other")),
        ("clientId", json!("other")),
        ("accountId", json!("unverified")),
        ("network", json!("testnet-11")),
        ("fromAddress", json!("other")),
        ("toAddress", json!("kaspa:other")),
        ("amountSompi", json!("0")),
        ("amountSompi", json!("001")),
        ("amountSompi", json!("+1")),
        ("amountSompi", json!("1.5")),
        ("amountSompi", json!(10)),
        ("amountSompi", json!("2870000000000000001")),
        ("expiresAt", json!(iso(now + Duration::from_secs(330)))),
        ("updatedAt", json!(iso(now - Duration::from_secs(100)))),
        ("status", json!("confirmed")),
        ("walletId", json!("kasten")),
        ("transactionIds", json!(["a".repeat(64)])),
        ("reportToken", json!("private")),
    ] {
        let mut changed = payment.clone();
        changed[field] = replacement;
        assert!(parse(json!({"payment":changed})).is_err(), "{field}");
    }
    let mut missing = payment;
    missing.as_object_mut().unwrap().remove("walletId");
    assert!(parse(json!({"payment":missing})).is_err());
}

#[test]
fn supports_old_receipts_and_rejects_inconsistent_outcomes() {
    let mut payment = order();
    payment["createdAt"] = json!("2001-01-01T00:00:00.000Z");
    payment["expiresAt"] = json!("2001-01-01T00:05:00.000Z");
    assert!(parse(json!({"payment":payment})).is_err());
    for status in ["expired", "denied", "unknown", "rejected", "submitted"] {
        payment["status"] = json!(status);
        if status == "unknown" || status == "rejected" || status == "submitted" {
            payment["walletId"] = Value::Null;
            assert!(parse(json!({"payment":payment})).is_err());
            payment["walletId"] = json!("kasten");
        }
        if status == "submitted" {
            assert!(parse(json!({"payment":payment})).is_err());
            payment["transactionIds"] = json!(["1".repeat(64), "2".repeat(64)]);
            for wallet in ["kasware", "kastle", "kasten"] {
                payment["walletId"] = json!(wallet);
                assert!(parse(json!({"payment":payment})).is_ok());
            }
            payment["amountSompi"] = json!("2870000000000000000");
        }
        assert!(
            parse(json!({"payment":payment}))
                .unwrap()
                .authorization_url()
                .is_none()
        );
    }
    for invalid in [
        vec!["0".repeat(64), "0".repeat(64)],
        vec!["A".repeat(64)],
        vec!["bad".into()],
    ] {
        payment["transactionIds"] = json!(invalid);
        assert!(parse(json!({"payment":payment})).is_err());
    }
}

#[tokio::test]
async fn maximum_receipt_fits_the_payment_limit_only() {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    let mut payment = order();
    payment["status"] = json!("submitted");
    payment["walletId"] = json!("kasten");
    payment["transactionIds"] = json!(
        (0..MAX_IDS)
            .map(|i| format!("{i:064x}"))
            .collect::<Vec<_>>()
    );
    let body = serde_json::to_vec(&json!({"payment":payment})).unwrap();
    assert!((64 * 1024..MAX_PAYMENT_RESPONSE).contains(&body.len()));
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/fixture", server.local_addr().unwrap());
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let mut socket = server.accept().await.unwrap().0;
            let mut headers = [0u8; 1024];
            socket.read_exact(&mut headers[..3]).await.unwrap();
            assert_eq!(&headers[..3], b"GET");
            let mut n = 3;
            while !headers[..n].ends_with(b"\r\n\r\n") {
                let count = socket.read(&mut headers[n..]).await.unwrap();
                assert!(count > 0);
                n += count;
            }
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            let _ = socket.write_all(&body).await;
        }
    });
    // The fixture carries no bearer credentials. Real native requests are HTTPS-only.
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let receipt = request_bounded::<StatusResponse>(http.get(&url), MAX_PAYMENT_RESPONSE)
        .await
        .unwrap()
        .payment
        .unwrap();
    receipt.validate(CLIENT, ORDER, &session()).unwrap();
    assert_eq!(receipt.transaction_ids.len(), MAX_IDS);
    assert!(matches!(
        crate::protocol::request::<StatusResponse>(http.get(url)).await,
        Err(Error::InvalidResponse)
    ));
    server.await.unwrap();
    payment["transactionIds"]
        .as_array_mut()
        .unwrap()
        .push(json!("f".repeat(64)));
    assert!(parse(json!({"payment":payment})).is_err());
}

fn initial_verification() -> Value {
    json!({
        "status": "pending", "transactionId": null, "acceptingBlockHash": null,
        "blueScoreDepth": 0, "requiredBlueScoreDepth": 15, "checkedAt": null, "grantedAt": null
    })
}

fn confirmed_verification() -> Value {
    let checked = iso(OffsetDateTime::now_utc());
    json!({
        "status": "confirmed", "transactionId": "b".repeat(64), "acceptingBlockHash": "c".repeat(64),
        "blueScoreDepth": 15, "requiredBlueScoreDepth": 15, "checkedAt": checked, "grantedAt": checked
    })
}

fn check_payment(receipt: &Value, snapshot: &Value) -> Result<DesktopPayment> {
    let mut payment = receipt.clone();
    payment["verification"] = snapshot.clone();
    let response: StatusResponse =
        serde_json::from_value(json!({"payment":payment})).map_err(|_| Error::InvalidPayment)?;
    let receipt = response.payment.ok_or(Error::InvalidPayment)?;
    receipt.validate(CLIENT, ORDER, &session())?;
    // Exactly the same public metadata is sent to the desktop WebView.
    assert_eq!(serde_json::to_value(&receipt).unwrap(), payment);
    Ok(receipt)
}

#[test]
fn network_verification_is_separate_from_the_wallet_report() {
    let mut payment = order();
    for status in ["pending", "denied", "expired"] {
        payment["status"] = json!(status);
        assert!(check_payment(&payment, &initial_verification()).is_ok());
        assert!(check_payment(&payment, &confirmed_verification()).is_err());
    }

    payment["walletId"] = json!("kasten");
    for status in ["unknown", "rejected", "submitted"] {
        payment["status"] = json!(status);
        if status == "submitted" {
            payment["transactionIds"] = json!(["a".repeat(64)]);
        }
        let confirmed = confirmed_verification();
        let checked = check_payment(&payment, &confirmed).unwrap();
        assert_eq!(
            checked.verification.unwrap().status,
            VerificationStatus::Confirmed
        );
        let mut confirming = confirmed.clone();
        confirming["status"] = json!("confirming");
        confirming["blueScoreDepth"] = json!(14);
        assert!(check_payment(&payment, &confirming).is_ok());

        for observation in ["pending", "reorged", "conflict", "unavailable"] {
            let mut snapshot = initial_verification();
            snapshot["status"] = json!(observation);
            snapshot["checkedAt"] = confirmed["checkedAt"].clone();
            snapshot["grantedAt"] = confirmed["grantedAt"].clone();
            let receipt = check_payment(&payment, &snapshot).unwrap();
            assert!(receipt.verification.unwrap().granted_at.is_some());
        }
    }
}

#[test]
fn rejects_inconsistent_network_snapshots() {
    let mut payment = order();
    payment["status"] = json!("unknown");
    payment["walletId"] = json!("kasware");
    for invalid in [Value::Null, json!({}), json!([])] {
        assert!(check_payment(&payment, &invalid).is_err());
    }
    for (field, value) in [
        ("accessToken", json!("private")),
        ("status", json!("paid")),
        ("transactionId", Value::Null),
        ("transactionId", json!("A".repeat(64))),
        ("acceptingBlockHash", json!("bad")),
        ("checkedAt", Value::Null),
        ("grantedAt", Value::Null),
        ("checkedAt", json!("not-a-date")),
        ("grantedAt", json!("2026-01-02")),
        (
            "grantedAt",
            json!(iso(OffsetDateTime::now_utc() - Duration::from_secs(60))),
        ),
        (
            "grantedAt",
            json!(iso(OffsetDateTime::now_utc() + Duration::from_secs(60))),
        ),
        ("blueScoreDepth", json!(14)),
        ("blueScoreDepth", json!(-1)),
        ("blueScoreDepth", json!(15.5)),
        ("blueScoreDepth", json!(9_007_199_254_740_992_u64)),
        ("requiredBlueScoreDepth", json!(0)),
        ("requiredBlueScoreDepth", json!(9_007_199_254_740_992_u64)),
        ("status", json!("confirming")),
        ("status", json!("conflict")),
    ] {
        let mut invalid = confirmed_verification();
        invalid[field] = value;
        assert!(check_payment(&payment, &invalid).is_err(), "{field}");
    }
    let mut missing = initial_verification();
    missing.as_object_mut().unwrap().remove("checkedAt");
    assert!(check_payment(&payment, &missing).is_err());
    let mut invalid = initial_verification();
    invalid["status"] = json!("unavailable");
    assert!(check_payment(&payment, &invalid).is_err());
    invalid["checkedAt"] = json!(iso(OffsetDateTime::now_utc()));
    invalid["blueScoreDepth"] = json!(1);
    assert!(check_payment(&payment, &invalid).is_err());
}

#[test]
fn guest_receipts_are_distinct_and_only_guest_links_can_launch() {
    let client = DesktopClient::new(ORIGIN, CLIENT, "testnet-10").unwrap();
    let mut payment = order();
    let fields = payment.as_object_mut().unwrap();
    fields.remove("accountId");
    fields.remove("fromAddress");
    fields.insert("kind".into(), json!("guest"));
    let link = format!("{ORIGIN}/desktop#guest={}", "b".repeat(64));
    let parse = |value: Value| -> Result<GuestPaymentStart> {
        let response: StartResponse<GuestPayment> =
            serde_json::from_value(value).map_err(|_| Error::InvalidPayment)?;
        response.validate_guest(&client, ORDER)
    };
    let start = parse(json!({"payment":payment, "authorizationUrl":link})).unwrap();
    assert_eq!(start.authorization_url(), Some(link.as_str()));
    assert_eq!(serde_json::to_value(&start.payment).unwrap(), payment);
    assert!(serde_json::from_value::<DesktopPayment>(payment.clone()).is_err());
    assert!(parse(json!({"payment":order()})).is_err());
    for url in [
        link.replace("#guest", "#payment"),
        link.replace("#guest", "#request"),
        link.replace(ORIGIN, "https://other.example"),
        link.clone() + "&x",
    ] {
        assert!(parse(json!({"payment":payment, "authorizationUrl":url})).is_err());
    }
    for (key, value) in [
        ("accountId", json!("guest")),
        ("fromAddress", json!("")),
        ("guestToken", json!("private")),
        ("network", json!("testnet-11")),
        ("orderId", json!("other")),
        ("kind", json!("account")),
    ] {
        let mut bad = payment.clone();
        bad[key] = value;
        assert!(parse(json!({"payment":bad})).is_err());
    }
}

#[tokio::test]
async fn guest_operations_reject_invalid_scope_before_calling_the_service() {
    let client = DesktopClient::new(ORIGIN, CLIENT, "testnet-10").unwrap();
    let token = "ca".repeat(32);
    assert!(guest_header(&token).unwrap().is_sensitive());
    assert!(matches!(
        client.get_guest::<Value>("//other.example", &token).await,
        Err(Error::Configuration)
    ));
    assert!(matches!(
        client.start_guest_payment("../invalid", &token).await,
        Err(Error::InvalidOrder)
    ));
    for invalid in ["short", &token.to_uppercase(), &(token.clone() + "\r\n")] {
        assert!(matches!(
            client.guest_payment_status(ORDER, invalid).await,
            Err(Error::Unauthorized)
        ));
    }
}

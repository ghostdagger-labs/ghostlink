use super::*;
use reqwest::Url;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

const ORIGIN: &str = "https://app.example";
const CLIENT: &str = "ghostlink-desktop";
const NETWORK: &str = "testnet-10";
const FUTURE: &str = "2099-01-01T00:00:00.000Z";

fn client(origin: &str) -> DesktopClient {
    let mut client = DesktopClient::new(origin, CLIENT, NETWORK).unwrap();
    client.store = Arc::new(Store::memory());
    client
}

#[test]
fn independent_state_and_verifier_and_rfc7636_appendix_b() {
    assert_eq!(
        challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
    let verifier = random_hex().unwrap();
    let state = random_hex().unwrap();
    assert!(is_hex_token(&verifier) && is_hex_token(&state));
    assert_ne!(verifier, state);
    assert_eq!(challenge(&verifier).len(), 43);
}

#[test]
fn rejects_ambiguous_origins_and_untrusted_launch_links() {
    for invalid in [
        "http://127.0.0.1:3443",
        "tauri://localhost",
        "https://user:pass@app.example",
        "https://app.example/",
        "https://app.example?x",
        "https://app.example#x",
        "https://app.example/path",
        "https://app.example:443",
        "https://app.example\n",
    ] {
        assert!(trusted_origin(invalid).is_err());
    }
    assert!(DesktopClient::build(ORIGIN, CLIENT, NETWORK, Some(b"invalid")).is_err());
    assert!(DesktopClient::new(ORIGIN, "", NETWORK).is_err());
    assert!(DesktopClient::new(ORIGIN, CLIENT, "testnet").is_err());
    let handle = "a".repeat(64);
    let valid = format!("{ORIGIN}/desktop#request={handle}");
    let mut start = StartResponse {
        authorization_url: valid.clone(),
        expires_at: FUTURE.into(),
    };
    assert_eq!(start.validate(ORIGIN).unwrap(), Duration::from_secs(300));
    for invalid in [
        valid.replace(ORIGIN, "https://app.example.attacker.example"),
        valid.replace(ORIGIN, "https://app.example@attacker.example"),
        valid.replace("/desktop", "/other"),
        valid.replace('#', "?"),
        valid.clone() + "&extra=1",
        valid.replace(&handle, "bad"),
        valid.clone() + "\n",
    ] {
        start.authorization_url = invalid;
        assert!(matches!(
            start.validate(ORIGIN),
            Err(Error::InvalidResponse)
        ));
    }
    start.authorization_url = valid;
    start.expires_at = "2000-01-01T00:00:00.000Z".into();
    assert!(matches!(start.validate(ORIGIN), Err(Error::Expired)));
}

#[test]
fn requires_consistent_session_metadata() {
    let address = "qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes5z8rkmpd";
    let session = AuthSession {
        account_id: format!("kaspa:{NETWORK}:{address}"),
        address: format!("kaspatest:{address}"),
        network: NETWORK.into(),
        chain_id: format!("kaspa:{NETWORK}"),
        issued_at: "2001-01-01T00:00:00.000Z".into(),
        expires_at: FUTURE.into(),
        idle_expires_at: FUTURE.into(),
    };
    session.validate(NETWORK).unwrap();
    assert!(session.validate("testnet-11").is_err());
    let mut json = serde_json::to_value(&session).unwrap();
    assert_eq!(json.as_object().unwrap().len(), 7);
    for (key, value) in [
        ("accountId", "other"),
        ("chainId", "kaspa:testnet-11"),
        ("address", "kaspa:bad"),
        ("expiresAt", "2000-01-01T00:00:00.000Z"),
        ("idleExpiresAt", "invalid"),
    ] {
        let mut changed = json.clone();
        changed[key] = value.into();
        let changed: AuthSession = serde_json::from_value(changed).unwrap();
        assert!(changed.validate(NETWORK).is_err());
    }
    json["accessToken"] = "unexpected".into();
    assert!(serde_json::from_value::<AuthSession>(json).is_err());
}

#[tokio::test]
async fn payments_require_valid_order_ids_and_an_available_desktop_session() {
    let client = client(ORIGIN);
    for invalid in [
        "",
        "foo.bar",
        " trailing",
        "../pay",
        "a:b",
        "🚀",
        "x\n",
        &"x".repeat(97),
    ] {
        assert!(matches!(
            client.start_payment(invalid).await,
            Err(Error::InvalidOrder)
        ));
        assert!(matches!(
            client.payment_status(invalid).await,
            Err(Error::InvalidOrder)
        ));
    }
    assert!(matches!(
        client.start_payment("Order-a_123").await,
        Err(Error::Unauthorized)
    ));
    assert!(matches!(
        client.payment_status(&"x".repeat(96)).await,
        Err(Error::Unauthorized)
    ));
    client
        .store
        .save(Some(Zeroizing::new(format!("revoking:{}", "f".repeat(64)))))
        .await
        .unwrap();
    assert!(matches!(
        client.start_payment("order").await,
        Err(Error::RevocationPending)
    ));
    assert!(matches!(
        client.payment_status("order").await,
        Err(Error::RevocationPending)
    ));
    let _guard = client.exclusive().unwrap();
    assert!(matches!(
        client.clone().start_payment("order").await,
        Err(Error::Busy)
    ));
}

#[tokio::test]
async fn app_requests_cannot_leave_the_origin_or_use_pending_credentials() {
    let client = client(ORIGIN);
    assert!(client.session().await.unwrap().is_none());
    for path in [
        "https://attacker.example",
        "//attacker.example",
        "/\\attacker.example",
        "/#private",
    ] {
        assert!(matches!(
            client.get_authenticated::<()>(path).await,
            Err(Error::Configuration)
        ));
    }
    assert!(matches!(
        client.get_authenticated::<()>("/api/private").await,
        Err(Error::Unauthorized)
    ));
    let token = "c".repeat(64);
    client
        .store
        .save(Some(Zeroizing::new(token.clone())))
        .await
        .unwrap();
    assert!(matches!(client.start().await, Err(Error::AlreadySignedIn)));
    let request = client
        .authenticated_post("session", &token)
        .build()
        .unwrap();
    assert_eq!(
        request.headers()["authorization"],
        format!("Bearer {token}")
    );
    assert!(!request.headers().contains_key("origin"));
    assert!(!request.headers().contains_key("cookie"));
    assert_eq!(
        request.body().unwrap().as_bytes().unwrap(),
        br#"{"clientId":"ghostlink-desktop"}"#
    );
    client
        .store
        .save(Some(Zeroizing::new(format!("revoking:{token}"))))
        .await
        .unwrap();
    assert!(matches!(
        client.get_authenticated::<()>("/api/private").await,
        Err(Error::RevocationPending)
    ));
    assert!(matches!(
        client.start().await,
        Err(Error::RevocationPending)
    ));
    client
        .store
        .save(Some(Zeroizing::new("invalid".into())))
        .await
        .unwrap();
    assert!(matches!(client.session().await, Err(Error::Storage)));
}

async fn pending(client: &DesktopClient) -> PendingLogin {
    PendingLogin {
        client: client.clone(),
        _guard: client.exclusive().unwrap(),
        callback: Callback::bind().await.unwrap(),
        state: random_hex().unwrap(),
        verifier: Zeroizing::new(random_hex().unwrap()),
        start: StartResponse {
            authorization_url: format!("{ORIGIN}/desktop#request={}", random_hex().unwrap()),
            expires_at: FUTURE.into(),
        },
        deadline: Instant::now() + Duration::from_secs(5),
        cancel: CancellationToken::new(),
    }
}

fn address(callback: &Callback) -> std::net::SocketAddr {
    let url = Url::parse(&callback.redirect_uri()).unwrap();
    let address = url.socket_addrs(|| None).unwrap()[0];
    assert!(address.ip().is_loopback());
    assert!(address.port() >= 1024);
    address
}

#[tokio::test]
async fn cancellation_and_expiry_release_listener_and_operation_lock() {
    let client = client(ORIGIN);
    let login = pending(&client).await;
    let addr = address(&login.callback);
    assert!(matches!(client.clone().start().await, Err(Error::Busy)));
    login.cancellation().cancel();
    assert!(matches!(login.finish().await, Err(Error::Cancelled)));
    assert!(TcpStream::connect(addr).await.is_err());
    let mut login = pending(&client).await;
    login.deadline = Instant::now();
    let addr = address(&login.callback);
    assert!(matches!(login.finish().await, Err(Error::Expired)));
    assert!(TcpStream::connect(addr).await.is_err());
    assert!(client.session().await.unwrap().is_none());
}

#[tokio::test]
async fn loopback_ignores_wrong_state_then_accepts_one_denial_without_echoing_secrets() {
    let client = client(ORIGIN);
    let login = pending(&client).await;
    let addr = address(&login.callback);
    let state = login.state.clone();
    let response = tokio::spawn(login.finish());
    for (value, status) in [(random_hex().unwrap(), "400"), (state, "200")] {
        let mut socket = TcpStream::connect(addr).await.unwrap();
        let request = format!(
            "GET /callback?error=access_denied&state={value} HTTP/1.1\r\nHost: {addr}\r\n\r\n"
        );
        socket.write_all(request.as_bytes()).await.unwrap();
        let mut text = String::new();
        socket.read_to_string(&mut text).await.unwrap();
        assert!(text.starts_with(&format!("HTTP/1.1 {status}")));
        assert!(text.contains("Cache-Control: no-store"));
        assert!(text.contains("Referrer-Policy: no-referrer"));
        assert!(!text.contains(&value));
    }
    assert!(matches!(response.await.unwrap(), Err(Error::Denied)));
    assert!(TcpStream::connect(addr).await.is_err());
    assert!(client.session().await.unwrap().is_none());
}

#[tokio::test]
async fn failed_network_logout_keeps_only_a_revocation_record() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = client(&format!("https://{}", listener.local_addr().unwrap()));
    client
        .store
        .save(Some(Zeroizing::new(random_hex().unwrap())))
        .await
        .unwrap();
    let abort_connection = tokio::spawn(async move {
        drop(listener.accept().await.unwrap());
    });
    let result = timeout(Duration::from_secs(5), client.logout())
        .await
        .unwrap();
    assert!(matches!(result, Err(Error::RevocationPending)));
    abort_connection.await.unwrap();
    assert!(matches!(
        client.store.load().await,
        Ok(Some(Credential::Revoking(_)))
    ));
    assert!(matches!(
        client.get_authenticated::<()>("/api/private").await,
        Err(Error::RevocationPending)
    ));
}

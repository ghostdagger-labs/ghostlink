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
    client.lock = client.store.operation_lock();
    client
}

#[test]
fn ipc_capabilities_expose_only_the_version_and_independent_payment_flags() {
    for account in [false, true] {
        for guest in [false, true] {
            assert_eq!(
                json!(DesktopCapabilities::new(account, guest)),
                json!({
                    "protocolVersion": 1,
                    "accountPayments": account,
                    "guestPayments": guest,
                })
            );
        }
    }
}

#[test]
fn ipc_error_codes_distinguish_denial_cancellation_and_recovery() {
    assert_eq!(Error::Denied.code(), "DENIED");
    assert_eq!(Error::Cancelled.code(), "CANCELLED");
    assert_eq!(Error::Cancelled.to_string(), "Sign-in cancelled.");
    assert_eq!(Error::Expired.code(), "EXPIRED");
    assert_eq!(Error::AlreadySignedIn.code(), "ALREADY_SIGNED_IN");
    assert_eq!(Error::Unauthorized.code(), "UNAUTHORIZED");
    assert_eq!(Error::RevocationPending.code(), "REVOCATION_PENDING");
    assert_eq!(Error::InvalidOrder.code(), "INVALID_ORDER");
    assert_eq!(Error::InvalidPayment.code(), "INVALID_PAYMENT");
}

#[test]
fn keyring_coordinates_isolate_network_client_origin_and_dev_trust_roots() {
    let scope = |origin, id, network, ca| {
        let Store::Keyring { service, account } = Store::keyring(origin, id, network, ca) else {
            unreachable!()
        };
        (service, account)
    };
    let normal = scope(ORIGIN, CLIENT, NETWORK, None);
    assert_eq!(
        normal,
        (
            format!("ghostlink.desktop.{CLIENT}"),
            format!("{ORIGIN}|{NETWORK}")
        )
    );
    let first_ca = scope(ORIGIN, CLIENT, NETWORK, Some(b"one"));
    assert_ne!(normal, first_ca);
    assert_ne!(first_ca, scope(ORIGIN, CLIENT, NETWORK, Some(b"two")));
    assert_ne!(normal, scope(ORIGIN, "other", NETWORK, None));
    assert_ne!(normal, scope(ORIGIN, CLIENT, "mainnet", None));
    assert_ne!(
        normal,
        scope("https://other.example", CLIENT, NETWORK, None)
    );
}

// This is the only native test that may touch an OS keyring. It requires both
// --ignored and an explicit environment opt-in. Run in a disposable OS profile.
#[tokio::test]
#[ignore = "requires GHOSTLINK_RUN_KEYRING_PROBE=1 and an isolated OS credential store"]
async fn disposable_os_credential_lifecycle() -> Result<()> {
    if std::env::var("GHOSTLINK_RUN_KEYRING_PROBE").as_deref() != Ok("1") {
        return Err(Error::Configuration);
    }
    let id = format!("probe-{}", random_hex()?);
    let open = || Arc::new(Store::keyring("https://probe.invalid", &id, NETWORK, None));
    let token = Zeroizing::new(random_hex()?);
    if open().load().await?.is_some() {
        return Err(Error::Storage);
    }
    // Use a fresh handle for each operation. Always attempt cleanup after writing,
    // even if a provider reports an error or returns unexpected data.
    let lifecycle = async {
        open().save(Some(token.clone())).await?;
        if !matches!(open().load().await?, Some(Credential::Active(value)) if value == token) {
            return Err(Error::Storage);
        }
        let pending = Zeroizing::new(format!("revoking:{}", token.as_str()));
        open().save(Some(pending)).await?;
        if !matches!(open().load().await?, Some(Credential::Revoking(value)) if value == token) {
            return Err(Error::Storage);
        }
        Ok(())
    }
    .await;
    open().save(None).await?;
    if open().load().await?.is_some() {
        return Err(Error::Storage);
    }
    lifecycle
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
    assert!(request.headers()["authorization"].is_sensitive());
    assert!(!format!("{request:?}").contains(&token));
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
        copy_window: Arc::new(()),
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
    let link = login.copy_link();
    assert_eq!(link.authorization_url(), Some(login.authorization_url()));
    assert!(matches!(client.clone().start().await, Err(Error::Busy)));
    login.cancellation().cancel();
    assert!(link.authorization_url().is_none());
    assert!(matches!(login.finish().await, Err(Error::Cancelled)));
    assert!(TcpStream::connect(addr).await.is_err());
    let mut login = pending(&client).await;
    login.deadline = Instant::now();
    assert!(login.copy_link().authorization_url().is_none());
    let addr = address(&login.callback);
    assert!(matches!(login.finish().await, Err(Error::Expired)));
    assert!(TcpStream::connect(addr).await.is_err());
    let login = pending(&client).await;
    let link = login.copy_link();
    drop(login);
    assert!(link.authorization_url().is_none());
    let mut login = pending(&client).await;
    login.start.expires_at = "2000-01-01T00:00:00.000Z".into();
    assert!(login.copy_link().authorization_url().is_none());
    drop(login);
    assert!(client.session().await.unwrap().is_none());
}

// Test-only plaintext fixture on an ephemeral loopback socket. The client cannot
// access a real credential, and all identifiers and responses are synthetic.
async fn fixture() -> (DesktopClient, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut client = client(ORIGIN);
    client.origin = format!("http://{}", listener.local_addr().unwrap());
    client.http = Client::builder()
        .no_proxy()
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    (client, listener)
}

async fn incoming(listener: &TcpListener, endpoint: &str) -> TcpStream {
    let (mut socket, _) = timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let mut request = [0; 4096];
    let mut n = 0;
    loop {
        let received = socket.read(&mut request[n..]).await.unwrap();
        assert!(received > 0);
        n += received;
        let Some(end) = request[..n].windows(4).position(|part| part == b"\r\n\r\n") else {
            continue;
        };
        let headers = std::str::from_utf8(&request[..end]).unwrap();
        assert!(headers.starts_with(&format!("POST /auth/ghostlink/desktop/{endpoint} ")));
        let size = headers
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length: ")?
                    .parse::<usize>()
                    .ok()
            })
            .unwrap();
        if n == end + 4 + size {
            return socket;
        }
    }
}

async fn respond(mut socket: TcpStream, status: u16, body: &str) {
    let response = format!(
        "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
}

#[tokio::test]
async fn rate_limiting_is_redacted_and_only_an_explicit_401_removes_the_credential() {
    let (client, listener) = fixture().await;
    let secret = random_hex().unwrap();
    client
        .store
        .save(Some(Zeroizing::new(secret.clone())))
        .await
        .unwrap();
    for status in [429, 503, 401] {
        let job = tokio::spawn({
            let client = client.clone();
            async move { client.session().await }
        });
        respond(incoming(&listener, "session").await, status, &secret).await;
        let result = job.await.unwrap();
        if status == 401 {
            assert!(result.unwrap().is_none());
            assert!(client.store.load().await.unwrap().is_none());
        } else {
            let error = result.unwrap_err();
            assert!(!format!("{error:?} {error}").contains(&secret));
            assert!(matches!(
                (status, error),
                (429, Error::RateLimited) | (503, Error::Rejected)
            ));
            assert!(matches!(
                client.store.load().await,
                Ok(Some(Credential::Active(_)))
            ));
        }
    }
}

#[tokio::test]
async fn failed_marker_and_revoke_block_clones_and_retry_until_the_store_recovers() {
    let (client, listener) = fixture().await;
    client
        .store
        .save(Some(Zeroizing::new(random_hex().unwrap())))
        .await
        .unwrap();
    let Store::Memory { fail_writes, .. } = client.store.as_ref() else {
        unreachable!()
    };
    fail_writes.store(true, std::sync::atomic::Ordering::SeqCst);
    let logout = tokio::spawn({
        let client = client.clone();
        async move { client.logout().await }
    });
    respond(incoming(&listener, "logout").await, 503, "{}").await;
    assert!(matches!(logout.await.unwrap(), Err(Error::Storage)));
    assert!(matches!(
        client.store.load().await,
        Ok(Some(Credential::Active(_)))
    ));
    assert!(matches!(
        client.clone().get_authenticated::<()>("/private").await,
        Err(Error::Storage)
    ));
    assert!(matches!(
        client.clone().start_payment("order").await,
        Err(Error::Storage)
    ));
    assert!(matches!(client.start().await, Err(Error::Storage)));
    fail_writes.store(false, std::sync::atomic::Ordering::SeqCst);
    let restore = tokio::spawn({
        let client = client.clone();
        async move { client.session().await }
    });
    let request = incoming(&listener, "logout").await;
    assert!(matches!(
        client.store.load().await,
        Ok(Some(Credential::Revoking(_)))
    ));
    respond(request, 200, r#"{"ok":true}"#).await;
    assert!(restore.await.unwrap().unwrap().is_none());
    assert!(matches!(*client.exclusive().unwrap(), Recovery::Ready));
    assert!(client.store.load().await.unwrap().is_none());
}

fn exchange_response() -> serde_json::Value {
    let address = "q".repeat(61);
    json!({
        "accessToken": random_hex().unwrap(),
        "session": {
            "accountId": format!("kaspa:{NETWORK}:{address}"),
            "address": format!("kaspatest:{address}"),
            "network": NETWORK, "chainId": format!("kaspa:{NETWORK}"),
            "issuedAt": "2001-01-01T00:00:00.000Z",
            "expiresAt": FUTURE, "idleExpiresAt": FUTURE
        }
    })
}

async fn exchange_fixture(
    client: &DesktopClient,
    listener: &TcpListener,
) -> (
    tokio::task::JoinHandle<Result<AuthSession>>,
    CancellationToken,
    TcpStream,
    serde_json::Value,
) {
    let login = pending(client).await;
    let link = login.copy_link();
    let cancel = login.cancellation();
    let addr = address(&login.callback);
    let state = login.state.clone();
    let finish = tokio::spawn(login.finish());
    let mut browser = TcpStream::connect(addr).await.unwrap();
    let callback = format!(
        "GET /callback?state={state}&code={} HTTP/1.1\r\nHost: {addr}\r\n\r\n",
        random_hex().unwrap()
    );
    browser.write_all(callback.as_bytes()).await.unwrap();
    let exchange = incoming(listener, "token").await;
    assert!(link.authorization_url().is_none());
    let body = exchange_response();
    (finish, cancel, exchange, body)
}

#[tokio::test]
async fn accepted_exchange_releases_the_lock_and_preserves_the_active_entry() {
    let (client, listener) = fixture().await;
    let (finish, cancel, exchange, body) = exchange_fixture(&client, &listener).await;
    respond(exchange, 200, &body.to_string()).await;
    let session = finish.await.unwrap().unwrap();
    assert_eq!(session.account_id, body["session"]["accountId"]);
    assert!(!cancel.is_cancelled());
    assert!(matches!(*client.exclusive().unwrap(), Recovery::Ready));
    assert!(
        matches!(client.store.load().await, Ok(Some(Credential::Active(token))) if token.as_str() == body["accessToken"])
    );
    assert!(matches!(client.start().await, Err(Error::AlreadySignedIn)));
}

#[tokio::test]
async fn cancellation_during_exchange_blocks_copy_and_revokes_before_returning() {
    let (client, listener) = fixture().await;
    let (finish, cancel, exchange, body) = exchange_fixture(&client, &listener).await;
    cancel.cancel();
    respond(exchange, 200, &body.to_string()).await;
    let logout = incoming(&listener, "logout").await;
    assert!(matches!(
        client.store.load().await,
        Ok(Some(Credential::Revoking(_)))
    ));
    assert!(matches!(client.session().await, Err(Error::Busy)));
    respond(logout, 200, r#"{"ok":true}"#).await;
    assert!(matches!(finish.await.unwrap(), Err(Error::Cancelled)));
    assert!(client.session().await.unwrap().is_none());
}

#[tokio::test]
async fn dropping_the_caller_during_exchange_cannot_leave_an_active_credential() {
    let (client, listener) = fixture().await;
    let (finish, cancel, exchange, body) = exchange_fixture(&client, &listener).await;
    finish.abort();
    assert!(finish.await.unwrap_err().is_cancelled());
    assert!(cancel.is_cancelled());
    assert!(matches!(client.session().await, Err(Error::Busy)));
    respond(exchange, 200, &body.to_string()).await;
    respond(incoming(&listener, "logout").await, 200, r#"{"ok":true}"#).await;
    let guard = timeout(Duration::from_secs(5), client.lock.lock())
        .await
        .unwrap();
    drop(guard);
    assert!(client.session().await.unwrap().is_none());
}

#[tokio::test]
async fn a_valid_token_with_an_invalid_session_is_revoked_and_never_exposed() {
    let (client, listener) = fixture().await;
    let (finish, _, exchange, mut body) = exchange_fixture(&client, &listener).await;
    body["session"]["unexpected"] = json!("private payload");
    respond(exchange, 200, &body.to_string()).await;
    respond(incoming(&listener, "logout").await, 200, r#"{"ok":true}"#).await;
    assert!(matches!(finish.await.unwrap(), Err(Error::InvalidResponse)));
    assert!(client.session().await.unwrap().is_none());
}

#[tokio::test]
async fn invalid_exchange_envelope_is_rejected_and_its_credential_is_revoked() {
    let (client, listener) = fixture().await;
    let (finish, _, exchange, mut body) = exchange_fixture(&client, &listener).await;
    body["unexpected"] = json!("private payload");
    respond(exchange, 200, &body.to_string()).await;
    respond(incoming(&listener, "logout").await, 200, r#"{"ok":true}"#).await;
    assert!(matches!(finish.await.unwrap(), Err(Error::InvalidResponse)));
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

#[test]
fn independent_native_handles_share_only_the_exact_keyring_operation_scope() {
    // Construct handles only. This test never performs a keyring operation.
    let open = |id, network| DesktopClient::new(ORIGIN, id, network).unwrap();
    let first = open(CLIENT, NETWORK);
    let other = open(CLIENT, NETWORK);
    let mut guard = first.exclusive().unwrap();
    assert!(matches!(other.exclusive(), Err(Error::Busy)));
    assert!(open("other", NETWORK).exclusive().is_ok());
    assert!(open(CLIENT, "testnet-11").exclusive().is_ok());
    *guard = Recovery::LogoutRequested;
    drop(guard);
    assert!(matches!(
        *other.exclusive().unwrap(),
        Recovery::LogoutRequested
    ));
}

#[tokio::test]
async fn unreadable_logout_cannot_become_session_restoration_after_unlock() {
    let (client, listener) = fixture().await;
    for invalid in ["revoking:", "revoking:invalid", "not-an-authorization"] {
        client
            .store
            .save(Some(Zeroizing::new(invalid.into())))
            .await
            .unwrap();
        assert!(matches!(client.logout().await, Err(Error::Storage)));
    }
    // Simulate a keyring returning its original active entry after being unlocked.
    client
        .store
        .save(Some(Zeroizing::new(random_hex().unwrap())))
        .await
        .unwrap();
    assert!(matches!(
        client.clone().get_authenticated::<()>("/private").await,
        Err(Error::Storage)
    ));
    assert!(matches!(
        client.start_payment("order").await,
        Err(Error::Storage)
    ));
    let retry = tokio::spawn({
        let client = client.clone();
        async move { client.session().await }
    });
    respond(incoming(&listener, "logout").await, 200, r#"{"ok":true}"#).await;
    assert!(retry.await.unwrap().unwrap().is_none());
    assert!(client.store.load().await.unwrap().is_none());
}

#[tokio::test]
async fn dropping_logout_keeps_exclusive_ownership_through_a_lost_reply_and_restart() {
    let (client, listener) = fixture().await;
    client
        .store
        .save(Some(Zeroizing::new(random_hex().unwrap())))
        .await
        .unwrap();
    let logout = tokio::spawn({
        let client = client.clone();
        async move { client.logout().await }
    });
    let request = incoming(&listener, "logout").await;
    logout.abort();
    assert!(logout.await.unwrap_err().is_cancelled());
    assert!(matches!(client.session().await, Err(Error::Busy)));
    drop(request);
    drop(
        timeout(Duration::from_secs(5), client.lock.lock())
            .await
            .unwrap(),
    );
    assert!(matches!(
        client.store.load().await,
        Ok(Some(Credential::Revoking(_)))
    ));

    // Restart with only the durable keyring contents, without the old in-memory state.
    let mut restarted = client.clone();
    restarted.lock = restarted.store.operation_lock();
    drop(client);
    assert!(matches!(
        restarted.start().await,
        Err(Error::RevocationPending)
    ));
    let retry = tokio::spawn({
        let client = restarted.clone();
        async move { client.session().await }
    });
    respond(incoming(&listener, "logout").await, 200, r#"{"ok":true}"#).await;
    assert!(retry.await.unwrap().unwrap().is_none());
    assert!(restarted.store.load().await.unwrap().is_none());
}

#[tokio::test]
async fn failed_local_delete_after_expiry_or_revocation_retries_offline() {
    for expired in [true, false] {
        let (client, listener) = fixture().await;
        client
            .store
            .save(Some(Zeroizing::new(random_hex().unwrap())))
            .await
            .unwrap();
        let check = tokio::spawn({
            let client = client.clone();
            async move {
                if expired {
                    client.session().await.map(|_| ())
                } else {
                    client.logout().await
                }
            }
        });
        let endpoint = if expired { "session" } else { "logout" };
        let request = incoming(&listener, endpoint).await;
        let Store::Memory { fail_writes, .. } = client.store.as_ref() else {
            unreachable!()
        };
        fail_writes.store(true, std::sync::atomic::Ordering::SeqCst);
        respond(request, if expired { 401 } else { 200 }, r#"{"ok":true}"#).await;
        assert!(matches!(check.await.unwrap(), Err(Error::Storage)));
        drop(listener);
        assert!(matches!(client.start().await, Err(Error::Storage)));
        assert!(matches!(
            client.payment_status("order").await,
            Err(Error::Storage)
        ));
        fail_writes.store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(client.session().await.unwrap().is_none());
        assert!(client.store.load().await.unwrap().is_none());
    }
}

#[tokio::test]
async fn an_unobserved_successful_exchange_rolls_back_with_the_guard_still_held() {
    let (client, listener) = fixture().await;
    let guard = client.exclusive().unwrap();
    let exchange = tokio::spawn(client.clone().exchange(
        client.post("token").json(&json!({})),
        CancellationToken::new(),
        guard,
    ));
    let body = exchange_response();
    respond(incoming(&listener, "token").await, 200, &body.to_string()).await;
    timeout(Duration::from_secs(5), async {
        while !exchange.is_finished() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(matches!(
        client.store.load().await,
        Ok(Some(Credential::Active(_)))
    ));
    assert!(matches!(client.session().await, Err(Error::Busy)));
    drop(exchange);
    let logout = incoming(&listener, "logout").await;
    assert!(matches!(client.session().await, Err(Error::Busy)));
    respond(logout, 200, r#"{"ok":true}"#).await;
    drop(
        timeout(Duration::from_secs(5), client.lock.lock())
            .await
            .unwrap(),
    );
    assert!(client.session().await.unwrap().is_none());
}

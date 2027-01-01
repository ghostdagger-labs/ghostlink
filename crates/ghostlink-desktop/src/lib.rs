//! Sign in and request a separate wallet-approved payment through the system browser.
//!
//! Create one [DesktopClient] per native app. Call [DesktopClient::session] at
//! startup, then [DesktopClient::start] on explicit user action. Launch only
//! [PendingLogin::authorization_url] and await [PendingLogin::finish] immediately.
//! Keep this client in the native process. Expose public [AuthSession] and
//! [DesktopPayment] or [GuestPayment] metadata to the UI. Never send launch URLs over IPC.
//! No wallet private keys, browser cookies, or credentials cross the UI boundary.
#[cfg(all(feature = "test-support", not(debug_assertions)))]
compile_error!(
    "Ghostlink test-support requires a debug build. Disable it when distributing the app."
);

mod callback;
mod payment;
mod protocol;
mod store;

use callback::Callback;
pub use payment::{
    DesktopPayment, DesktopPaymentVerification, GuestKind, GuestPayment, GuestPaymentStart,
    PaymentStart, PaymentStatus, VerificationStatus, WalletId,
};
pub use protocol::AuthSession;
use protocol::{
    LogoutResponse, SessionResponse, StartResponse, TokenResponse, challenge, is_hex_token,
    random_hex, request, trusted_origin,
};
use reqwest::{Client, RequestBuilder};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::json;
use std::{
    sync::{Arc, Weak},
    time::Duration,
};
use store::{Credential, Recovery, Store};
use tokio::{
    sync::{Mutex, OwnedMutexGuard},
    time::{Instant, timeout_at},
};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

type Access = OwnedMutexGuard<Recovery>;

pub type Result<T> = std::result::Result<T, Error>;

/// Public capabilities of the native IPC bridge. Report only operations wired
/// into this host. These hints grant no wallet access or payment entitlement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCapabilities {
    protocol_version: u8,
    account_payments: bool,
    guest_payments: bool,
}

impl DesktopCapabilities {
    /// Version 1 includes login, session, logout, cancel and copy-link support.
    /// Enable guest payments only when the host has a guest credential.
    pub const fn new(account_payments: bool, guest_payments: bool) -> Self {
        Self {
            protocol_version: 1,
            account_payments,
            guest_payments,
        }
    }
}

/// Errors intentionally omit all request details, credentials and raw server output.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Check the configured HTTPS origin, client ID and network.")]
    Configuration,
    #[error("Could not create a secure sign-in request.")]
    Random,
    #[error("The system credential store is unavailable. Unlock it and try again.")]
    Storage,
    #[error("Could not open the local sign-in callback.")]
    Loopback,
    #[error("Check the HTTPS service, certificate and network connection.")]
    Transport,
    #[error("The sign-in service returned an invalid response.")]
    InvalidResponse,
    #[error("The service declined the request. Check the app configuration and try again.")]
    Rejected,
    #[error("Too many requests. Wait before trying again.")]
    RateLimited,
    #[error("The authorization is invalid or expired. Sign in again.")]
    Unauthorized,
    #[error("The service has not granted access to this resource.")]
    Forbidden,
    #[error("Sign-in was declined in the browser.")]
    Denied,
    #[error("Sign-in cancelled.")]
    Cancelled,
    #[error("Sign-in expired. Start again to get a new link.")]
    Expired,
    #[error("Another operation is already in progress.")]
    Busy,
    #[error("A desktop credential already exists. Check your session before signing in again.")]
    AlreadySignedIn,
    #[error("Signed out locally. Reconnect to finish revoking the desktop session.")]
    RevocationPending,
    #[error("Invalid payment order ID.")]
    InvalidOrder,
    #[error("The payment service returned an invalid response.")]
    InvalidPayment,
}

impl Error {
    /// Stable IPC code. The renderer chooses the corresponding display message.
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Configuration => "CONFIGURATION",
            Self::Random => "RANDOM",
            Self::Storage => "STORAGE",
            Self::Loopback => "LOOPBACK",
            Self::Transport => "TRANSPORT",
            Self::InvalidResponse => "INVALID_RESPONSE",
            Self::Rejected => "REJECTED",
            Self::RateLimited => "RATE_LIMITED",
            Self::Unauthorized => "UNAUTHORIZED",
            Self::Forbidden => "FORBIDDEN",
            Self::Denied => "DENIED",
            Self::Cancelled => "CANCELLED",
            Self::Expired => "EXPIRED",
            Self::Busy => "BUSY",
            Self::AlreadySignedIn => "ALREADY_SIGNED_IN",
            Self::RevocationPending => "REVOCATION_PENDING",
            Self::InvalidOrder => "INVALID_ORDER",
            Self::InvalidPayment => "INVALID_PAYMENT",
        }
    }
}

/// Clone this handle to share a single credential and operation lock.
#[derive(Clone)]
pub struct DesktopClient {
    http: Client,
    origin: String,
    network: String,
    client_id: String,
    store: Arc<Store>,
    lock: Arc<Mutex<Recovery>>,
}

impl DesktopClient {
    /// Use system TLS trust and the OS credential store (Keychain, Credential Manager,
    /// or Linux Secret Service). The origin must be exact, without a trailing slash.
    pub fn new(origin: &str, client_id: &str, network: &str) -> Result<Self> {
        Self::build(origin, client_id, network, None)
    }

    /// Debug-only local HTTPS fixture. The supplied PEM replaces trust roots for this
    /// client, and only literal loopback origins or localhost are permitted.
    #[cfg(debug_assertions)]
    pub fn with_local_ca(
        origin: &str,
        client_id: &str,
        network: &str,
        ca_pem: &[u8],
    ) -> Result<Self> {
        Self::build(origin, client_id, network, Some(ca_pem))
    }

    /// Opt-in, isolated integration fixture. No OS credential access.
    #[cfg(feature = "test-support")]
    pub fn for_testing(
        origin: &str,
        client_id: &str,
        network: &str,
        ca_pem: &[u8],
    ) -> Result<Self> {
        let mut client = Self::build(origin, client_id, network, Some(ca_pem))?;
        client.store = Arc::new(Store::memory());
        client.lock = client.store.operation_lock();
        Ok(client)
    }

    fn build(origin: &str, client_id: &str, network: &str, ca: Option<&[u8]>) -> Result<Self> {
        let url = trusted_origin(origin)?;
        if !matches!(network, "mainnet" | "testnet-10" | "testnet-11")
            || !(1..=96).contains(&client_id.len())
            || !client_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
        {
            return Err(Error::Configuration);
        }
        let mut http = Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .timeout(Duration::from_secs(15));
        if let Some(pem) = ca {
            if !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
                return Err(Error::Configuration);
            }
            let cert = reqwest::Certificate::from_pem(pem).map_err(|_| Error::Configuration)?;
            http = http.tls_certs_only([cert]);
        }
        let store = Arc::new(Store::keyring(origin, client_id, network, ca));
        Ok(Self {
            http: http.build().map_err(|_| Error::Configuration)?,
            origin: origin.to_owned(),
            client_id: client_id.to_owned(),
            network: network.to_owned(),
            lock: store.operation_lock(),
            store,
        })
    }

    fn post(&self, endpoint: &str) -> RequestBuilder {
        self.http
            .post(format!("{}/auth/ghostlink/desktop/{endpoint}", self.origin))
    }

    fn authenticated_post(&self, endpoint: &str, token: &str) -> RequestBuilder {
        self.post(endpoint)
            .bearer_auth(token)
            .json(&json!({ "clientId": self.client_id }))
    }

    fn exclusive(&self) -> Result<Access> {
        self.lock.clone().try_lock_owned().map_err(|_| Error::Busy)
    }

    async fn credential(&self, guard: &Recovery) -> Result<Option<Credential>> {
        if !matches!(guard, Recovery::Ready) {
            return Err(Error::Storage);
        }
        self.store.load().await
    }

    /// Bind the ephemeral redirect socket and create one PKCE-protected request.
    pub async fn start(&self) -> Result<PendingLogin> {
        let guard = self.exclusive()?;
        match self.credential(&guard).await? {
            Some(Credential::Active(_)) => return Err(Error::AlreadySignedIn),
            Some(Credential::Revoking(_)) => return Err(Error::RevocationPending),
            None => {}
        }
        let callback = Callback::bind().await?;
        let verifier = Zeroizing::new(random_hex()?);
        let state = random_hex()?;
        let start: StartResponse = request(self.post("start").json(&json!({
            "clientId": self.client_id,
            "redirectUri": callback.redirect_uri(),
            "network": self.network,
            "state": state,
            "codeChallenge": challenge(&verifier),
            "codeChallengeMethod": "S256"
        })))
        .await?;
        let deadline = Instant::now() + start.validate(&self.origin)?;
        Ok(PendingLogin {
            client: self.clone(),
            _guard: guard,
            callback,
            state,
            verifier,
            start,
            deadline,
            cancel: CancellationToken::new(),
            copy_window: Arc::new(()),
        })
    }

    /// Always ask the backend. A failed network request never returns a cached identity.
    pub async fn session(&self) -> Result<Option<AuthSession>> {
        let guard = self.exclusive()?;
        if !matches!(*guard, Recovery::Ready) {
            self.resume_logout(guard).await?;
            return Ok(None);
        }
        match self.store.load().await? {
            None => Ok(None),
            Some(Credential::Revoking(token)) => {
                self.resume_revocation(guard, token).await?;
                Ok(None)
            }
            Some(Credential::Active(token)) => Ok(self
                .lookup_session(&token, guard)
                .await?
                .map(|(session, _guard)| session)),
        }
    }

    async fn lookup_session(
        &self,
        token: &str,
        mut guard: Access,
    ) -> Result<Option<(AuthSession, Access)>> {
        match request::<SessionResponse>(self.authenticated_post("session", token)).await {
            Ok(result) => {
                result.session.validate(&self.network)?;
                Ok(Some((result.session, guard)))
            }
            Err(Error::Unauthorized) => {
                *guard = Recovery::Clear;
                self.resume_logout(guard).await?;
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    fn application_url(&self, path: &str) -> Result<reqwest::Url> {
        if !path.starts_with('/') || path.starts_with("//") || path.contains(['\\', '#']) {
            return Err(Error::Configuration);
        }
        let url = reqwest::Url::parse(&format!("{}{path}", self.origin))
            .map_err(|_| Error::Configuration)?;
        if url.origin().ascii_serialization() != self.origin {
            return Err(Error::Configuration);
        }
        Ok(url)
    }

    /// A small same-origin JSON GET for trusted native code only (64 KiB response limit).
    /// Do not expose a general-purpose HTTP command to the WebView.
    pub async fn get_authenticated<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let url = self.application_url(path)?;
        let guard = self.exclusive()?;
        match self.credential(&guard).await? {
            Some(Credential::Active(token)) => {
                request(self.http.get(url).bearer_auth(token.as_str())).await
            }
            Some(Credential::Revoking(_)) => Err(Error::RevocationPending),
            None => Err(Error::Unauthorized),
        }
    }

    /// Mark the credential unusable before attempting server revocation. On transport
    /// failure, session() and logout() can retry revocation without restoring access.
    pub async fn logout(&self) -> Result<()> {
        let mut guard = self.exclusive()?;
        if matches!(*guard, Recovery::Ready) {
            *guard = Recovery::LogoutRequested;
        }
        self.resume_logout(guard).await
    }

    // A dropped UI task must not release the operation lock early. In particular,
    // spawn_blocking keyring writes may continue after their caller disappears.
    async fn resume_logout(&self, guard: Access) -> Result<()> {
        tokio::spawn(self.clone().finish_logout(guard))
            .await
            .map_err(|_| Error::Storage)?
    }

    async fn resume_revocation(&self, mut guard: Access, token: Zeroizing<String>) -> Result<()> {
        let client = self.clone();
        tokio::spawn(async move { client.revoke(&mut guard, &token, true).await })
            .await
            .map_err(|_| Error::Storage)?
    }

    async fn finish_logout(self, mut guard: Access) -> Result<()> {
        let token = match &*guard {
            Recovery::Clear => return self.clear(&mut guard).await,
            Recovery::Revoke(token) => token.clone(),
            Recovery::LogoutRequested => match self.store.load().await? {
                None => {
                    *guard = Recovery::Ready;
                    return Ok(());
                }
                Some(Credential::Revoking(token)) => {
                    return self.revoke(&mut guard, &token, true).await;
                }
                Some(Credential::Active(token)) => token,
            },
            Recovery::Ready => return Err(Error::Storage),
        };
        *guard = Recovery::Revoke(token.clone());
        let persisted = self
            .store
            .save(Some(Zeroizing::new(format!("revoking:{}", token.as_str()))))
            .await
            .is_ok();
        self.revoke(&mut guard, &token, persisted).await
    }

    async fn revoke(&self, guard: &mut Recovery, token: &str, persisted: bool) -> Result<()> {
        if persisted {
            // The durable marker now blocks access, including after restart.
            *guard = Recovery::Ready;
        }
        // Even a locked or read-only keyring must not prevent server revocation.
        match request::<LogoutResponse>(self.authenticated_post("logout", token)).await {
            Ok(LogoutResponse { ok: true }) => self.clear(guard).await,
            _ if persisted => Err(Error::RevocationPending),
            _ => Err(Error::Storage),
        }
    }

    async fn clear(&self, guard: &mut Recovery) -> Result<()> {
        *guard = Recovery::Clear;
        self.store.save(None).await?;
        *guard = Recovery::Ready;
        Ok(())
    }

    async fn exchange(
        self,
        post: RequestBuilder,
        cancel: CancellationToken,
        mut guard: Access,
    ) -> Result<(AuthSession, LoginCommit)> {
        if cancel.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let response: TokenResponse = request(post).await?;
        let token = Zeroizing::new(response.access_token);
        if !is_hex_token(&token) {
            return Err(Error::InvalidResponse);
        }
        *guard = Recovery::Revoke(token.clone());
        let result = async {
            if !response.unexpected.is_empty() {
                return Err(Error::InvalidResponse);
            }
            let Some(protocol::ExchangedSession::Valid(session)) = response.session else {
                return Err(Error::InvalidResponse);
            };
            session.validate(&self.network)?;
            if cancel.is_cancelled() {
                return Err(Error::Cancelled);
            }
            self.store.save(Some(token.clone())).await?;
            if cancel.is_cancelled() {
                return Err(Error::Cancelled);
            }
            Ok(session)
        }
        .await;
        match result {
            Err(error) => {
                self.finish_logout(guard).await?;
                Err(error)
            }
            Ok(session) => Ok((
                session,
                LoginCommit {
                    runtime: tokio::runtime::Handle::current(),
                    client: self,
                    guard: Some(guard),
                },
            )),
        }
    }
}

// An exchange can complete before its caller next polls finish(). The lock
// travels with the result so a dropped response can only trigger revocation.
struct LoginCommit {
    runtime: tokio::runtime::Handle,
    client: DesktopClient,
    guard: Option<Access>,
}

impl Drop for LoginCommit {
    fn drop(&mut self) {
        if let Some(guard) = self.guard.take() {
            self.runtime.spawn(self.client.clone().finish_logout(guard));
        }
    }
}

/// A one-use native sign-in. Dropping it before exchange closes the loopback listener.
#[must_use]
pub struct PendingLogin {
    client: DesktopClient,
    _guard: Access,
    callback: Callback,
    state: String,
    verifier: Zeroizing<String>,
    start: StartResponse,
    deadline: Instant,
    cancel: CancellationToken,
    copy_window: Arc<()>,
}

/// A native clipboard fallback. It cannot be serialized or formatted for logging.
/// Keep it in the host process and check the URL only after a user gesture.
pub struct LoginLink {
    url: Zeroizing<String>,
    expires_at: String,
    deadline: Instant,
    cancel: CancellationToken,
    copy_window: Weak<()>,
}

impl LoginLink {
    /// No URL is available after cancellation, expiry, callback receipt or drop.
    pub fn authorization_url(&self) -> Option<&str> {
        if self.copy_window.strong_count() == 0
            || self.cancel.is_cancelled()
            || Instant::now() >= self.deadline
            || protocol::timestamp(&self.expires_at).ok()? <= time::OffsetDateTime::now_utc()
        {
            return None;
        }
        Some(self.url.as_str())
    }
}

impl PendingLogin {
    /// Open this validated URL in the system browser. Never log or persist it.
    pub fn authorization_url(&self) -> &str {
        &self.start.authorization_url
    }

    pub fn expires_at(&self) -> &str {
        &self.start.expires_at
    }

    /// Create a time-limited native handle before moving this login into `finish`.
    pub fn copy_link(&self) -> LoginLink {
        LoginLink {
            url: Zeroizing::new(self.start.authorization_url.clone()),
            expires_at: self.start.expires_at.clone(),
            deadline: self.deadline,
            cancel: self.cancel.clone(),
            copy_window: Arc::downgrade(&self.copy_window),
        }
    }

    /// Cancel browser waiting. If exchange has already begun, finish() will attempt
    /// revocation before it returns. Await finish() even after requesting cancellation.
    pub fn cancellation(&self) -> CancellationToken {
        self.cancel.clone()
    }

    pub async fn finish(self) -> Result<AuthSession> {
        let redirect = self.callback.redirect_uri();
        let code = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => return Err(Error::Cancelled),
            result = timeout_at(self.deadline, self.callback.receive(&self.state)) =>
                result.map_err(|_| Error::Expired)??,
        };
        // Close the clipboard window before the first exchange or keyring await.
        drop(self.copy_window);
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Exchange<'a> {
            client_id: &'a str,
            redirect_uri: &'a str,
            code: &'a str,
            code_verifier: &'a str,
        }
        let post = self.client.post("token").json(&Exchange {
            client_id: &self.client.client_id,
            redirect_uri: &redirect,
            code: &Zeroizing::new(code),
            code_verifier: &self.verifier,
        });
        // A host operation may be dropped during an ongoing exchange or blocking
        // keyring write. Keep the lock and finish cleanup while Tokio is running.
        let on_drop = self.cancel.clone().drop_guard();
        let (session, mut commit) =
            tokio::spawn(self.client.exchange(post, self.cancel.clone(), self._guard))
                .await
                .map_err(|_| Error::Storage)??;
        let mut guard = commit.guard.take().ok_or(Error::Storage)?;
        // The OS credential prompt can outlive a short server session. Check
        // the deadline again before handing any account data to the caller.
        let accepted = if self.cancel.is_cancelled() {
            Err(Error::Cancelled)
        } else {
            session.validate(&commit.client.network)
        };
        if let Err(error) = accepted {
            commit.client.resume_logout(guard).await?;
            return Err(error);
        }
        *guard = Recovery::Ready;
        on_drop.disarm();
        Ok(session)
    }
}

#[cfg(test)]
mod tests;

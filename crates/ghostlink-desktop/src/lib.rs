//! Sign in and request a separate wallet-approved payment through the system browser.
//!
//! Create one [DesktopClient] per native app. Call [DesktopClient::session] at
//! startup, then [DesktopClient::start] on explicit user action. Launch only
//! [PendingLogin::authorization_url] and await [PendingLogin::finish] immediately.
//! Keep this client in the native process. Expose public [AuthSession] and
//! [DesktopPayment] or [GuestPayment] metadata to the UI. Never send launch URLs over IPC.
//! No wallet private keys, browser cookies, or credentials cross the UI boundary.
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
use serde::de::DeserializeOwned;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use store::{Credential, Store};
use tokio::{
    sync::{Mutex, OwnedMutexGuard},
    time::{Instant, timeout_at},
};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

pub type Result<T> = std::result::Result<T, Error>;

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

/// Clone this handle to share a single credential and operation lock.
#[derive(Clone)]
pub struct DesktopClient {
    http: Client,
    origin: String,
    network: String,
    client_id: String,
    store: Arc<Store>,
    lock: Arc<Mutex<()>>,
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
        Ok(Self {
            http: http.build().map_err(|_| Error::Configuration)?,
            origin: origin.to_owned(),
            client_id: client_id.to_owned(),
            network: network.to_owned(),
            store: Arc::new(Store::Keyring {
                service: format!("ghostlink.desktop.{client_id}"),
                account: format!("{origin}|{network}"),
            }),
            lock: Arc::new(Mutex::new(())),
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

    fn exclusive(&self) -> Result<OwnedMutexGuard<()>> {
        self.lock.clone().try_lock_owned().map_err(|_| Error::Busy)
    }

    /// Bind the ephemeral redirect socket and create one PKCE-protected request.
    pub async fn start(&self) -> Result<PendingLogin> {
        let guard = self.exclusive()?;
        match self.store.load().await? {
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
        })
    }

    /// Always ask the backend. A failed network request never returns a cached identity.
    pub async fn session(&self) -> Result<Option<AuthSession>> {
        let _guard = self.exclusive()?;
        let token = match self.store.load().await? {
            None => return Ok(None),
            Some(Credential::Active(token)) => token,
            Some(Credential::Revoking(token)) => {
                self.finish_logout(&token).await?;
                return Ok(None);
            }
        };
        self.lookup_session(&token).await
    }

    async fn lookup_session(&self, token: &str) -> Result<Option<AuthSession>> {
        match request::<SessionResponse>(self.authenticated_post("session", token)).await {
            Ok(result) => {
                result.session.validate(&self.network)?;
                Ok(Some(result.session))
            }
            Err(Error::Unauthorized) => {
                self.store.save(None).await?;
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
        let _guard = self.exclusive()?;
        match self.store.load().await? {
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
        let _guard = self.exclusive()?;
        let token = match self.store.load().await? {
            None => return Ok(()),
            Some(Credential::Active(token)) => {
                self.store
                    .save(Some(Zeroizing::new(format!("revoking:{}", token.as_str()))))
                    .await?;
                token
            }
            Some(Credential::Revoking(token)) => token,
        };
        self.finish_logout(&token).await
    }

    async fn finish_logout(&self, token: &str) -> Result<()> {
        match request::<LogoutResponse>(self.authenticated_post("logout", token)).await {
            Ok(LogoutResponse { ok: true }) => self.store.save(None).await,
            _ => Err(Error::RevocationPending),
        }
    }
}

/// A one-use native sign-in. Dropping it before exchange closes the loopback listener.
#[must_use]
pub struct PendingLogin {
    client: DesktopClient,
    _guard: OwnedMutexGuard<()>,
    callback: Callback,
    state: String,
    verifier: Zeroizing<String>,
    start: StartResponse,
    deadline: Instant,
    cancel: CancellationToken,
}

impl PendingLogin {
    /// Open this validated URL in the system browser. Never log or persist it.
    pub fn authorization_url(&self) -> &str {
        &self.start.authorization_url
    }

    pub fn expires_at(&self) -> &str {
        &self.start.expires_at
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
        let response: TokenResponse = request(self.client.post("token").json(&json!({
            "clientId": self.client.client_id,
            "redirectUri": redirect,
            "code": code,
            "codeVerifier": self.verifier.as_str(),
        })))
        .await?;
        let token = Zeroizing::new(response.access_token);
        if !is_hex_token(&token) {
            return Err(Error::InvalidResponse);
        }
        let result = async {
            response.session.validate(&self.client.network)?;
            if self.cancel.is_cancelled() {
                return Err(Error::Cancelled);
            }
            self.client.store.save(Some(token.clone())).await?;
            if self.cancel.is_cancelled() {
                return Err(Error::Cancelled);
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            // Never leave an exchanged credential live if the login cannot complete.
            let _ = self
                .client
                .store
                .save(Some(Zeroizing::new(format!("revoking:{}", token.as_str()))))
                .await;
            self.client.finish_logout(&token).await?;
            return Err(error);
        }
        Ok(response.session)
    }
}

#[cfg(test)]
mod tests;

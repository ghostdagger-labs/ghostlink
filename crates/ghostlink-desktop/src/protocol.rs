use crate::{Error, Result};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::time::Duration;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use zeroize::Zeroizing;

pub(crate) fn is_hex_token(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

pub(crate) fn random_hex() -> Result<String> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(bytes.as_mut()).map_err(|_| Error::Random)?;
    Ok(hex::encode(bytes.as_slice()))
}

pub(crate) fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub(crate) fn trusted_origin(origin: &str) -> Result<Url> {
    let url = Url::parse(origin).map_err(|_| Error::Configuration)?;
    if url.scheme() != "https" || url.origin().ascii_serialization() != origin {
        return Err(Error::Configuration);
    }
    Ok(url)
}

pub(crate) fn timestamp(s: &str) -> Result<OffsetDateTime> {
    OffsetDateTime::parse(s, &Rfc3339).map_err(|_| Error::InvalidResponse)
}

/// Public identity metadata from Ghostlink. Never use a cached copy as authorization.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthSession {
    pub account_id: String,
    pub address: String,
    pub network: String,
    pub chain_id: String,
    pub issued_at: String,
    pub expires_at: String,
    pub idle_expires_at: String,
}

impl AuthSession {
    pub(crate) fn validate(&self, network: &str) -> Result<()> {
        let prefix = if network == "mainnet" {
            "kaspa:"
        } else {
            "kaspatest:"
        };
        let address = self
            .address
            .strip_prefix(prefix)
            .ok_or(Error::InvalidResponse)?;
        let issued = timestamp(&self.issued_at)?;
        let idle = timestamp(&self.idle_expires_at)?;
        let expires = timestamp(&self.expires_at)?;
        let now = OffsetDateTime::now_utc();
        // Check profile consistency. Signature and address checksum verification are
        // authoritative on the configured HTTPS backend.
        if self.network != network
            || self.chain_id != format!("kaspa:{network}")
            || address.len() != 61
            || !address
                .bytes()
                .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
            || self.account_id != format!("{}:{address}", self.chain_id)
            || issued > now + Duration::from_secs(30)
            || issued >= idle
            || idle > expires
            || idle <= now
        {
            return Err(Error::InvalidResponse);
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartResponse {
    pub(crate) authorization_url: String,
    pub(crate) expires_at: String,
}

impl StartResponse {
    pub(crate) fn validate(&self, origin: &str) -> Result<Duration> {
        let handle = self
            .authorization_url
            .strip_prefix(&format!("{origin}/desktop#request="))
            .ok_or(Error::InvalidResponse)?;
        if !is_hex_token(handle) {
            return Err(Error::InvalidResponse);
        }
        let remaining = timestamp(&self.expires_at)? - OffsetDateTime::now_utc();
        if !remaining.is_positive() {
            return Err(Error::Expired);
        }
        Ok(remaining.unsigned_abs().min(Duration::from_secs(300)))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenResponse {
    pub(crate) access_token: String,
    pub(crate) session: Option<ExchangedSession>,
    // Reject any unknown envelope fields after extracting the credential,
    // so even a malformed successful response can be revoked.
    #[serde(flatten)]
    pub(crate) unexpected: std::collections::HashMap<String, serde::de::IgnoredAny>,
}

// A malformed profile must still allow revocation of a well-formed token.
// Keep strict AuthSession decoding, including duplicate/unknown field checks.
#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum ExchangedSession {
    Valid(AuthSession),
    Invalid(serde::de::IgnoredAny),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionResponse {
    pub(crate) session: AuthSession,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LogoutResponse {
    pub(crate) ok: bool,
}

pub(crate) async fn request<T: DeserializeOwned>(builder: reqwest::RequestBuilder) -> Result<T> {
    request_bounded(builder, 64 * 1024).await
}

pub(crate) async fn request_bounded<T: DeserializeOwned>(
    builder: reqwest::RequestBuilder,
    limit: usize,
) -> Result<T> {
    let mut response = builder.send().await.map_err(|_| Error::Transport)?;
    match response.status().as_u16() {
        200 => {}
        401 => return Err(Error::Unauthorized),
        403 => return Err(Error::Forbidden),
        429 => return Err(Error::RateLimited),
        _ => return Err(Error::Rejected),
    }
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .map(str::trim);
    if mime != Some("application/json")
        || response.content_length().is_some_and(|n| n > limit as u64)
    {
        return Err(Error::InvalidResponse);
    }
    let mut data = Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Transport)? {
        if data.len() + chunk.len() > limit {
            return Err(Error::InvalidResponse);
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| Error::InvalidResponse)
}

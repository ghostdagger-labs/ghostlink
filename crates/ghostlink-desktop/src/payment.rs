//! Separate, authenticated, order-based payment requests. No wallet payloads or
//! browser callbacks enter the desktop process.
use crate::{
    AuthSession, Credential, DesktopClient, Error, Result,
    protocol::{is_hex_token, request_bounded, timestamp},
};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::json;
use std::{collections::HashSet, time::Duration};
use time::OffsetDateTime;

const MAX_IDS: usize = 10_000;
// A receipt with 10,000 transaction IDs is about 670 KB of compact JSON.
const MAX_PAYMENT_RESPONSE: usize = 768 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PaymentStatus {
    Pending,
    Denied,
    Expired,
    /// Submission may have occurred. Inspect wallet and network activity before any new payment.
    Unknown,
    Rejected,
    /// The wallet reported submission. Network acceptance still requires independent verification.
    Submitted,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WalletId {
    KasWare,
    Kastle,
    Kasten,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VerificationStatus {
    Pending,
    Confirming,
    Confirmed,
    Reorged,
    Conflict,
    Unavailable,
}

/// A separate, read-only view of the backend's latest network observation.
/// A prior grant may persist after the accepting block changes. It does not
/// establish that a downstream product was delivered.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopPaymentVerification {
    pub status: VerificationStatus,
    #[serde(deserialize_with = "Option::deserialize")]
    pub transaction_id: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub accepting_block_hash: Option<String>,
    pub blue_score_depth: u64,
    pub required_blue_score_depth: u64,
    #[serde(deserialize_with = "Option::deserialize")]
    pub checked_at: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub granted_at: Option<String>,
}

impl DesktopPaymentVerification {
    fn validate(&self, attempted: bool, created: OffsetDateTime) -> Result<()> {
        const MAX_SAFE: u64 = 9_007_199_254_740_991;
        let checked = self.checked_at.as_deref().map(payment_time).transpose()?;
        let granted = self.granted_at.as_deref().map(payment_time).transpose()?;
        let initial =
            self.status == VerificationStatus::Pending && checked.is_none() && granted.is_none();
        if ((!attempted || checked.is_none()) && !initial)
            || checked.is_some_and(|time| {
                time < created || time > OffsetDateTime::now_utc() + Duration::from_secs(30)
            })
            || granted.is_some_and(|time| time < created || Some(time) > checked)
            || self.blue_score_depth > MAX_SAFE
            || !(1..=MAX_SAFE).contains(&self.required_blue_score_depth)
        {
            return Err(Error::InvalidPayment);
        }
        let valid = match self.status {
            VerificationStatus::Confirming | VerificationStatus::Confirmed => {
                let threshold = self.blue_score_depth >= self.required_blue_score_depth;
                self.transaction_id.as_deref().is_some_and(is_hex_token)
                    && self
                        .accepting_block_hash
                        .as_deref()
                        .is_some_and(is_hex_token)
                    && match self.status {
                        VerificationStatus::Confirmed => threshold && granted.is_some(),
                        _ => !threshold,
                    }
            }
            _ => {
                self.transaction_id.is_none()
                    && self.accepting_block_hash.is_none()
                    && self.blue_score_depth == 0
            }
        };
        if !valid {
            return Err(Error::InvalidPayment);
        }
        Ok(())
    }
}

fn payment_time(value: &str) -> Result<OffsetDateTime> {
    if value.len() != 24
        || value.as_bytes()[10] != b'T'
        || value.as_bytes()[19] != b'.'
        || !value.ends_with('Z')
    {
        return Err(Error::InvalidPayment);
    }
    timestamp(value).map_err(|_| Error::InvalidPayment)
}

// Generate two strict wire formats with the same validation. Serde flatten
// cannot be combined with deny_unknown_fields on these flat JSON receipts.
macro_rules! payment_receipt {
    ($name:ident, $($field:ident: $ty:ty),+) => {
        #[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub struct $name {
            $(pub $field: $ty,)*
            pub client_id: String,
            pub order_id: String,
            pub network: String,
            pub to_address: String,
            pub amount_sompi: String,
            pub created_at: String,
            pub expires_at: String,
            pub updated_at: String,
            pub status: PaymentStatus,
            #[serde(deserialize_with = "Option::deserialize")]
            pub wallet_id: Option<WalletId>,
            pub transaction_ids: Vec<String>,
            /// Absent for servers without an independent network verifier.
            #[serde(
                default,
                deserialize_with = "present",
                skip_serializing_if = "Option::is_none"
            )]
            pub verification: Option<DesktopPaymentVerification>,
        }

        impl $name {
            fn validate_order(&self, client_id: &str, order_id: &str, network: &str) -> Result<()> {
                let prefix = if network == "mainnet" {
                    "kaspa:"
                } else {
                    "kaspatest:"
                };
                let recipient = self
                    .to_address
                    .strip_prefix(prefix)
                    .ok_or(Error::InvalidPayment)?;
                let amount = self
                    .amount_sompi
                    .parse::<u64>()
                    .map_err(|_| Error::InvalidPayment)?;
                let created = payment_time(&self.created_at)?;
                let expires = payment_time(&self.expires_at)?;
                let updated = payment_time(&self.updated_at)?;
                let now = OffsetDateTime::now_utc();
                // The server verifies canonical recipient checksums with the Kaspa SDK.
                if self.client_id != client_id
                    || self.order_id != order_id
                    || self.network != network
                    || recipient.len() != 61
                    || !recipient
                        .bytes()
                        .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
                    || !(1..=2_870_000_000_000_000_000).contains(&amount)
                    || amount.to_string() != self.amount_sompi
                    || created >= expires
                    || updated < created
                    || updated > now + Duration::from_secs(30)
                    || expires - created > Duration::from_secs(300)
                    || (self.status == PaymentStatus::Pending && expires <= now)
                {
                    return Err(Error::InvalidPayment);
                }
                let attempted = matches!(
                    self.status,
                    PaymentStatus::Unknown | PaymentStatus::Rejected | PaymentStatus::Submitted
                );
                let ids = &self.transaction_ids;
                let valid_ids = match self.status {
                    PaymentStatus::Submitted => {
                        (1..=MAX_IDS).contains(&ids.len())
                            && ids.iter().all(|id| is_hex_token(id))
                            && ids.iter().collect::<HashSet<_>>().len() == ids.len()
                    }
                    _ => ids.is_empty(),
                };
                if attempted != self.wallet_id.is_some()
                    || (self.network == "testnet-11"
                        && self.wallet_id.is_some_and(|id| id != WalletId::KasWare))
                    || (matches!(self.wallet_id, Some(WalletId::KasWare | WalletId::Kastle))
                        && amount > 9_007_199_254_740_991)
                    || !valid_ids
                {
                    return Err(Error::InvalidPayment);
                }
                if let Some(verification) = &self.verification {
                    verification.validate(attempted, created)?;
                }
                Ok(())
            }
        }

    };
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GuestKind {
    Guest,
}
payment_receipt!(DesktopPayment, account_id: String, from_address: String);
payment_receipt!(GuestPayment, kind: GuestKind);

impl DesktopPayment {
    fn validate(&self, client_id: &str, order_id: &str, session: &AuthSession) -> Result<()> {
        if self.account_id != session.account_id || self.from_address != session.address {
            return Err(Error::InvalidPayment);
        }
        self.validate_order(client_id, order_id, &session.network)
    }
}

// Optional fields may be omitted, but an explicit null is invalid.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    de: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(de).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartResponse<P = DesktopPayment> {
    payment: P,
    #[serde(default, deserialize_with = "present")]
    authorization_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, bound(deserialize = "P: Deserialize<'de>"))]
struct StatusResponse<P = DesktopPayment> {
    #[serde(deserialize_with = "Option::deserialize")]
    payment: Option<P>,
}

/// A validated native handoff. Only the public payment may cross the UI boundary.
/// A repeat request for an existing order returns no launch URL.
#[must_use]
pub struct PaymentStart {
    pub payment: DesktopPayment,
    authorization_url: Option<String>,
}

impl PaymentStart {
    /// Open only after explicit user action. Never log, persist, or forward the link to a WebView.
    pub fn authorization_url(&self) -> Option<&str> {
        if self.payment.status != PaymentStatus::Pending
            || payment_time(&self.payment.expires_at).ok()? <= OffsetDateTime::now_utc()
        {
            return None;
        }
        self.authorization_url.as_deref()
    }
}

impl StartResponse<DesktopPayment> {
    fn validate(
        self,
        origin: &str,
        client_id: &str,
        order_id: &str,
        session: &AuthSession,
    ) -> Result<PaymentStart> {
        self.payment.validate(client_id, order_id, session)?;
        if let Some(url) = &self.authorization_url {
            let handle = url
                .strip_prefix(&format!("{origin}/desktop#payment="))
                .ok_or(Error::InvalidPayment)?;
            if self.payment.status != PaymentStatus::Pending || !is_hex_token(handle) {
                return Err(Error::InvalidPayment);
            }
        }
        Ok(PaymentStart {
            payment: self.payment,
            authorization_url: self.authorization_url,
        })
    }
}

fn validate_order_id(order_id: &str) -> Result<()> {
    if !(1..=96).contains(&order_id.len())
        || !order_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err(Error::InvalidOrder);
    }
    Ok(())
}

/// Guest receipts contain no authenticated identity. The private launch URL
/// is returned only for the first start and may be copied by the native host.
#[must_use]
pub struct GuestPaymentStart {
    pub payment: GuestPayment,
    authorization_url: Option<String>,
}

impl GuestPaymentStart {
    pub fn authorization_url(&self) -> Option<&str> {
        if self.payment.status != PaymentStatus::Pending
            || payment_time(&self.payment.expires_at).ok()? <= OffsetDateTime::now_utc()
        {
            return None;
        }
        self.authorization_url.as_deref()
    }
}

impl StartResponse<GuestPayment> {
    fn validate_guest(self, client: &DesktopClient, order_id: &str) -> Result<GuestPaymentStart> {
        self.payment
            .validate_order(&client.client_id, order_id, &client.network)?;
        if let Some(url) = &self.authorization_url {
            let handle = url
                .strip_prefix(&format!("{}/desktop#guest=", client.origin))
                .ok_or(Error::InvalidPayment)?;
            if self.payment.status != PaymentStatus::Pending || !is_hex_token(handle) {
                return Err(Error::InvalidPayment);
            }
        }
        Ok(GuestPaymentStart {
            payment: self.payment,
            authorization_url: self.authorization_url,
        })
    }
}

fn guest_header(guest_token: &str) -> Result<reqwest::header::HeaderValue> {
    if !is_hex_token(guest_token) {
        return Err(Error::Unauthorized);
    }
    let value = zeroize::Zeroizing::new(format!("Ghostlink-Guest {guest_token}"));
    let mut credential =
        reqwest::header::HeaderValue::from_str(&value).map_err(|_| Error::Unauthorized)?;
    credential.set_sensitive(true);
    Ok(credential)
}

impl DesktopClient {
    /// A same-origin, bounded JSON GET for an application-owned guest resource.
    /// Both the route and the credential must come from trusted native code.
    pub async fn get_guest<T: DeserializeOwned>(&self, path: &str, guest_token: &str) -> Result<T> {
        let url = self.application_url(path)?;
        let credential = guest_header(guest_token)?;
        let _guard = self.exclusive()?;
        crate::protocol::request(
            self.http
                .get(url)
                .header(reqwest::header::AUTHORIZATION, credential),
        )
        .await
    }

    // A separately provisioned order capability. Never load, refresh or save
    // a desktop session, even when the app also supports account sign-in.
    async fn guest_request<T: DeserializeOwned>(
        &self,
        endpoint: &str,
        order_id: &str,
        guest_token: &str,
    ) -> Result<T> {
        validate_order_id(order_id)?;
        let credential = guest_header(guest_token)?;
        let _guard = self.exclusive()?;
        let post = self
            .post(endpoint)
            .header(reqwest::header::AUTHORIZATION, credential)
            .json(
                &json!({"clientId": self.client_id, "orderId": order_id, "network": self.network}),
            );
        request_bounded(post, MAX_PAYMENT_RESPONSE)
            .await
            .map_err(|e| match e {
                Error::InvalidResponse => Error::InvalidPayment,
                _ => e,
            })
    }

    /// Start a guest order with its merchant-issued secret. Keep the secret out of renderer IPC.
    pub async fn start_guest_payment(
        &self,
        order_id: &str,
        guest_token: &str,
    ) -> Result<GuestPaymentStart> {
        let result: StartResponse<GuestPayment> = self
            .guest_request("guest-payments/start", order_id, guest_token)
            .await?;
        result.validate_guest(self, order_id)
    }

    /// Read a guest receipt using only its order capability.
    pub async fn guest_payment_status(
        &self,
        order_id: &str,
        guest_token: &str,
    ) -> Result<Option<GuestPayment>> {
        let result: StatusResponse<GuestPayment> = self
            .guest_request("guest-payments/status", order_id, guest_token)
            .await?;
        if let Some(payment) = &result.payment {
            payment.validate_order(&self.client_id, order_id, &self.network)?;
        }
        Ok(result.payment)
    }
}

impl DesktopClient {
    async fn payment_request<T: DeserializeOwned>(
        &self,
        endpoint: &str,
        order_id: &str,
    ) -> Result<(AuthSession, T)> {
        validate_order_id(order_id)?;
        let _guard = self.exclusive()?;
        let token = match self.credential().await? {
            Some(Credential::Active(token)) => token,
            Some(Credential::Revoking(_)) => return Err(Error::RevocationPending),
            Some(Credential::Recovering(_)) => return Err(Error::Storage),
            None => return Err(Error::Unauthorized),
        };
        // Use the same credential for the verified session and the order request.
        // Neither the WebView nor a cached receipt can supply the paying identity.
        let session = self
            .lookup_session(&token)
            .await?
            .ok_or(Error::Unauthorized)?;
        let post = self
            .post(endpoint)
            .bearer_auth(token.as_str())
            .json(&json!({ "clientId": self.client_id, "orderId": order_id }));
        let response = request_bounded(post, MAX_PAYMENT_RESPONSE)
            .await
            .map_err(|e| match e {
                Error::InvalidResponse => Error::InvalidPayment,
                _ => e,
            })?;
        Ok((session, response))
    }

    /// Request browser approval for an application-owned order. This does not itself
    /// open the browser, sign, broadcast, or retry a payment.
    pub async fn start_payment(&self, order_id: &str) -> Result<PaymentStart> {
        let (session, response) = self
            .payment_request::<StartResponse>("payments/start", order_id)
            .await?;
        response.validate(&self.origin, &self.client_id, order_id, &session)
    }

    /// Check a previously requested order without initiating a payment. None indicates
    /// no matching payment. A transport failure does not establish that funds are safe to resend.
    pub async fn payment_status(&self, order_id: &str) -> Result<Option<DesktopPayment>> {
        let (session, response) = self
            .payment_request::<StatusResponse>("payments/status", order_id)
            .await?;
        if let Some(payment) = &response.payment {
            payment.validate(&self.client_id, order_id, &session)?;
        }
        Ok(response.payment)
    }
}

#[cfg(test)]
mod tests;

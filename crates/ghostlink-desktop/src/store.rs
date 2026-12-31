use crate::{Error, Result, is_hex_token};
#[cfg(target_os = "macos")]
use keyring::macos as platform;
#[cfg(target_os = "linux")]
use keyring::secret_service as platform;
#[cfg(target_os = "windows")]
use keyring::windows as platform;
use keyring::{Entry, Error as KeyringError};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use zeroize::Zeroizing;

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
compile_error!("Ghostlink desktop requires a supported OS credential store.");

/// A pending logout can only be used for revocation, never for session restoration.
pub(crate) enum Credential {
    Active(Zeroizing<String>),
    Revoking(Zeroizing<String>),
    // A retry held by the client after a failed write, never loaded from disk.
    Recovering(Zeroizing<String>),
}

pub(crate) enum Store {
    Keyring {
        service: String,
        account: String,
    },
    #[cfg(any(test, feature = "test-support"))]
    Memory {
        value: std::sync::Mutex<Option<Zeroizing<String>>>,
        #[cfg(test)]
        fail_writes: std::sync::atomic::AtomicBool,
    },
}

impl Store {
    pub(crate) fn keyring(origin: &str, client_id: &str, network: &str, ca: Option<&[u8]>) -> Self {
        // A debug fixture with a different authority must never receive an existing
        // system-trusted session, even if it listens on the very same local port.
        let service = match ca {
            None => format!("ghostlink.desktop.{client_id}"),
            Some(pem) => format!(
                "ghostlink.desktop-local-ca.{}.{client_id}",
                hex::encode(Sha256::digest(pem))
            ),
        };
        Self::Keyring {
            service,
            account: format!("{origin}|{network}"),
        }
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn memory() -> Self {
        Self::Memory {
            value: std::sync::Mutex::new(None),
            #[cfg(test)]
            fail_writes: std::sync::atomic::AtomicBool::new(false),
        }
    }

    fn entry(&self) -> Result<Entry> {
        match self {
            Self::Keyring { service, account } => {
                // Bind directly to the intended persistent OS backend. A process-wide
                // keyring default installed by another dependency cannot override it.
                let credential = platform::default_credential_builder()
                    .build(None, service, account)
                    .map_err(|_| Error::Storage)?;
                Ok(Entry::new_with_credential(credential))
            }
            #[cfg(any(test, feature = "test-support"))]
            Self::Memory { .. } => unreachable!(),
        }
    }

    pub(crate) async fn load(self: &Arc<Self>) -> Result<Option<Credential>> {
        let store = Arc::clone(self);
        let value = tokio::task::spawn_blocking(move || {
            #[cfg(any(test, feature = "test-support"))]
            if let Self::Memory { value, .. } = store.as_ref() {
                return Ok(value.lock().map_err(|_| Error::Storage)?.clone());
            }
            match store.entry()?.get_password() {
                Ok(value) => Ok(Some(Zeroizing::new(value))),
                Err(KeyringError::NoEntry) => Ok(None),
                Err(_) => Err(Error::Storage),
            }
        })
        .await
        .map_err(|_| Error::Storage)??;
        let Some(value) = value else {
            return Ok(None);
        };
        if is_hex_token(&value) {
            Ok(Some(Credential::Active(value)))
        } else if let Some(token) = value.strip_prefix("revoking:").filter(|v| is_hex_token(v)) {
            Ok(Some(Credential::Revoking(Zeroizing::new(token.to_owned()))))
        } else {
            Err(Error::Storage)
        }
    }

    pub(crate) async fn save(self: &Arc<Self>, value: Option<Zeroizing<String>>) -> Result<()> {
        let store = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            #[cfg(any(test, feature = "test-support"))]
            if let Self::Memory {
                value: memory,
                #[cfg(test)]
                fail_writes,
            } = store.as_ref()
            {
                #[cfg(test)]
                if fail_writes.load(std::sync::atomic::Ordering::SeqCst) {
                    return Err(Error::Storage);
                }
                *memory.lock().map_err(|_| Error::Storage)? = value;
                return Ok(());
            }
            let entry = store.entry()?;
            match value {
                Some(secret) => entry.set_password(&secret).map_err(|_| Error::Storage),
                None => match entry.delete_credential() {
                    Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
                    Err(_) => Err(Error::Storage),
                },
            }
        })
        .await
        .map_err(|_| Error::Storage)?
    }
}

use crate::{Error, Result, is_hex_token};
use keyring::{Entry, Error as KeyringError};
use std::sync::Arc;
use zeroize::Zeroizing;

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
compile_error!("Ghostlink desktop requires a supported OS credential store.");

/// A pending logout can only be used for revocation, never for session restoration.
pub(crate) enum Credential {
    Active(Zeroizing<String>),
    Revoking(Zeroizing<String>),
}

pub(crate) enum Store {
    Keyring {
        service: String,
        account: String,
    },
    #[cfg(any(test, feature = "test-support"))]
    Memory(std::sync::Mutex<Option<Zeroizing<String>>>),
}

impl Store {
    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn memory() -> Self {
        Self::Memory(std::sync::Mutex::new(None))
    }

    fn entry(&self) -> Result<Entry> {
        match self {
            Self::Keyring { service, account } => {
                Entry::new(service, account).map_err(|_| Error::Storage)
            }
            #[cfg(any(test, feature = "test-support"))]
            Self::Memory(_) => unreachable!(),
        }
    }

    pub(crate) async fn load(self: &Arc<Self>) -> Result<Option<Credential>> {
        let store = Arc::clone(self);
        let value = tokio::task::spawn_blocking(move || {
            #[cfg(any(test, feature = "test-support"))]
            if let Self::Memory(memory) = store.as_ref() {
                return Ok(memory.lock().map_err(|_| Error::Storage)?.clone());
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
            if let Self::Memory(memory) = store.as_ref() {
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

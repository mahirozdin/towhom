// SPDX-License-Identifier: AGPL-3.0-only
//! Credential access for connection-manager workers (P5.08; ADR-0005, I-10;
//! docs/security/threat-model.md#credential-vault).
//!
//! A worker obtains a mailbox credential only through [`CredentialSource`] right before it authenticates to the
//! provider, keeps it in memory for that connection attempt and drops it (zeroized). The vault read is bounded by
//! a timeout; failures carry no secret material. Rotation re-wraps data-encryption keys under the current KEK
//! version ([`CredentialSource::rotate`]); the worker runs it so the decrypting code stays in this crate.

use std::time::Duration;

use domain::id::{MailboxAccountId, OrganizationId};
use sqlx::postgres::PgPool;
use storage::vault::{Credential, KeyEncryptionKey, VaultError, VaultOpener, VaultWriter};

/// Default upper bound for one vault read (database round trip + KEK unwrap).
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);

/// Why a credential could not be obtained.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CredentialError {
    /// The vault refused or failed (no secret, wrong key, wrong role, tampered row …).
    Vault(VaultError),
    /// The vault read did not finish in time.
    Timeout,
}

impl std::fmt::Display for CredentialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Vault(e) => write!(f, "credential unavailable: {e}"),
            Self::Timeout => f.write_str("credential unavailable: vault timed out"),
        }
    }
}

impl std::error::Error for CredentialError {}

impl From<VaultError> for CredentialError {
    fn from(e: VaultError) -> Self {
        Self::Vault(e)
    }
}

/// Decrypting access to the vault for connection-manager workers. Its pool's login role must be a member of the
/// vault role (`storage::VAULT_ROLE`).
pub struct CredentialSource<K> {
    opener: VaultOpener<K>,
    writer: VaultWriter<K>,
    timeout: Duration,
}

impl<K> std::fmt::Debug for CredentialSource<K> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CredentialSource")
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

impl<K: KeyEncryptionKey + Clone> CredentialSource<K> {
    /// A source over the vault pool and the deployment's KEK, with [`DEFAULT_TIMEOUT`].
    pub fn new(pool: PgPool, kek: K) -> Self {
        Self {
            opener: VaultOpener::new(pool.clone(), kek.clone()),
            writer: VaultWriter::new(pool, kek),
            timeout: DEFAULT_TIMEOUT,
        }
    }

    /// The same source with another per-read timeout.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Decrypts the credential of `account` (in memory only; zeroized when the returned value drops).
    pub async fn credential(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<Credential, CredentialError> {
        tokio::time::timeout(self.timeout, self.opener.open(organization, account))
            .await
            .map_err(|_| CredentialError::Timeout)?
            .map_err(CredentialError::from)
    }

    /// Re-wraps the credential of `account` under the KEK's current version; `Ok(false)` when already current.
    pub async fn rotate(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<bool, CredentialError> {
        tokio::time::timeout(self.timeout, self.writer.rotate(organization, account))
            .await
            .map_err(|_| CredentialError::Timeout)?
            .map_err(CredentialError::from)
    }
}

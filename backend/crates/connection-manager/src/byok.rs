// SPDX-License-Identifier: AGPL-3.0-only
//! BYOK key access (P13.04; blueprint §11.1; ADR-0005, I-10; docs/architecture/ai-gateway.md).
//!
//! A member's own model-provider key is decrypted only here, right before the AI gateway's provider adapter calls
//! the model, held in memory for that call and dropped (zeroized). The vault read is bounded by a timeout;
//! failures carry no secret material. The custom base URL comes back bound to the key (a changed URL does not
//! open); the caller re-checks it with the SSRF egress guard before every connection.

use std::time::Duration;

use domain::id::{OrganizationId, UserId};
use sqlx::postgres::PgPool;
use storage::vault::KeyEncryptionKey;
use storage::vault::byok::{ByokKey, ByokOpener};

use crate::credentials::{CredentialError, DEFAULT_TIMEOUT};

/// Decrypting access to BYOK keys. Its pool's login role must be a member of the vault role.
pub struct ByokKeySource<K> {
    opener: ByokOpener<K>,
    timeout: Duration,
}

impl<K> std::fmt::Debug for ByokKeySource<K> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ByokKeySource")
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

impl<K: KeyEncryptionKey> ByokKeySource<K> {
    /// A source over the vault pool and the deployment's KEK, with [`DEFAULT_TIMEOUT`].
    pub fn new(pool: PgPool, kek: K) -> Self {
        Self {
            opener: ByokOpener::new(pool, kek),
            timeout: DEFAULT_TIMEOUT,
        }
    }

    /// The same source with another per-read timeout.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Decrypts the key `user` stored for `provider` in `organization` (in memory only).
    pub async fn key(
        &self,
        organization: OrganizationId,
        user: UserId,
        provider: &str,
    ) -> Result<ByokKey, CredentialError> {
        tokio::time::timeout(self.timeout, self.opener.open(organization, user, provider))
            .await
            .map_err(|_| CredentialError::Timeout)?
            .map_err(CredentialError::from)
    }
}

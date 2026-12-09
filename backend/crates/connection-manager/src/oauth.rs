// SPDX-License-Identifier: AGPL-3.0-only
//! Access tokens for XOAUTH2 with single-flight refresh (P8.05; blueprint §7.3, §14.3; ADR-0005, ADR-0009; I-10).
//!
//! A worker that is about to log in to IMAP or SMTP with XOAUTH2 asks [`TokenRefresher::access_token`]. The token
//! set lives only in the vault; it is decrypted here, in memory, for that call.
//!
//! * **Single flight:** at most one refresh per mailbox account at a time in this process — concurrent callers
//!   wait on the account's lock and then read the token the first caller stored. Across processes the account
//!   lease ([`crate::lease`], fencing epochs) already guarantees one worker per mailbox. A refresh token is
//!   therefore never presented twice concurrently, which matters for providers that rotate (and revoke reused)
//!   refresh tokens.
//! * **Refresh margin:** a token within [`auth::mailbox_oauth::REFRESH_MARGIN_S`] of expiry is refreshed first.
//! * **Rejected token:** when the provider refuses a token that still looks valid (`imap_token_rejected`,
//!   `smtp_token_rejected`), [`TokenRefresher::after_rejection`] refreshes once — unless another caller already
//!   replaced that token, in which case the new one is returned without another refresh.
//! * **Reconnect:** a dead grant (`invalid_grant`, consent withdrawn, admin consent now required) marks the vault
//!   row `revoked` and returns [`AccessError::ReconnectRequired`] / [`AccessError::AdminConsentRequired`]; the
//!   user runs the authorization again (`auth::mailbox_oauth::AuthorizationPurpose::Reconnect`) and the new token
//!   set replaces the old one. A transient failure marks it `failed` and is retried with backoff by the caller.
//!
//! Errors carry stable codes only — never a token.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use auth::mailbox_oauth::{self, MailOAuthClient, MailOAuthError, TokenSet};
use domain::id::{MailboxAccountId, OrganizationId};
use storage::vault::{
    AuthMethod, KeyEncryptionKey, RefreshStatus, SecretBytes, VaultError, VaultWriter,
};
use zeroize::Zeroizing;

use crate::credentials::{CredentialError, CredentialSource};

/// The HTTPS transport to the provider's token endpoint (client authentication added there).
pub trait TokenEndpoint: Send + Sync {
    /// Posts an `application/x-www-form-urlencoded` body; returns the HTTP status and the response body.
    /// `Err` = no answer (network, timeout): transient.
    fn post_form(&self, form: &str) -> impl Future<Output = Result<(u16, String), ()>> + Send;
}

impl<T: TokenEndpoint> TokenEndpoint for Arc<T> {
    fn post_form(&self, form: &str) -> impl Future<Output = Result<(u16, String), ()>> + Send {
        (**self).post_form(form)
    }
}

/// Where token sets live: the vault in production ([`VaultTokens`]), memory in tests.
pub trait TokenStore: Send + Sync {
    /// Decrypts the account's token set.
    fn load(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> impl Future<Output = Result<TokenSet, AccessError>> + Send;
    /// Seals a new token set (replacing the old one; refresh state back to `ok`).
    fn save(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        tokens: &TokenSet,
    ) -> impl Future<Output = Result<(), AccessError>> + Send;
    /// Records the refresh state.
    fn mark(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        status: RefreshStatus,
    ) -> impl Future<Output = Result<(), AccessError>> + Send;
}

/// Why no access token is available. Never carries a token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccessError {
    /// The grant is dead: the user must reconnect the mailbox.
    ReconnectRequired,
    /// The tenant's administrator must consent to the app.
    AdminConsentRequired,
    /// The provider refused ToWhom's client (configuration): operator action.
    ClientRejected,
    /// The token endpoint did not answer or answered with a temporary error: retry with backoff.
    Transient,
    /// The token endpoint answered with something unusable (refused without a known class).
    Provider(&'static str),
    /// The stored credential is not an OAuth token set.
    NotOAuth,
    /// The vault failed.
    Credential(CredentialError),
}

impl AccessError {
    /// Stable code for logs and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            Self::ReconnectRequired => "oauth_reconnect_required",
            Self::AdminConsentRequired => "oauth_admin_consent_required",
            Self::ClientRejected => "oauth_client_rejected",
            Self::Transient => "oauth_transient",
            Self::Provider(code) => code,
            Self::NotOAuth => "oauth_not_oauth_credential",
            Self::Credential(CredentialError::Timeout) => "vault_timeout",
            Self::Credential(CredentialError::Vault(e)) => e.code(),
        }
    }
}

impl std::fmt::Display for AccessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for AccessError {}

impl From<MailOAuthError> for AccessError {
    fn from(e: MailOAuthError) -> Self {
        match e {
            MailOAuthError::ReconnectRequired | MailOAuthError::AccessDenied => {
                Self::ReconnectRequired
            }
            MailOAuthError::AdminConsentRequired => Self::AdminConsentRequired,
            MailOAuthError::ClientRejected => Self::ClientRejected,
            MailOAuthError::Transient => Self::Transient,
            other => Self::Provider(other.code()),
        }
    }
}

impl From<CredentialError> for AccessError {
    fn from(e: CredentialError) -> Self {
        Self::Credential(e)
    }
}

impl From<VaultError> for AccessError {
    fn from(e: VaultError) -> Self {
        Self::Credential(CredentialError::Vault(e))
    }
}

/// An access token handed to one connection attempt. Zeroized on drop, redacted in `Debug`.
pub struct AccessToken(Zeroizing<String>);

impl AccessToken {
    /// The token, for the SASL XOAUTH2 message only.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for AccessToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AccessToken(<redacted>)")
    }
}

/// Hands out access tokens, refreshing them single-flight per mailbox account.
pub struct TokenRefresher<E, S> {
    client: MailOAuthClient,
    endpoint: E,
    store: S,
    flights: Mutex<HashMap<MailboxAccountId, Arc<tokio::sync::Mutex<()>>>>,
}

impl<E, S> std::fmt::Debug for TokenRefresher<E, S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenRefresher").finish_non_exhaustive()
    }
}

impl<E: TokenEndpoint, S: TokenStore> TokenRefresher<E, S> {
    /// A refresher for `client`'s accounts, posting to `endpoint` and keeping tokens in `store`.
    pub fn new(client: MailOAuthClient, endpoint: E, store: S) -> Self {
        Self {
            client,
            endpoint,
            store,
            flights: Mutex::new(HashMap::new()),
        }
    }

    /// The token store.
    pub fn store(&self) -> &S {
        &self.store
    }

    /// A usable access token for `account`, refreshed first when it is within the refresh margin of expiry.
    pub async fn access_token(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        now: i64,
    ) -> Result<AccessToken, AccessError> {
        self.obtain(organization, account, None, now).await
    }

    /// After the provider refused `rejected`: a new access token, refreshing at most once however many callers
    /// report the same rejected token.
    pub async fn after_rejection(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        rejected: &str,
        now: i64,
    ) -> Result<AccessToken, AccessError> {
        self.obtain(organization, account, Some(rejected), now)
            .await
    }

    fn flight(&self, account: MailboxAccountId) -> Arc<tokio::sync::Mutex<()>> {
        let mut flights = self.flights.lock().unwrap_or_else(|p| p.into_inner());
        flights.entry(account).or_default().clone()
    }

    fn land(&self, account: MailboxAccountId, flight: Arc<tokio::sync::Mutex<()>>) {
        let mut flights = self.flights.lock().unwrap_or_else(|p| p.into_inner());
        // Our clone plus the map's: nobody else waits, the entry can go.
        if Arc::strong_count(&flight) <= 2 {
            flights.remove(&account);
        }
    }

    async fn obtain(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        rejected: Option<&str>,
        now: i64,
    ) -> Result<AccessToken, AccessError> {
        let flight = self.flight(account);
        let result = {
            let _guard = flight.lock().await;
            self.obtain_locked(organization, account, rejected, now)
                .await
        };
        self.land(account, flight);
        result
    }

    async fn obtain_locked(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        rejected: Option<&str>,
        now: i64,
    ) -> Result<AccessToken, AccessError> {
        let current = self.store.load(organization, account).await?;
        let refresh = match rejected {
            // Someone already replaced the refused token: use theirs.
            Some(r) => current.access_token() == r,
            None => current.needs_refresh(now),
        };
        if !refresh {
            return Ok(AccessToken(Zeroizing::new(
                current.access_token().to_owned(),
            )));
        }
        self.store
            .mark(organization, account, RefreshStatus::Refreshing)
            .await?;
        let form = mailbox_oauth::refresh_request_form(&self.client, &current);
        let answer = self.endpoint.post_form(&form).await;
        drop(form);
        let outcome = match answer {
            Ok((status, body)) => {
                let body = Zeroizing::new(body);
                mailbox_oauth::accept_refresh_response(&self.client, &current, status, &body, now)
                    .map_err(AccessError::from)
            }
            Err(()) => Err(AccessError::Transient),
        };
        match outcome {
            Ok(fresh) => {
                self.store.save(organization, account, &fresh).await?;
                Ok(AccessToken(Zeroizing::new(fresh.access_token().to_owned())))
            }
            Err(e) => {
                let status = match e {
                    AccessError::ReconnectRequired | AccessError::AdminConsentRequired => {
                        RefreshStatus::Revoked
                    }
                    _ => RefreshStatus::Failed,
                };
                self.store.mark(organization, account, status).await?;
                Err(e)
            }
        }
    }
}

/// The vault as [`TokenStore`]: decrypts through [`CredentialSource`] (timeout-bounded) and seals through the
/// single vault writer.
pub struct VaultTokens<K> {
    source: CredentialSource<K>,
    writer: VaultWriter<K>,
}

impl<K> std::fmt::Debug for VaultTokens<K> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VaultTokens").finish_non_exhaustive()
    }
}

impl<K: KeyEncryptionKey + Clone> VaultTokens<K> {
    /// A store over the vault pool (login role in `storage::VAULT_ROLE`) and the deployment's KEK.
    pub fn new(pool: sqlx::postgres::PgPool, kek: K) -> Self {
        Self {
            source: CredentialSource::new(pool.clone(), kek.clone()),
            writer: VaultWriter::new(pool, kek),
        }
    }
}

impl<K: KeyEncryptionKey + Clone + 'static> TokenStore for VaultTokens<K> {
    async fn load(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<TokenSet, AccessError> {
        let credential = self.source.credential(organization, account).await?;
        if credential.method != AuthMethod::OAuth2 {
            return Err(AccessError::NotOAuth);
        }
        TokenSet::from_vault_bytes(credential.secret.expose()).map_err(|_| AccessError::NotOAuth)
    }

    async fn save(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        tokens: &TokenSet,
    ) -> Result<(), AccessError> {
        let bytes = tokens.to_vault_bytes();
        let secret = SecretBytes::new(bytes.to_vec());
        drop(bytes);
        self.writer
            .store(organization, account, AuthMethod::OAuth2, &secret)
            .await?;
        Ok(())
    }

    async fn mark(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        status: RefreshStatus,
    ) -> Result<(), AccessError> {
        self.writer
            .set_refresh_status(organization, account, status)
            .await?;
        Ok(())
    }
}

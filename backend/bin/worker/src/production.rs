// SPDX-License-Identifier: AGPL-3.0-only
//! The production [`Connector`] (P8.22; blueprint §7.2, §8.3; ADR-0005, ADR-0009; `.claude/rules/credentials.md`).
//!
//! Opening a leased account:
//!
//! 1. The account row (preset, protocol, field-encrypted login address) is read in a tenant transaction; the
//!    address is decrypted with the organization's field keys. A missing row is [`ConnectError::Revoked`] (the
//!    account was disconnected).
//! 2. The servers come from the [`ServerDirectory`] ([`PresetServers`]: the preset's fixed IMAP + SMTP or JMAP
//!    endpoints; for a preset whose servers the user names — Stalwart, Thundermail, Other — the servers stored
//!    field-encrypted with the account (`servers_enc`, P8.25), else the address domain's JMAP well-known URL;
//!    Other without servers is `unsupported`, unreadable stored servers `permanent`).
//! 3. The credential is decrypted inside connection-manager ([`CredentialSource`], I-10) right before each
//!    login: a password or app password signs in as the address; an OAuth account gets an access token from
//!    [`OAuthTokens`] (single-flight refresh in `connection_manager::oauth`). A vault row that is gone or a dead
//!    grant is [`ConnectError::Revoked`] (the worker cancels the account's scheduled sends); anything else is
//!    [`ConnectError::Unavailable`] (backoff, retry).
//! 4. IMAP: the adapter opens its connections on demand and asks [`ProductionLogin`] for the credential each
//!    time. JMAP: the session is discovered through the SSRF guard and the client authenticates now.
//!
//! Nothing secret is logged or kept beyond the login (the JMAP client holds its `Authorization` header for the
//! session's lifetime).

use std::future::Future;
use std::sync::Arc;

use connection_manager::credentials::{CredentialError, CredentialSource};
use connection_manager::oauth::{
    AccessError, TokenEndpoint, TokenRefresher, TokenStore, VaultTokens,
};
use domain::id::{MailboxAccountId, OrganizationId};
use egress::{EgressGuard, Resolve};
use provider_core::{AccountRef, ErrorSource, ProviderError, ProviderErrorKind};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, OAuthBearer,
    SmtpServer,
};
use provider_jmap::{JmapAdapter, JmapAuth, JmapClient, JmapServer};
use provider_presets::{
    ManualSettings, PresetId, Protocol as PresetProtocol, Transport, email_domain,
};
use service::accounts::SERVERS_FIELD;
use service::mailbox_oauth::{MailboxOAuthProvider, MailboxTokenTransport};
use sqlx::postgres::PgPool;
use storage::field::FieldContext;
use storage::vault::{AuthMethod, FileKek, KeyEncryptionKey, VaultError};

use crate::adapters::{AnyAdapter, Protocol};
use crate::config::ProcessConfig;
use crate::connector::{ConnectError, Connector};
use crate::jobs::tenant_tx;
use crate::keys::FieldRoots;

/// OAuth access tokens for mailbox accounts.
pub trait OAuthTokens: Send + Sync + 'static {
    /// A usable access token (refreshed when near expiry).
    fn access_token(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> impl Future<Output = Result<zeroize::Zeroizing<String>, AccessError>> + Send;
}

impl<E: TokenEndpoint + 'static, S: TokenStore + 'static> OAuthTokens for TokenRefresher<E, S> {
    async fn access_token(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<zeroize::Zeroizing<String>, AccessError> {
        // Token sets keep their expiry in Unix seconds (`TokenSet::expires_at`): `now` is seconds too.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX));
        let token = TokenRefresher::access_token(self, organization, account, now).await?;
        Ok(zeroize::Zeroizing::new(token.expose().to_owned()))
    }
}

/// No OAuth client configured for the worker: OAuth accounts are unavailable (an operator setting).
#[derive(Clone, Copy, Debug, Default)]
pub struct NoOAuth;

impl OAuthTokens for NoOAuth {
    async fn access_token(
        &self,
        _organization: OrganizationId,
        _account: MailboxAccountId,
    ) -> Result<zeroize::Zeroizing<String>, AccessError> {
        Err(AccessError::ClientRejected)
    }
}

/// The token endpoint of a configured mailbox OAuth provider (the HTTPS transport of
/// [`service::mailbox_oauth::MailboxTokenTransport`], client authentication added there).
#[derive(Clone)]
pub struct ProviderTokenEndpoint(Arc<dyn MailboxTokenTransport>);

impl std::fmt::Debug for ProviderTokenEndpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderTokenEndpoint")
            .finish_non_exhaustive()
    }
}

impl TokenEndpoint for ProviderTokenEndpoint {
    async fn post_form(&self, form: &str) -> Result<(u16, String), ()> {
        let (status, body) = self
            .0
            .post_token(zeroize::Zeroizing::new(form.to_owned()))
            .await
            .map_err(|_| ())?;
        Ok((status, body.as_str().to_owned()))
    }
}

/// The worker's mailbox OAuth tokens: the configured provider's single-flight refresher over the vault, or none.
#[derive(Debug)]
pub enum MailboxTokens<K> {
    /// No OAuth client configured ([`NoOAuth`]).
    None,
    /// The configured client's refresher (token sets in the vault).
    Refresher(Box<TokenRefresher<ProviderTokenEndpoint, VaultTokens<K>>>),
}

impl<K: KeyEncryptionKey + Clone + 'static> MailboxTokens<K> {
    /// Tokens of `provider`'s client (`None`: not configured) kept in the vault behind `vault_pool` (vault role).
    pub fn new(provider: Option<MailboxOAuthProvider>, vault_pool: PgPool, kek: K) -> Self {
        match provider {
            None => Self::None,
            Some(p) => Self::Refresher(Box::new(TokenRefresher::new(
                p.client,
                ProviderTokenEndpoint(p.transport),
                VaultTokens::new(vault_pool, kek),
            ))),
        }
    }
}

impl<K: KeyEncryptionKey + Clone + 'static> OAuthTokens for MailboxTokens<K> {
    async fn access_token(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<zeroize::Zeroizing<String>, AccessError> {
        match self {
            Self::None => NoOAuth.access_token(organization, account).await,
            Self::Refresher(r) => {
                OAuthTokens::access_token(r.as_ref(), organization, account).await
            }
        }
    }
}

/// The connector the `towhom-worker` process runs: the configured mailbox OAuth client (or none), the preset
/// servers, the field roots and the egress policy of `config`, over the application pool `pool` and the vault pool
/// `vault_pool`. Errors name the variable, never a value.
pub fn production_connector(
    config: &ProcessConfig,
    pool: PgPool,
    vault_pool: PgPool,
) -> Result<
    ProductionConnector<FileKek, MailboxTokens<FileKek>, PresetServers, egress::SystemResolver>,
    String,
> {
    let kek = FileKek::parse(&config.kek_text)
        .map_err(|_| "TOWHOM_KEK_FILE holds no valid key".to_owned())?;
    let roots = FieldRoots::new(
        config
            .field_roots
            .iter()
            .map(|(v, r)| (*v, r.to_vec()))
            .collect(),
        config.field_current,
    )
    .map_err(|_| "TOWHOM_FIELD_ROOTS_FILE holds no valid root".to_owned())?;
    Ok(ProductionConnector::new(
        pool,
        CredentialSource::new(vault_pool.clone(), kek.clone()),
        MailboxTokens::new(config.mailbox_oauth.clone(), vault_pool, kek),
        PresetServers,
        Arc::new(roots),
        EgressGuard::new(config.egress.clone()),
    )
    .with_mail_roots(config.mail_roots.clone()))
}

/// Where an account's servers are.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Servers {
    /// IMAP + SMTP submission.
    Imap {
        /// IMAP.
        imap: ImapServer,
        /// Submission.
        smtp: SmtpServer,
    },
    /// JMAP.
    Jmap(JmapServer),
}

/// Looks up an account's servers.
pub trait ServerDirectory: Send + Sync + 'static {
    /// The servers of `preset` over `protocol` for `address`, given the servers stored with the account
    /// (`stored`, already validated for `protocol`); `None` when they are not known.
    fn servers(
        &self,
        preset: PresetId,
        protocol: PresetProtocol,
        address: &str,
        stored: Option<&ManualSettings>,
    ) -> Option<Servers>;
}

/// The preset table's endpoints: fixed ones, or for a per-server preset the stored servers (else the JMAP
/// well-known URL on the address domain).
#[derive(Clone, Copy, Debug, Default)]
pub struct PresetServers;

impl ServerDirectory for PresetServers {
    fn servers(
        &self,
        preset: PresetId,
        protocol: PresetProtocol,
        address: &str,
        stored: Option<&ManualSettings>,
    ) -> Option<Servers> {
        let row = preset.preset();
        // Only a per-server preset takes stored servers: a fixed preset never connects elsewhere.
        if let Some(s) = stored.filter(|_| row.takes_servers()) {
            return match protocol {
                PresetProtocol::Imap => Some(Servers::Imap {
                    imap: s.imap.clone()?,
                    smtp: s.smtp.clone()?,
                }),
                PresetProtocol::Jmap => s.jmap.clone().map(Servers::Jmap),
            };
        }
        let domain = email_domain(address).ok();
        row.transports.iter().find_map(|t| match (t, protocol) {
            (Transport::Imap { imap, smtp }, PresetProtocol::Imap) => Some(Servers::Imap {
                imap: imap.imap_server(),
                smtp: smtp.smtp_server(),
            }),
            (Transport::Jmap(endpoint), PresetProtocol::Jmap) => {
                endpoint.server(domain.as_deref()).map(Servers::Jmap)
            }
            _ => None,
        })
    }
}

/// A failure of ToWhom's own store (vault, account row, keys): it says nothing about the provider (P20.13).
fn own_failure(kind: ProviderErrorKind) -> ConnectError {
    ConnectError::Unavailable(ProviderError::new(kind).from_source(ErrorSource::Vault))
}

/// Why a credential could not be produced.
fn credential_error(e: &CredentialError) -> ConnectError {
    match e {
        CredentialError::Vault(VaultError::NotFound | VaultError::UnknownAccount) => {
            ConnectError::Revoked
        }
        _ => own_failure(ProviderErrorKind::Transient),
    }
}

fn access_error(e: &AccessError) -> ConnectError {
    match e {
        AccessError::ReconnectRequired => ConnectError::Revoked,
        AccessError::Credential(c) => credential_error(c),
        AccessError::Transient => {
            ConnectError::Unavailable(ProviderError::new(ProviderErrorKind::Transient))
        }
        AccessError::NotOAuth | AccessError::ClientRejected | AccessError::Provider(_) => {
            ConnectError::Unavailable(ProviderError::new(ProviderErrorKind::Permanent))
        }
        AccessError::AdminConsentRequired => {
            ConnectError::Unavailable(ProviderError::new(ProviderErrorKind::PermissionDenied))
        }
    }
}

/// The sign-in of one account, asked again for every connection.
pub struct ProductionLogin<K, O> {
    organization: OrganizationId,
    account: MailboxAccountId,
    address: String,
    vault: Arc<CredentialSource<K>>,
    tokens: Arc<O>,
}

impl<K, O> std::fmt::Debug for ProductionLogin<K, O> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProductionLogin")
            .field("account", &self.account)
            .finish_non_exhaustive()
    }
}

/// The sign-in material of one connection attempt.
enum Secret {
    Password(zeroize::Zeroizing<String>),
    Token(zeroize::Zeroizing<String>),
}

impl<K: KeyEncryptionKey + Clone + 'static, O: OAuthTokens> ProductionLogin<K, O> {
    async fn secret(&self) -> Result<Secret, ConnectError> {
        let credential = self
            .vault
            .credential(self.organization, self.account)
            .await
            .map_err(|e| credential_error(&e))?;
        match credential.method {
            AuthMethod::Password | AuthMethod::AppPassword => {
                let text = std::str::from_utf8(credential.secret.expose())
                    .map_err(|_| own_failure(ProviderErrorKind::Permanent))?;
                Ok(Secret::Password(zeroize::Zeroizing::new(text.to_owned())))
            }
            AuthMethod::OAuth2 => self
                .tokens
                .access_token(self.organization, self.account)
                .await
                .map(Secret::Token)
                .map_err(|e| access_error(&e)),
        }
    }
}

impl<K: KeyEncryptionKey + Clone + 'static, O: OAuthTokens> LoginSource for ProductionLogin<K, O> {
    async fn login(&self) -> Result<Login, ProviderError> {
        match self.secret().await {
            Ok(Secret::Password(p)) => Ok(Login::Password(Credentials::password(
                self.address.clone(),
                p.as_str(),
            ))),
            Ok(Secret::Token(t)) => Ok(Login::XOAuth2(OAuthBearer::new(
                self.address.clone(),
                t.as_str(),
            ))),
            Err(e) => Err(e.into()),
        }
    }
}

/// Preset, protocol, login address and stored servers of an account.
type AccountRecord = (PresetId, PresetProtocol, String, Option<ManualSettings>);

/// `provider_preset`, `protocol`, `email_enc`, `servers_enc` of an account row.
type AccountColumns = (String, String, Vec<u8>, Option<Vec<u8>>);

/// The production connector.
pub struct ProductionConnector<K, O, D, R> {
    pool: PgPool,
    vault: Arc<CredentialSource<K>>,
    tokens: Arc<O>,
    directory: D,
    roots: Arc<FieldRoots>,
    guard: EgressGuard<R>,
    imap: fn(ImapServer, SmtpServer) -> AdapterConfig,
    jmap: fn(JmapServer) -> (provider_jmap::TlsTrust, provider_jmap::Limits),
    mail_roots: Vec<provider_imap::CertificateDer<'static>>,
    /// Handed to every IMAP adapter: a lost connection costs the adapter, not what it left unfinished.
    unfinished: provider_imap::UnfinishedMoves,
}

impl<K, O, D, R> std::fmt::Debug for ProductionConnector<K, O, D, R> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProductionConnector")
            .finish_non_exhaustive()
    }
}

/// Production IMAP / SMTP settings: Mozilla's public roots (the operator's roots are added in
/// [`ProductionConnector::imap_config`]).
fn default_imap(imap: ImapServer, smtp: SmtpServer) -> AdapterConfig {
    AdapterConfig {
        trust: provider_imap::TlsTrust::public_roots(),
        ..AdapterConfig::new(imap, Some(smtp))
    }
}

/// Production JMAP settings: Mozilla's public roots (the operator's roots are added in
/// [`ProductionConnector::jmap_settings`]).
fn default_jmap(_: JmapServer) -> (provider_jmap::TlsTrust, provider_jmap::Limits) {
    (
        provider_jmap::TlsTrust::public_roots(),
        provider_jmap::Limits::default(),
    )
}

impl<K, O, D, R> ProductionConnector<K, O, D, R>
where
    K: KeyEncryptionKey + Clone + 'static,
    O: OAuthTokens,
    D: ServerDirectory,
    R: Resolve + Clone + 'static,
{
    /// A connector over the application pool `pool` (account rows), the vault, the OAuth tokens, the server
    /// directory, the field roots (login address) and the SSRF guard every provider connection goes through.
    pub fn new(
        pool: PgPool,
        vault: CredentialSource<K>,
        tokens: O,
        directory: D,
        roots: Arc<FieldRoots>,
        guard: EgressGuard<R>,
    ) -> Self {
        Self {
            pool,
            vault: Arc::new(vault),
            tokens: Arc::new(tokens),
            directory,
            roots,
            guard,
            imap: default_imap,
            jmap: default_jmap,
            mail_roots: Vec::new(),
            unfinished: Default::default(),
        }
    }

    /// The same connector also trusting the operator's private CA roots for mail servers (`TOWHOM_MAIL_CA_FILE`,
    /// P16.17): added to the trust of every IMAP, SMTP and JMAP connection, never replacing the public roots.
    pub fn with_mail_roots(mut self, roots: Vec<provider_imap::CertificateDer<'static>>) -> Self {
        self.mail_roots = roots;
        self
    }

    /// The IMAP + SMTP settings an account on `imap` / `smtp` connects with: the configured settings (public roots
    /// in production) plus the operator's roots, and the interrupted moves this connector's adapters share.
    pub fn imap_config(&self, imap: ImapServer, smtp: SmtpServer) -> AdapterConfig {
        let mut config = (self.imap)(imap, smtp);
        config.trust = self
            .mail_roots
            .iter()
            .cloned()
            .fold(config.trust, provider_imap::TlsTrust::with_root);
        config.unfinished = self.unfinished.clone();
        config
    }

    /// The JMAP trust and bounds an account on `server` connects with: the configured settings (public roots in
    /// production) plus the operator's roots.
    pub fn jmap_settings(
        &self,
        server: JmapServer,
    ) -> (provider_jmap::TlsTrust, provider_jmap::Limits) {
        let (trust, limits) = (self.jmap)(server);
        let trust = self
            .mail_roots
            .iter()
            .cloned()
            .fold(trust, provider_jmap::TlsTrust::with_root);
        (trust, limits)
    }

    /// The same connector with other IMAP / JMAP connection settings (trust roots, bounds; tests).
    pub fn with_settings(
        mut self,
        imap: fn(ImapServer, SmtpServer) -> AdapterConfig,
        jmap: fn(JmapServer) -> (provider_jmap::TlsTrust, provider_jmap::Limits),
    ) -> Self {
        self.imap = imap;
        self.jmap = jmap;
        self
    }

    /// The account's preset, protocol and login address.
    pub async fn account_row(
        &self,
        account: &AccountRef,
    ) -> Result<(PresetId, PresetProtocol, String), ConnectError> {
        self.account_record(account)
            .await
            .map(|(preset, protocol, address, _)| (preset, protocol, address))
    }

    /// The account's preset, protocol, login address and stored servers (validated for the protocol).
    async fn account_record(&self, account: &AccountRef) -> Result<AccountRecord, ConnectError> {
        let unavailable = own_failure;
        let mut tx = tenant_tx(&self.pool, account.organization())
            .await
            .map_err(|_| unavailable(ProviderErrorKind::Transient))?;
        let row: Option<AccountColumns> = sqlx::query_as(
            "SELECT provider_preset, protocol, email_enc, servers_enc FROM mailbox_accounts WHERE id = $1::uuid",
        )
        .bind(account.account().to_string())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| unavailable(ProviderErrorKind::Transient))?;
        let _ = tx.commit().await;
        let (preset, protocol, enc, servers_enc) = row.ok_or(ConnectError::Revoked)?;
        let preset =
            PresetId::from_key(&preset).ok_or(unavailable(ProviderErrorKind::Unsupported))?;
        let protocol = match protocol.as_str() {
            "imap" => PresetProtocol::Imap,
            "jmap" => PresetProtocol::Jmap,
            _ => return Err(unavailable(ProviderErrorKind::Unsupported)),
        };
        let keyring = self
            .roots
            .keyring(account.organization())
            .map_err(|_| unavailable(ProviderErrorKind::Permanent))?;
        let plain = keyring
            .decrypt(
                &FieldContext::new("mailbox_accounts.email_enc", account.account().uuid()),
                &enc,
            )
            .map_err(|_| unavailable(ProviderErrorKind::Permanent))?;
        let address = String::from_utf8(plain.to_vec())
            .map_err(|_| unavailable(ProviderErrorKind::Permanent))?;
        let servers = match servers_enc {
            None => None,
            Some(enc) => {
                let plain = keyring
                    .decrypt(
                        &FieldContext::new(SERVERS_FIELD, account.account().uuid()),
                        &enc,
                    )
                    .map_err(|_| unavailable(ProviderErrorKind::Permanent))?;
                let text = std::str::from_utf8(&plain)
                    .map_err(|_| unavailable(ProviderErrorKind::Permanent))?;
                Some(
                    ManualSettings::from_stored(text, protocol)
                        .map_err(|_| unavailable(ProviderErrorKind::Permanent))?,
                )
            }
        };
        Ok((preset, protocol, address, servers))
    }

    /// The account's preset and the servers it connects to.
    pub async fn servers_for(
        &self,
        account: &AccountRef,
    ) -> Result<(PresetId, Servers), ConnectError> {
        let (preset, protocol, address, stored) = self.account_record(account).await?;
        let servers = self
            .directory
            .servers(preset, protocol, &address, stored.as_ref())
            .ok_or(ConnectError::Unavailable(ProviderError::new(
                ProviderErrorKind::Unsupported,
            )))?;
        Ok((preset, servers))
    }

    /// The account's preset, protocol and sign-in (the credential itself is read at each login).
    pub async fn login_for(
        &self,
        account: &AccountRef,
    ) -> Result<(PresetId, PresetProtocol, ProductionLogin<K, O>), ConnectError> {
        let (preset, protocol, address) = self.account_row(account).await?;
        Ok((
            preset,
            protocol,
            ProductionLogin {
                organization: account.organization(),
                account: account.account(),
                address,
                vault: self.vault.clone(),
                tokens: self.tokens.clone(),
            },
        ))
    }

    async fn open(
        &self,
        account: &AccountRef,
    ) -> Result<AnyAdapter<R, ProductionLogin<K, O>>, ConnectError> {
        let (preset, servers) = self.servers_for(account).await?;
        let (_, _, login) = self.login_for(account).await?;
        let inner = match servers {
            Servers::Imap { imap, smtp } => {
                // The credential is checked now (a revoked one stops here); connections open on demand.
                login.secret().await?;
                let mut config = self.imap_config(imap, smtp);
                if let Some(sent) = preset.preset().sent_copy {
                    config.sent_copy = sent;
                }
                Protocol::Imap(Box::new(ImapAdapter::new(
                    *account,
                    Arc::new(self.guard.clone()),
                    config,
                    login,
                )))
            }
            Servers::Jmap(server) => {
                let auth = match login.secret().await? {
                    Secret::Password(p) => JmapAuth::basic(login.address.clone(), p.as_str()),
                    Secret::Token(t) => JmapAuth::bearer(t.as_str()),
                };
                let (trust, limits) = self.jmap_settings(server.clone());
                let client = JmapClient::connect(self.guard.clone(), trust, &server, &auth, limits)
                    .await
                    .map_err(|e| ConnectError::Unavailable(e.into()))?;
                Protocol::Jmap(Box::new(JmapAdapter::new(*account, client)))
            }
        };
        Ok(AnyAdapter {
            inner,
            preset: Some(preset),
        })
    }
}

impl<K, O, D, R> Connector for ProductionConnector<K, O, D, R>
where
    K: KeyEncryptionKey + Clone + 'static,
    O: OAuthTokens,
    D: ServerDirectory,
    R: Resolve + Clone + 'static,
{
    type Adapter = AnyAdapter<R, ProductionLogin<K, O>>;

    async fn connect(&self, account: &AccountRef) -> Result<Self::Adapter, ConnectError> {
        self.open(account).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_servers_follow_the_preset_table_and_its_protocol() {
        let gmail =
            PresetServers.servers(PresetId::Gmail, PresetProtocol::Imap, "a@gmail.com", None);
        assert!(matches!(gmail, Some(Servers::Imap { ref imap, ref smtp })
            if imap.host == "imap.gmail.com" && imap.port == 993 && smtp.port != 25));
        assert!(
            PresetServers
                .servers(PresetId::Gmail, PresetProtocol::Jmap, "a@gmail.com", None)
                .is_none()
        );
        assert!(matches!(
            PresetServers.servers(
                PresetId::Fastmail,
                PresetProtocol::Jmap,
                "a@fastmail.com",
                None
            ),
            Some(Servers::Jmap(JmapServer::SessionUrl(_)))
        ));
        assert!(matches!(
            PresetServers.servers(
                PresetId::Fastmail,
                PresetProtocol::Imap,
                "a@fastmail.com",
                None
            ),
            Some(Servers::Imap { .. })
        ));
        // P8.25: a per-server preset without stored servers: well-known on the address domain (Stalwart), nothing
        // for Other.
        assert_eq!(
            PresetServers.servers(PresetId::Stalwart, PresetProtocol::Jmap, "a@X.test", None),
            Some(Servers::Jmap(JmapServer::WellKnown {
                host: "x.test".to_owned(),
                port: None
            }))
        );
        assert!(
            PresetServers
                .servers(PresetId::Other, PresetProtocol::Imap, "a@x.test", None)
                .is_none()
        );
    }

    #[test]
    fn a_gone_credential_or_dead_grant_is_revoked_and_the_rest_retries() {
        assert_eq!(
            credential_error(&CredentialError::Vault(VaultError::NotFound)),
            ConnectError::Revoked
        );
        assert_eq!(
            access_error(&AccessError::ReconnectRequired),
            ConnectError::Revoked
        );
        assert!(matches!(
            credential_error(&CredentialError::Timeout),
            ConnectError::Unavailable(e)
                if e.kind() == ProviderErrorKind::Transient && e.source() == ErrorSource::Vault
        ));
        // P20.13: the token endpoint is the provider's; the vault is not. A withdrawn grant is no refused password.
        assert!(matches!(
            access_error(&AccessError::Transient),
            ConnectError::Unavailable(e) if e.source() == ErrorSource::Mailbox
        ));
        assert_eq!(
            crate::WorkerError::from(ProviderError::from(ConnectError::Revoked)),
            crate::WorkerError::Revoked
        );
        assert!(matches!(
            access_error(&AccessError::ClientRejected),
            ConnectError::Unavailable(e) if e.kind() == ProviderErrorKind::Permanent
        ));
    }
}

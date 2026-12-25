// SPDX-License-Identifier: AGPL-3.0-only
//! The mailbox services of the API process (P8.24, first wired in P8 review r1; docs/self-hosting/deployment.md
//! "API process configuration").
//!
//! With `--real-providers` the composition root enables, over the shared service layer:
//!
//! * **accounts** (`POST`/`DELETE /v1/accounts`): the vault writer (vault role pool + KEK, I-10) and the field roots;
//! * **body and attachment streams**, **provider search** and **drafts and sends** over one provider port,
//!   [`worker::routing::ConnectedAccounts`]: every account opened on demand through the worker's production
//!   connector (account row, preset servers, vault credential or OAuth token);
//! * **remote content** (image proxy, one-click unsubscribe) through the SSRF guard with the public-only policy,
//!   whatever the provider egress policy is: the URLs come from mail, never from the operator;
//! * **"Other" autodiscovery** (`POST /v1/accounts/discovery`, P12.12): SRV / MX through the system DNS configuration
//!   (`/etc/resolv.conf`; unreadable → refused at start) and the JMAP well-known probe through the SSRF guard with the
//!   provider egress policy;
//! * **mailbox OAuth** (`/v1/accounts/{id}/oauth/authorize`, the provider callback) when a client is configured.
//!
//! | Variable | Meaning |
//! |---|---|
//! | `TOWHOM_VAULT_DATABASE_URL_FILE` | secret file: `postgres://…` of a login role that is a member of the vault role; required with `--real-providers`, refused without it |
//! | `TOWHOM_KEK_FILE`, `TOWHOM_FIELD_ROOTS_FILE` | the vault key-encryption roots and the field-encryption roots (`v<version> = <hex>`), the worker's files |
//! | `TOWHOM_STREAM_KEYS_FILE` | stream grant signing keys, one `<id>:<64 hex>` per line, first signs (like the cursor keys) |
//! | `TOWHOM_EGRESS`, `TOWHOM_EGRESS_PRIVATE_ALLOW` | provider egress, the worker's values (`worker::config::parse_egress`): `self_hosted` (default) or `official_cloud`, and the self-hosted private-network allow list (CIDRs) |
//! | `TOWHOM_MAIL_CA_FILE` | the worker's value (`worker::config::parse_ca_file`, P16.17): PEM file of the operator's private CA certificates, added to the public roots of every IMAP / SMTP / JMAP connection and of the JMAP autodiscovery probe, never replacing them |
//! | `TOWHOM_TRUSTED_AUTHSERV_IDS` | authserv-ids whose topmost `Authentication-Results` the unsubscribe DKIM check and the message details trust, space or comma separated (unset: none) |
//! | `TOWHOM_MAILBOX_OAUTH_MICROSOFT_*` | ToWhom's mailbox OAuth client (`worker::config::parse_mailbox_oauth`) |
//! | `TOWHOM_MAILBOX_OAUTH_CLIENT_REDIRECT_URIS` | the ToWhom clients' exact return addresses after a mailbox authorization; required with the OAuth client |
//!
//! Errors name the variable, never its value.

use std::sync::Arc;

use auth::session::RedirectUris;
use connection_manager::credentials::CredentialSource;
use egress::{EgressGuard, EgressPolicy};
use provider_sync::stream::{StreamKey, StreamKeyring};
use service::Service;
use service::accounts::{AccountsConfig, DEFAULT_STEP_UP_MAX_AGE_S};
use service::discovery::{DiscoveryConfig, DnsDiscovery, LookupDiscovery};
use service::drafts::{DraftsConfig, EngineDrafts};
use service::mailbox_oauth::{MailboxOAuthConfig, MailboxOAuthProvider};
use service::remote::{RemoteConfig, RemoteLimits};
use service::remote_http::GuardedFetch;
use service::search::{AdapterSearch, SearchConfig, SearchLimits};
use service::streams::{AdapterStreams, StreamsConfig};
use sqlx::postgres::{PgPool, PgPoolOptions};
use storage::vault::{FileKek, VaultWriter};
use worker::config::{
    MAILBOX_OAUTH_VARS, parse_ca_file, parse_egress, parse_mailbox_oauth, parse_roots,
};
use worker::keys::FieldRoots;
use worker::production::{MailboxTokens, PresetServers, ProductionConnector};
use worker::routing::ConnectedAccounts;
use zeroize::Zeroizing;

use crate::root::{RootError, parse_keys, read_secret};

/// The mailbox variables other than `TOWHOM_VAULT_DATABASE_URL_FILE`.
const MAIL_VARS: &[&str] = &[
    "TOWHOM_KEK_FILE",
    "TOWHOM_FIELD_ROOTS_FILE",
    "TOWHOM_STREAM_KEYS_FILE",
    "TOWHOM_EGRESS",
    "TOWHOM_EGRESS_PRIVATE_ALLOW",
    "TOWHOM_MAIL_CA_FILE",
    "TOWHOM_TRUSTED_AUTHSERV_IDS",
    "TOWHOM_MAILBOX_OAUTH_CLIENT_REDIRECT_URIS",
];

/// The mailbox services' configuration. `Debug` shows no secret.
pub struct MailSettings {
    vault_database_url: Zeroizing<String>,
    kek: FileKek,
    field_roots: Vec<(u32, Zeroizing<Vec<u8>>)>,
    field_current: u32,
    stream_keys: Vec<(u8, [u8; 32])>,
    /// Egress policy of provider connections.
    pub egress: EgressPolicy,
    /// The operator's private CA roots for mail servers (P16.17); empty = public roots only.
    pub mail_roots: Vec<worker::config::CertificateDer<'static>>,
    /// Trusted authserv-ids of the unsubscribe check.
    pub trusted_authserv_ids: Vec<String>,
    /// Mailbox OAuth, when configured.
    pub mailbox_oauth: Option<MailboxOAuthConfig>,
}

impl std::fmt::Debug for MailSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MailSettings")
            .field("field_current", &self.field_current)
            .field("egress", &self.egress)
            .field("mail_roots", &self.mail_roots.len())
            .field("trusted_authserv_ids", &self.trusted_authserv_ids)
            .field("mailbox_oauth", &self.mailbox_oauth)
            .finish_non_exhaustive()
    }
}

fn list(value: &str) -> Vec<String> {
    value
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Reads the mailbox configuration through `var` (empty values already filtered out). `Ok(None)` when
/// `TOWHOM_VAULT_DATABASE_URL_FILE` is unset; then every other mailbox variable must be unset too.
pub fn parse_mail(var: impl Fn(&str) -> Option<String>) -> Result<Option<MailSettings>, String> {
    let Some(vault_path) = var("TOWHOM_VAULT_DATABASE_URL_FILE") else {
        if let Some(set) = MAIL_VARS
            .iter()
            .chain(MAILBOX_OAUTH_VARS)
            .find(|v| var(v).is_some())
        {
            return Err(format!(
                "{set} is set but TOWHOM_VAULT_DATABASE_URL_FILE is not: the mailbox services need the vault"
            ));
        }
        return Ok(None);
    };
    let vault_database_url = Zeroizing::new(
        read_secret(&vault_path, "TOWHOM_VAULT_DATABASE_URL_FILE")?
            .trim()
            .to_owned(),
    );
    if !(vault_database_url.starts_with("postgres://")
        || vault_database_url.starts_with("postgresql://"))
    {
        return Err("TOWHOM_VAULT_DATABASE_URL_FILE must hold a postgres:// URL".to_owned());
    }
    let required = |name: &str| {
        var(name)
            .ok_or_else(|| format!("{name} is required when TOWHOM_VAULT_DATABASE_URL_FILE is set"))
    };
    let kek_text = Zeroizing::new(read_secret(
        &required("TOWHOM_KEK_FILE")?,
        "TOWHOM_KEK_FILE",
    )?);
    let kek =
        FileKek::parse(&kek_text).map_err(|_| "TOWHOM_KEK_FILE holds no valid key".to_owned())?;
    let roots_text = Zeroizing::new(read_secret(
        &required("TOWHOM_FIELD_ROOTS_FILE")?,
        "TOWHOM_FIELD_ROOTS_FILE",
    )?);
    let (field_roots, field_current) = parse_roots(&roots_text, "TOWHOM_FIELD_ROOTS_FILE")?;
    FieldRoots::new(
        field_roots.iter().map(|(v, r)| (*v, r.to_vec())).collect(),
        field_current,
    )
    .map_err(|_| "TOWHOM_FIELD_ROOTS_FILE holds no valid root".to_owned())?;
    let stream_keys = parse_keys(
        &read_secret(
            &required("TOWHOM_STREAM_KEYS_FILE")?,
            "TOWHOM_STREAM_KEYS_FILE",
        )?,
        "TOWHOM_STREAM_KEYS_FILE",
    )?;
    let egress = parse_egress(&var)?;
    let mail_roots = parse_ca_file(&var, "TOWHOM_MAIL_CA_FILE")?;
    let trusted_authserv_ids = var("TOWHOM_TRUSTED_AUTHSERV_IDS")
        .map(|v| list(&v))
        .unwrap_or_default();
    let mailbox_oauth = match (
        parse_mailbox_oauth(&var)?,
        var("TOWHOM_MAILBOX_OAUTH_CLIENT_REDIRECT_URIS"),
    ) {
        (None, None) => None,
        (None, Some(_)) => {
            return Err(
                "TOWHOM_MAILBOX_OAUTH_CLIENT_REDIRECT_URIS is set but no mailbox OAuth client is configured"
                    .to_owned(),
            );
        }
        (Some(_), None) => {
            return Err(
                "TOWHOM_MAILBOX_OAUTH_CLIENT_REDIRECT_URIS is required with the mailbox OAuth client"
                    .to_owned(),
            );
        }
        (Some(provider), Some(uris)) => {
            let uris = list(&uris);
            if uris.is_empty()
                || uris
                    .iter()
                    .any(|u| u.len() > 2048 || u.contains('#') || !u.contains(':'))
            {
                return Err("TOWHOM_MAILBOX_OAUTH_CLIENT_REDIRECT_URIS: every entry must be an absolute URI without a fragment".to_owned());
            }
            Some(MailboxOAuthConfig {
                providers: vec![provider],
                client_redirect_uris: RedirectUris(uris),
            })
        }
    };
    Ok(Some(MailSettings {
        vault_database_url,
        kek,
        field_roots,
        field_current,
        stream_keys,
        egress,
        mail_roots,
        trusted_authserv_ids,
        mailbox_oauth,
    }))
}

impl MailSettings {
    fn stream_keyring(&self) -> StreamKeyring {
        let mut it = self.stream_keys.iter();
        let (id, secret) = it.next().expect("parse_keys returns at least one key");
        it.fold(
            StreamKeyring::new(StreamKey::new(*id, *secret)),
            |ring, (id, secret)| ring.with_previous(StreamKey::new(*id, *secret)),
        )
    }

    fn oauth_provider(&self) -> Option<MailboxOAuthProvider> {
        self.mailbox_oauth
            .as_ref()
            .and_then(|c| c.providers.first().cloned())
    }
}

/// Enables the mailbox services on `service` over the application pool `pool`; returns the service and the vault
/// pool (closed at shutdown).
pub async fn with_mail(
    service: Service,
    mail: &MailSettings,
    pool: PgPool,
) -> Result<(Service, PgPool), RootError> {
    let options: sqlx::postgres::PgConnectOptions = mail
        .vault_database_url
        .parse()
        .map_err(|_| RootError::Database)?;
    let vault_pool = PgPoolOptions::new()
        .max_connections(4)
        .acquire_timeout(std::time::Duration::from_secs(10))
        .connect_with(options)
        .await
        .map_err(|_| RootError::Database)?;
    let roots = FieldRoots::new(
        mail.field_roots
            .iter()
            .map(|(v, r)| (*v, r.to_vec()))
            .collect(),
        mail.field_current,
    )
    .map_err(|_| RootError::Database)?;
    let connector = ProductionConnector::new(
        pool.clone(),
        CredentialSource::new(vault_pool.clone(), mail.kek.clone()),
        MailboxTokens::new(mail.oauth_provider(), vault_pool.clone(), mail.kek.clone()),
        PresetServers,
        Arc::new(roots),
        EgressGuard::new(mail.egress.clone()),
    )
    .with_mail_roots(mail.mail_roots.clone());
    let accounts = Arc::new(ConnectedAccounts::new(connector, pool.clone()));
    let mut service = service
        .with_accounts(AccountsConfig {
            vault: Box::new(VaultWriter::new(vault_pool.clone(), mail.kek.clone())),
            field_roots: mail.field_roots.clone(),
            field_current: mail.field_current,
            step_up_max_age_s: DEFAULT_STEP_UP_MAX_AGE_S,
        })
        .with_streams(StreamsConfig {
            keyring: mail.stream_keyring(),
            limits: Default::default(),
            source: Box::new(AdapterStreams::new(accounts.clone())),
        })
        .with_search(SearchConfig {
            source: Box::new(AdapterSearch::new(accounts.clone())),
            limits: SearchLimits::default(),
        })
        .with_drafts(DraftsConfig {
            port: Box::new(EngineDrafts::new(
                accounts,
                provider_sync::pg::PgSendStore::new(pool),
                provider_sync::send::SendConfig::default(),
            )),
            turns: Default::default(),
        })
        .with_remote(RemoteConfig::new(
            Box::new(GuardedFetch::new(EgressGuard::new(
                EgressPolicy::official_cloud(),
            ))),
            RemoteLimits::default(),
            mail.trusted_authserv_ids.clone(),
        ));
    // P12.12: "Other" autodiscovery — system DNS for SRV / MX, the JMAP well-known probe through the SSRF guard
    // with the provider egress policy (a self-hosted server may sit on an allowed private network).
    // P16.17: the probe reaches a mail server, so it trusts the operator's mail CA on top of the public roots.
    let discovery = DnsDiscovery::system(
        GuardedFetch::new(EgressGuard::new(mail.egress.clone()))
            .with_extra_roots(mail.mail_roots.clone()),
    )
    .map_err(|_| RootError::Config("/etc/resolv.conf"))?;
    service = service.with_discovery(DiscoveryConfig::new(Box::new(LookupDiscovery(discovery))));
    if let Some(oauth) = mail.mailbox_oauth.clone() {
        service = service.with_mailbox_oauth(oauth);
    }
    Ok((service, vault_pool))
}

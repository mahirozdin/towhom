// SPDX-License-Identifier: AGPL-3.0-only
//! The API composition root (P5.16; blueprint §5.6, docs/architecture/overview.md).
//!
//! Wires the layers of one stateless API process and holds no request handler of its own: the `server-api`
//! router ([`server_api::http::router`]) over the shared service layer ([`service::Service`]), on a PostgreSQL
//! pool, a change-feed cursor keyring and request quotas read from the environment and secret files
//! ([`RootConfig::from_env`]); the `LISTEN` task that feeds `WS /v1/live` ([`service::Service::run_live_listener`],
//! restarted with backoff); the task that tells the sync worker which accounts are open in an app
//! ([`service::Service::run_live_watch`], P21.17); the webhook delivery loop when configured ([`crate::webhooks::deliver_until`]); the
//! webhook retention loop ([`crate::webhooks::prune_until`], always); the account erase loop
//! ([`crate::privacy::erase_until`], always, P17.03); the sweep of the folder history
//! ([`crate::privacy::sweep_folders_until`], always, P25.04); and a
//! graceful shutdown on `SIGTERM`/`SIGINT` (stop accepting, drain in-flight requests
//! for at most [`SHUTDOWN_GRACE`], stop the listener task, close the pool).
//!
//! Configuration (docs/self-hosting/deployment.md#api-process-configuration):
//!
//! | Variable | Meaning |
//! |---|---|
//! | `DATABASE_URL` or `DATABASE_URL_FILE` | `postgres://…` of a login role that is a member of `towhom_app` (the pool acts as it with `SET ROLE`); the file form is a secret file. Unset → no composition root |
//! | `TOWHOM_CURSOR_KEYS_FILE` | secret file of cursor signing keys, one `<id>:<64 hex>` per line; the first signs, the others still verify (rotation); `#` comments and blank lines ignored |
//! | `TOWHOM_DB_MAX_CONNECTIONS` | request pool size (default [`DEFAULT_MAX_CONNECTIONS`]); the live listener has one more, dedicated connection |
//! | `TOWHOM_FOLDER_HISTORY_DAYS` | days an operation on folders can be undone (P25.04, default 90, 1 to 3650) |
//! | `TOWHOM_QUOTA_ORGANIZATION`, `_USER`, `_AGENT`, `_MAILBOX` | `<requests>/<seconds>` per subject; unset = unlimited (plan limits are an open item) |
//! | `TOWHOM_BILLING` | `self_hosted` (default: the local entitlement provider, everything unlocked, no billing) or `official_cloud` (plan matrix, P15.07) |
//! | `TOWHOM_ENTITLEMENT_MATRIX_FILE` | `official_cloud` only: the plan matrix JSON (default: the §2.1 proposal); refused on a self-hosted instance |
//! | `TOWHOM_ABUSE_CONFIG_FILE` | `official_cloud` only: the free-tier abuse controls JSON (`billing::abuse::AbuseConfig::from_json`) in front of mailbox connect and send (P15.08); unset = no controls (amounts [TBD]); refused on a self-hosted instance |
//! | `TOWHOM_INSTANCE_NAME` | name shown by `GET /v1/capabilities` (default `ToWhom`) |
//! | `TOWHOM_VAPID_PRIVATE_KEY_FILE`, `TOWHOM_VAPID_SUBJECT` | the instance's own Web Push identity (P16.05, `service::webpush`): a PKCS#8 PEM P-256 secret file and the operator's `mailto:`/`https:` contact; both or neither. Set → `GET /v1/capabilities` reports `push.web_push: true` with `push.vapid_public_key`; unset → no Web Push |
//! | `TOWHOM_WEB_ROOT` | directory of the built web client (`apps/client/dist`, holds `index.html`); set → served at `/` for every path no route answers (P16.01, `server_api::web`); unset → API only |
//! | `TOWHOM_OIDC_ISSUER` | the identity provider product sign-in uses (P6.11); unset → sign-in answers `503` and every other `TOWHOM_OIDC_*` / `TOWHOM_SIGNIN_*` variable must be unset too |
//! | `TOWHOM_OIDC_CLIENT_ID`, `TOWHOM_OIDC_CLIENT_SECRET_FILE` | the backend's client at the provider; the secret file is optional (without it a public client relying on PKCE) |
//! | `TOWHOM_OIDC_AUTHORIZATION_ENDPOINT`, `TOWHOM_OIDC_TOKEN_ENDPOINT`, `TOWHOM_OIDC_JWKS_URI` | the provider's discovery values (HTTPS) |
//! | `TOWHOM_OIDC_REDIRECT_URI` | the backend's exact registered callback, `https://<api>/v1/auth/callback` |
//! | `TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED` | `true` when the provider sends RFC 9207 `iss` (default `false`) |
//! | `TOWHOM_SIGNIN_REDIRECT_URIS` | the exact redirect URIs of ToWhom's own clients, separated by spaces or commas (web `https://<app>/auth/callback`, shells `towhom://auth/callback`, desktop loopback `http://127.0.0.1/<path>`) |
//! | `TOWHOM_SIGNIN_DATA_REGION` | data region of a first sign-in's personal organization (required with sign-in) |
//! | `TOWHOM_SIGNIN_LOCALE`, `TOWHOM_SIGNIN_ORGANIZATION_NAME` | a first sign-in's locale (default `en`) and personal organization name (default `Personal`) |
//! | `TOWHOM_SIGNIN_NEW_USERS` | `open` (default): an unknown identity gets a user at its first sign-in; `closed`: it is refused, only the first sign-in with the bootstrap code creates a user (ADR-0036) |
//! | `TOWHOM_MCP_PUBLIC_ORIGIN` | `https://<api>` origin of this API; set → the remote MCP server (`/mcp`, `/mcp/read-only`, RFC 9728 metadata) is served (P14.04); unset → no MCP endpoint |
//! | `TOWHOM_MCP_AUTHORIZATION_SERVERS`, `TOWHOM_MCP_ALLOWED_ORIGINS` | with `TOWHOM_MCP_PUBLIC_ORIGIN`: authorization server URLs named in the metadata, and browser origins allowed to call the MCP endpoint (spaces or commas); default none |
//! | `TOWHOM_MCP_CONSENT_URL` | with `TOWHOM_MCP_PUBLIC_ORIGIN`: the `https://` consent screen of the web client (e.g. `https://<app>/mcp/consent`); set → the OAuth authorization-code flow for MCP clients is served (`/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`; issuer = the public origin, P14.12); unset → MCP clients use tokens issued in Developer settings |
//! | `TOWHOM_TRUSTED_PROXIES` | with `TOWHOM_MCP_CONSENT_URL`: the reverse proxies in front of the API (addresses or CIDR blocks, spaces or commas) whose `X-Forwarded-For` names the source of `/oauth/authorize` for its per-source cap; default loopback only, any other peer is its own source |
//! | `TOWHOM_WEBHOOK_ROOT_KEY_FILE`, `TOWHOM_WEBHOOK_PRIVATE_NETWORKS`, `TOWHOM_WEBHOOK_ALLOW_HTTP` | webhook delivery (P14.13, [`crate::webhooks`]): the root key the endpoint secrets derive from, the self-hosted private-network and `http` opt-ins; needs the mailbox services. Set → `/v1/webhooks` is served and the delivery loop runs until shutdown; unset → registering answers `503` |
//! | `TOWHOM_TENANT_HASH_KEY_FILE`, `TOWHOM_OPERATOR_TOKEN_FILE`, `TOWHOM_AI_COST_LIMITS`, `TOWHOM_TELEMETRY` | observability (P17.15, `service::observability::parse_config`): the environment's tenant-hash key, the operator token of `GET /v1/operator/metrics` and the AI kill switches, the managed-AI cost limits and whether opted-in product telemetry is collected |
//! | `TOWHOM_VAULT_DATABASE_URL_FILE` and the other mailbox variables | the mailbox services of `--real-providers` ([`crate::mail`]); refused with `--fake-provider` |
//!
//! TLS to PostgreSQL follows the URL's `sslmode` (rustls, Mozilla roots; `sslrootcert` names a private CA).
//! An empty variable counts as unset. Nothing secret is ever printed: errors name the variable, never its value, the URL or a database message
//! (I-10, I-15).

use std::future::Future;
use std::time::{Duration, Instant};

use events::cursor::{CursorKey, CursorKeyring};
use std::sync::Arc;

use auth::oidc::OidcProvider;
use auth::session::{NewAccountDefaults, NewUsers, RedirectUris, SessionPolicy};
use server_api::http::{InstanceConfig, router};
use service::abuse::{AbuseConfig, AbuseConfigError, AbuseGuard};
use service::entitlements::{Deployment, DeploymentError, EntitlementMatrix};
use service::signin::{ClientSecret, HttpsIdentityProvider, SignInConfig};
use service::{Limit, QuotaConfig, Service, ServiceConfig};
use sqlx::postgres::PgPoolOptions;
use sqlx::{AssertSqlSafe, Executor};

use crate::ProviderMode;
use crate::mail::{MailSettings, parse_mail, with_mail};

/// Pool size when `TOWHOM_DB_MAX_CONNECTIONS` is not set.
pub const DEFAULT_MAX_CONNECTIONS: u32 = 16;
/// Longest wait for in-flight requests after a shutdown signal.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);
/// Longest wait for the first database connection at start.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// First and longest pause before the live listener is restarted.
const LISTENER_BACKOFF: (Duration, Duration) = (Duration::from_secs(1), Duration::from_secs(30));
/// A listener run this long resets the backoff.
const LISTENER_HEALTHY: Duration = Duration::from_secs(60);

/// The composition root's configuration (environment + secret files). `Debug` never shows a secret.
pub struct RootConfig {
    database_url: String,
    /// Pool size.
    pub max_connections: u32,
    /// Days an operation on folders can be undone (P25.04).
    pub folder_history_days: u32,
    keys: Vec<(u8, [u8; 32])>,
    /// Request quotas.
    pub quota: QuotaConfig,
    /// `GET /v1/capabilities` instance name.
    pub instance_name: String,
    /// The entitlement provider (P15.07): local all-unlocked on a self-hosted instance.
    pub entitlements: EntitlementMatrix,
    /// The free-tier abuse controls (P15.08): off unless the official cloud's operator configures them.
    pub abuse: AbuseConfig,
    /// Product sign-in (P6.11); `None` = not configured (the sign-in endpoints answer `503`).
    pub sign_in: Option<SignInSettings>,
    /// The mailbox services (accounts, streams, search, drafts, remote content, mailbox OAuth) of
    /// `--real-providers`; `None` with `--fake-provider`.
    pub mail: Option<MailSettings>,
    /// The remote MCP server (P14.04); `None` = not served.
    pub mcp: Option<agent_api::mcp::McpConfig>,
    /// The MCP OAuth flow (P14.12); `None` = not served.
    pub mcp_oauth: Option<service::mcp_oauth::McpOAuthConfig>,
    /// The built web client served at `/` (P16.01); `None` = API only.
    pub web_root: Option<std::path::PathBuf>,
    /// Web origins granted cross-origin REST access (P16.03, `TOWHOM_CORS_ORIGINS`); empty = none.
    pub cors_origins: Vec<String>,
    /// The instance's own VAPID identity (P16.05); `None` = no Web Push.
    pub web_push: Option<service::webpush::WebPushSettings>,
    /// Webhook delivery (P14.13); `None` = not configured (registering answers `503`).
    pub webhooks: Option<crate::webhooks::WebhookSettings>,
    /// Metrics, tenant hash, operator token, cost kill switches and telemetry (P17.15).
    pub observability: Arc<service::observability::Observability>,
}

/// Product sign-in as configured: the login and its identity-provider transport. `Debug` never shows the client
/// secret.
#[derive(Clone, Debug)]
pub struct SignInSettings {
    /// Provider, client redirect URIs, lifetimes and first-sign-in defaults.
    pub config: SignInConfig,
    /// The provider's token endpoint and JWKS over verified HTTPS.
    pub transport: HttpsIdentityProvider,
}

/// Every sign-in variable; with `TOWHOM_OIDC_ISSUER` unset all of them must be unset.
const SIGN_IN_VARS: &[&str] = &[
    "TOWHOM_OIDC_ISSUER",
    "TOWHOM_OIDC_CLIENT_ID",
    "TOWHOM_OIDC_CLIENT_SECRET_FILE",
    "TOWHOM_OIDC_AUTHORIZATION_ENDPOINT",
    "TOWHOM_OIDC_TOKEN_ENDPOINT",
    "TOWHOM_OIDC_JWKS_URI",
    "TOWHOM_OIDC_REDIRECT_URI",
    "TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED",
    "TOWHOM_OIDC_CA_FILE",
    "TOWHOM_SIGNIN_REDIRECT_URIS",
    "TOWHOM_SIGNIN_DATA_REGION",
    "TOWHOM_SIGNIN_LOCALE",
    "TOWHOM_SIGNIN_ORGANIZATION_NAME",
    "TOWHOM_SIGNIN_NEW_USERS",
];

/// Reads the product sign-in configuration through `var` (empty values already filtered out).
pub fn parse_sign_in(
    var: impl Fn(&str) -> Option<String>,
) -> Result<Option<SignInSettings>, String> {
    let Some(issuer) = var("TOWHOM_OIDC_ISSUER") else {
        if let Some(set) = SIGN_IN_VARS.iter().find(|v| var(v).is_some()) {
            return Err(format!(
                "{set} is set but TOWHOM_OIDC_ISSUER is not: set the whole sign-in configuration or none of it"
            ));
        }
        return Ok(None);
    };
    let required = |name: &str| {
        var(name)
            .map(|v| v.trim().to_owned())
            .ok_or_else(|| format!("{name} is required when TOWHOM_OIDC_ISSUER is set"))
    };
    let client_id = required("TOWHOM_OIDC_CLIENT_ID")?;
    let authorization_endpoint = required("TOWHOM_OIDC_AUTHORIZATION_ENDPOINT")?;
    let token_endpoint = required("TOWHOM_OIDC_TOKEN_ENDPOINT")?;
    let jwks_uri = required("TOWHOM_OIDC_JWKS_URI")?;
    let callback = required("TOWHOM_OIDC_REDIRECT_URI")?;
    let iss_supported = match var("TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED")
        .map(|v| v.trim().to_ascii_lowercase())
        .as_deref()
    {
        None | Some("false") => false,
        Some("true") => true,
        Some(_) => {
            return Err("TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED must be true or false".to_owned());
        }
    };
    let client_secret = match var("TOWHOM_OIDC_CLIENT_SECRET_FILE") {
        None => None,
        Some(path) => {
            let secret = ClientSecret::new(read_secret(&path, "TOWHOM_OIDC_CLIENT_SECRET_FILE")?);
            let trimmed = ClientSecret::new(secret.trim().to_owned());
            if trimmed.is_empty() {
                return Err("TOWHOM_OIDC_CLIENT_SECRET_FILE: the file is empty".to_owned());
            }
            Some(trimmed)
        }
    };
    let provider = OidcProvider::new(
        issuer.trim(),
        &client_id,
        &authorization_endpoint,
        &callback,
        iss_supported,
    )
    .map_err(|e| format!("TOWHOM_OIDC_*: {e}"))?;
    let transport =
        HttpsIdentityProvider::new(&token_endpoint, &jwks_uri, &client_id, client_secret)
            .map_err(|e| format!("TOWHOM_OIDC_TOKEN_ENDPOINT / TOWHOM_OIDC_JWKS_URI: {e}"))?
            // P16.17: a self-hosted identity provider behind a private CA; added to the public roots.
            .with_extra_roots(worker::config::parse_ca_file(&var, "TOWHOM_OIDC_CA_FILE")?);
    let redirect_uris: Vec<String> = required("TOWHOM_SIGNIN_REDIRECT_URIS")?
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
        .collect();
    if redirect_uris.is_empty() {
        return Err("TOWHOM_SIGNIN_REDIRECT_URIS holds no redirect URI".to_owned());
    }
    if redirect_uris
        .iter()
        .any(|u| u.len() > 2048 || u.contains('#') || !u.contains(':'))
    {
        return Err(
            "TOWHOM_SIGNIN_REDIRECT_URIS: every entry must be an absolute URI without a fragment"
                .to_owned(),
        );
    }
    let data_region = required("TOWHOM_SIGNIN_DATA_REGION")?;
    if data_region.len() > 64 {
        return Err("TOWHOM_SIGNIN_DATA_REGION must be 1-64 characters".to_owned());
    }
    let locale = var("TOWHOM_SIGNIN_LOCALE")
        .map(|v| v.trim().to_owned())
        .unwrap_or_else(|| "en".to_owned());
    let organization_name = var("TOWHOM_SIGNIN_ORGANIZATION_NAME")
        .map(|v| v.trim().to_owned())
        .unwrap_or_else(|| "Personal".to_owned());
    // ADR-0036: a wrong word stops the process, so that nobody believes a server is closed that is not.
    let new_users = match var("TOWHOM_SIGNIN_NEW_USERS").as_deref().map(str::trim) {
        None | Some("open") => NewUsers::Open,
        Some("closed") => NewUsers::Closed,
        Some(_) => return Err("TOWHOM_SIGNIN_NEW_USERS must be open or closed".to_owned()),
    };
    Ok(Some(SignInSettings {
        config: SignInConfig {
            provider,
            client_redirect_uris: RedirectUris(redirect_uris),
            policy: SessionPolicy::default(),
            defaults: NewAccountDefaults {
                locale,
                organization_name,
                data_region,
            },
            new_users,
        },
        transport,
    }))
}

/// `TOWHOM_WEB_ROOT` (P16.01): unset → `None`; set → an existing directory holding `index.html`, else a configuration
/// error naming the variable.
pub fn parse_web_root(
    var: impl Fn(&str) -> Option<String>,
) -> Result<Option<std::path::PathBuf>, String> {
    let Some(dir) = var("TOWHOM_WEB_ROOT").map(|d| d.trim().to_owned()) else {
        return Ok(None);
    };
    let dir = std::path::PathBuf::from(dir);
    if !dir.join("index.html").is_file() {
        return Err(
            "TOWHOM_WEB_ROOT must be a directory holding the built web client (index.html)"
                .to_owned(),
        );
    }
    Ok(Some(dir))
}

impl std::fmt::Debug for RootConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RootConfig")
            .field("database_url", &"<redacted>")
            .field("max_connections", &self.max_connections)
            .field("folder_history_days", &self.folder_history_days)
            .field("cursor_key_ids", &self.key_ids())
            .field("quota", &self.quota)
            .field("instance_name", &self.instance_name)
            .field("entitlements_local", &self.entitlements.is_local())
            .field("abuse_off", &self.abuse.is_off())
            .field("sign_in", &self.sign_in)
            .field("mail", &self.mail)
            .field("web_root", &self.web_root)
            .field("cors_origins", &self.cors_origins)
            .field(
                "web_push",
                &self.web_push.as_ref().map(|w| w.key.public_key()),
            )
            .field("webhooks", &self.webhooks)
            .field("observability", &self.observability)
            .finish()
    }
}

impl RootConfig {
    /// Reads the configuration through `var` (the process environment in production). `Ok(None)` when no database
    /// is configured (`DATABASE_URL` and `DATABASE_URL_FILE` both unset): the process then has no composition root.
    /// An empty value counts as unset.
    pub fn from_env(var: impl Fn(&str) -> Option<String>) -> Result<Option<RootConfig>, String> {
        let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
        let database_url = match (var("DATABASE_URL"), var("DATABASE_URL_FILE")) {
            (None, None) => return Ok(None),
            (Some(_), Some(_)) => {
                return Err("set DATABASE_URL or DATABASE_URL_FILE, not both".to_owned());
            }
            (Some(url), None) => url,
            (None, Some(path)) => read_secret(&path, "DATABASE_URL_FILE")?,
        };
        let database_url = database_url.trim().to_owned();
        if !(database_url.starts_with("postgres://") || database_url.starts_with("postgresql://")) {
            return Err("DATABASE_URL must be a postgres:// URL".to_owned());
        }
        let keys_path = var("TOWHOM_CURSOR_KEYS_FILE")
            .ok_or("TOWHOM_CURSOR_KEYS_FILE is required: the change-feed cursor signing keys")?;
        let keys = parse_cursor_keys(&read_secret(&keys_path, "TOWHOM_CURSOR_KEYS_FILE")?)?;
        let max_connections = match var("TOWHOM_DB_MAX_CONNECTIONS") {
            None => DEFAULT_MAX_CONNECTIONS,
            Some(v) => v
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|n| (1..=1000).contains(n))
                .ok_or("TOWHOM_DB_MAX_CONNECTIONS must be an integer from 1 to 1000")?,
        };
        let folder_history_days = match var("TOWHOM_FOLDER_HISTORY_DAYS") {
            None => service::user_folders::HISTORY_DAYS,
            Some(v) => v
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|n| (1..=service::folder_operations::MAX_HISTORY_DAYS).contains(n))
                .ok_or("TOWHOM_FOLDER_HISTORY_DAYS must be an integer from 1 to 3650")?,
        };
        let limit = |name: &str| var(name).map(|v| parse_limit(&v, name)).transpose();
        let quota = QuotaConfig {
            organization: limit("TOWHOM_QUOTA_ORGANIZATION")?,
            user: limit("TOWHOM_QUOTA_USER")?,
            agent: limit("TOWHOM_QUOTA_AGENT")?,
            mailbox: limit("TOWHOM_QUOTA_MAILBOX")?,
        };
        let instance_name = var("TOWHOM_INSTANCE_NAME")
            .map(|n| n.trim().to_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| InstanceConfig::default().name);
        let entitlements = parse_billing(var)?;
        let abuse = parse_abuse(var)?;
        let sign_in = parse_sign_in(var)?;
        let mail = parse_mail(var)?;
        let mcp = parse_mcp(var)?;
        let mcp_oauth = parse_mcp_oauth(var, mcp.as_ref())?;
        let web_root = parse_web_root(var)?;
        let cors_origins = parse_cors(var)?;
        let web_push = parse_web_push(var)?;
        let webhooks = crate::webhooks::parse_webhooks(var, mail.is_some())?;
        let observability = service::observability::Observability::new(
            service::observability::parse_config(var, read_secret)?,
        )
        .map(Arc::new)
        .map_err(|e| format!("observability: {e}"))?;
        Ok(Some(RootConfig {
            database_url,
            max_connections,
            folder_history_days,
            keys,
            quota,
            instance_name,
            entitlements,
            abuse,
            sign_in,
            mail,
            mcp,
            mcp_oauth,
            web_root,
            cors_origins,
            web_push,
            webhooks,
            observability,
        }))
    }

    /// Checks the configuration against the provider mode: `--real-providers` needs the mailbox services
    /// (`TOWHOM_VAULT_DATABASE_URL_FILE` …), `--fake-provider` refuses them (it never reaches a mail provider).
    pub fn check_provider(&self, provider: ProviderMode) -> Result<(), String> {
        match (provider, &self.mail) {
            (ProviderMode::Real, None) => Err(
                "--real-providers needs the mailbox services: TOWHOM_VAULT_DATABASE_URL_FILE is required".to_owned(),
            ),
            (ProviderMode::Fake, Some(_)) => Err(
                "TOWHOM_VAULT_DATABASE_URL_FILE is set but the process runs --fake-provider: use --real-providers"
                    .to_owned(),
            ),
            _ => Ok(()),
        }
    }

    /// The cursor key IDs, signing key first.
    pub fn key_ids(&self) -> Vec<u8> {
        self.keys.iter().map(|(id, _)| *id).collect()
    }

    fn keyring(&self) -> CursorKeyring {
        let mut it = self.keys.iter();
        let (id, secret) = it
            .next()
            .expect("parse_cursor_keys returns at least one key");
        it.fold(
            CursorKeyring::new(CursorKey::new(*id, *secret)),
            |ring, (id, secret)| ring.with_previous(CursorKey::new(*id, *secret)),
        )
    }
}

/// The MCP server settings (`TOWHOM_MCP_*`): served only with `TOWHOM_MCP_PUBLIC_ORIGIN`, an `https://` origin
/// without a path; the other two variables need it.
pub fn parse_mcp(
    var: impl Fn(&str) -> Option<String>,
) -> Result<Option<agent_api::mcp::McpConfig>, String> {
    let list = |name: &str| -> Vec<String> {
        var(name)
            .map(|v| {
                v.split([' ', ','])
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    let servers = list("TOWHOM_MCP_AUTHORIZATION_SERVERS");
    let origins = list("TOWHOM_MCP_ALLOWED_ORIGINS");
    let Some(origin) = var("TOWHOM_MCP_PUBLIC_ORIGIN") else {
        if !servers.is_empty() || !origins.is_empty() {
            return Err("TOWHOM_MCP_AUTHORIZATION_SERVERS and TOWHOM_MCP_ALLOWED_ORIGINS need TOWHOM_MCP_PUBLIC_ORIGIN".to_owned());
        }
        return Ok(None);
    };
    let origin = origin.trim().trim_end_matches('/').to_owned();
    let host = origin.strip_prefix("https://").unwrap_or("");
    if host.is_empty() || host.contains(['/', '?', '#', ' ']) {
        return Err(
            "TOWHOM_MCP_PUBLIC_ORIGIN must be an https:// origin without a path".to_owned(),
        );
    }
    if servers.iter().any(|s| !s.starts_with("https://")) {
        return Err("TOWHOM_MCP_AUTHORIZATION_SERVERS must be https:// URLs".to_owned());
    }
    Ok(Some(agent_api::mcp::McpConfig {
        public_origin: origin,
        authorization_servers: servers,
        allowed_origins: origins,
    }))
}

/// The MCP OAuth flow (`TOWHOM_MCP_CONSENT_URL`, P14.12): served only next to the MCP server; the consent URL is an
/// `https://` URL without a fragment. The issuer is the MCP public origin; the resources are both MCP profiles.
pub fn parse_mcp_oauth(
    var: impl Fn(&str) -> Option<String>,
    mcp: Option<&agent_api::mcp::McpConfig>,
) -> Result<Option<service::mcp_oauth::McpOAuthConfig>, String> {
    use agent_api::mcp::Profile;
    let Some(url) = var("TOWHOM_MCP_CONSENT_URL") else {
        return Ok(None);
    };
    let Some(mcp) = mcp else {
        return Err("TOWHOM_MCP_CONSENT_URL needs TOWHOM_MCP_PUBLIC_ORIGIN".to_owned());
    };
    let url = url.trim().to_owned();
    let host = url.strip_prefix("https://").unwrap_or("");
    if host.is_empty() || host.starts_with('/') || url.contains(['#', ' ']) {
        return Err("TOWHOM_MCP_CONSENT_URL must be an https:// URL without a fragment".to_owned());
    }
    Ok(Some(service::mcp_oauth::McpOAuthConfig {
        issuer: mcp.public_origin.clone(),
        consent_url: url,
        resources: vec![mcp.resource(Profile::Full), mcp.resource(Profile::ReadOnly)],
        trusted_proxies: parse_trusted_proxies(&var)?,
    }))
}

/// `TOWHOM_TRUSTED_PROXIES` (P14 review r1): the reverse proxies whose `X-Forwarded-For` names a request's source
/// for per-source limits, as addresses or CIDR blocks separated by spaces or commas. Unset or blank → loopback only
/// (a proxy on the same host); a private address is not trusted unless listed, so a LAN client reaching the listener
/// directly is its own source. An error names the variable, never the value.
pub fn parse_trusted_proxies(
    var: impl Fn(&str) -> Option<String>,
) -> Result<Vec<service::mcp_oauth::IpBlock>, String> {
    use service::mcp_oauth::IpBlock;
    let Some(v) = var("TOWHOM_TRUSTED_PROXIES").filter(|v| !v.trim().is_empty()) else {
        return Ok(IpBlock::LOOPBACK.to_vec());
    };
    v.split([' ', ','])
        .filter(|p| !p.is_empty())
        .map(|p| IpBlock::parse(p).map_err(|why| format!("TOWHOM_TRUSTED_PROXIES: {why}")))
        .collect()
}

/// The CORS allowlist (P16.03, ADR-0013): `TOWHOM_CORS_ORIGINS` unset or blank → the official web origin(s)
/// (default on); `none` → off; otherwise comma-separated exact origins. An error names the variable, never the value.
pub fn parse_cors(var: impl Fn(&str) -> Option<String>) -> Result<Vec<String>, String> {
    match var("TOWHOM_CORS_ORIGINS").filter(|v| !v.trim().is_empty()) {
        None => Ok(server_api::http::OFFICIAL_WEB_ORIGINS
            .iter()
            .map(|o| (*o).to_owned())
            .collect()),
        Some(v) => server_api::http::parse_cors_origins(&v),
    }
}

/// The instance's Web Push identity from `TOWHOM_VAPID_PRIVATE_KEY_FILE` (PKCS#8 PEM secret file) and
/// `TOWHOM_VAPID_SUBJECT` (P16.05): both unset → `None`; one of them, an unreadable file, a malformed key or contact
/// → an error naming the variable, never the key. Blank values count as unset.
pub fn parse_web_push(
    var: impl Fn(&str) -> Option<String>,
) -> Result<Option<service::webpush::WebPushSettings>, String> {
    service::webpush::WebPushSettings::from_env(var)
}

/// The entitlement provider from `TOWHOM_BILLING` and `TOWHOM_ENTITLEMENT_MATRIX_FILE` (P15.07): unset → a
/// self-hosted instance with the local all-unlocked provider; `official_cloud` → the matrix file or the §2.1
/// proposal. A matrix file on a self-hosted instance is refused rather than enforced. Blank values count as unset.
pub fn parse_billing(var: impl Fn(&str) -> Option<String>) -> Result<EntitlementMatrix, String> {
    let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
    let deployment = Deployment::parse(var("TOWHOM_BILLING").as_deref())
        .map_err(|_| "TOWHOM_BILLING must be self_hosted or official_cloud".to_owned())?;
    let matrix = var("TOWHOM_ENTITLEMENT_MATRIX_FILE")
        .map(|path| {
            let text = std::fs::read_to_string(path.trim()).map_err(|_| {
                "TOWHOM_ENTITLEMENT_MATRIX_FILE: cannot read the file it names".to_owned()
            })?;
            EntitlementMatrix::from_json(&text)
                .map_err(|e| format!("TOWHOM_ENTITLEMENT_MATRIX_FILE: {e}"))
        })
        .transpose()?;
    deployment.entitlements(matrix).map_err(|e| match e {
        DeploymentError::MatrixOnSelfHosted => {
            "TOWHOM_ENTITLEMENT_MATRIX_FILE is set but TOWHOM_BILLING is self_hosted: a self-hosted instance has no plan limits".to_owned()
        }
        DeploymentError::UnknownDeployment => {
            "TOWHOM_BILLING must be self_hosted or official_cloud".to_owned()
        }
    })
}

/// The free-tier abuse controls from `TOWHOM_ABUSE_CONFIG_FILE` (P15.08): unset → off on every instance; set on the
/// official cloud (`TOWHOM_BILLING=official_cloud`) → the file's controls; set on a self-hosted instance → refused
/// rather than enforced. Errors name the variable, never the file's content. Blank values count as unset.
pub fn parse_abuse(var: impl Fn(&str) -> Option<String>) -> Result<AbuseConfig, String> {
    let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
    let deployment = Deployment::parse(var("TOWHOM_BILLING").as_deref())
        .map_err(|_| "TOWHOM_BILLING must be self_hosted or official_cloud".to_owned())?;
    let Some(path) = var("TOWHOM_ABUSE_CONFIG_FILE") else {
        return Ok(AbuseConfig::off());
    };
    let text = std::fs::read_to_string(path.trim())
        .map_err(|_| "TOWHOM_ABUSE_CONFIG_FILE: cannot read the file it names".to_owned())?;
    let config =
        AbuseConfig::from_json(&text).map_err(|e| format!("TOWHOM_ABUSE_CONFIG_FILE: {e}"))?;
    AbuseGuard::new(deployment, config.clone()).map_err(|e| match e {
        AbuseConfigError::SelfHostedLimits => {
            "TOWHOM_ABUSE_CONFIG_FILE is set but TOWHOM_BILLING is self_hosted: a self-hosted instance has no usage limits".to_owned()
        }
        AbuseConfigError::InvalidDocument => format!("TOWHOM_ABUSE_CONFIG_FILE: {e}"),
    })?;
    Ok(config)
}

pub(crate) fn read_secret(path: &str, var: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|_| format!("{var}: cannot read the file it names"))
}

/// Parses a cursor key file: one `<id>:<64 hex>` per line (`id` 0–255), first = signing key, no duplicate IDs.
pub fn parse_cursor_keys(text: &str) -> Result<Vec<(u8, [u8; 32])>, String> {
    parse_keys(text, "TOWHOM_CURSOR_KEYS_FILE")
}

/// Parses a signing key file of `var` (cursor or stream grant keys): one `<id>:<64 hex>` per line (`id` 0–255),
/// first = signing key, no duplicate IDs, no all-zero key.
pub fn parse_keys(text: &str, var: &str) -> Result<Vec<(u8, [u8; 32])>, String> {
    let mut keys: Vec<(u8, [u8; 32])> = Vec::new();
    for (n, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let bad = || format!("{var} line {}: expected <id>:<64 hex>", n + 1);
        let (id, hex) = line.split_once(':').ok_or_else(bad)?;
        let id: u8 = id.trim().parse().map_err(|_| bad())?;
        let hex = hex.trim().as_bytes();
        if hex.len() != 64 || !hex.iter().all(u8::is_ascii_hexdigit) {
            return Err(bad());
        }
        let mut secret = [0u8; 32];
        for (i, pair) in hex.chunks(2).enumerate() {
            let s = std::str::from_utf8(pair).map_err(|_| bad())?;
            secret[i] = u8::from_str_radix(s, 16).map_err(|_| bad())?;
        }
        if secret.iter().all(|b| *b == 0) {
            return Err(format!("{var} line {}: an all-zero key", n + 1));
        }
        if keys.iter().any(|(k, _)| *k == id) {
            return Err(format!("{var}: key id {id} appears twice"));
        }
        keys.push((id, secret));
    }
    if keys.is_empty() {
        return Err(format!("{var} holds no key"));
    }
    Ok(keys)
}

/// Parses a quota limit `<requests>/<seconds>` (`requests` ≥ 0, `seconds` ≥ 1).
pub fn parse_limit(value: &str, var: &str) -> Result<Limit, String> {
    let bad = || format!("{var} must be <requests>/<seconds>, e.g. 600/60");
    let (requests, seconds) = value.trim().split_once('/').ok_or_else(bad)?;
    let requests: u32 = requests.trim().parse().map_err(|_| bad())?;
    let seconds: u64 = seconds.trim().parse().map_err(|_| bad())?;
    if seconds == 0 || seconds > 86_400 {
        return Err(bad());
    }
    Ok(Limit {
        requests,
        window_ms: seconds * 1000,
    })
}

/// Why the composition root stopped.
#[derive(Debug, PartialEq, Eq)]
pub enum RootError {
    /// No database connection at start (exit 1). The database error itself is not shown (it may echo the URL).
    Database,
    /// The listening socket failed (exit 1).
    Serve,
    /// A configuration the service refused at start (exit 1); names the variable only.
    Config(&'static str),
}

impl std::fmt::Display for RootError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RootError::Database => {
                f.write_str("cannot connect to the database (check DATABASE_URL)")
            }
            RootError::Serve => f.write_str("the listening socket failed"),
            RootError::Config(var) => write!(f, "invalid configuration: {var}"),
        }
    }
}

/// The request pool, the listener's pool options and the shared service layer of one process.
struct Wired {
    pool: sqlx::PgPool,
    options: sqlx::postgres::PgConnectOptions,
    service: Service,
    vault_pool: Option<sqlx::PgPool>,
}

/// Connects the request pool and builds the shared service layer from `config` (everything but the listener).
async fn wire(config: &RootConfig, provider: ProviderMode) -> Result<Wired, RootError> {
    let options: sqlx::postgres::PgConnectOptions = config
        .database_url
        .parse()
        .map_err(|_| RootError::Database)?;
    // The login role is a NOINHERIT member of towhom_app: every connection acts as that role (no superuser, no
    // BYPASSRLS), so row-level security and the explicit check are both live (I-09).
    let pool = app_pool_options(config.max_connections)
        .connect_with(options.clone())
        .await
        .map_err(|_| RootError::Database)?;
    let mut service = Service::new(
        pool.clone(),
        config.keyring(),
        ServiceConfig {
            quota: config.quota,
        },
    );
    service = service
        .with_entitlements(config.entitlements.clone())
        .with_folder_history(config.folder_history_days)
        .with_observability(config.observability.clone());
    if !config.abuse.is_off() {
        // `parse_abuse` admits controls only on the official cloud; the local provider means self-hosted.
        let deployment = if config.entitlements.is_local() {
            Deployment::SelfHosted
        } else {
            Deployment::OfficialCloud
        };
        let guard = AbuseGuard::new(deployment, config.abuse.clone())
            .map_err(|_| RootError::Config("TOWHOM_ABUSE_CONFIG_FILE"))?;
        service = service.with_abuse_guard(guard);
    }
    if let Some(sign_in) = config.sign_in.clone() {
        service = service.with_sign_in(sign_in.config, Arc::new(sign_in.transport));
    }
    let (service, vault_pool) = match &config.mail {
        Some(mail) if provider == ProviderMode::Real => {
            let (service, vault) = with_mail(service, mail, pool.clone()).await?;
            (service, Some(vault))
        }
        _ => (service, None),
    };
    let service = match config.mcp_oauth.clone() {
        Some(oauth) => service.with_mcp_oauth(oauth),
        None => service,
    };
    // P14.13: webhooks store the endpoint URL with the mailbox services' field roots (`parse_webhooks` admits them
    // only next to the mailbox services).
    let service = match &config.webhooks {
        Some(webhooks) if vault_pool.is_some() => service.with_webhooks(webhooks.config()),
        _ => service,
    };
    Ok(Wired {
        pool,
        options,
        service,
        vault_pool,
    })
}

/// Pool options of the login role: every connection acts as `towhom_app`.
fn app_pool_options(max_connections: u32) -> PgPoolOptions {
    PgPoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(CONNECT_TIMEOUT)
        .after_connect(|conn, _| {
            Box::pin(async move {
                conn.execute(AssertSqlSafe(format!("SET ROLE {}", storage::APP_ROLE)))
                    .await
                    .map(|_| ())
            })
        })
}

/// The feature flags of `GET /v1/capabilities` (ADR-0030), derived from what is wired into `service`; never from an
/// environment variable alone. They say what the instance is configured for, not whether it is healthy right now.
///
/// - `ai`: a registered provider can serve AI requests ([`Service::offers_ai`]).
/// - `user_folders`: the caller's own folders (P25.03); their names and filters need the field keys of the accounts
///   configuration ([`Service::offers_folders`]).
/// - `classification`: the deployment has a selected decision model and its calibration record. No setting for either
///   exists yet (G-06, M15), so this function has nothing to derive it from and never reports it. The setting that binds
///   the model in the worker must be the one read here: the app shows Important only on this flag.
fn offered_features(service: &Service) -> Vec<String> {
    let mut features = Vec::new();
    if service.offers_ai() {
        features.push("ai".to_owned());
    }
    if service.offers_folders() {
        features.push("user_folders".to_owned());
    }
    features
}

/// The local MCP stdio bridge (`towhom-api mcp-stdio`, P14.12): the same service layer as the API process, with
/// `token` presented on every newline-delimited JSON-RPC message from stdin; answers go to stdout, nothing else does.
/// Ends at end of input.
pub async fn run_stdio(
    config: RootConfig,
    provider: ProviderMode,
    profile: agent_api::mcp::Profile,
    token: &str,
) -> Result<(), RootError> {
    let wired = wire(&config, provider).await?;
    let input = tokio::io::BufReader::new(tokio::io::stdin());
    let served =
        agent_api::mcp::serve_stdio(&wired.service, profile, token, input, tokio::io::stdout())
            .await;
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, wired.pool.close()).await;
    if let Some(vault) = wired.vault_pool {
        let _ = tokio::time::timeout(SHUTDOWN_GRACE, vault.close()).await;
    }
    served.map_err(|_| RootError::Serve)
}

/// Runs the API process on `listener` until `shutdown` resolves, then shuts down gracefully.
pub async fn run(
    config: RootConfig,
    provider: ProviderMode,
    listener: tokio::net::TcpListener,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<(), RootError> {
    let Wired {
        pool,
        options,
        service,
        vault_pool,
    } = wire(&config, provider).await?;
    // The `LISTEN` session holds its connection for its whole life: it gets its own one-connection pool, so request
    // handlers never wait for it (with `TOWHOM_DB_MAX_CONNECTIONS=1` it would otherwise take the only connection).
    let listen_pool = app_pool_options(1).connect_lazy_with(options);
    let instance = InstanceConfig {
        name: config.instance_name.clone(),
        provider_mode: provider.name().to_owned(),
        web_root: config.web_root.clone(),
        cors_origins: config.cors_origins.clone(),
        web_push: config.web_push.is_some(),
        vapid_public_key: config.web_push.as_ref().map(|w| w.key.public_key()),
        features: offered_features(&service),
        ..InstanceConfig::default()
    };

    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    let listener_task = tokio::spawn(live_listener(
        service.clone(),
        listen_pool.clone(),
        stop_rx.clone(),
    ));
    let watch_task = tokio::spawn({
        let (service, mut stop) = (service.clone(), stop_rx.clone());
        async move {
            tokio::select! {
                _ = stop.wait_for(|s| *s) => {}
                never = service.run_live_watch() => match never {},
            }
        }
    });
    let webhook_task = (config.webhooks.is_some() && vault_pool.is_some()).then(|| {
        tokio::spawn(crate::webhooks::deliver_until(
            service.clone(),
            stop_rx.clone(),
            crate::webhooks::POLL,
        ))
    });
    let prune_task = tokio::spawn(crate::webhooks::prune_until(
        service.clone(),
        stop_rx.clone(),
        crate::webhooks::PRUNE_EVERY,
    ));
    let erase_task = tokio::spawn(crate::privacy::erase_until(
        service.clone(),
        stop_rx.clone(),
        crate::privacy::ERASE_EVERY,
    ));
    let sweep_task = tokio::spawn(crate::privacy::sweep_folders_until(
        service.clone(),
        stop_rx.clone(),
        crate::privacy::SWEEP_EVERY,
    ));
    let mut drain = stop_rx;
    let mut server = tokio::spawn(server_api::http::serve_until(
        listener,
        match config.mcp.clone() {
            Some(mcp) => {
                router(service.clone(), instance).merge(agent_api::mcp::router(service, mcp))
            }
            None => router(service, instance),
        },
        async move {
            let _ = drain.wait_for(|s| *s).await;
        },
    ));

    let shutdown = std::pin::pin!(shutdown);
    let result = tokio::select! {
        // `axum::serve` only returns on its own when the socket fails.
        r = &mut server => match r {
            Ok(Ok(())) => Ok(()),
            _ => Err(RootError::Serve),
        },
        () = shutdown => {
            // Stop accepting, let in-flight requests finish, but never wait longer than SHUTDOWN_GRACE.
            let _ = stop_tx.send(true);
            match tokio::time::timeout(SHUTDOWN_GRACE, &mut server).await {
                Ok(Ok(Ok(()))) => Ok(()),
                Ok(_) => Err(RootError::Serve),
                Err(_) => {
                    server.abort();
                    Ok(())
                }
            }
        }
    };
    let _ = stop_tx.send(true);
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, listener_task).await;
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, watch_task).await;
    if let Some(task) = webhook_task {
        let _ = tokio::time::timeout(SHUTDOWN_GRACE, task).await;
    }
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, prune_task).await;
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, erase_task).await;
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, sweep_task).await;
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, listen_pool.close()).await;
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, pool.close()).await;
    if let Some(vault) = vault_pool {
        let _ = tokio::time::timeout(SHUTDOWN_GRACE, vault.close()).await;
    }
    result
}

/// Runs the change-feed `LISTEN` loop on `pool` (its own connection) until `stop`, restarting it with exponential
/// backoff after a failure.
async fn live_listener(
    service: Service,
    pool: sqlx::PgPool,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    let mut backoff = LISTENER_BACKOFF.0;
    loop {
        let started = Instant::now();
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            _ = service.run_live_listener_on(&pool) => {}
        }
        if started.elapsed() >= LISTENER_HEALTHY {
            backoff = LISTENER_BACKOFF.0;
        }
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            _ = tokio::time::sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(LISTENER_BACKOFF.1);
    }
}

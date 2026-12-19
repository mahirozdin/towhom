// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-worker` process configuration (P8.22; docs/self-hosting/deployment.md#worker-process-configuration).
//!
//! | Variable | Meaning |
//! |---|---|
//! | `DATABASE_URL` or `DATABASE_URL_FILE` | `postgres://…` of a login role that is a member of `towhom_app` (the pool acts as it with `SET ROLE`) |
//! | `TOWHOM_VAULT_DATABASE_URL_FILE` | secret file: `postgres://…` of a login role that is a member of the vault role (credential decryption, I-10) |
//! | `TOWHOM_KEK_FILE` | secret file of the vault key-encryption roots (`v<version> = <hex>`, highest version current) |
//! | `TOWHOM_FIELD_ROOTS_FILE` | secret file of the field-encryption roots, same format |
//! | `TOWHOM_WORKER_ID` | this worker's lease owner name, `[a-z0-9_.-]{1,64}`, unique per process |
//! | `TOWHOM_EGRESS` | `self_hosted` (default) or `official_cloud` (public addresses only); see [`parse_egress`] |
//! | `TOWHOM_EGRESS_PRIVATE_ALLOW` | self-hosted only: CIDRs (commas or spaces) whose private addresses provider hosts may sit on; unset → no private network is reachable |
//! | `TOWHOM_MAIL_CA_FILE` | PEM file of the operator's private CA certificates for IMAP / SMTP / JMAP servers ([`parse_ca_file`]); added to the public roots, never replacing them; unset → public roots only |
//! | `TOWHOM_DB_MAX_CONNECTIONS` | application pool size (default 16) |
//! | `TOWHOM_MAILBOX_OAUTH_MICROSOFT_*` | ToWhom's OAuth client at Microsoft ([`parse_mailbox_oauth`]); unset → OAuth mailboxes are unavailable |
//! | `TOWHOM_VAPID_PRIVATE_KEY_FILE`, `TOWHOM_VAPID_SUBJECT` | the instance's Web Push identity, the same as the API process's (P10.13, `service::webpush`); both or neither. Set → the worker pushes through the Web Push gateway; unset → no Web Push |
//! | `TOWHOM_TENANT_HASH_KEY_FILE`, `TOWHOM_OPERATOR_TOKEN_FILE` | observability, the same as the API process's (P17.15, `service::observability::parse_config`) |
//! | `TOWHOM_WORKER_METRICS_LISTEN` | `<ip>:<port>` of the worker's operator scrape listener (`GET /v1/operator/metrics`, [`crate::metrics::serve`]); needs `TOWHOM_OPERATOR_TOKEN_FILE`; unset → no listener |
//!
//! An empty variable counts as unset. Errors name the variable, never its value.

use std::sync::Arc;

use auth::mailbox_oauth::MailOAuthClient;
use egress::{Deployment, EgressPolicy};
/// The certificate type of the operator CA roots (re-exported so the API process needs no rustls dependency).
pub use rustls::pki_types::CertificateDer;
use rustls::pki_types::pem::{PemObject, SectionKind};
use service::mailbox_oauth::{MailboxOAuthProvider, OAuthProvider};
use service::signin::HttpsIdentityProvider;
use zeroize::Zeroizing;

/// Default application pool size.
pub const DEFAULT_MAX_CONNECTIONS: u32 = 16;

/// The worker process configuration. `Debug` shows no secret.
pub struct ProcessConfig {
    /// Application database URL.
    pub database_url: Zeroizing<String>,
    /// Vault database URL.
    pub vault_database_url: Zeroizing<String>,
    /// The KEK file's text (parsed by `storage::vault::FileKek::parse`).
    pub kek_text: Zeroizing<String>,
    /// Field roots `(version, secret)`.
    pub field_roots: Vec<(u32, Zeroizing<Vec<u8>>)>,
    /// The field root version new writes use (the highest).
    pub field_current: u32,
    /// Lease owner name.
    pub worker_id: String,
    /// Egress policy.
    pub egress: EgressPolicy,
    /// The operator's private CA roots for mail servers (`TOWHOM_MAIL_CA_FILE`, P16.17); empty = public roots only.
    pub mail_roots: Vec<CertificateDer<'static>>,
    /// Application pool size.
    pub max_connections: u32,
    /// ToWhom's mailbox OAuth client (Microsoft); `None` = not configured.
    pub mailbox_oauth: Option<MailboxOAuthProvider>,
    /// The instance's VAPID identity (P10.13); `None` = no Web Push.
    pub web_push: Option<service::webpush::WebPushSettings>,
    /// Metrics, tenant hash and operator token (P17.15).
    pub observability: Arc<service::observability::Observability>,
    /// The operator scrape listener (P17.15); `None` = not served.
    pub metrics_listen: Option<std::net::SocketAddr>,
}

impl std::fmt::Debug for ProcessConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProcessConfig")
            .field("worker_id", &self.worker_id)
            .field("egress", &self.egress)
            .field("mail_roots", &self.mail_roots.len())
            .field("max_connections", &self.max_connections)
            .field("mailbox_oauth", &self.mailbox_oauth)
            .field("web_push", &self.web_push.is_some())
            .field("observability", &self.observability)
            .field("metrics_listen", &self.metrics_listen)
            .finish_non_exhaustive()
    }
}

fn read_secret(path: &str, var: &str) -> Result<Zeroizing<String>, String> {
    std::fs::read_to_string(path)
        .map(Zeroizing::new)
        .map_err(|_| format!("{var}: cannot read the file it names"))
}

fn postgres_url(url: Zeroizing<String>, var: &str) -> Result<Zeroizing<String>, String> {
    let url = Zeroizing::new(url.trim().to_owned());
    if url.starts_with("postgres://") || url.starts_with("postgresql://") {
        Ok(url)
    } else {
        Err(format!("{var} must be a postgres:// URL"))
    }
}

/// Reads the provider egress policy (P16.16), shared by the worker and the API process: `TOWHOM_EGRESS`
/// (`self_hosted`, the default, or `official_cloud`) and the operator's private-network allow list
/// `TOWHOM_EGRESS_PRIVATE_ALLOW` (CIDRs separated by commas or whitespace). A self-hosted instance opens no private
/// network until the operator lists one — a mail server inside the compose network needs its network listed; only
/// private addresses inside a listed network become reachable, and metadata, unspecified and multicast addresses
/// stay refused whatever is listed. A list on the official cloud or an entry that is not a CIDR is refused; errors
/// never echo the value.
pub fn parse_egress(var: impl Fn(&str) -> Option<String>) -> Result<EgressPolicy, String> {
    let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
    let deployment = match var("TOWHOM_EGRESS").as_deref().map(str::trim) {
        None | Some("self_hosted") => Deployment::SelfHosted,
        Some("official_cloud") => Deployment::OfficialCloud,
        Some(_) => return Err("TOWHOM_EGRESS must be self_hosted or official_cloud".to_owned()),
    };
    let networks: Vec<String> = var("TOWHOM_EGRESS_PRIVATE_ALLOW")
        .map(|v| {
            v.split(|c: char| c == ',' || c.is_whitespace())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    EgressPolicy::from_operator_config(deployment, &networks).map_err(|e| match e {
        egress::ConfigError::PrivateTargetsOnOfficialCloud => {
            "TOWHOM_EGRESS_PRIVATE_ALLOW is refused with TOWHOM_EGRESS=official_cloud: public addresses only"
                .to_owned()
        }
        egress::ConfigError::InvalidCidr(i) => format!(
            "TOWHOM_EGRESS_PRIVATE_ALLOW entry {} is not a CIDR (e.g. 172.16.0.0/12)",
            i + 1
        ),
    })
}

/// Largest CA file read (a bundle of a few hundred certificates).
const MAX_CA_FILE: u64 = 1 << 20;

/// Reads an operator CA file (P16.17): the PEM file `name` points to, holding one or more `CERTIFICATE` blocks and
/// nothing else (a private key, an encrypted key or any other labelled block is refused, P16.19). Unset or blank →
/// no extra roots. Every certificate must be a CA usable as a trust anchor: basic constraints `CA:TRUE` and, with a
/// key usage extension, `keyCertSign` (a server's leaf is refused at start, P16.20). The roots are added to the public roots by
/// their users, never replacing them; there is no "accept any certificate" or plaintext mode. Errors name the variable, never the path or content.
pub fn parse_ca_file(
    var: impl Fn(&str) -> Option<String>,
    name: &str,
) -> Result<Vec<CertificateDer<'static>>, String> {
    let Some(path) = var(name)
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
    else {
        return Ok(Vec::new());
    };
    let unreadable = || format!("{name}: cannot read the file it names");
    let len = std::fs::metadata(&path).map_err(|_| unreadable())?.len();
    if len > MAX_CA_FILE {
        return Err(format!("{name}: the file is larger than 1 MiB"));
    }
    let bytes = std::fs::read(&path).map_err(|_| unreadable())?;
    // The PEM reader skips labels it does not know (`ENCRYPTED PRIVATE KEY`, `TRUSTED CERTIFICATE`, …), so every
    // `-----BEGIN <label>-----` marker is checked here first (P16.19).
    let only_certificates = bytes.split(|b| *b == b'\n').all(|line| {
        let line = line.trim_ascii();
        match line.strip_prefix(b"-----BEGIN ") {
            Some(rest) => rest == b"CERTIFICATE-----",
            None => true,
        }
    });
    if !only_certificates {
        return Err(format!(
            "{name}: the file must hold only CERTIFICATE blocks (no private key)"
        ));
    }
    let mut roots = Vec::new();
    for section in <(SectionKind, Vec<u8>)>::pem_slice_iter(&bytes) {
        let (kind, der) = section.map_err(|_| format!("{name}: the file is not valid PEM"))?;
        if kind != SectionKind::Certificate {
            return Err(format!(
                "{name}: the file must hold only CERTIFICATE blocks (no private key)"
            ));
        }
        let cert = CertificateDer::from(der);
        let unusable = || {
            format!(
                "{name}: certificate {} is not a usable CA certificate",
                roots.len() + 1
            )
        };
        if !is_ca_certificate(&cert) {
            return Err(unusable());
        }
        rustls::RootCertStore::empty()
            .add(cert.clone())
            .map_err(|_| unusable())?;
        roots.push(cert);
    }
    if roots.is_empty() {
        return Err(format!("{name}: the file holds no PEM CERTIFICATE block"));
    }
    Ok(roots)
}

/// Whether `der` is a CA certificate (P16.20): a parseable X.509 certificate with basic constraints `CA:TRUE` and,
/// when it carries a key usage extension, `keyCertSign`. A server's own leaf (`CA:FALSE` or no basic constraints) is
/// accepted by the rustls root store but can never verify a server, so it is refused at start.
fn is_ca_certificate(der: &[u8]) -> bool {
    let Ok((rest, cert)) = x509_parser::parse_x509_certificate(der) else {
        return false;
    };
    if !rest.is_empty() {
        return false;
    }
    let ca = matches!(cert.basic_constraints(), Ok(Some(bc)) if bc.value.ca);
    let signs_certificates = match cert.key_usage() {
        Ok(None) => true,
        Ok(Some(ku)) => ku.value.key_cert_sign(),
        Err(_) => false,
    };
    ca && signs_certificates
}

/// Parses a root-secret file: one `v<version> = <hex, ≥ 64 digits>` per line, `#` comments and blank lines
/// ignored, versions distinct and > 0. Returns the roots and the highest version.
#[allow(clippy::type_complexity)]
pub fn parse_roots(text: &str, var: &str) -> Result<(Vec<(u32, Zeroizing<Vec<u8>>)>, u32), String> {
    let mut roots: Vec<(u32, Zeroizing<Vec<u8>>)> = Vec::new();
    for (n, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let bad = || {
            format!(
                "{var} line {}: expected v<version> = <hex, at least 64 digits>",
                n + 1
            )
        };
        let (name, value) = line.split_once('=').ok_or_else(bad)?;
        let version: u32 = name
            .trim()
            .strip_prefix('v')
            .and_then(|v| v.parse().ok())
            .filter(|v| *v > 0)
            .ok_or_else(bad)?;
        let hex = value.trim().as_bytes();
        if hex.len() < 64 || !hex.len().is_multiple_of(2) || !hex.iter().all(u8::is_ascii_hexdigit)
        {
            return Err(bad());
        }
        let mut bytes = Zeroizing::new(Vec::with_capacity(hex.len() / 2));
        for pair in hex.chunks(2) {
            let s = std::str::from_utf8(pair).map_err(|_| bad())?;
            bytes.push(u8::from_str_radix(s, 16).map_err(|_| bad())?);
        }
        if roots.iter().any(|(v, _)| *v == version) {
            return Err(format!("{var}: version {version} appears twice"));
        }
        roots.push((version, bytes));
    }
    let current = roots
        .iter()
        .map(|(v, _)| *v)
        .max()
        .ok_or(format!("{var} holds no root"))?;
    Ok((roots, current))
}

/// Every mailbox OAuth variable (Microsoft); with `TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_ID` unset all of them must
/// be unset.
pub const MAILBOX_OAUTH_VARS: &[&str] = &[
    "TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_ID",
    "TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_SECRET_FILE",
    "TOWHOM_MAILBOX_OAUTH_MICROSOFT_ISSUER",
    "TOWHOM_MAILBOX_OAUTH_MICROSOFT_AUTHORIZATION_ENDPOINT",
    "TOWHOM_MAILBOX_OAUTH_MICROSOFT_TOKEN_ENDPOINT",
    "TOWHOM_MAILBOX_OAUTH_MICROSOFT_JWKS_URI",
    "TOWHOM_MAILBOX_OAUTH_MICROSOFT_REDIRECT_URI",
];

/// Reads ToWhom's mailbox OAuth client at Microsoft through `var` (empty values count as unset): the client ID, an
/// optional client secret file, the issuer (may hold one `{tenantid}` placeholder), the authorization, token and
/// JWKS endpoints (HTTPS) and the backend's exact callback (`https://<api>/v1/accounts/oauth/callback`). The API
/// process uses it to authorize mailboxes, the worker to refresh their access tokens; both must use the same client.
/// `Ok(None)` when `TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_ID` is unset (then every other one must be unset too).
pub fn parse_mailbox_oauth(
    var: impl Fn(&str) -> Option<String>,
) -> Result<Option<MailboxOAuthProvider>, String> {
    let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
    let Some(client_id) = var(MAILBOX_OAUTH_VARS[0]) else {
        if let Some(set) = MAILBOX_OAUTH_VARS.iter().find(|v| var(v).is_some()) {
            return Err(format!(
                "{set} is set but {} is not: set the whole mailbox OAuth configuration or none of it",
                MAILBOX_OAUTH_VARS[0]
            ));
        }
        return Ok(None);
    };
    let client_id = client_id.trim().to_owned();
    let required = |name: &str| {
        var(name)
            .map(|v| v.trim().to_owned())
            .ok_or_else(|| format!("{name} is required when {} is set", MAILBOX_OAUTH_VARS[0]))
    };
    let issuer = required("TOWHOM_MAILBOX_OAUTH_MICROSOFT_ISSUER")?;
    let authorization = required("TOWHOM_MAILBOX_OAUTH_MICROSOFT_AUTHORIZATION_ENDPOINT")?;
    let token = required("TOWHOM_MAILBOX_OAUTH_MICROSOFT_TOKEN_ENDPOINT")?;
    let jwks = required("TOWHOM_MAILBOX_OAUTH_MICROSOFT_JWKS_URI")?;
    let redirect = required("TOWHOM_MAILBOX_OAUTH_MICROSOFT_REDIRECT_URI")?;
    let secret = match var("TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_SECRET_FILE") {
        None => None,
        Some(path) => {
            let text = read_secret(&path, "TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_SECRET_FILE")?;
            let trimmed = Zeroizing::new(text.trim().to_owned());
            if trimmed.is_empty() {
                return Err(
                    "TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_SECRET_FILE: the file is empty"
                        .to_owned(),
                );
            }
            Some(trimmed)
        }
    };
    let provider = OAuthProvider::Microsoft;
    let client = MailOAuthClient::new(
        &issuer,
        &client_id,
        &authorization,
        &token,
        &redirect,
        provider.scopes(),
    )
    .map_err(|e| format!("TOWHOM_MAILBOX_OAUTH_MICROSOFT_*: {e}"))?;
    let transport = HttpsIdentityProvider::new(&token, &jwks, &client_id, secret).map_err(|e| {
        format!(
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_TOKEN_ENDPOINT / TOWHOM_MAILBOX_OAUTH_MICROSOFT_JWKS_URI: {e}"
        )
    })?;
    Ok(Some(MailboxOAuthProvider {
        provider,
        client,
        transport: Arc::new(transport),
    }))
}

/// Whether `id` is a valid lease owner name.
pub fn valid_worker_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.-".contains(&b))
}

impl ProcessConfig {
    /// The push gateways this process delivers through (P10.13): Web Push when the VAPID identity is configured.
    pub fn push_gateways(&self) -> service::reminders::PushGateways {
        service::webpush::production_gateways(self.web_push.clone())
    }

    /// Reads the configuration through `var` (the process environment in production).
    pub fn from_env(var: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
        let database_url = match (var("DATABASE_URL"), var("DATABASE_URL_FILE")) {
            (None, None) => return Err("DATABASE_URL or DATABASE_URL_FILE is required".to_owned()),
            (Some(_), Some(_)) => {
                return Err("set DATABASE_URL or DATABASE_URL_FILE, not both".to_owned());
            }
            (Some(url), None) => Zeroizing::new(url),
            (None, Some(path)) => read_secret(&path, "DATABASE_URL_FILE")?,
        };
        let database_url = postgres_url(database_url, "DATABASE_URL")?;
        let vault_path = var("TOWHOM_VAULT_DATABASE_URL_FILE")
            .ok_or("TOWHOM_VAULT_DATABASE_URL_FILE is required: the vault role's database URL")?;
        let vault_database_url = postgres_url(
            read_secret(&vault_path, "TOWHOM_VAULT_DATABASE_URL_FILE")?,
            "TOWHOM_VAULT_DATABASE_URL_FILE",
        )?;
        let kek_path = var("TOWHOM_KEK_FILE")
            .ok_or("TOWHOM_KEK_FILE is required: the vault key-encryption roots")?;
        let kek_text = read_secret(&kek_path, "TOWHOM_KEK_FILE")?;
        let roots_path = var("TOWHOM_FIELD_ROOTS_FILE")
            .ok_or("TOWHOM_FIELD_ROOTS_FILE is required: the field-encryption roots")?;
        let (field_roots, field_current) = parse_roots(
            &read_secret(&roots_path, "TOWHOM_FIELD_ROOTS_FILE")?,
            "TOWHOM_FIELD_ROOTS_FILE",
        )?;
        let worker_id = var("TOWHOM_WORKER_ID")
            .map(|v| v.trim().to_owned())
            .filter(|v| valid_worker_id(v))
            .ok_or("TOWHOM_WORKER_ID is required: [a-z0-9_.-]{1,64}, unique per worker process")?;
        let egress = parse_egress(var)?;
        let mail_roots = parse_ca_file(var, "TOWHOM_MAIL_CA_FILE")?;
        let max_connections = match var("TOWHOM_DB_MAX_CONNECTIONS") {
            None => DEFAULT_MAX_CONNECTIONS,
            Some(v) => v
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|n| (1..=1000).contains(n))
                .ok_or("TOWHOM_DB_MAX_CONNECTIONS must be an integer from 1 to 1000")?,
        };
        let mailbox_oauth = parse_mailbox_oauth(var)?;
        let web_push = service::webpush::WebPushSettings::from_env(var)?;
        let observability_config = service::observability::parse_config(var, |path, name| {
            read_secret(path, name).map(|s| s.as_str().to_owned())
        })?;
        let operator = observability_config.operator_token.is_some();
        let observability = service::observability::Observability::new(observability_config)
            .map(Arc::new)
            .map_err(|e| format!("observability: {e}"))?;
        let metrics_listen = match var("TOWHOM_WORKER_METRICS_LISTEN") {
            None => None,
            Some(_) if !operator => {
                return Err(
                    "TOWHOM_WORKER_METRICS_LISTEN needs TOWHOM_OPERATOR_TOKEN_FILE".to_owned(),
                );
            }
            Some(v) => Some(
                v.trim()
                    .parse()
                    .map_err(|_| "TOWHOM_WORKER_METRICS_LISTEN must be <ip>:<port>")?,
            ),
        };
        Ok(Self {
            database_url,
            vault_database_url,
            kek_text,
            field_roots,
            field_current,
            worker_id,
            egress,
            mail_roots,
            max_connections,
            mailbox_oauth,
            web_push,
            observability,
            metrics_listen,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

    #[test]
    fn roots_parse_with_the_highest_version_current_and_refuse_bad_lines() {
        let (roots, current) =
            parse_roots(&format!("# keys\nv1 = {ROOT}\n\nv3={ROOT}ab\n"), "X").unwrap();
        assert_eq!(current, 3);
        assert_eq!(roots.len(), 2);
        assert_eq!(roots[1].1.len(), 33);
        for bad in [
            String::new(),
            "v1 = abcd".to_owned(),
            format!("1 = {ROOT}"),
            format!("v0 = {ROOT}"),
            format!("v1 = {ROOT}\nv1 = {ROOT}"),
            format!("v1 = {ROOT}zz"),
        ] {
            let e = parse_roots(&bad, "TOWHOM_FIELD_ROOTS_FILE").unwrap_err();
            assert!(e.starts_with("TOWHOM_FIELD_ROOTS_FILE"), "{e}");
            assert!(!e.contains(ROOT), "no secret in errors");
        }
    }

    #[test]
    fn mailbox_oauth_is_all_or_nothing_and_needs_https_endpoints() {
        let base: Vec<(&str, &str)> = vec![
            ("TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_ID", "towhom-mail"),
            (
                "TOWHOM_MAILBOX_OAUTH_MICROSOFT_ISSUER",
                "https://login.test/{tenantid}/v2.0",
            ),
            (
                "TOWHOM_MAILBOX_OAUTH_MICROSOFT_AUTHORIZATION_ENDPOINT",
                "https://login.test/authorize",
            ),
            (
                "TOWHOM_MAILBOX_OAUTH_MICROSOFT_TOKEN_ENDPOINT",
                "https://login.test/token",
            ),
            (
                "TOWHOM_MAILBOX_OAUTH_MICROSOFT_JWKS_URI",
                "https://login.test/keys",
            ),
            (
                "TOWHOM_MAILBOX_OAUTH_MICROSOFT_REDIRECT_URI",
                "https://api.test/v1/accounts/oauth/callback",
            ),
        ];
        let parse = |vars: &[(&str, &str)]| {
            let m: std::collections::BTreeMap<String, String> = vars
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect();
            parse_mailbox_oauth(|k| m.get(k).cloned())
        };
        assert!(parse(&[]).unwrap().is_none());
        let p = parse(&base).unwrap().expect("configured");
        assert_eq!(p.provider, OAuthProvider::Microsoft);
        // A lone variable without the client ID, a missing endpoint and a plain-HTTP token endpoint are refused.
        assert!(parse(&base[1..2]).unwrap_err().contains("CLIENT_ID"));
        assert!(parse(&base[..5]).unwrap_err().contains("REDIRECT_URI"));
        let mut plain = base.clone();
        plain[3].1 = "http://login.test/token";
        assert!(parse(&plain).is_err());
    }

    #[test]
    fn worker_ids_are_lease_owner_names() {
        assert!(valid_worker_id("worker-1.eu_a"));
        for bad in ["", "Worker", "a b", &"x".repeat(65)] {
            assert!(!valid_worker_id(bad), "{bad}");
        }
    }

    #[test]
    fn configuration_needs_every_secret_and_never_echoes_a_value() {
        let dir = std::env::temp_dir().join(format!("towhom-worker-config-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = |name: &str, text: &str| {
            let p = dir.join(name);
            std::fs::write(&p, text).unwrap();
            p.to_string_lossy().into_owned()
        };
        let vault = file("vault", "postgres://vault:secret-pw@db/towhom");
        let kek = file("kek", &format!("v1 = {ROOT}"));
        let roots = file("roots", &format!("v2 = {ROOT}"));
        let env = |extra: &[(&str, &str)]| {
            let mut m: std::collections::BTreeMap<String, String> = [
                ("DATABASE_URL", "postgres://app:app-pw@db/towhom"),
                ("TOWHOM_VAULT_DATABASE_URL_FILE", vault.as_str()),
                ("TOWHOM_KEK_FILE", kek.as_str()),
                ("TOWHOM_FIELD_ROOTS_FILE", roots.as_str()),
                ("TOWHOM_WORKER_ID", "w1"),
            ]
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
            for (k, v) in extra {
                m.insert((*k).to_owned(), (*v).to_owned());
            }
            move |k: &str| m.get(k).cloned()
        };
        let c = ProcessConfig::from_env(env(&[])).expect("config");
        assert_eq!(c.worker_id, "w1");
        assert_eq!(c.field_current, 2);
        assert_eq!(c.egress, EgressPolicy::self_hosted());
        let shown = format!("{c:?}");
        assert!(!shown.contains("pw") && !shown.contains(ROOT), "{shown}");
        for (k, v) in [
            ("TOWHOM_KEK_FILE", ""),
            ("TOWHOM_WORKER_ID", "Bad Id"),
            ("TOWHOM_EGRESS", "anywhere"),
            ("DATABASE_URL", "mysql://app:app-pw@db"),
            ("TOWHOM_FIELD_ROOTS_FILE", "/nonexistent/secret-path"),
        ] {
            let e = ProcessConfig::from_env(env(&[(k, v)])).unwrap_err();
            assert!(!e.contains("pw") && !e.contains("secret-path"), "{e}");
        }
        assert_eq!(
            ProcessConfig::from_env(env(&[("TOWHOM_EGRESS", "official_cloud")]))
                .unwrap()
                .egress,
            EgressPolicy::official_cloud()
        );
        // P10.13: no VAPID identity → no Web Push gateway; half of it is refused naming the missing variable.
        assert!(c.web_push.is_none() && c.push_gateways().web_push.is_none());
        let e = ProcessConfig::from_env(env(&[("TOWHOM_VAPID_SUBJECT", "mailto:ops@example.org")]))
            .unwrap_err();
        assert!(e.contains("TOWHOM_VAPID_PRIVATE_KEY_FILE"), "{e}");
        let e = ProcessConfig::from_env(env(&[
            ("TOWHOM_VAPID_PRIVATE_KEY_FILE", "/nonexistent/secret-path"),
            ("TOWHOM_VAPID_SUBJECT", "mailto:ops@example.org"),
        ]))
        .unwrap_err();
        assert!(
            e.contains("TOWHOM_VAPID_PRIVATE_KEY_FILE") && !e.contains("secret-path"),
            "{e}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}

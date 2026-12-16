// SPDX-License-Identifier: AGPL-3.0-only
//! Autodiscovery for the "Other" preset and validation of manual settings (blueprint §7.2,
//! docs/architecture/providers.md#provider-presets).
//!
//! Order, first hit wins:
//! 1. the address domain is a preset's own domain ([`preset_for_domain`]) — no lookup at all;
//! 2. the domain's MX points to Google or Exchange Online ([`preset_for_mx`]) → Workspace / Microsoft 365;
//! 3. `_jmap._tcp.<domain>` SRV (RFC 8620 §2.2) → JMAP well-known on the target;
//! 4. `https://<domain>/.well-known/jmap` answers;
//! 5. RFC 6186 / RFC 8314 SRV: `_imaps` (implicit TLS) before `_imap` (STARTTLS), `_submissions` (465)
//!    before `_submission` (587);
//! 6. a guess (`imap.<domain>` 993, `smtp.<domain>` 465) that the user must confirm.
//!
//! A DNS answer is not authenticated: an SRV target outside the address domain needs the user's
//! confirmation (RFC 6186 §6), and every host still passes the `egress` SSRF guard when an adapter
//! connects. The crate does no I/O: the caller implements [`DiscoveryLookup`] (its JMAP probe must use the
//! guarded JMAP client and send no credentials). Nothing here logs the address.

use std::fmt;
use std::future::Future;

use egress::{TargetHost, parse_host};
use provider_imap::{ImapServer, Security, SmtpServer};
use provider_jmap::JmapServer;

use crate::preset::PresetId;

/// Why discovery input or manual settings were refused. Carries no host or address.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PresetError {
    /// Not an address with a DNS domain (IP literals, single labels and reserved names included).
    InvalidAddress,
    /// A host is not a valid DNS name or IP literal.
    InvalidHost,
    /// Port 0.
    InvalidPort,
    /// SMTP port 25 (relay) is never used.
    RelayPortRefused,
    /// A JMAP session URL that is not `https` without credentials.
    InvalidUrl,
    /// Neither JMAP nor an IMAP server was given.
    Incomplete,
    /// The servers do not fit the account's protocol (IMAP needs IMAP + submission and no JMAP; JMAP needs
    /// JMAP only).
    ProtocolMismatch,
    /// Stored servers that cannot be read back.
    Malformed,
}

impl PresetError {
    /// Stable code for logs and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidAddress => "preset_invalid_address",
            Self::InvalidHost => "preset_invalid_host",
            Self::InvalidPort => "preset_invalid_port",
            Self::RelayPortRefused => "preset_relay_port_refused",
            Self::InvalidUrl => "preset_invalid_url",
            Self::Incomplete => "preset_incomplete",
            Self::ProtocolMismatch => "preset_protocol_mismatch",
            Self::Malformed => "preset_malformed",
        }
    }
}

impl fmt::Display for PresetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for PresetError {}

/// One SRV answer (RFC 2782).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SrvRecord {
    /// Lower is preferred.
    pub priority: u16,
    /// Higher is preferred among equal priorities.
    pub weight: u16,
    /// Port.
    pub port: u16,
    /// Target host; `.` means the service is not offered.
    pub target: String,
}

/// The network side of discovery, implemented by the caller. Failures answer "nothing found".
pub trait DiscoveryLookup {
    /// SRV records of `name` (e.g. `_imaps._tcp.example.org`).
    fn srv(&self, name: &str) -> impl Future<Output = Vec<SrvRecord>> + Send;
    /// MX hosts of `domain`.
    fn mx(&self, domain: &str) -> impl Future<Output = Vec<String>> + Send;
    /// Whether `server` serves a JMAP session (through the guarded client, without credentials: a `401`
    /// counts as present).
    fn jmap_well_known(&self, server: &JmapServer) -> impl Future<Output = bool> + Send;
}

/// How a result was found.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DiscoverySource {
    /// The address domain belongs to a preset.
    KnownDomain,
    /// The domain's MX points to a preset's provider.
    MxRecord,
    /// An SRV record.
    Srv,
    /// The JMAP well-known URL answered.
    WellKnown,
    /// Conventional host names, not looked up.
    Guess,
}

/// What discovery found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Discovered {
    /// Use this preset's settings.
    Preset {
        /// The preset.
        id: PresetId,
        /// How it was found.
        source: DiscoverySource,
    },
    /// A JMAP server (preset `Other`).
    Jmap {
        /// Discovery start point.
        server: JmapServer,
        /// How it was found.
        source: DiscoverySource,
        /// The user must confirm the host before credentials are sent.
        confirm: bool,
    },
    /// IMAP (and submission, when found) servers (preset `Other`).
    Imap {
        /// IMAP server.
        imap: ImapServer,
        /// Submission server; `None` → ask the user or report sending as unavailable.
        smtp: Option<SmtpServer>,
        /// How it was found.
        source: DiscoverySource,
        /// The user must confirm the hosts before credentials are sent.
        confirm: bool,
    },
}

/// The ASCII (IDNA) domain of an address: after the last `@`, lower-cased, without the trailing dot.
pub fn email_domain(address: &str) -> Result<String, PresetError> {
    let address = address.trim();
    let (local, domain) = address
        .rsplit_once('@')
        .ok_or(PresetError::InvalidAddress)?;
    if local.is_empty() || domain.is_empty() || domain.starts_with('[') {
        return Err(PresetError::InvalidAddress);
    }
    if domain
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '/' || c == ':')
    {
        return Err(PresetError::InvalidAddress);
    }
    let ascii = match url::Host::parse(domain) {
        Ok(url::Host::Domain(d)) => d,
        _ => return Err(PresetError::InvalidAddress),
    };
    match parse_host(&ascii) {
        Ok(TargetHost::Name(name)) if name.contains('.') => Ok(name),
        _ => Err(PresetError::InvalidAddress),
    }
}

/// The preset whose own domain this is (exact match).
pub fn preset_for_domain(domain: &str) -> Option<PresetId> {
    PresetId::ALL
        .into_iter()
        .find(|id| id.preset().domains.contains(&domain))
}

/// Workspace or Microsoft 365 behind a custom domain, from its MX hosts.
pub fn preset_for_mx(hosts: &[String]) -> Option<PresetId> {
    hosts.iter().find_map(|h| {
        let h = h.trim().trim_end_matches('.').to_ascii_lowercase();
        if h == "smtp.google.com" || h.ends_with(".google.com") || h.ends_with(".googlemail.com") {
            Some(PresetId::GoogleWorkspace)
        } else if h.ends_with(".mail.protection.outlook.com") {
            Some(PresetId::Microsoft365)
        } else {
            None
        }
    })
}

/// Runs discovery for `address`.
pub async fn discover<L: DiscoveryLookup>(
    address: &str,
    lookup: &L,
) -> Result<Discovered, PresetError> {
    let domain = email_domain(address)?;
    if let Some(id) = preset_for_domain(&domain) {
        return Ok(Discovered::Preset {
            id,
            source: DiscoverySource::KnownDomain,
        });
    }
    if let Some(id) = preset_for_mx(&lookup.mx(&domain).await) {
        return Ok(Discovered::Preset {
            id,
            source: DiscoverySource::MxRecord,
        });
    }
    if let Some((host, port)) = best_srv(lookup.srv(&format!("_jmap._tcp.{domain}")).await) {
        let confirm = !within(&host, &domain);
        return Ok(Discovered::Jmap {
            server: JmapServer::WellKnown {
                host,
                port: Some(port),
            },
            source: DiscoverySource::Srv,
            confirm,
        });
    }
    let well_known = JmapServer::WellKnown {
        host: domain.clone(),
        port: None,
    };
    if lookup.jmap_well_known(&well_known).await {
        return Ok(Discovered::Jmap {
            server: well_known,
            source: DiscoverySource::WellKnown,
            confirm: false,
        });
    }
    let imaps = best_srv(lookup.srv(&format!("_imaps._tcp.{domain}")).await);
    let imap = best_srv(lookup.srv(&format!("_imap._tcp.{domain}")).await);
    let subs = best_srv(lookup.srv(&format!("_submissions._tcp.{domain}")).await);
    let sub = best_srv(lookup.srv(&format!("_submission._tcp.{domain}")).await);
    let imap = imaps
        .map(|(host, port)| ImapServer {
            host,
            port,
            security: Security::ImplicitTls,
        })
        .or_else(|| {
            imap.map(|(host, port)| ImapServer {
                host,
                port,
                security: Security::StartTls,
            })
        });
    let smtp = subs
        .map(|(host, port)| SmtpServer {
            host,
            port,
            security: Security::ImplicitTls,
        })
        .or_else(|| {
            sub.map(|(host, port)| SmtpServer {
                host,
                port,
                security: Security::StartTls,
            })
        })
        .filter(|s| s.port != 25);
    if let Some(imap) = imap {
        let confirm = !within(&imap.host, &domain)
            || smtp.as_ref().is_some_and(|s| !within(&s.host, &domain));
        return Ok(Discovered::Imap {
            imap,
            smtp,
            source: DiscoverySource::Srv,
            confirm,
        });
    }
    Ok(Discovered::Imap {
        imap: ImapServer::imaps(format!("imap.{domain}")),
        smtp: Some(SmtpServer::submissions(format!("smtp.{domain}"))),
        source: DiscoverySource::Guess,
        confirm: true,
    })
}

/// The preferred usable record: lowest priority, then highest weight (deterministic; no load spreading
/// for a single account). `.`, port 0, port 25 and targets that are not DNS names are dropped; a `.`
/// alone means the service is not offered.
fn best_srv(mut records: Vec<SrvRecord>) -> Option<(String, u16)> {
    if records.len() == 1 && records[0].target.trim_end_matches('.').is_empty() {
        return None;
    }
    records.sort_by_key(|r| (r.priority, std::cmp::Reverse(r.weight)));
    records.into_iter().find_map(|r| {
        if r.port == 0 || r.port == 25 {
            return None;
        }
        match parse_host(&r.target) {
            Ok(TargetHost::Name(name)) => Some((name, r.port)),
            _ => None,
        }
    })
}

/// `host` is `domain` or below it.
fn within(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|rest| rest.ends_with('.'))
}

/// Longest JMAP session URL accepted from a user.
pub const MAX_SESSION_URL_LEN: usize = 2048;

/// Settings typed by the user (preset `Other`). TLS only by construction (no plaintext mode exists).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManualSettings {
    /// IMAP server.
    pub imap: Option<ImapServer>,
    /// Submission server.
    pub smtp: Option<SmtpServer>,
    /// JMAP server.
    pub jmap: Option<JmapServer>,
}

impl ManualSettings {
    /// Checks syntax and policy before any connection: JMAP or IMAP present, valid hosts, no port 0, no
    /// SMTP port 25, an `https` session URL without credentials. The `egress` guard still checks the
    /// resolved addresses at connect time.
    pub fn validate(&self) -> Result<(), PresetError> {
        if self.jmap.is_none() && self.imap.is_none() {
            return Err(PresetError::Incomplete);
        }
        if let Some(i) = &self.imap {
            check_host_port(&i.host, i.port)?;
        }
        if let Some(s) = &self.smtp {
            check_host_port(&s.host, s.port)?;
            if s.port == 25 {
                return Err(PresetError::RelayPortRefused);
            }
        }
        match &self.jmap {
            None => {}
            Some(JmapServer::WellKnown { host, port }) => {
                check_host_port(host, port.unwrap_or(443))?;
            }
            Some(JmapServer::SessionUrl(raw)) => {
                if raw.len() > MAX_SESSION_URL_LEN {
                    return Err(PresetError::InvalidUrl);
                }
                let url = url::Url::parse(raw).map_err(|_| PresetError::InvalidUrl)?;
                if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some()
                {
                    return Err(PresetError::InvalidUrl);
                }
                let host = url.host_str().ok_or(PresetError::InvalidUrl)?;
                parse_host(host).map_err(|_| PresetError::InvalidUrl)?;
            }
        }
        Ok(())
    }
}

fn check_host_port(host: &str, port: u16) -> Result<(), PresetError> {
    parse_host(host).map_err(|_| PresetError::InvalidHost)?;
    if port == 0 {
        return Err(PresetError::InvalidPort);
    }
    Ok(())
}

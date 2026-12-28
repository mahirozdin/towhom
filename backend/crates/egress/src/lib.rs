// SPDX-License-Identifier: AGPL-3.0-only
//! `egress`: the SSRF egress guard shared by every outbound connection whose target a user (or a mail, or a
//! discovered document) chose — custom IMAP/SMTP hosts, JMAP session and discovered URLs, webhook endpoints,
//! BYOK/custom model URLs and the image proxy (blueprint §14.1, P7.04; SECURITY.md rule 6;
//! docs/security/threat-model.md).
//!
//! * **Deny rules** ([`addr`]): only globally routable unicast is reachable by default. Private, loopback,
//!   link-local, CGNAT, documentation, benchmarking and reserved ranges are denied; IPv4-mapped and NAT64
//!   spellings are classified by the IPv4 host they carry. Cloud metadata endpoints, unspecified and multicast
//!   addresses are denied under every configuration.
//! * **Self-host opt-in** ([`EgressPolicy`]): on a self-hosted deployment the operator may list networks
//!   (CIDRs) whose private addresses become reachable — and only those. The official cloud refuses such a list.
//! * **DNS rebinding** ([`EgressGuard`]): a name is resolved once per connection, *every* answer must pass
//!   (one denied answer denies the target), and the caller connects only to the [`PinnedTarget`]'s checked
//!   addresses — never by resolving the name again. Each new connection (each webhook delivery, each
//!   reconnect) resolves and checks afresh; nothing is cached. After connect the peer address is checked again.
//! * **Redirect guard** ([`EgressGuard::redirect`]): a bounded number of hops; every hop's URL passes the same
//!   scheme, host and address checks; an `https` → `http` downgrade is refused.
//!
//! Errors never carry the URL, host or address (a webhook URL can hold a secret token; I-06/I-15 logs).
//! Egress isolation at the network level (a dedicated egress path, no route to internal services) is a
//! deployment control on top of this guard, not a replacement for it.

use std::fmt;
use std::net::IpAddr;
use std::str::FromStr;

pub mod addr;
mod guard;
mod host;

pub use addr::{AddressClass, InvalidCidr, IpCidr, canonical, classify};
pub use guard::{
    DEFAULT_CONNECT_TIMEOUT, DEFAULT_CONNECT_TOTAL, DEFAULT_DNS_TIMEOUT, EgressGuard, GuardedUrl,
    MAX_CONNECTING, PinnedTarget, Resolve, SILENT_FOR, SystemResolver, notice_silence,
};
pub use host::{TargetHost, parse_host};

/// Guard result.
pub type Result<T> = std::result::Result<T, EgressError>;

/// Where the backend runs: decides whether operator-listed private networks may be opened.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Deployment {
    /// ToWhom's official cloud: no private target, ever.
    OfficialCloud,
    /// A self-hosted instance: private targets only inside networks the operator listed explicitly.
    SelfHosted,
}

/// The egress decision for one deployment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EgressPolicy {
    deployment: Deployment,
    private_allow: Vec<IpCidr>,
}

/// An operator egress configuration that is refused at start-up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigError {
    /// The official cloud never opens private targets.
    PrivateTargetsOnOfficialCloud,
    /// The entry at this index of the allow list is not a CIDR.
    InvalidCidr(usize),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PrivateTargetsOnOfficialCloud => {
                f.write_str("private egress targets are not allowed on the official cloud")
            }
            Self::InvalidCidr(i) => write!(f, "egress private allow list entry {i} is not a CIDR"),
        }
    }
}

impl std::error::Error for ConfigError {}

impl EgressPolicy {
    /// The official cloud: public addresses only.
    pub fn official_cloud() -> Self {
        Self {
            deployment: Deployment::OfficialCloud,
            private_allow: Vec::new(),
        }
    }

    /// A self-hosted instance with no private network opened (the default until the operator lists one).
    pub fn self_hosted() -> Self {
        Self {
            deployment: Deployment::SelfHosted,
            private_allow: Vec::new(),
        }
    }

    /// Builds the policy from operator configuration: the deployment and its explicit private allow list
    /// (CIDRs; empty entries ignored). A non-empty list on the official cloud is a configuration error.
    pub fn from_operator_config<S: AsRef<str>>(
        deployment: Deployment,
        private_allow: &[S],
    ) -> std::result::Result<Self, ConfigError> {
        let mut nets = Vec::new();
        for (i, entry) in private_allow.iter().enumerate() {
            let entry = entry.as_ref().trim();
            if entry.is_empty() {
                continue;
            }
            nets.push(IpCidr::from_str(entry).map_err(|_| ConfigError::InvalidCidr(i))?);
        }
        if deployment == Deployment::OfficialCloud && !nets.is_empty() {
            return Err(ConfigError::PrivateTargetsOnOfficialCloud);
        }
        Ok(Self {
            deployment,
            private_allow: nets,
        })
    }

    /// The deployment this policy belongs to.
    pub fn deployment(&self) -> Deployment {
        self.deployment
    }

    /// The operator's private allow list (empty on the official cloud).
    pub fn private_allow(&self) -> &[IpCidr] {
        &self.private_allow
    }

    /// Whether the backend may connect to `ip`.
    pub fn check_ip(&self, ip: IpAddr) -> Result<()> {
        let class = classify(ip);
        if class == AddressClass::Public {
            return Ok(());
        }
        if class.always_denied() || self.deployment == Deployment::OfficialCloud {
            return Err(EgressError::Denied(class));
        }
        if self.private_allow.iter().any(|net| net.contains(ip)) {
            Ok(())
        } else {
            Err(EgressError::Denied(class))
        }
    }
}

/// Why an outbound target was refused. Carries no URL, host or address.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EgressError {
    /// The host is not a valid DNS name or IP literal (or is a reserved name such as `localhost`).
    InvalidHost,
    /// The URL does not parse, has no host, or has no known port.
    InvalidUrl,
    /// The URL's scheme is not one the caller allows.
    SchemeNotAllowed,
    /// The URL carries a username or password.
    CredentialsInUrl,
    /// Port 0.
    InvalidPort,
    /// An address of this class is not reachable under the policy.
    Denied(AddressClass),
    /// DNS resolution failed.
    DnsFailed,
    /// DNS resolution did not finish in time.
    DnsTimeout,
    /// The name resolved to no address.
    NoAddress,
    /// No pinned address accepted a connection in time.
    ConnectFailed,
    /// More redirects than the caller allows.
    TooManyRedirects,
    /// A redirect from `https` to a non-`https` URL.
    RedirectDowngrade,
}

impl EgressError {
    /// Stable code for logs and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidHost => "egress_invalid_host",
            Self::InvalidUrl => "egress_invalid_url",
            Self::SchemeNotAllowed => "egress_scheme_not_allowed",
            Self::CredentialsInUrl => "egress_credentials_in_url",
            Self::InvalidPort => "egress_invalid_port",
            Self::Denied(_) => "egress_denied",
            Self::DnsFailed => "egress_dns_failed",
            Self::DnsTimeout => "egress_dns_timeout",
            Self::NoAddress => "egress_no_address",
            Self::ConnectFailed => "egress_connect_failed",
            Self::TooManyRedirects => "egress_too_many_redirects",
            Self::RedirectDowngrade => "egress_redirect_downgrade",
        }
    }
}

impl fmt::Display for EgressError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Denied(class) => write!(f, "{} ({class})", self.code()),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for EgressError {}

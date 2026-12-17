// SPDX-License-Identifier: AGPL-3.0-only
//! Autodiscovery for the "Other (IMAP/JMAP)" preset (P12.12; blueprint §7.2, ADR-0021,
//! docs/architecture/providers.md#provider-presets; I-03, I-04, I-10).
//!
//! `POST /v1/accounts/discovery` ([`Service::discover_account_settings`]) runs [`provider_presets::discover`] for a
//! login address on the backend: the client never looks up DNS or probes a server itself (I-03). The answer only
//! proposes settings for `POST /v1/accounts` (`servers`, P8.25): nothing is stored, logged or connected and no
//! credential is sent anywhere. The caller needs what connecting needs (`MailboxModify`) and every call counts
//! against the request quota.
//!
//! The production lookup is [`DnsDiscovery`]: SRV and MX through the operating system's DNS configuration
//! (`hickory-resolver`, each query bounded by a deadline, failures answer "nothing found"), and the JMAP well-known
//! probe as one unauthenticated `GET` through the SSRF egress guard ([`GuardedFetch::probe_status`]) with the
//! provider egress policy, no redirect followed. A DNS answer is not authenticated: hosts outside the address
//! domain (and guesses) come back with `confirm`, and every host passes the egress guard again when the worker
//! connects. The whole discovery is bounded by [`DiscoveryConfig::timeout`] (`503` past it).

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use egress::Resolve;
use hickory_resolver::TokioResolver;
use hickory_resolver::proto::rr::RData;
use provider_presets::JmapServer;
/// What discovery finds (re-exported for the façades).
pub use provider_presets::{Discovered, DiscoveryLookup, DiscoverySource, PresetError, SrvRecord};
use tenancy::authz::Permission;

use crate::accounts::MAX_EMAIL_LEN;
use crate::remote_http::GuardedFetch;
use crate::{Caller, Service, ServiceError};

/// Default bound of one whole discovery.
pub const DEFAULT_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(20);
/// Default bound of one DNS query or of the JMAP probe.
pub const DEFAULT_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
/// At most this many records of one answer are considered.
const MAX_RECORDS: usize = 32;

/// A future of [`AccountDiscovery::discover`].
pub type DiscoverFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Discovered, PresetError>> + Send + 'a>>;

/// Discovery behind the service (object-safe; production: [`LookupDiscovery`] over [`DnsDiscovery`]).
pub trait AccountDiscovery: Send + Sync {
    /// Discovers the settings of `address`.
    fn discover<'a>(&'a self, address: &'a str) -> DiscoverFuture<'a>;
}

/// [`provider_presets::discover`] over a [`DiscoveryLookup`].
pub struct LookupDiscovery<L>(pub L);

impl<L: DiscoveryLookup + Send + Sync> AccountDiscovery for LookupDiscovery<L> {
    fn discover<'a>(&'a self, address: &'a str) -> DiscoverFuture<'a> {
        Box::pin(provider_presets::discover(address, &self.0))
    }
}

/// Enables `POST /v1/accounts/discovery`.
pub struct DiscoveryConfig {
    /// The discovery.
    pub discovery: Box<dyn AccountDiscovery>,
    /// Bound of one whole discovery.
    pub timeout: Duration,
}

impl DiscoveryConfig {
    /// `discovery` with [`DEFAULT_DISCOVERY_TIMEOUT`].
    pub fn new(discovery: Box<dyn AccountDiscovery>) -> Self {
        Self {
            discovery,
            timeout: DEFAULT_DISCOVERY_TIMEOUT,
        }
    }
}

impl Service {
    /// Enables autodiscovery for the "Other" preset.
    pub fn with_discovery(mut self, config: DiscoveryConfig) -> Self {
        self.discovery = Some(std::sync::Arc::new(config));
        self
    }

    /// `POST /v1/accounts/discovery` with `Idempotency-Key: key` (presence only: nothing changes): the proposed
    /// settings for `email`. `400` for an address without a DNS domain, `503` when discovery is not enabled or
    /// does not finish in time.
    pub async fn discover_account_settings(
        &self,
        caller: &Caller,
        key: &str,
        email: &str,
    ) -> Result<Discovered, ServiceError> {
        crate::actions::validate_key(key)?;
        let auth = self.begin(caller, Permission::MailboxModify).await?;
        self.charge(&auth, None)?;
        // Nothing of the tenant is read or written: the transaction ends before any lookup.
        drop(auth);
        if email.len() > MAX_EMAIL_LEN {
            return Err(ServiceError::BadRequest(
                "email is not an address with a DNS domain",
            ));
        }
        let config = self.discovery.clone().ok_or(ServiceError::Unavailable)?;
        match tokio::time::timeout(config.timeout, config.discovery.discover(email)).await {
            Err(_) => Err(ServiceError::Unavailable),
            Ok(Ok(found)) => Ok(found),
            Ok(Err(PresetError::InvalidAddress)) => Err(ServiceError::BadRequest(
                "email is not an address with a DNS domain",
            )),
            Ok(Err(_)) => Err(ServiceError::Internal("discovery")),
        }
    }
}

/// The production [`DiscoveryLookup`]: system DNS for SRV / MX, the guarded fetch for the JMAP probe.
pub struct DnsDiscovery<R: Resolve = egress::SystemResolver> {
    resolver: TokioResolver,
    probe: GuardedFetch<R>,
    lookup_timeout: Duration,
}

impl<R: Resolve> DnsDiscovery<R> {
    /// Over the operating system's DNS configuration (`/etc/resolv.conf`); `probe` carries the provider egress
    /// policy. Fails when the DNS configuration cannot be read.
    pub fn system(probe: GuardedFetch<R>) -> Result<Self, String> {
        let resolver = TokioResolver::builder_tokio()
            .map_err(|_| "the system DNS configuration cannot be read".to_owned())?
            .build()
            .map_err(|_| "the DNS resolver cannot be built".to_owned())?;
        Ok(Self {
            resolver,
            probe,
            lookup_timeout: DEFAULT_LOOKUP_TIMEOUT,
        })
    }

    /// Bound of one DNS query or of the probe.
    pub fn with_lookup_timeout(mut self, timeout: Duration) -> Self {
        self.lookup_timeout = timeout;
        self
    }
}

/// A fully qualified query name (no search-list expansion of a user's domain).
fn fqdn(name: &str) -> String {
    if name.ends_with('.') {
        name.to_owned()
    } else {
        format!("{name}.")
    }
}

/// Whether a JMAP well-known `GET` without credentials shows a JMAP server: a session (`2xx`), a sign-in demand
/// (`401`) or a redirect to the session resource (`301`/`302`/`303`/`307`/`308`).
pub fn jmap_present(status: u16) -> bool {
    (200..300).contains(&status) || matches!(status, 301 | 302 | 303 | 307 | 308 | 401)
}

impl<R: Resolve + 'static> DiscoveryLookup for DnsDiscovery<R> {
    async fn srv(&self, name: &str) -> Vec<SrvRecord> {
        let Ok(Ok(lookup)) =
            tokio::time::timeout(self.lookup_timeout, self.resolver.srv_lookup(fqdn(name))).await
        else {
            return Vec::new();
        };
        lookup
            .answers()
            .iter()
            .filter_map(|r| match &r.data {
                RData::SRV(srv) => Some(SrvRecord {
                    priority: srv.priority,
                    weight: srv.weight,
                    port: srv.port,
                    target: srv.target.to_ascii(),
                }),
                _ => None,
            })
            .take(MAX_RECORDS)
            .collect()
    }

    async fn mx(&self, domain: &str) -> Vec<String> {
        let Ok(Ok(lookup)) =
            tokio::time::timeout(self.lookup_timeout, self.resolver.mx_lookup(fqdn(domain))).await
        else {
            return Vec::new();
        };
        lookup
            .answers()
            .iter()
            .filter_map(|r| match &r.data {
                RData::MX(mx) => Some(mx.exchange.to_ascii()),
                _ => None,
            })
            .take(MAX_RECORDS)
            .collect()
    }

    async fn jmap_well_known(&self, server: &JmapServer) -> bool {
        let url = server.start_url();
        matches!(
            tokio::time::timeout(self.lookup_timeout, self.probe.probe_status(&url, &["https"])).await,
            Ok(Ok(status)) if jmap_present(status)
        )
    }
}

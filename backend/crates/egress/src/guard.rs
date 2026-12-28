// SPDX-License-Identifier: AGPL-3.0-only
//! Resolution, pinning, connect and redirect handling.

use std::convert::Infallible;
use std::fmt;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::time::Duration;

use futures_util::stream::{FuturesUnordered, StreamExt};
use tokio::net::TcpStream;
use tokio::time::{Instant, sleep_until, timeout};
use url::Url;

use crate::host::{TargetHost, parse_host, parse_name};
use crate::{EgressError, EgressPolicy, Result};

/// Default DNS resolution deadline.
pub const DEFAULT_DNS_TIMEOUT: Duration = Duration::from_secs(5);
/// Default deadline per connect attempt.
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default deadline of [`EgressGuard::connect_ready`] for TCP over all addresses of the target (P23.06). [TARGET]
pub const DEFAULT_CONNECT_TOTAL: Duration = Duration::from_secs(12);
/// How long [`EgressGuard::connect_ready`] waits for an address before it also tries the next one (RFC 8305). [TARGET]
const NEXT_ADDRESS_AFTER: Duration = Duration::from_millis(250);
/// The same wait beside an address that accepted TCP and is not usable yet: longer, as a far server needs a while for TLS and
/// its greeting, and a second connection to it helps nobody. [TARGET]
const NEXT_BESIDE_ACCEPTED: Duration = Duration::from_secs(2);
/// The most addresses [`EgressGuard::connect_ready`] has open at the same moment: whoever owns a name decides how many it has.
pub const MAX_CONNECTING: usize = 8;
/// A connection with [`notice_silence`] whose peer's TCP says nothing for this long is lost (P23.06). [TARGET]
pub const SILENT_FOR: Duration = Duration::from_secs(20);

/// Lets the kernel end `stream` once the peer's TCP is silent for [`SILENT_FOR`], as after a cut network: a waiting connection
/// is probed, and sent data must be acknowledged. A peer that is only slow to answer still acknowledges and is not cut.
/// Best effort: without it the caller's own deadlines remain. Not for SMTP: a server may stop reading for longer while it
/// takes a large message, and a cut there leaves the outcome open.
pub fn notice_silence(stream: &TcpStream) {
    let socket = socket2::SockRef::from(stream);
    let probes = socket2::TcpKeepalive::new()
        .with_time(SILENT_FOR / 2)
        .with_interval(SILENT_FOR / 4)
        .with_retries(2);
    let _ = socket.set_tcp_keepalive(&probes);
    #[cfg(target_os = "linux")]
    let _ = socket.set_tcp_user_timeout(Some(SILENT_FOR));
}

/// A DNS resolver. The production one is [`SystemResolver`]; tests script answers (rebinding).
pub trait Resolve: Send + Sync {
    /// All addresses of `name` (a validated DNS name, never an IP literal) for `port`.
    fn lookup(
        &self,
        name: &str,
        port: u16,
    ) -> impl Future<Output = io::Result<Vec<SocketAddr>>> + Send;
}

/// The operating system's resolver (`getaddrinfo` through Tokio's blocking pool).
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemResolver;

impl Resolve for SystemResolver {
    async fn lookup(&self, name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        Ok(tokio::net::lookup_host((name, port)).await?.collect())
    }
}

/// A host whose every resolved address passed the policy. Connect only to [`PinnedTarget::addrs`]; use
/// [`PinnedTarget::host`] for TLS SNI, certificate verification and the HTTP `Host` header. Built only by
/// [`EgressGuard`], so holding one proves the check ran.
#[derive(Clone, PartialEq, Eq)]
pub struct PinnedTarget {
    host: String,
    port: u16,
    addrs: Vec<SocketAddr>,
}

impl PinnedTarget {
    /// The host as given (DNS name or IP literal text) — for SNI and certificate checks, not for resolving.
    pub fn host(&self) -> &str {
        &self.host
    }

    /// Destination port.
    pub fn port(&self) -> u16 {
        self.port
    }

    /// The checked addresses, in resolver order, deduplicated.
    pub fn addrs(&self) -> &[SocketAddr] {
        &self.addrs
    }
}

impl fmt::Debug for PinnedTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PinnedTarget")
            .field("port", &self.port)
            .field("addrs", &self.addrs.len())
            .finish_non_exhaustive()
    }
}

/// A URL that passed scheme, credential, host and address checks, with its pinned target.
#[derive(Clone, PartialEq, Eq)]
pub struct GuardedUrl {
    url: Url,
    target: PinnedTarget,
}

impl GuardedUrl {
    /// The normalized URL (WHATWG).
    pub fn url(&self) -> &Url {
        &self.url
    }

    /// Where to connect.
    pub fn target(&self) -> &PinnedTarget {
        &self.target
    }
}

impl fmt::Debug for GuardedUrl {
    /// Scheme only: path and query can hold a secret (webhook tokens).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GuardedUrl")
            .field("scheme", &self.url.scheme())
            .field("target", &self.target)
            .finish()
    }
}

/// The SSRF egress guard: policy + resolver + deadlines.
#[derive(Clone, Debug)]
pub struct EgressGuard<R = SystemResolver> {
    policy: EgressPolicy,
    resolver: R,
    dns_timeout: Duration,
    connect_timeout: Duration,
    connect_total: Duration,
}

impl EgressGuard<SystemResolver> {
    /// A guard over the system resolver with the default deadlines.
    pub fn new(policy: EgressPolicy) -> Self {
        Self::with_resolver(policy, SystemResolver)
    }
}

impl<R: Resolve> EgressGuard<R> {
    /// A guard over `resolver` with the default deadlines.
    pub fn with_resolver(policy: EgressPolicy, resolver: R) -> Self {
        Self {
            policy,
            resolver,
            dns_timeout: DEFAULT_DNS_TIMEOUT,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            connect_total: DEFAULT_CONNECT_TOTAL,
        }
    }

    /// Replaces the DNS and per-attempt connect deadlines.
    pub fn with_timeouts(mut self, dns: Duration, connect: Duration) -> Self {
        self.dns_timeout = dns;
        self.connect_timeout = connect;
        self
    }

    /// Replaces the TCP deadline of [`Self::connect_ready`] over all addresses.
    pub fn with_connect_total(mut self, total: Duration) -> Self {
        self.connect_total = total;
        self
    }

    /// The policy in force.
    pub fn policy(&self) -> &EgressPolicy {
        &self.policy
    }

    /// The resolver.
    pub fn resolver(&self) -> &R {
        &self.resolver
    }

    /// Checks a user-supplied `host` and `port` (IMAP/SMTP server): resolves a name now and pins the
    /// answers. Call once per connection; never cache the result across connections.
    pub async fn resolve_host(&self, host: &str, port: u16) -> Result<PinnedTarget> {
        let target = parse_host(host)?;
        self.pin(target, port).await
    }

    /// Checks a URL (JMAP session or discovered URL, webhook, BYOK endpoint, image): scheme in `schemes`,
    /// no credentials, a valid host, a known port, and every resolved address allowed.
    pub async fn resolve_url(&self, url: &str, schemes: &[&str]) -> Result<GuardedUrl> {
        let url = Url::parse(url.trim()).map_err(|_| EgressError::InvalidUrl)?;
        self.check_url(url, schemes).await
    }

    /// Follows one redirect from `from` to its `Location` value (absolute or relative). `hops_taken` counts
    /// the redirects already followed in this request chain; more than `max_hops` is refused. The new URL is
    /// resolved and checked afresh; leaving `https` is refused.
    pub async fn redirect(
        &self,
        from: &GuardedUrl,
        location: &str,
        hops_taken: u32,
        max_hops: u32,
        schemes: &[&str],
    ) -> Result<GuardedUrl> {
        if hops_taken >= max_hops {
            return Err(EgressError::TooManyRedirects);
        }
        let next = from
            .url
            .join(location.trim())
            .map_err(|_| EgressError::InvalidUrl)?;
        if from.url.scheme() == "https" && next.scheme() != "https" {
            return Err(EgressError::RedirectDowngrade);
        }
        self.check_url(next, schemes).await
    }

    /// A TCP connection to `target` alone, for a protocol without TLS (plain `http`). An address that accepts TCP is not yet
    /// one that works: a caller that sets TLS up must do that inside [`Self::connect_ready`].
    pub async fn connect(&self, target: &PinnedTarget) -> Result<TcpStream> {
        let plain = |tcp| std::future::ready(Ok::<_, Infallible>(tcp));
        self.connect_ready(target, plain).await.map(|Ok(tcp)| tcp)
    }

    /// Connects to `target` and returns the first address that `make_ready` makes usable: the TLS handshake with its
    /// certificate check, and what the protocol does before it says who the user is. `make_ready` runs once per accepted
    /// address, side by side, and the losers are dropped, so it must send no credential and no request.
    ///
    /// Each address is re-checked against the policy before the attempt and the peer address after it. The next address is
    /// tried once one before it failed or they are silent for a moment, and those go on beside it: each keeps its whole
    /// connect deadline, and silent ones do not add up (P23.06). At most [`MAX_CONNECTING`] are open at once. The total
    /// deadline is for TCP; the caller bounds `make_ready`.
    ///
    /// The inner error is the one of `make_ready` for the first address, in resolver order, that accepted, when no address
    /// became usable.
    pub async fn connect_ready<T, E, F>(
        &self,
        target: &PinnedTarget,
        make_ready: impl Fn(TcpStream) -> F,
    ) -> Result<std::result::Result<T, E>>
    where
        F: Future<Output = std::result::Result<T, E>>,
    {
        let end = Instant::now() + self.connect_total;
        let gaps = u32::try_from(target.addrs.len().saturating_sub(1)).unwrap_or(u32::MAX);
        let spare = self.connect_total.saturating_sub(self.connect_timeout);
        let step = NEXT_ADDRESS_AFTER.min(spare / gaps.max(1));
        let mut to_try = target.addrs.iter().copied().enumerate().peekable();
        let mut next_at = Instant::now();
        // Dropping these ends the attempts still open.
        let mut connecting = FuturesUnordered::new();
        let mut accepted = FuturesUnordered::new();
        let mut unusable: Option<(usize, E)> = None;
        loop {
            let more = to_try.peek().is_some();
            if connecting.is_empty() && accepted.is_empty() && !more {
                return unusable.map_or(Err(EgressError::ConnectFailed), |(_, e)| Ok(Err(e)));
            }
            let room = connecting.len() + accepted.len() < MAX_CONNECTING;
            tokio::select! {
                biased;
                Some((nth, ready)) = accepted.next() => match ready {
                    Ok(usable) => return Ok(Ok(usable)),
                    Err(e) => {
                        if unusable.as_ref().is_none_or(|(first, _)| nth < *first) {
                            unusable = Some((nth, e));
                        }
                        next_at = Instant::now();
                    }
                },
                Some((nth, addr, tcp)) = connecting.next() => {
                    let Some(tcp): Option<TcpStream> = tcp else {
                        next_at = Instant::now();
                        continue;
                    };
                    let peer = tcp.peer_addr().map_err(|_| EgressError::ConnectFailed)?;
                    if peer != addr {
                        return Err(EgressError::ConnectFailed);
                    }
                    self.policy.check_ip(peer.ip())?;
                    let ready = make_ready(tcp);
                    accepted.push(async move { (nth, ready.await) });
                    next_at = Instant::now() + NEXT_BESIDE_ACCEPTED;
                }
                () = sleep_until(end), if more || !connecting.is_empty() => {
                    connecting.clear();
                    to_try.by_ref().for_each(drop);
                }
                () = sleep_until(next_at), if more && room => {
                    let Some((nth, addr)) = to_try.next() else { continue };
                    self.policy.check_ip(addr.ip())?;
                    let attempt = timeout(self.connect_timeout, TcpStream::connect(addr));
                    connecting.push(async move { (nth, addr, attempt.await.ok().and_then(io::Result::ok)) });
                    next_at = Instant::now() + step;
                }
            }
        }
    }

    async fn check_url(&self, url: Url, schemes: &[&str]) -> Result<GuardedUrl> {
        if !schemes.contains(&url.scheme()) {
            return Err(EgressError::SchemeNotAllowed);
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(EgressError::CredentialsInUrl);
        }
        let host = match url.host() {
            Some(url::Host::Ipv4(v4)) => TargetHost::Ip(v4.into()),
            Some(url::Host::Ipv6(v6)) => TargetHost::Ip(v6.into()),
            Some(url::Host::Domain(name)) => TargetHost::Name(parse_name(name)?),
            None => return Err(EgressError::InvalidUrl),
        };
        let port = url.port_or_known_default().ok_or(EgressError::InvalidUrl)?;
        let target = self.pin(host, port).await?;
        Ok(GuardedUrl { url, target })
    }

    async fn pin(&self, host: TargetHost, port: u16) -> Result<PinnedTarget> {
        if port == 0 {
            return Err(EgressError::InvalidPort);
        }
        let (text, addrs) = match host {
            TargetHost::Ip(ip) => (ip.to_string(), vec![SocketAddr::new(ip, port)]),
            TargetHost::Name(name) => {
                let answers =
                    tokio::time::timeout(self.dns_timeout, self.resolver.lookup(&name, port))
                        .await
                        .map_err(|_| EgressError::DnsTimeout)?
                        .map_err(|_| EgressError::DnsFailed)?;
                (name, answers)
            }
        };
        let mut pinned: Vec<SocketAddr> = Vec::with_capacity(addrs.len());
        for addr in addrs {
            // One denied answer denies the whole target: a rebinding resolver mixes a public decoy with
            // the internal address and lets the client's address selection pick.
            self.policy.check_ip(addr.ip())?;
            let addr = SocketAddr::new(addr.ip(), port);
            if !pinned.contains(&addr) {
                pinned.push(addr);
            }
        }
        if pinned.is_empty() {
            return Err(EgressError::NoAddress);
        }
        Ok(PinnedTarget {
            host: text,
            port,
            addrs: pinned,
        })
    }
}

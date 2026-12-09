// SPDX-License-Identifier: AGPL-3.0-only
//! Host syntax: a user-supplied host is an IP literal or a DNS name in LDH form, nothing in between.
//!
//! Resolvers accept far more than DNS names (`2130706433`, `0x7f.1`, `127.1` all mean `127.0.0.1` to
//! `getaddrinfo`), so anything that only a resolver would read as an address is refused before resolution.
//! The resolved addresses are checked anyway; this closes the gap where a check and a connect could read
//! the same string differently.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::{EgressError, Result};

/// A validated target host.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum TargetHost {
    /// An IP literal (IPv6 given with or without brackets, no zone index).
    Ip(IpAddr),
    /// A lowercase ASCII DNS name without the trailing dot.
    Name(String),
}

/// Parses a user-supplied host (mail server, JMAP or webhook host).
pub fn parse_host(input: &str) -> Result<TargetHost> {
    let s = input.trim();
    if let Some(inner) = s.strip_prefix('[').and_then(|r| r.strip_suffix(']')) {
        return inner
            .parse::<Ipv6Addr>()
            .map(|ip| TargetHost::Ip(IpAddr::V6(ip)))
            .map_err(|_| EgressError::InvalidHost);
    }
    if let Ok(v4) = s.parse::<Ipv4Addr>() {
        return Ok(TargetHost::Ip(IpAddr::V4(v4)));
    }
    if let Ok(v6) = s.parse::<Ipv6Addr>() {
        return Ok(TargetHost::Ip(IpAddr::V6(v6)));
    }
    parse_name(s).map(TargetHost::Name)
}

/// Validates a DNS name (as produced by the WHATWG URL parser or typed by a user).
pub(crate) fn parse_name(s: &str) -> Result<String> {
    let name = s.strip_suffix('.').unwrap_or(s);
    if name.is_empty() || name.len() > 253 || !name.is_ascii() {
        return Err(EgressError::InvalidHost);
    }
    let name = name.to_ascii_lowercase();
    let labels: Vec<&str> = name.split('.').collect();
    for label in &labels {
        let ok = !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !ok {
            return Err(EgressError::InvalidHost);
        }
    }
    // A numeric or 0x-hex last label makes a resolver (and the WHATWG URL parser) read the name as IPv4.
    let last = labels[labels.len() - 1];
    let hex = last
        .strip_prefix("0x")
        .is_some_and(|h| h.bytes().all(|b| b.is_ascii_hexdigit()));
    if last.bytes().all(|b| b.is_ascii_digit()) || hex {
        return Err(EgressError::InvalidHost);
    }
    // RFC 6761: `localhost` names resolve to loopback without asking DNS.
    if name == "localhost" || name.ends_with(".localhost") {
        return Err(EgressError::InvalidHost);
    }
    Ok(name)
}

// SPDX-License-Identifier: AGPL-3.0-only
//! Address classification (blueprint §14.1: deny private and metadata networks) and operator CIDRs.
//!
//! Every IP the backend would connect to on behalf of user input is classified here first. Only
//! [`AddressClass::Public`] is reachable by default; IPv4-mapped (`::ffff:a.b.c.d`) and well-known NAT64
//! (`64:ff9b::/96`) addresses are classified by the IPv4 address they carry, so an IPv6 spelling of a private
//! address is the same private address. Sources: IANA IPv4/IPv6 special-purpose address registries
//! (RFC 6890 and its updates) and the cloud instance-metadata endpoints.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::str::FromStr;

/// What an address is, for the egress decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AddressClass {
    /// Globally routable unicast: the only class reachable without operator configuration.
    Public,
    /// Cloud instance-metadata endpoints (`169.254.169.254`, `fd00:ec2::254`, …): never reachable.
    Metadata,
    /// `0.0.0.0/8`, `::`: never reachable (on many stacks `0.0.0.0` means "this host").
    Unspecified,
    /// `224.0.0.0/4`, `ff00::/8`: never reachable.
    Multicast,
    /// `127.0.0.0/8`, `::1`.
    Loopback,
    /// RFC 1918, unique-local `fc00::/7`, deprecated site-local `fec0::/10`, local-use NAT64 `64:ff9b:1::/48`.
    Private,
    /// Carrier-grade NAT `100.64.0.0/10` (also used inside cloud networks).
    SharedAddressSpace,
    /// `169.254.0.0/16`, `fe80::/10`.
    LinkLocal,
    /// Documentation ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`, `3fff::/20`).
    Documentation,
    /// Benchmarking (`198.18.0.0/15`, `2001:2::/48`).
    Benchmarking,
    /// Everything else that is not global unicast: IETF protocol assignments, 6to4/Teredo, `240.0.0.0/4`,
    /// broadcast, discard-only, IPv4-compatible IPv6, anything outside `2000::/3`.
    Reserved,
}

impl AddressClass {
    /// Classes no configuration can open (metadata, unspecified, multicast).
    pub fn always_denied(self) -> bool {
        matches!(self, Self::Metadata | Self::Unspecified | Self::Multicast)
    }

    /// Stable lowercase code for logs and errors (never the address itself).
    pub fn code(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Metadata => "metadata",
            Self::Unspecified => "unspecified",
            Self::Multicast => "multicast",
            Self::Loopback => "loopback",
            Self::Private => "private",
            Self::SharedAddressSpace => "shared_address_space",
            Self::LinkLocal => "link_local",
            Self::Documentation => "documentation",
            Self::Benchmarking => "benchmarking",
            Self::Reserved => "reserved",
        }
    }
}

impl fmt::Display for AddressClass {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

/// Known cloud instance-metadata and link-local service addresses (AWS IMDS/ECS/DNS/NTP, GCP, Azure,
/// OpenStack, DigitalOcean share `169.254.169.254`; Alibaba `100.100.100.200`; Oracle `192.0.0.192`).
const METADATA_V4: &[Ipv4Addr] = &[
    Ipv4Addr::new(169, 254, 169, 254),
    Ipv4Addr::new(169, 254, 170, 2),
    Ipv4Addr::new(169, 254, 169, 253),
    Ipv4Addr::new(169, 254, 169, 123),
    Ipv4Addr::new(100, 100, 100, 200),
    Ipv4Addr::new(192, 0, 0, 192),
];
const METADATA_V6: &[Ipv6Addr] = &[
    Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254),
    Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0253),
    Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0123),
];

/// The address the deny rules and operator CIDRs are applied to: an IPv4-mapped IPv6 address is its IPv4
/// address (the kernel connects to exactly that IPv4 host).
pub fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    }
}

/// Classifies `ip` (after [`canonical`]).
pub fn classify(ip: IpAddr) -> AddressClass {
    match canonical(ip) {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => classify_v6(v6),
    }
}

fn in4(ip: Ipv4Addr, net: [u8; 4], prefix: u32) -> bool {
    let mask = if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    };
    (u32::from(ip) & mask) == (u32::from(Ipv4Addr::from(net)) & mask)
}

fn in6(ip: Ipv6Addr, net: Ipv6Addr, prefix: u32) -> bool {
    let mask = if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    };
    (u128::from(ip) & mask) == (u128::from(net) & mask)
}

fn classify_v4(ip: Ipv4Addr) -> AddressClass {
    use AddressClass::*;
    if METADATA_V4.contains(&ip) {
        return Metadata;
    }
    let rules: &[([u8; 4], u32, AddressClass)] = &[
        ([0, 0, 0, 0], 8, Unspecified),
        ([10, 0, 0, 0], 8, Private),
        ([100, 64, 0, 0], 10, SharedAddressSpace),
        ([127, 0, 0, 0], 8, Loopback),
        ([169, 254, 0, 0], 16, LinkLocal),
        ([172, 16, 0, 0], 12, Private),
        ([192, 0, 0, 0], 24, Reserved),
        ([192, 0, 2, 0], 24, Documentation),
        ([192, 88, 99, 0], 24, Reserved),
        ([192, 168, 0, 0], 16, Private),
        ([198, 18, 0, 0], 15, Benchmarking),
        ([198, 51, 100, 0], 24, Documentation),
        ([203, 0, 113, 0], 24, Documentation),
        ([224, 0, 0, 0], 4, Multicast),
        ([240, 0, 0, 0], 4, Reserved), // includes 255.255.255.255
    ];
    rules
        .iter()
        .find(|(net, prefix, _)| in4(ip, *net, *prefix))
        .map_or(Public, |(_, _, class)| *class)
}

fn classify_v6(ip: Ipv6Addr) -> AddressClass {
    use AddressClass::*;
    if METADATA_V6.contains(&ip) {
        return Metadata;
    }
    if ip.is_unspecified() {
        return Unspecified;
    }
    if ip.is_loopback() {
        return Loopback;
    }
    let s = ip.segments();
    // Well-known NAT64 prefix: the address stands for the IPv4 host it embeds.
    if in6(ip, Ipv6Addr::new(0x64, 0xff9b, 0, 0, 0, 0, 0, 0), 96) {
        let embedded = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
        return classify_v4(embedded);
    }
    let rules: &[(Ipv6Addr, u32, AddressClass)] = &[
        (Ipv6Addr::new(0, 0, 0, 0, 0, 0, 0, 0), 96, Reserved), // IPv4-compatible (deprecated)
        (Ipv6Addr::new(0x64, 0xff9b, 1, 0, 0, 0, 0, 0), 48, Private), // local-use NAT64
        (Ipv6Addr::new(0x100, 0, 0, 0, 0, 0, 0, 0), 64, Reserved), // discard-only
        (
            Ipv6Addr::new(0x2001, 0x2, 0, 0, 0, 0, 0, 0),
            48,
            Benchmarking,
        ),
        (
            Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 0),
            32,
            Documentation,
        ),
        (Ipv6Addr::new(0x2001, 0, 0, 0, 0, 0, 0, 0), 23, Reserved), // IETF protocol assignments, Teredo
        (Ipv6Addr::new(0x2002, 0, 0, 0, 0, 0, 0, 0), 16, Reserved), // 6to4
        (
            Ipv6Addr::new(0x3fff, 0, 0, 0, 0, 0, 0, 0),
            20,
            Documentation,
        ),
        (Ipv6Addr::new(0x5f00, 0, 0, 0, 0, 0, 0, 0), 16, Reserved), // SRv6 SIDs
        (Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 0), 7, Private),
        (Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 0), 10, LinkLocal),
        (Ipv6Addr::new(0xfec0, 0, 0, 0, 0, 0, 0, 0), 10, Private), // deprecated site-local
        (Ipv6Addr::new(0xff00, 0, 0, 0, 0, 0, 0, 0), 8, Multicast),
    ];
    if let Some((_, _, class)) = rules.iter().find(|(net, p, _)| in6(ip, *net, *p)) {
        return *class;
    }
    // Global unicast is 2000::/3; everything else is unassigned or special.
    if in6(ip, Ipv6Addr::new(0x2000, 0, 0, 0, 0, 0, 0, 0), 3) {
        Public
    } else {
        Reserved
    }
}

/// An operator-configured network (`10.0.0.0/8`, `fd12:3456::/48`, or a single address).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct IpCidr {
    network: IpAddr,
    prefix: u8,
}

/// A CIDR string that does not parse.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidCidr;

impl fmt::Display for InvalidCidr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("invalid CIDR")
    }
}

impl std::error::Error for InvalidCidr {}

impl IpCidr {
    /// Whether `ip` (after [`canonical`]) lies in this network.
    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.network, canonical(ip)) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let o = net.octets();
                in4(ip, o, u32::from(self.prefix))
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => in6(ip, net, u32::from(self.prefix)),
            _ => false,
        }
    }

    /// Prefix length.
    pub fn prefix(&self) -> u8 {
        self.prefix
    }
}

impl FromStr for IpCidr {
    type Err = InvalidCidr;

    /// `addr/prefix` or a bare address (a host route). Host bits must be zero, so a typo such as
    /// `10.0.0.1/8` is refused instead of silently widening to `10.0.0.0/8`.
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let s = s.trim();
        let (addr, prefix) = match s.split_once('/') {
            Some((a, p)) => {
                if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) || p.len() > 3 {
                    return Err(InvalidCidr);
                }
                (a, Some(p.parse::<u8>().map_err(|_| InvalidCidr)?))
            }
            None => (s, None),
        };
        let parsed: IpAddr = addr.parse().map_err(|_| InvalidCidr)?;
        let parsed_max = if parsed.is_ipv4() { 32 } else { 128 };
        let mut prefix = prefix.unwrap_or(parsed_max);
        if prefix > parsed_max {
            return Err(InvalidCidr);
        }
        // An IPv4-mapped network (`::ffff:10.0.0.0/104`) is its IPv4 network (`10.0.0.0/8`), matching how
        // addresses are compared ([`canonical`]); a mapped prefix shorter than /96 is refused.
        let network = canonical(parsed);
        if network.is_ipv4() && parsed.is_ipv6() {
            prefix = prefix.checked_sub(96).ok_or(InvalidCidr)?;
        }
        let cidr = IpCidr { network, prefix };
        let host_bits_zero = match network {
            IpAddr::V4(v4) => {
                let mask = if prefix == 0 {
                    0
                } else {
                    u32::MAX << (32 - u32::from(prefix))
                };
                u32::from(v4) & !mask == 0
            }
            IpAddr::V6(v6) => {
                let mask = if prefix == 0 {
                    0
                } else {
                    u128::MAX << (128 - u32::from(prefix))
                };
                u128::from(v6) & !mask == 0
            }
        };
        if host_bits_zero {
            Ok(cidr)
        } else {
            Err(InvalidCidr)
        }
    }
}

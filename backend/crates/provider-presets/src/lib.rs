// SPDX-License-Identifier: AGPL-3.0-only
//! `provider-presets`: per-provider configuration and quirks (blueprint §7.2, ADR-0009,
//! docs/architecture/providers.md#provider-presets).
//!
//! * [`preset`]: the §7.2 table as data: protocol and TLS-only endpoints, MVP auth method, OAuth provider,
//!   limits (each tagged with where the number comes from), archive map, launch status and quirks, plus the
//!   capability overlay ([`Preset::refine`]) that fills in what a server cannot advertise and never adds a
//!   capability the server lacks.
//! * [`discovery`]: the "Other" path: address domain → known preset, MX of a known host, `_jmap._tcp` SRV,
//!   JMAP well-known, RFC 6186/8314 SRV, then a guess the user must confirm; manual settings validation.
//!   The crate does no I/O itself: the caller's [`DiscoveryLookup`] answers DNS and the well-known probe,
//!   and every host still passes the `egress` guard when an adapter connects (I-03, SSRF rule).
//!
//! Provider names and notes are not user-facing strings here: the client maps [`PresetId::key`] and
//! [`Quirk`] to localized text (I-14).

//! * [`servers`]: servers the user names for a per-server preset (P8.25): protocol fit and the stored form the
//!   backend keeps field-encrypted with the account.

pub mod discovery;
pub mod preset;
pub mod servers;

pub use discovery::{
    Discovered, DiscoveryLookup, DiscoverySource, MAX_SESSION_URL_LEN, ManualSettings, PresetError,
    SrvRecord, discover, email_domain, preset_for_domain, preset_for_mx,
};
pub use preset::{
    ArchiveMap, AuthPolicy, DEFAULT_IMAP_CONNECTIONS, Endpoint, JmapEndpoint, LaunchStatus, Limit,
    LimitSource, OAuthProvider, Preset, PresetId, PresetLimits, Protocol, Quirk, Transport,
};
/// The server types of [`ManualSettings`], so callers name servers without depending on the adapters.
pub use provider_imap::{ImapServer, Security, SmtpServer};
pub use provider_jmap::JmapServer;

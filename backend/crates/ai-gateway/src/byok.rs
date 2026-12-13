// SPDX-License-Identifier: AGPL-3.0-only
//! BYOK — bring your own model key (P13.04; blueprint §11.1, D-21; ADR-0005, ADR-0012; E13).
//!
//! The member's own provider key is free on every plan and never consumes credits: BYOK models carry no price
//! (the registry refuses a priced BYOK entry) and the router costs them 0. This module holds the request-side
//! checks the service runs before a key reaches the vault (`storage::vault::byok`):
//!
//! * [`validate_provider`] — a provider ID of the registry's shape;
//! * [`validate_api_key`] — 8–4096 visible ASCII characters (no space or control character: the key goes into an
//!   HTTP header, so CR/LF can never smuggle another header);
//! * [`ByokConsent::validate`] — explicit consent to send the selected mail context to that provider, bound to
//!   the version of the consent text the member saw; no consent, no key;
//! * [`validate_base_url`] — the optional custom endpoint's shape (`https` only, no credentials, no fragment,
//!   bounded). The SSRF egress guard then resolves and checks the target before the key is stored and again
//!   before every connection (DNS rebinding).
//!
//! Errors are content-free codes: neither the key nor the URL is ever echoed.

use std::collections::BTreeSet;
use std::fmt;

/// Shortest key accepted.
pub const MIN_API_KEY_LEN: usize = 8;
/// Longest key accepted.
pub const MAX_API_KEY_LEN: usize = 4096;
/// Longest provider ID.
pub const MAX_PROVIDER_LEN: usize = 64;
/// Longest custom base URL.
pub const MAX_BASE_URL_LEN: usize = 2048;
/// Longest consent version token.
pub const MAX_CONSENT_VERSION_LEN: usize = 64;

/// Why a BYOK request is refused. Carries no key, URL or provider text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ByokError {
    /// The provider ID is not `[a-z0-9][a-z0-9._-]{0,63}`.
    InvalidProvider,
    /// The key is empty, too short or long, or holds a space or control character.
    InvalidKey,
    /// The member did not give explicit consent.
    ConsentRequired,
    /// The consent version is not `[A-Za-z0-9._-]{1,64}`.
    InvalidConsentVersion,
    /// The custom URL is not an `https` URL without credentials or fragment, or is too long.
    InvalidUrl,
}

impl ByokError {
    /// Stable code for API errors and logs.
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidProvider => "byok_invalid_provider",
            Self::InvalidKey => "byok_invalid_key",
            Self::ConsentRequired => "byok_consent_required",
            Self::InvalidConsentVersion => "byok_invalid_consent_version",
            Self::InvalidUrl => "byok_invalid_url",
        }
    }
}

impl fmt::Display for ByokError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for ByokError {}

/// Checks a provider ID.
pub fn validate_provider(provider: &str) -> Result<(), ByokError> {
    let b = provider.as_bytes();
    let ok = (1..=MAX_PROVIDER_LEN).contains(&b.len())
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
        });
    if ok {
        Ok(())
    } else {
        Err(ByokError::InvalidProvider)
    }
}

/// Checks an API key's shape (never its value against anything).
pub fn validate_api_key(key: &[u8]) -> Result<(), ByokError> {
    let ok = (MIN_API_KEY_LEN..=MAX_API_KEY_LEN).contains(&key.len())
        && key.iter().all(|c| (0x21..=0x7e).contains(c));
    if ok {
        Ok(())
    } else {
        Err(ByokError::InvalidKey)
    }
}

/// Checks a custom base URL's shape: `https://`, a host, no userinfo, no fragment, no whitespace or control
/// character, at most [`MAX_BASE_URL_LEN`] bytes. The target itself is the egress guard's job.
pub fn validate_base_url(url: &str) -> Result<(), ByokError> {
    let rest = url.strip_prefix("https://").ok_or(ByokError::InvalidUrl)?;
    let authority = rest.split(['/', '?']).next().unwrap_or_default();
    let ok = url.len() <= MAX_BASE_URL_LEN
        && !authority.is_empty()
        && !authority.contains('@')
        && !url.contains('#')
        && !url.contains('\\')
        && url.bytes().all(|c| (0x21..=0x7e).contains(&c));
    if ok {
        Ok(())
    } else {
        Err(ByokError::InvalidUrl)
    }
}

/// The member's explicit consent to send selected mail context to the provider of their own key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ByokConsent {
    /// The member ticked the consent (never defaulted).
    pub accepted: bool,
    /// Version of the consent text the member was shown.
    pub version: String,
}

impl ByokConsent {
    /// `Ok` only for an accepted consent with a valid version token.
    pub fn validate(&self) -> Result<(), ByokError> {
        if !self.accepted {
            return Err(ByokError::ConsentRequired);
        }
        let v = self.version.as_bytes();
        let ok = (1..=MAX_CONSENT_VERSION_LEN).contains(&v.len())
            && v.iter()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'));
        if ok {
            Ok(())
        } else {
            Err(ByokError::InvalidConsentVersion)
        }
    }
}

/// The providers the caller holds a stored key for: a BYOK model is eligible only then
/// ([`crate::router::route_with_byok_keys`]).
pub type ByokProviders = BTreeSet<String>;

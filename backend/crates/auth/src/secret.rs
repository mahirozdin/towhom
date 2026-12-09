// SPDX-License-Identifier: AGPL-3.0-only
//! Bearer secrets (access tokens, refresh tokens, one-time codes, PKCE verifiers, OIDC state and nonce).
//!
//! A [`Secret`] is 256 bits from the operating system's CSPRNG, base64url without padding behind a short type
//! prefix. It is zeroized on drop and `Debug` never prints it, so it cannot end up in a log line, an error or an
//! audit event by accident (credentials rule "Never"). The database keeps only [`token_hash`] (SHA-256): the tokens
//! are high-entropy random values, so an unkeyed hash is enough to make a leaked table useless.

use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

/// Randomness was unavailable; nothing is issued (fail closed).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RandomnessUnavailable;

impl fmt::Display for RandomnessUnavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("operating-system randomness unavailable")
    }
}

impl std::error::Error for RandomnessUnavailable {}

/// A bearer secret. Zeroized on drop, redacted in `Debug`, compared in constant time.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(Zeroizing<String>);

impl Secret {
    /// A fresh 256-bit secret, `prefix` followed by 43 base64url characters.
    pub fn generate(prefix: &str) -> Result<Self, RandomnessUnavailable> {
        let mut bytes = Zeroizing::new([0u8; 32]);
        getrandom::fill(&mut *bytes).map_err(|_| RandomnessUnavailable)?;
        let mut s = Zeroizing::new(String::with_capacity(prefix.len() + 43));
        s.push_str(prefix);
        URL_SAFE_NO_PAD.encode_string(bytes.as_slice(), &mut s);
        Ok(Self(s))
    }

    /// Wraps a value a client presented (it is then treated like any other secret).
    pub fn from_presented(value: impl Into<String>) -> Self {
        Self(Zeroizing::new(value.into()))
    }

    /// The secret itself, for the one place that must send it (a response body, a redirect parameter).
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// SHA-256 of the secret, the only form the database stores.
    pub fn hash(&self) -> [u8; 32] {
        token_hash(&self.0)
    }

    /// Constant-time equality with a presented value.
    pub fn matches(&self, presented: &str) -> bool {
        ct_eq(self.0.as_bytes(), presented.as_bytes())
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

/// SHA-256 of a token.
pub fn token_hash(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

/// Constant-time byte equality (length is not secret).
pub(crate) fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let diff = a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y));
    std::hint::black_box(diff) == 0
}

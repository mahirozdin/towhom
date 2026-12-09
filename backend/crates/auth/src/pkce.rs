// SPDX-License-Identifier: AGPL-3.0-only
//! PKCE (RFC 7636), S256 only: OAuth 2.1 drops `plain`, and so does ToWhom on both legs of the login — the
//! backend towards the identity provider and the client towards the backend.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};

use crate::secret::{RandomnessUnavailable, Secret, ct_eq};

/// The only accepted `code_challenge_method`.
pub const METHOD: &str = "S256";

/// A fresh code verifier: 43 characters of the unreserved set (256 bits of entropy).
pub fn generate_verifier() -> Result<Secret, RandomnessUnavailable> {
    Secret::generate("")
}

/// Whether `verifier` has the RFC 7636 §4.1 shape: 43–128 characters of `[A-Za-z0-9-._~]`.
pub fn is_valid_verifier(verifier: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

/// Whether `challenge` has the shape of an S256 challenge: 43 base64url characters (a SHA-256 digest).
pub fn is_valid_challenge(challenge: &str) -> bool {
    challenge.len() == 43
        && challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// `BASE64URL(SHA256(ASCII(verifier)))`.
pub fn challenge_s256(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Whether `verifier` is well formed and hashes to `challenge` (constant-time comparison).
pub fn verify_s256(verifier: &str, challenge: &str) -> bool {
    is_valid_verifier(verifier) && ct_eq(challenge_s256(verifier).as_bytes(), challenge.as_bytes())
}

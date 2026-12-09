// SPDX-License-Identifier: AGPL-3.0-only
//! Signed, tenant-bound change-feed cursors (P5.11; ADR-0006, I-09).
//!
//! A cursor is opaque to the client: base64url (no padding) of
//! `version (1) | key id (1) | organization (16) | mailbox account (16) | change_seq (8, big endian) | tag (32)`,
//! where the tag is HMAC-SHA256 under the key named by the key id over the domain separator
//! [`MAC_CONTEXT`] and the preceding bytes. Verification checks the tag in constant time, then that the cursor
//! was issued for the caller's organization **and** the requested account; a cursor of another tenant or account,
//! a forged or truncated one, or one under a retired key is refused. Every refusal maps to the same API answer
//! (`cursor_expired`, 410: take a fresh snapshot), so a refusal never tells a caller whether another tenant's
//! account exists.
//!
//! Keys rotate: the [`CursorKeyring`] signs with its current key and still verifies its previous keys, so issued
//! cursors stay valid until the previous key is removed.

use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::error::{ApiError, ApiErrorCode};
use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use zeroize::Zeroizing;

/// Domain separator of the cursor tag.
pub const MAC_CONTEXT: &[u8] = b"towhom.change-cursor.v1";
const VERSION: u8 = 1;
const BODY_LEN: usize = 1 + 1 + 16 + 16 + 8;
const TAG_LEN: usize = 32;

type HmacSha256 = Hmac<Sha256>;

/// One cursor signing key (32 random bytes) with its key ID.
pub struct CursorKey {
    id: u8,
    secret: Zeroizing<[u8; 32]>,
}

impl CursorKey {
    /// A key with ID `id` and secret bytes `secret` (from the secret store).
    pub fn new(id: u8, secret: [u8; 32]) -> Self {
        CursorKey {
            id,
            secret: Zeroizing::new(secret),
        }
    }

    /// A fresh random key with ID `id`.
    pub fn generate(id: u8) -> Result<Self, CursorError> {
        let mut secret = [0u8; 32];
        getrandom_fill(&mut secret)?;
        Ok(CursorKey::new(id, secret))
    }

    /// The key ID carried in each cursor.
    pub fn id(&self) -> u8 {
        self.id
    }

    fn tag(&self, body: &[u8]) -> HmacSha256 {
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(self.secret.as_slice())
            .expect("HMAC takes any key length");
        mac.update(MAC_CONTEXT);
        mac.update(body);
        mac
    }
}

impl fmt::Debug for CursorKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CursorKey")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

fn getrandom_fill(buf: &mut [u8]) -> Result<(), CursorError> {
    getrandom::fill(buf).map_err(|_| CursorError::Randomness)
}

/// The keys that sign and verify cursors.
#[derive(Debug)]
pub struct CursorKeyring {
    current: CursorKey,
    previous: Vec<CursorKey>,
}

impl CursorKeyring {
    /// A keyring that signs and verifies with `current` only.
    pub fn new(current: CursorKey) -> Self {
        CursorKeyring {
            current,
            previous: Vec::new(),
        }
    }

    /// Also verifies cursors signed with `key` (rotation). A key with the current key's ID is ignored.
    pub fn with_previous(mut self, key: CursorKey) -> Self {
        if key.id != self.current.id && self.previous.iter().all(|k| k.id != key.id) {
            self.previous.push(key);
        }
        self
    }

    fn key(&self, id: u8) -> Option<&CursorKey> {
        std::iter::once(&self.current)
            .chain(self.previous.iter())
            .find(|k| k.id == id)
    }

    /// The opaque cursor for position `seq` of `account` in `organization`.
    pub fn issue(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        seq: i64,
    ) -> String {
        let mut bytes = Vec::with_capacity(BODY_LEN + TAG_LEN);
        bytes.push(VERSION);
        bytes.push(self.current.id);
        bytes.extend_from_slice(organization.uuid().as_bytes());
        bytes.extend_from_slice(account.uuid().as_bytes());
        bytes.extend_from_slice(&seq.max(0).to_be_bytes());
        let tag = self.current.tag(&bytes).finalize().into_bytes();
        bytes.extend_from_slice(&tag);
        URL_SAFE_NO_PAD.encode(bytes)
    }

    /// The position of `cursor` if it is authentic and was issued for `organization` and `account`.
    pub fn verify(
        &self,
        cursor: &str,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<i64, CursorError> {
        if cursor.len() > 128 {
            return Err(CursorError::Malformed);
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(cursor)
            .map_err(|_| CursorError::Malformed)?;
        if bytes.len() != BODY_LEN + TAG_LEN || bytes[0] != VERSION {
            return Err(CursorError::Malformed);
        }
        let (body, tag) = bytes.split_at(BODY_LEN);
        let key = self.key(body[1]).ok_or(CursorError::UnknownKey)?;
        key.tag(body)
            .verify_slice(tag)
            .map_err(|_| CursorError::BadSignature)?;
        let org = Uuid::from_bytes(body[2..18].try_into().expect("16 bytes"))
            .map_err(|_| CursorError::Malformed)?;
        let acct = Uuid::from_bytes(body[18..34].try_into().expect("16 bytes"))
            .map_err(|_| CursorError::Malformed)?;
        if org != organization.uuid() || acct != account.uuid() {
            return Err(CursorError::WrongScope);
        }
        let seq = i64::from_be_bytes(body[34..42].try_into().expect("8 bytes"));
        if seq < 0 {
            return Err(CursorError::Malformed);
        }
        Ok(seq)
    }
}

/// Why a cursor was refused (internal detail; the API answer is the same for every case).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CursorError {
    /// Not base64url, wrong length or version.
    Malformed,
    /// Signed with a key this keyring does not hold (retired).
    UnknownKey,
    /// Tag mismatch: forged or altered.
    BadSignature,
    /// Authentic, but issued for another organization or account.
    WrongScope,
    /// The operating system's random source failed (key generation).
    Randomness,
}

impl CursorError {
    /// Stable machine code for logs.
    pub fn code(self) -> &'static str {
        match self {
            Self::Malformed => "cursor_malformed",
            Self::UnknownKey => "cursor_unknown_key",
            Self::BadSignature => "cursor_bad_signature",
            Self::WrongScope => "cursor_wrong_scope",
            Self::Randomness => "randomness",
        }
    }

    /// The API answer: always `cursor_expired` (410, resync from a snapshot), never revealing which check failed.
    pub fn api_error(self) -> ApiError {
        match self {
            Self::Randomness => ApiError {
                code: ApiErrorCode::Internal,
                retryable: true,
            },
            _ => ApiError {
                code: ApiErrorCode::CursorExpired,
                retryable: false,
            },
        }
    }
}

impl fmt::Display for CursorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for CursorError {}

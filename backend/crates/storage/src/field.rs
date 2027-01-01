// SPDX-License-Identifier: AGPL-3.0-only
//! Field encryption and tenant-scoped keyed hashes for content-derived PII in metadata rows (P5.05;
//! docs/architecture/data-model.md#field-encryption-and-keyed-lookup; I-06, I-09, I-10, I-15).
//!
//! Addresses, subjects, display names and file names are stored only as `*_enc` columns: XChaCha20-Poly1305
//! with a random 24-byte nonce, in a self-describing envelope
//!
//! ```text
//! 0x01 (FORMAT_V1) | key version (u32, big endian) | nonce (24 bytes) | ciphertext | tag (16 bytes)
//! ```
//!
//! The associated data binds the envelope to its organization, column and row ([`FieldContext`]): a value copied
//! to another row, column or tenant does not decrypt. Values that need lookup (an address, a provider identity)
//! also get a [`KeyedHash`]: HMAC-SHA-256 of the normalized value under a per-organization hash key, stored next
//! to its key version so keys can rotate ([`FieldKeyring::lookup_candidates`] hashes under every held version).
//!
//! Keys never enter the database. A [`FieldKeyring`] holds the keys of **one** organization, derived from
//! deployment root secrets (KMS / secret store; the KEK hierarchy itself is P5.08) with the organization ID as
//! derivation input, so equal plaintexts in two tenants give unrelated ciphertexts and hashes. Key material is
//! zeroized on drop and never printed by `Debug`; decrypted values come back in [`Zeroizing`] buffers.

use std::collections::BTreeMap;
use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use domain::id::{OrganizationId, Uuid};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use zeroize::{Zeroize, Zeroizing};

/// First byte of every field envelope. The database refuses `*_enc` values without it
/// (`towhom_is_field_ciphertext`).
pub const FORMAT_V1: u8 = 0x01;
/// Nonce length (XChaCha20-Poly1305).
pub const NONCE_LEN: usize = 24;
/// Authentication tag length.
pub const TAG_LEN: usize = 16;
/// Header: format byte + key version.
pub const HEADER_LEN: usize = 1 + 4;
/// Shortest envelope (empty plaintext). Mirrored by `towhom_is_field_ciphertext` in the P5.05 migration.
pub const MIN_CIPHERTEXT_LEN: usize = HEADER_LEN + NONCE_LEN + TAG_LEN;
/// Length of a [`KeyedHash`] digest (`*_hash` columns).
pub const HASH_LEN: usize = 32;

const ENC_LABEL: &[u8] = b"towhom/field-encryption/v1";
const HASH_LABEL: &[u8] = b"towhom/keyed-lookup-hash/v1";

type HmacSha256 = Hmac<Sha256>;

/// A field-encryption failure. Deliberately carries no plaintext, key or ciphertext bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FieldError {
    /// Not a field envelope (too short or unknown format byte).
    Malformed,
    /// The envelope names a key version this keyring does not hold.
    UnknownKeyVersion(u32),
    /// Authentication failed: wrong key, wrong context (row, column, tenant) or tampered bytes.
    Authentication,
    /// A root secret is shorter than 32 bytes, a version is 0 or used twice, or the current version is missing.
    InvalidKeys,
    /// The operating system's random source failed.
    Randomness,
}

impl fmt::Display for FieldError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Malformed => f.write_str("not a field-encrypted value"),
            Self::UnknownKeyVersion(v) => write!(f, "field key version {v} is not available"),
            Self::Authentication => {
                f.write_str("field value does not authenticate in this context")
            }
            Self::InvalidKeys => f.write_str("invalid field key configuration"),
            Self::Randomness => f.write_str("random source unavailable"),
        }
    }
}

impl std::error::Error for FieldError {}

/// Where an encrypted value lives: bound into the associated data, so a value only decrypts in its own row and
/// column. `column` is a stable `table.column` label (e.g. `"messages.subject_enc"`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FieldContext<'a> {
    /// `table.column` of the stored value.
    pub column: &'a str,
    /// The row's ID (16 bytes of its UUID).
    pub row: [u8; 16],
}

impl<'a> FieldContext<'a> {
    /// The context of `column` in the row whose ID is `row` (any typed ID's `.uuid()`).
    pub fn new(column: &'a str, row: Uuid) -> Self {
        Self {
            column,
            row: *row.as_bytes(),
        }
    }
}

/// What a keyed hash is for; a hash of one purpose never matches another purpose's hash of the same value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum HashPurpose {
    /// A participant address (`participants.keyed_lookup_hash`, sender lookups).
    Address,
    /// A mailbox account's provider identity (`mailbox_accounts.external_identity_hash`).
    ProviderIdentity,
    /// An RFC `Message-ID` / `In-Reply-To` / `References` id (`message_thread_keys.key_hash`, threading).
    MessageId,
    /// A normalized subject (`threads.subject_hash`, the low-confidence threading fallback).
    ThreadSubject,
    /// The exact payload an approval binds (`approvals.exact_payload_hash`, P14.16; [`FieldKeyring::digest`]).
    ApprovalPayload,
    /// The recipient set an approval binds (`approvals.recipients_hash`, P14.16; [`FieldKeyring::digest`]).
    ApprovalRecipients,
    /// A declared From alias of a mailbox account (`sender_aliases.address_hash`, P12.21).
    SenderAlias,
    /// A request that changes a user's folders (`folder_operations.request_digest`, `folder_requests.request_digest`,
    /// P25.03; [`FieldKeyring::digest`]). Keyed, because a plain hash of a short folder name could be guessed.
    FolderRequest,
}

impl HashPurpose {
    fn label(self) -> &'static [u8] {
        match self {
            Self::Address => b"address",
            Self::ProviderIdentity => b"provider-identity",
            Self::MessageId => b"message-id",
            Self::ThreadSubject => b"thread-subject",
            Self::ApprovalPayload => b"approval-payload",
            Self::ApprovalRecipients => b"approval-recipients",
            Self::SenderAlias => b"sender-alias",
            Self::FolderRequest => b"folder-request",
        }
    }
}

/// A tenant-scoped keyed lookup hash and the key version it was made with.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct KeyedHash {
    /// Hash key version (`*_key_version` column).
    pub key_version: u32,
    /// HMAC-SHA-256 digest (`*_hash` column).
    pub digest: [u8; HASH_LEN],
}

impl fmt::Debug for KeyedHash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // A digest is not secret, but keep logs free of stable per-person identifiers (I-15).
        write!(f, "KeyedHash(v{}, …)", self.key_version)
    }
}

/// Normalizes a value before hashing: Unicode-trimmed and lowercased (locale-independent), so `" Ayşe@Örnek.TR "`
/// and `"ayşe@örnek.tr"` hash alike. Addresses are compared case-insensitively in practice.
pub fn normalize(value: &str) -> String {
    value.trim().to_lowercase()
}

struct VersionKeys {
    enc: Zeroizing<[u8; 32]>,
    hash: Zeroizing<[u8; 32]>,
}

/// The field keys of one organization: one or more key versions, one of them current (new writes use it; older
/// versions still decrypt and still match lookups until rows are re-encrypted).
pub struct FieldKeyring {
    organization: OrganizationId,
    current: u32,
    versions: BTreeMap<u32, VersionKeys>,
}

impl fmt::Debug for FieldKeyring {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FieldKeyring")
            .field("organization", &self.organization)
            .field("current", &self.current)
            .field("versions", &self.versions.keys().collect::<Vec<_>>())
            .finish_non_exhaustive()
    }
}

fn derive(root: &[u8], label: &[u8], organization: &[u8; 16], version: u32) -> Zeroizing<[u8; 32]> {
    let mut mac =
        <HmacSha256 as hmac::KeyInit>::new_from_slice(root).expect("HMAC takes any key length");
    mac.update(label);
    mac.update(&[0]);
    mac.update(organization);
    mac.update(&version.to_be_bytes());
    let mut out = Zeroizing::new([0u8; 32]);
    let mut tag = mac.finalize().into_bytes();
    out.copy_from_slice(&tag);
    tag.as_mut_slice().zeroize();
    out
}

impl FieldKeyring {
    /// Derives the keyring of `organization` from deployment root secrets `(version, secret)` (each ≥ 32 bytes,
    /// versions > 0 and distinct); `current` must be one of them.
    pub fn derive(
        organization: OrganizationId,
        roots: &[(u32, &[u8])],
        current: u32,
    ) -> Result<Self, FieldError> {
        let org = *organization.uuid().as_bytes();
        let mut versions = BTreeMap::new();
        for (version, root) in roots {
            if *version == 0 || root.len() < 32 {
                return Err(FieldError::InvalidKeys);
            }
            let keys = VersionKeys {
                enc: derive(root, ENC_LABEL, &org, *version),
                hash: derive(root, HASH_LABEL, &org, *version),
            };
            if versions.insert(*version, keys).is_some() {
                return Err(FieldError::InvalidKeys);
            }
        }
        if !versions.contains_key(&current) {
            return Err(FieldError::InvalidKeys);
        }
        Ok(Self {
            organization,
            current,
            versions,
        })
    }

    /// The organization these keys belong to.
    pub fn organization(&self) -> OrganizationId {
        self.organization
    }

    /// The key version new writes use.
    pub fn current_version(&self) -> u32 {
        self.current
    }

    fn aad(&self, version: u32, ctx: &FieldContext<'_>) -> Vec<u8> {
        let mut aad = Vec::with_capacity(HEADER_LEN + 16 + ctx.column.len() + 17);
        aad.push(FORMAT_V1);
        aad.extend_from_slice(&version.to_be_bytes());
        aad.extend_from_slice(self.organization.uuid().as_bytes());
        aad.extend_from_slice(&(ctx.column.len() as u32).to_be_bytes());
        aad.extend_from_slice(ctx.column.as_bytes());
        aad.extend_from_slice(&ctx.row);
        aad
    }

    fn cipher(&self, version: u32) -> Result<XChaCha20Poly1305, FieldError> {
        let keys = self
            .versions
            .get(&version)
            .ok_or(FieldError::UnknownKeyVersion(version))?;
        XChaCha20Poly1305::new_from_slice(keys.enc.as_slice()).map_err(|_| FieldError::InvalidKeys)
    }

    /// Encrypts `plaintext` for `ctx` under the current key version.
    pub fn encrypt(&self, ctx: &FieldContext<'_>, plaintext: &[u8]) -> Result<Vec<u8>, FieldError> {
        let mut nonce = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce).map_err(|_| FieldError::Randomness)?;
        let aad = self.aad(self.current, ctx);
        let sealed = self
            .cipher(self.current)?
            .encrypt(
                &XNonce::from(nonce),
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| FieldError::Authentication)?;
        let mut out = Vec::with_capacity(HEADER_LEN + NONCE_LEN + sealed.len());
        out.push(FORMAT_V1);
        out.extend_from_slice(&self.current.to_be_bytes());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&sealed);
        Ok(out)
    }

    /// The key version an envelope was written with (`Err(Malformed)` for a non-envelope).
    pub fn envelope_version(envelope: &[u8]) -> Result<u32, FieldError> {
        if envelope.len() < MIN_CIPHERTEXT_LEN || envelope[0] != FORMAT_V1 {
            return Err(FieldError::Malformed);
        }
        let mut v = [0u8; 4];
        v.copy_from_slice(&envelope[1..HEADER_LEN]);
        Ok(u32::from_be_bytes(v))
    }

    /// Decrypts an envelope written for `ctx` with any key version this keyring holds.
    pub fn decrypt(
        &self,
        ctx: &FieldContext<'_>,
        envelope: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, FieldError> {
        let version = Self::envelope_version(envelope)?;
        let cipher = self.cipher(version)?;
        let nonce: [u8; NONCE_LEN] = envelope[HEADER_LEN..HEADER_LEN + NONCE_LEN]
            .try_into()
            .map_err(|_| FieldError::Malformed)?;
        let aad = self.aad(version, ctx);
        cipher
            .decrypt(
                &XNonce::from(nonce),
                Payload {
                    msg: &envelope[HEADER_LEN + NONCE_LEN..],
                    aad: &aad,
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| FieldError::Authentication)
    }

    /// `true` when an envelope should be re-encrypted under the current version (rotation sweep).
    pub fn needs_rotation(&self, envelope: &[u8]) -> Result<bool, FieldError> {
        Ok(Self::envelope_version(envelope)? != self.current)
    }

    fn hash_with(&self, version: u32, purpose: HashPurpose, value: &str) -> Option<KeyedHash> {
        self.digest_with(version, purpose, normalize(value).as_bytes())
    }

    /// The keyed hash of the exact bytes `data` (not normalized) under key `version`; `None` when this keyring does
    /// not hold that version. For values whose every byte matters, such as the payload an approval binds (P14.16):
    /// verify a stored digest with the version stored next to it.
    pub fn digest_with(
        &self,
        version: u32,
        purpose: HashPurpose,
        data: &[u8],
    ) -> Option<KeyedHash> {
        let keys = self.versions.get(&version)?;
        let mut mac = <HmacSha256 as hmac::KeyInit>::new_from_slice(keys.hash.as_slice())
            .expect("HMAC takes any key length");
        mac.update(purpose.label());
        mac.update(&[0]);
        mac.update(data);
        let mut digest = [0u8; HASH_LEN];
        digest.copy_from_slice(&mac.finalize().into_bytes());
        Some(KeyedHash {
            key_version: version,
            digest,
        })
    }

    /// The keyed hash of the exact bytes `data` under the current version (what a write stores).
    pub fn digest(&self, purpose: HashPurpose, data: &[u8]) -> KeyedHash {
        self.digest_with(self.current, purpose, data)
            .expect("the current version is always held")
    }

    /// The keyed hash of the normalized `value` under the current version (what a write stores).
    pub fn lookup_hash(&self, purpose: HashPurpose, value: &str) -> KeyedHash {
        self.hash_with(self.current, purpose, value)
            .expect("the current version is always held")
    }

    /// The keyed hash under every held version, current first: a lookup matches
    /// `(key_version, hash) IN (…)`, so rows written before a rotation are still found.
    pub fn lookup_candidates(&self, purpose: HashPurpose, value: &str) -> Vec<KeyedHash> {
        let mut out = vec![self.lookup_hash(purpose, value)];
        out.extend(
            self.versions
                .keys()
                .filter(|v| **v != self.current)
                .rev()
                .filter_map(|v| self.hash_with(*v, purpose, value)),
        );
        out
    }
}

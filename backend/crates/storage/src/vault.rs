// SPDX-License-Identifier: AGPL-3.0-only
//! The credential vault (P5.08; ADR-0005, I-10; docs/security/threat-model.md#credential-vault).
//!
//! Mailbox passwords, app passwords and OAuth tokens are full-mailbox credentials. They are stored only here,
//! with **envelope encryption**:
//!
//! * every stored credential gets a fresh random 256-bit data-encryption key (DEK) and is sealed with
//!   XChaCha20-Poly1305 under it (random 24-byte nonce);
//! * the DEK is wrapped by a key-encryption key (KEK) that never enters the database: a
//!   [`KeyEncryptionKey`] implementation, either a KMS / secret-store adapter or the [`FileKek`] of a
//!   self-hosted deployment (a key file outside the database, per-organization KEKs derived from it);
//! * associated data binds the sealed credential to its organization, mailbox account, row ID, auth method and
//!   KEK version, and the wrapped DEK to its organization, account and KEK version: a row copied to another
//!   account or tenant, or a changed key version, does not decrypt.
//!
//! `provider_secrets` row layout (columns from the P5.05 migration):
//!
//! ```text
//! ciphertext  = 0x02 (SECRET_FORMAT_V1) | wrapped-DEK length (u16, big endian) | wrapped DEK | sealed credential + tag
//! nonce       = the credential's 24-byte nonce
//! key_version = the KEK version that wrapped the DEK
//! ```
//!
//! **Single writer, own role.** Every SQL statement that reads or writes `provider_secrets` lives in this module
//! (`arch:check` ARCH-VAULT). Each runs in a transaction that switches to [`crate::VAULT_ROLE`] with
//! `SET LOCAL ROLE` and is scoped to one organization (the tenant RLS setting), so a login role that is not a
//! member of the vault role cannot use the vault at all, and the application role has no privilege on the table.
//! [`VaultWriter`] stores, replaces and deletes credentials; it can seal but never open one.
//!
//! **Decrypt only in connection-manager.** Opening ([`VaultOpener`], [`VaultWriter::rotate`],
//! [`KeyEncryptionKey::unwrap`]) is compiled only with the crate feature `vault-open`, and only the
//! `connection-manager` crate may enable it (`arch:check` ARCH-VAULT). Decrypted values live only in memory, in
//! zeroizing buffers whose `Debug` output is redacted; errors never carry key, plaintext or ciphertext bytes.
//!
//! **Rotation and revoke.** A KEK has versions; new writes use the current one. Rotation re-wraps a DEK under the
//! current version without re-encrypting the credential ([`VaultWriter::rotate`]); removing a version from the
//! KEK (key file or KMS) makes every DEK still wrapped by it undecryptable at once. Disconnecting a mailbox
//! deletes its secret immediately ([`VaultWriter::delete`], and the `ON DELETE CASCADE` from `mailbox_accounts`).
//!
//! **BYOK keys** (P13.04) use the same envelope, KEK and vault role in their own table `byok_secrets`: [`byok`].

pub mod byok;

use std::collections::BTreeMap;
use std::fmt;
use std::future::{Future, ready};
use std::path::Path;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use domain::log::{Event, Field, Level};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use sqlx::Transaction;
use sqlx::postgres::{PgPool, Postgres};
use zeroize::{Zeroize, Zeroizing};

/// First byte of every `provider_secrets.ciphertext` (distinct from the field envelope's 0x01).
pub const SECRET_FORMAT_V1: u8 = 0x02;
/// Credential nonce length (`provider_secrets.nonce`).
pub const NONCE_LEN: usize = 24;
/// Authentication tag length.
pub const TAG_LEN: usize = 16;
/// Data-encryption key length.
pub const DEK_LEN: usize = 32;
/// Length of a DEK wrapped by [`FileKek`]: nonce + DEK + tag.
pub const FILE_WRAPPED_LEN: usize = NONCE_LEN + DEK_LEN + TAG_LEN;
/// Largest credential the vault accepts (an OAuth refresh/access token pair fits easily). Bounded buffers.
pub const MAX_SECRET_LEN: usize = 16 * 1024;

/// Transaction-local setting the tenant RLS policies read (mirrors `tenancy::ORGANIZATION_SETTING`; storage
/// sits below tenancy in the crate graph).
const ORGANIZATION_SETTING: &str = "towhom.organization_id";
const KEK_LABEL: &[u8] = b"towhom/vault-kek/v1";
const DEK_AAD_LABEL: &[u8] = b"towhom/vault-dek/v1";
const SECRET_AAD_LABEL: &[u8] = b"towhom/vault-secret/v1";

type HmacSha256 = Hmac<Sha256>;

/// A vault failure. Deliberately carries no credential, key or ciphertext bytes, and no database message
/// (a constraint error could echo row values): only the SQLSTATE.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VaultError {
    /// The stored row is not a vault envelope (wrong format byte, lengths, or a KEK-specific shape).
    Malformed,
    /// The row's KEK version is not held by this KEK (rotated out or revoked).
    UnknownKeyVersion(u32),
    /// Authentication failed: wrong KEK, wrong organization/account/row/method, or tampered bytes.
    Authentication,
    /// Invalid KEK configuration (short key, version 0 or repeated, missing current version, unsafe key file).
    InvalidKeys,
    /// The operating system's random source failed.
    Randomness,
    /// Empty or larger than [`MAX_SECRET_LEN`].
    InvalidSecret,
    /// No secret is stored for this account in this organization.
    NotFound,
    /// The mailbox account does not exist in this organization.
    UnknownAccount,
    /// The connection's login role may not use the vault role or the vault table (I-10).
    PermissionDenied,
    /// Any other database error, by SQLSTATE.
    Database(Option<String>),
}

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Malformed => f.write_str("not a vault envelope"),
            Self::UnknownKeyVersion(v) => write!(f, "vault key version {v} is not available"),
            Self::Authentication => {
                f.write_str("vault secret does not authenticate in this context")
            }
            Self::InvalidKeys => f.write_str("invalid vault key configuration"),
            Self::Randomness => f.write_str("random source unavailable"),
            Self::InvalidSecret => f.write_str("credential is empty or too long"),
            Self::NotFound => f.write_str("no credential stored for this mailbox account"),
            Self::UnknownAccount => f.write_str("mailbox account not found"),
            Self::PermissionDenied => f.write_str("vault access denied for this database role"),
            Self::Database(Some(code)) => write!(f, "vault database error (SQLSTATE {code})"),
            Self::Database(None) => f.write_str("vault database error"),
        }
    }
}

impl std::error::Error for VaultError {}

impl VaultError {
    /// The allowlisted log code of this error (P5.09): never the message, never a database text.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::UnknownKeyVersion(_) => "unknown_key_version",
            Self::Authentication => "authentication",
            Self::InvalidKeys => "invalid_keys",
            Self::Randomness => "randomness",
            Self::InvalidSecret => "invalid_secret",
            Self::NotFound => "not_found",
            Self::UnknownAccount => "unknown_account",
            Self::PermissionDenied => "permission_denied",
            Self::Database(_) => "database",
        }
    }
}

/// Logs one vault operation through the allowlisted schema (`domain::log`): IDs, key version, method and an
/// outcome or error code only — never the credential, a key or a database message (I-10).
fn log_op<T>(
    name: &'static str,
    organization: OrganizationId,
    account: MailboxAccountId,
    result: &Result<T, VaultError>,
    extra: impl FnOnce(&T, Event) -> Event,
) {
    let base = Event::new(Level::Info, name)
        .with(Field::OrganizationId, organization.uuid())
        .with(Field::MailboxAccountId, account.uuid());
    let event = match result {
        Ok(v) => extra(v, base.with(Field::Outcome, "ok")),
        Err(e) => Event::new(Level::Warn, name)
            .with(Field::OrganizationId, organization.uuid())
            .with(Field::MailboxAccountId, account.uuid())
            .with(Field::Outcome, "error")
            .with(Field::ErrorCode, e.code()),
    };
    domain::log::emit(&event);
}

impl From<sqlx::Error> for VaultError {
    fn from(e: sqlx::Error) -> Self {
        match &e {
            sqlx::Error::Database(db) => match db.code().as_deref() {
                // insufficient_privilege: no grant, not a member of the vault role, or an RLS refusal.
                Some("42501") => Self::PermissionDenied,
                Some("23503") => Self::UnknownAccount,
                code => Self::Database(code.map(str::to_owned)),
            },
            sqlx::Error::RowNotFound => Self::NotFound,
            _ => Self::Database(None),
        }
    }
}

/// How a mailbox authenticates (`provider_secrets.auth_method`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthMethod {
    /// The mailbox password.
    Password,
    /// A provider app password.
    AppPassword,
    /// An OAuth 2.0 token set (serialized by the provider layer).
    OAuth2,
}

impl AuthMethod {
    /// The column value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::AppPassword => "app_password",
            Self::OAuth2 => "oauth2",
        }
    }

    /// Parses a column value.
    pub fn parse(s: &str) -> Result<Self, VaultError> {
        match s {
            "password" => Ok(Self::Password),
            "app_password" => Ok(Self::AppPassword),
            "oauth2" => Ok(Self::OAuth2),
            _ => Err(VaultError::Malformed),
        }
    }

    fn initial_refresh_status(self) -> &'static str {
        match self {
            Self::OAuth2 => "ok",
            _ => "not_applicable",
        }
    }
}

/// The refresh state of an OAuth credential (`provider_secrets.refresh_status`, P8.05). A freshly stored token set
/// is [`RefreshStatus::Ok`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefreshStatus {
    /// Tokens usable.
    Ok,
    /// A refresh is in flight.
    Refreshing,
    /// The last refresh failed transiently (retry with backoff).
    Failed,
    /// The grant is dead (revoked, expired, consent withdrawn): the user must reconnect.
    Revoked,
}

impl RefreshStatus {
    /// The column value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Refreshing => "refreshing",
            Self::Failed => "failed",
            Self::Revoked => "revoked",
        }
    }

    /// Parses a column value of an OAuth credential (`not_applicable` belongs to passwords: not a refresh state).
    pub fn parse(s: &str) -> Result<Self, VaultError> {
        match s {
            "ok" => Ok(Self::Ok),
            "refreshing" => Ok(Self::Refreshing),
            "failed" => Ok(Self::Failed),
            "revoked" => Ok(Self::Revoked),
            _ => Err(VaultError::Malformed),
        }
    }
}

/// Credential bytes in memory: zeroized on drop, never printed.
pub struct SecretBytes(Zeroizing<Vec<u8>>);

impl SecretBytes {
    /// Takes ownership of `bytes` (no copy is left behind).
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// Copies a UTF-8 credential (the caller zeroizes its own buffer).
    pub fn copy_from_str(s: &str) -> Self {
        Self::new(s.as_bytes().to_vec())
    }

    /// The credential bytes. Do not log, copy into long-lived buffers or return them over any API.
    pub fn expose(&self) -> &[u8] {
        &self.0
    }
}

impl fmt::Debug for SecretBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretBytes(<redacted>)")
    }
}

/// A decrypted credential (only with feature `vault-open`, i.e. inside connection-manager).
#[cfg(feature = "vault-open")]
#[derive(Debug)]
pub struct Credential {
    /// How the mailbox authenticates.
    pub method: AuthMethod,
    /// The credential itself (redacted in `Debug`).
    pub secret: SecretBytes,
}

/// A key-encryption key: wraps (and, with feature `vault-open`, unwraps) data-encryption keys. The key material
/// stays outside the database: in a KMS / secret store, or in a [`FileKek`] key file. Per-organization: an
/// adapter selects the organization's key (a KMS adapter by `organizations.kms_key_ref`, [`FileKek`] by
/// derivation). Methods return futures so a KMS adapter can call out over the network.
pub trait KeyEncryptionKey: Send + Sync {
    /// The KEK version new writes use.
    fn current_version(&self) -> u32;

    /// Wraps `dek` for `organization` under the current version; `aad` is bound into the wrapping.
    /// Returns `(version, wrapped)`.
    fn wrap(
        &self,
        organization: OrganizationId,
        aad: &[u8],
        dek: &[u8; DEK_LEN],
    ) -> impl Future<Output = Result<(u32, Vec<u8>), VaultError>> + Send;

    /// Unwraps a DEK wrapped by [`Self::wrap`] under `version`. Compiled only in connection-manager.
    #[cfg(feature = "vault-open")]
    fn unwrap(
        &self,
        organization: OrganizationId,
        version: u32,
        aad: &[u8],
        wrapped: &[u8],
    ) -> impl Future<Output = Result<Zeroizing<[u8; DEK_LEN]>, VaultError>> + Send;
}

impl<K: KeyEncryptionKey> KeyEncryptionKey for std::sync::Arc<K> {
    fn current_version(&self) -> u32 {
        (**self).current_version()
    }

    fn wrap(
        &self,
        organization: OrganizationId,
        aad: &[u8],
        dek: &[u8; DEK_LEN],
    ) -> impl Future<Output = Result<(u32, Vec<u8>), VaultError>> + Send {
        (**self).wrap(organization, aad, dek)
    }

    #[cfg(feature = "vault-open")]
    fn unwrap(
        &self,
        organization: OrganizationId,
        version: u32,
        aad: &[u8],
        wrapped: &[u8],
    ) -> impl Future<Output = Result<Zeroizing<[u8; DEK_LEN]>, VaultError>> + Send {
        (**self).unwrap(organization, version, aad, wrapped)
    }
}

/// File-based KEK for self-hosted deployments: versioned root secrets read from a key file outside the database
/// (or the deployment's secret store), with a per-organization KEK derived as
/// HMAC-SHA-256(root, label ‖ 0 ‖ organization ID ‖ version). A KEK version removed from the file is revoked.
#[derive(Clone)]
pub struct FileKek {
    current: u32,
    roots: BTreeMap<u32, Zeroizing<Vec<u8>>>,
}

impl fmt::Debug for FileKek {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileKek")
            .field("current", &self.current)
            .field("versions", &self.roots.keys().collect::<Vec<_>>())
            .finish_non_exhaustive()
    }
}

fn hex_value(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

impl FileKek {
    /// A KEK from root secrets `(version, secret)` (each ≥ 32 bytes, versions > 0 and distinct); `current` must
    /// be one of them.
    pub fn from_roots(roots: &[(u32, &[u8])], current: u32) -> Result<Self, VaultError> {
        let mut map = BTreeMap::new();
        for (version, root) in roots {
            if *version == 0 || root.len() < 32 {
                return Err(VaultError::InvalidKeys);
            }
            if map
                .insert(*version, Zeroizing::new(root.to_vec()))
                .is_some()
            {
                return Err(VaultError::InvalidKeys);
            }
        }
        if !map.contains_key(&current) {
            return Err(VaultError::InvalidKeys);
        }
        Ok(Self {
            current,
            roots: map,
        })
    }

    /// Parses a key file: one `v<version> = <hex root secret, ≥ 64 hex digits>` per line, `#` comments and blank
    /// lines ignored; the highest version is current. Any other line is an error.
    pub fn parse(text: &str) -> Result<Self, VaultError> {
        let mut roots: Vec<(u32, Zeroizing<Vec<u8>>)> = Vec::new();
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let (name, value) = line.split_once('=').ok_or(VaultError::InvalidKeys)?;
            let version: u32 = name
                .trim()
                .strip_prefix('v')
                .and_then(|v| v.parse().ok())
                .ok_or(VaultError::InvalidKeys)?;
            let hex = value.trim().as_bytes();
            if hex.len() % 2 != 0 {
                return Err(VaultError::InvalidKeys);
            }
            let mut bytes = Zeroizing::new(Vec::with_capacity(hex.len() / 2));
            for pair in hex.chunks(2) {
                let (Some(hi), Some(lo)) = (hex_value(pair[0]), hex_value(pair[1])) else {
                    return Err(VaultError::InvalidKeys);
                };
                bytes.push((hi << 4) | lo);
            }
            roots.push((version, bytes));
        }
        let current = roots
            .iter()
            .map(|(v, _)| *v)
            .max()
            .ok_or(VaultError::InvalidKeys)?;
        let borrowed: Vec<(u32, &[u8])> = roots.iter().map(|(v, b)| (*v, b.as_slice())).collect();
        Self::from_roots(&borrowed, current)
    }

    /// Reads a key file ([`Self::parse`]). On Unix the file must not be readable or writable by group or others.
    pub fn load(path: &Path) -> Result<Self, VaultError> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(path)
                .map_err(|_| VaultError::InvalidKeys)?
                .permissions()
                .mode();
            if mode & 0o077 != 0 {
                return Err(VaultError::InvalidKeys);
            }
        }
        let text =
            Zeroizing::new(std::fs::read_to_string(path).map_err(|_| VaultError::InvalidKeys)?);
        Self::parse(&text)
    }

    /// The KEK versions held (a removed version is revoked).
    pub fn versions(&self) -> Vec<u32> {
        self.roots.keys().copied().collect()
    }

    fn cipher(
        &self,
        organization: OrganizationId,
        version: u32,
    ) -> Result<XChaCha20Poly1305, VaultError> {
        let root = self
            .roots
            .get(&version)
            .ok_or(VaultError::UnknownKeyVersion(version))?;
        let mut mac =
            <HmacSha256 as hmac::KeyInit>::new_from_slice(root).expect("HMAC takes any key length");
        mac.update(KEK_LABEL);
        mac.update(&[0]);
        mac.update(organization.uuid().as_bytes());
        mac.update(&version.to_be_bytes());
        let mut tag = mac.finalize().into_bytes();
        let cipher =
            XChaCha20Poly1305::new_from_slice(tag.as_slice()).map_err(|_| VaultError::InvalidKeys);
        tag.as_mut_slice().zeroize();
        cipher
    }

    fn wrap_sync(
        &self,
        organization: OrganizationId,
        aad: &[u8],
        dek: &[u8; DEK_LEN],
    ) -> Result<(u32, Vec<u8>), VaultError> {
        let mut nonce = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce).map_err(|_| VaultError::Randomness)?;
        let sealed = self
            .cipher(organization, self.current)?
            .encrypt(&XNonce::from(nonce), Payload { msg: dek, aad })
            .map_err(|_| VaultError::Authentication)?;
        let mut out = Vec::with_capacity(FILE_WRAPPED_LEN);
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&sealed);
        Ok((self.current, out))
    }

    #[cfg(feature = "vault-open")]
    fn unwrap_sync(
        &self,
        organization: OrganizationId,
        version: u32,
        aad: &[u8],
        wrapped: &[u8],
    ) -> Result<Zeroizing<[u8; DEK_LEN]>, VaultError> {
        if wrapped.len() != FILE_WRAPPED_LEN {
            return Err(VaultError::Malformed);
        }
        let cipher = self.cipher(organization, version)?;
        let nonce: [u8; NONCE_LEN] = wrapped[..NONCE_LEN]
            .try_into()
            .map_err(|_| VaultError::Malformed)?;
        let plain = Zeroizing::new(
            cipher
                .decrypt(
                    &XNonce::from(nonce),
                    Payload {
                        msg: &wrapped[NONCE_LEN..],
                        aad,
                    },
                )
                .map_err(|_| VaultError::Authentication)?,
        );
        let mut dek = Zeroizing::new([0u8; DEK_LEN]);
        if plain.len() != DEK_LEN {
            return Err(VaultError::Malformed);
        }
        dek.copy_from_slice(&plain);
        Ok(dek)
    }
}

impl KeyEncryptionKey for FileKek {
    fn current_version(&self) -> u32 {
        self.current
    }

    fn wrap(
        &self,
        organization: OrganizationId,
        aad: &[u8],
        dek: &[u8; DEK_LEN],
    ) -> impl Future<Output = Result<(u32, Vec<u8>), VaultError>> + Send {
        ready(self.wrap_sync(organization, aad, dek))
    }

    #[cfg(feature = "vault-open")]
    fn unwrap(
        &self,
        organization: OrganizationId,
        version: u32,
        aad: &[u8],
        wrapped: &[u8],
    ) -> impl Future<Output = Result<Zeroizing<[u8; DEK_LEN]>, VaultError>> + Send {
        ready(self.unwrap_sync(organization, version, aad, wrapped))
    }
}

/// The three stored columns of a sealed credential.
#[derive(Clone, PartialEq, Eq)]
pub struct SealedSecret {
    /// `provider_secrets.ciphertext` (format byte, wrapped DEK, sealed credential).
    pub ciphertext: Vec<u8>,
    /// `provider_secrets.nonce`.
    pub nonce: [u8; NONCE_LEN],
    /// `provider_secrets.key_version` (KEK version).
    pub key_version: u32,
}

impl fmt::Debug for SealedSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "SealedSecret(kek v{}, {} bytes)",
            self.key_version,
            self.ciphertext.len()
        )
    }
}

/// Where a sealed credential belongs; bound into both associated data blocks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SecretContext {
    /// Owning organization.
    pub organization: OrganizationId,
    /// Owning mailbox account (the credential belongs to the account, not to a user).
    pub account: MailboxAccountId,
    /// `provider_secrets.id`.
    pub secret_id: Uuid,
    /// Auth method column.
    pub method: AuthMethod,
}

fn dek_aad(ctx: &SecretContext, version: u32) -> Vec<u8> {
    let mut aad = Vec::with_capacity(DEK_AAD_LABEL.len() + 37);
    aad.extend_from_slice(DEK_AAD_LABEL);
    aad.push(0);
    aad.extend_from_slice(ctx.organization.uuid().as_bytes());
    aad.extend_from_slice(ctx.account.uuid().as_bytes());
    aad.extend_from_slice(&version.to_be_bytes());
    aad
}

fn secret_aad(ctx: &SecretContext, version: u32) -> Vec<u8> {
    let method = ctx.method.as_str().as_bytes();
    let mut aad = Vec::with_capacity(SECRET_AAD_LABEL.len() + 54 + method.len());
    aad.push(SECRET_FORMAT_V1);
    aad.extend_from_slice(SECRET_AAD_LABEL);
    aad.push(0);
    aad.extend_from_slice(ctx.organization.uuid().as_bytes());
    aad.extend_from_slice(ctx.account.uuid().as_bytes());
    aad.extend_from_slice(ctx.secret_id.as_bytes());
    aad.push(method.len() as u8);
    aad.extend_from_slice(method);
    aad.extend_from_slice(&version.to_be_bytes());
    aad
}

fn assemble(wrapped: &[u8], sealed: &[u8]) -> Result<Vec<u8>, VaultError> {
    let len = u16::try_from(wrapped.len()).map_err(|_| VaultError::Malformed)?;
    let mut out = Vec::with_capacity(3 + wrapped.len() + sealed.len());
    out.push(SECRET_FORMAT_V1);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(wrapped);
    out.extend_from_slice(sealed);
    Ok(out)
}

/// Splits a stored ciphertext into `(wrapped DEK, sealed credential)`.
#[cfg(feature = "vault-open")]
fn split(ciphertext: &[u8]) -> Result<(&[u8], &[u8]), VaultError> {
    if ciphertext.len() < 3 || ciphertext[0] != SECRET_FORMAT_V1 {
        return Err(VaultError::Malformed);
    }
    let len = usize::from(u16::from_be_bytes([ciphertext[1], ciphertext[2]]));
    let rest = &ciphertext[3..];
    if rest.len() < len + TAG_LEN + 1 {
        return Err(VaultError::Malformed);
    }
    Ok(rest.split_at(len))
}

/// Seals `secret` for `ctx`: a fresh DEK encrypts the credential, the KEK wraps the DEK. Encrypt-only: the
/// result cannot be opened without the `vault-open` feature.
pub async fn seal<K: KeyEncryptionKey>(
    kek: &K,
    ctx: &SecretContext,
    secret: &SecretBytes,
) -> Result<SealedSecret, VaultError> {
    if secret.expose().is_empty() || secret.expose().len() > MAX_SECRET_LEN {
        return Err(VaultError::InvalidSecret);
    }
    let mut dek = Zeroizing::new([0u8; DEK_LEN]);
    getrandom::fill(dek.as_mut_slice()).map_err(|_| VaultError::Randomness)?;
    let mut nonce = [0u8; NONCE_LEN];
    getrandom::fill(&mut nonce).map_err(|_| VaultError::Randomness)?;
    let version = kek.current_version();
    let (wrapped_version, wrapped) = kek
        .wrap(ctx.organization, &dek_aad(ctx, version), &dek)
        .await?;
    if wrapped_version != version {
        // The KEK changed its current version between the two calls; the AAD would not match.
        return Err(VaultError::InvalidKeys);
    }
    let sealed = XChaCha20Poly1305::new_from_slice(dek.as_slice())
        .map_err(|_| VaultError::InvalidKeys)?
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: secret.expose(),
                aad: &secret_aad(ctx, version),
            },
        )
        .map_err(|_| VaultError::Authentication)?;
    Ok(SealedSecret {
        ciphertext: assemble(&wrapped, &sealed)?,
        nonce,
        key_version: version,
    })
}

/// Opens a sealed credential (connection-manager only).
#[cfg(feature = "vault-open")]
pub async fn open<K: KeyEncryptionKey>(
    kek: &K,
    ctx: &SecretContext,
    sealed: &SealedSecret,
) -> Result<SecretBytes, VaultError> {
    let (wrapped, body) = split(&sealed.ciphertext)?;
    let dek = kek
        .unwrap(
            ctx.organization,
            sealed.key_version,
            &dek_aad(ctx, sealed.key_version),
            wrapped,
        )
        .await?;
    XChaCha20Poly1305::new_from_slice(dek.as_slice())
        .map_err(|_| VaultError::InvalidKeys)?
        .decrypt(
            &XNonce::from(sealed.nonce),
            Payload {
                msg: body,
                aad: &secret_aad(ctx, sealed.key_version),
            },
        )
        .map(SecretBytes::new)
        .map_err(|_| VaultError::Authentication)
}

/// Begins a transaction as the vault role, bound to `organization` (tenant RLS). Fails with
/// [`VaultError::PermissionDenied`] when the connection's login role is not a member of the vault role.
async fn vault_tx(
    pool: &PgPool,
    organization: OrganizationId,
) -> Result<Transaction<'static, Postgres>, VaultError> {
    let mut tx = pool.begin().await?;
    // The role name is the constant crate::VAULT_ROLE; spelled out because the statement takes no parameter.
    sqlx::query("SET LOCAL ROLE towhom_vault")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT set_config($1, $2, true)")
        .bind(ORGANIZATION_SETTING)
        .bind(organization.to_string())
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

fn new_secret_id() -> Result<Uuid, VaultError> {
    let mut rand = [0u8; 16];
    getrandom::fill(&mut rand).map_err(|_| VaultError::Randomness)?;
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(Uuid::v7(ms, u128::from_be_bytes(rand)))
}

/// The single writer of `provider_secrets`: seals and stores, replaces and deletes credentials through the
/// vault role. It holds a KEK for wrapping; without feature `vault-open` it cannot open anything it wrote.
pub struct VaultWriter<K> {
    pool: PgPool,
    kek: K,
}

impl<K> fmt::Debug for VaultWriter<K> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("VaultWriter")
    }
}

impl<K: KeyEncryptionKey> VaultWriter<K> {
    /// A writer over `pool` (its login role must be a member of [`crate::VAULT_ROLE`]) and `kek`.
    pub fn new(pool: PgPool, kek: K) -> Self {
        Self { pool, kek }
    }

    /// Stores the credential of `account`, replacing any earlier one (reconnect). Returns the secret's row ID.
    pub async fn store(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        method: AuthMethod,
        secret: &SecretBytes,
    ) -> Result<Uuid, VaultError> {
        let result = self
            .store_inner(organization, account, method, secret)
            .await;
        log_op("vault.store", organization, account, &result, |id, e| {
            e.with(Field::SecretId, *id)
                .with(Field::AuthMethod, method.as_str())
                .with(Field::KeyVersion, self.kek.current_version())
        });
        result
    }

    async fn store_inner(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        method: AuthMethod,
        secret: &SecretBytes,
    ) -> Result<Uuid, VaultError> {
        let ctx = SecretContext {
            organization,
            account,
            secret_id: new_secret_id()?,
            method,
        };
        let sealed = seal(&self.kek, &ctx, secret).await?;
        let mut tx = vault_tx(&self.pool, organization).await?;
        // Serialize writers of one account, so the unique-key error below can only mean "this account's secret
        // belongs to another organization" (a concurrent reconnect waits instead of failing).
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("towhom-vault:{account}"))
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM provider_secrets WHERE mailbox_account_id = $1::uuid")
            .bind(account.to_string())
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO provider_secrets (id, organization_id, mailbox_account_id, ciphertext, nonce, key_version,
                                           auth_method, refresh_status)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8)",
        )
        .bind(ctx.secret_id.to_string())
        .bind(organization.to_string())
        .bind(account.to_string())
        .bind(&sealed.ciphertext)
        .bind(sealed.nonce.as_slice())
        .bind(i32::try_from(sealed.key_version).map_err(|_| VaultError::InvalidKeys)?)
        .bind(method.as_str())
        .bind(method.initial_refresh_status())
        .execute(&mut *tx)
        .await
        .map_err(|e| match VaultError::from(e) {
            // The account exists in another organization (its secret row is invisible under RLS but still
            // holds the unique key). Answer exactly like a missing account: never reveal an ungranted account.
            VaultError::Database(Some(code)) if code == "23505" => VaultError::UnknownAccount,
            other => other,
        })?;
        tx.commit().await?;
        Ok(ctx.secret_id)
    }

    /// Deletes the credential of `account` immediately (disconnect, revoke). `true` when one was deleted.
    pub async fn delete(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<bool, VaultError> {
        let result = self.delete_inner(organization, account).await;
        log_op(
            "vault.delete",
            organization,
            account,
            &result,
            |changed, e| e.with(Field::Changed, *changed),
        );
        result
    }

    async fn delete_inner(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<bool, VaultError> {
        let mut tx = vault_tx(&self.pool, organization).await?;
        let n = sqlx::query("DELETE FROM provider_secrets WHERE mailbox_account_id = $1::uuid")
            .bind(account.to_string())
            .execute(&mut *tx)
            .await?
            .rows_affected();
        tx.commit().await?;
        Ok(n > 0)
    }

    /// Records the refresh state of the OAuth credential of `account` (P8.05). `Ok(false)` when the account has no
    /// OAuth credential in this organization. The sealed token set is unchanged (a new set is [`Self::store`]d).
    pub async fn set_refresh_status(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        status: RefreshStatus,
    ) -> Result<bool, VaultError> {
        let result = self
            .set_refresh_status_inner(organization, account, status)
            .await;
        log_op(
            "vault.refresh_status",
            organization,
            account,
            &result,
            |changed, e| e.with(Field::Changed, *changed),
        );
        result
    }

    async fn set_refresh_status_inner(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        status: RefreshStatus,
    ) -> Result<bool, VaultError> {
        let mut tx = vault_tx(&self.pool, organization).await?;
        let n = sqlx::query(
            "UPDATE provider_secrets SET refresh_status = $2
              WHERE mailbox_account_id = $1::uuid AND auth_method = 'oauth2'",
        )
        .bind(account.to_string())
        .bind(status.as_str())
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        Ok(n > 0)
    }

    /// The refresh state of the OAuth credential of `account` (P8.13: authorize decides connect or reconnect).
    /// `None` when the account has no OAuth credential in this organization. Reads no secret material.
    pub async fn oauth_status(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<Option<RefreshStatus>, VaultError> {
        let mut tx = vault_tx(&self.pool, organization).await?;
        let status: Option<String> = sqlx::query_scalar(
            "SELECT refresh_status FROM provider_secrets
              WHERE mailbox_account_id = $1::uuid AND auth_method = 'oauth2'",
        )
        .bind(account.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        status.as_deref().map(RefreshStatus::parse).transpose()
    }

    /// Re-wraps the DEK of `account` under the KEK's current version (rotation); the sealed credential itself is
    /// unchanged. `Ok(false)` when it already uses the current version. Connection-manager only (it unwraps).
    #[cfg(feature = "vault-open")]
    pub async fn rotate(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<bool, VaultError> {
        let result = self.rotate_inner(organization, account).await;
        log_op(
            "vault.rotate",
            organization,
            account,
            &result,
            |changed, e| {
                e.with(Field::Changed, *changed)
                    .with(Field::KeyVersion, self.kek.current_version())
            },
        );
        result
    }

    #[cfg(feature = "vault-open")]
    async fn rotate_inner(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<bool, VaultError> {
        let mut tx = vault_tx(&self.pool, organization).await?;
        let (ctx, sealed) = load(&mut tx, organization, account, true).await?;
        let current = self.kek.current_version();
        if sealed.key_version == current {
            return Ok(false);
        }
        let (wrapped, body) = split(&sealed.ciphertext)?;
        let dek = self
            .kek
            .unwrap(
                organization,
                sealed.key_version,
                &dek_aad(&ctx, sealed.key_version),
                wrapped,
            )
            .await?;
        // Prove the credential opens under the old context before re-binding it to the new version.
        let cipher = XChaCha20Poly1305::new_from_slice(dek.as_slice())
            .map_err(|_| VaultError::InvalidKeys)?;
        let plain = Zeroizing::new(
            cipher
                .decrypt(
                    &XNonce::from(sealed.nonce),
                    Payload {
                        msg: body,
                        aad: &secret_aad(&ctx, sealed.key_version),
                    },
                )
                .map_err(|_| VaultError::Authentication)?,
        );
        let (version, rewrapped) = self
            .kek
            .wrap(organization, &dek_aad(&ctx, current), &dek)
            .await?;
        if version != current {
            return Err(VaultError::InvalidKeys);
        }
        // The key version is part of the credential's AAD, so the body is re-sealed under the same DEK with a
        // fresh nonce.
        let mut nonce = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce).map_err(|_| VaultError::Randomness)?;
        let resealed = cipher
            .encrypt(
                &XNonce::from(nonce),
                Payload {
                    msg: plain.as_slice(),
                    aad: &secret_aad(&ctx, current),
                },
            )
            .map_err(|_| VaultError::Authentication)?;
        sqlx::query(
            "UPDATE provider_secrets SET ciphertext = $1, nonce = $2, key_version = $3
              WHERE id = $4::uuid AND key_version = $5",
        )
        .bind(assemble(&rewrapped, &resealed)?)
        .bind(nonce.as_slice())
        .bind(i32::try_from(current).map_err(|_| VaultError::InvalidKeys)?)
        .bind(ctx.secret_id.to_string())
        .bind(i32::try_from(sealed.key_version).map_err(|_| VaultError::InvalidKeys)?)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(true)
    }
}

/// Reads the stored row of `account` in the open transaction (vault role, organization scope).
#[cfg(feature = "vault-open")]
async fn load(
    tx: &mut Transaction<'static, Postgres>,
    organization: OrganizationId,
    account: MailboxAccountId,
    for_update: bool,
) -> Result<(SecretContext, SealedSecret), VaultError> {
    use sqlx::Row;
    let sql = if for_update {
        "SELECT id::text, ciphertext, nonce, key_version, auth_method FROM provider_secrets
          WHERE mailbox_account_id = $1::uuid FOR UPDATE"
    } else {
        "SELECT id::text, ciphertext, nonce, key_version, auth_method FROM provider_secrets
          WHERE mailbox_account_id = $1::uuid"
    };
    let row = sqlx::query(sql)
        .bind(account.to_string())
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(VaultError::NotFound)?;
    let id: String = row.try_get(0)?;
    let ciphertext: Vec<u8> = row.try_get(1)?;
    let nonce: Vec<u8> = row.try_get(2)?;
    let key_version: i32 = row.try_get(3)?;
    let method: String = row.try_get(4)?;
    let ctx = SecretContext {
        organization,
        account,
        secret_id: id.parse().map_err(|_| VaultError::Malformed)?,
        method: AuthMethod::parse(&method)?,
    };
    let sealed = SealedSecret {
        ciphertext,
        nonce: nonce
            .as_slice()
            .try_into()
            .map_err(|_| VaultError::Malformed)?,
        key_version: u32::try_from(key_version).map_err(|_| VaultError::Malformed)?,
    };
    Ok((ctx, sealed))
}

/// Reads and decrypts credentials through the vault role. Compiled only with feature `vault-open`, which only
/// connection-manager enables: no other process can decrypt a mailbox credential.
#[cfg(feature = "vault-open")]
pub struct VaultOpener<K> {
    pool: PgPool,
    kek: K,
}

#[cfg(feature = "vault-open")]
impl<K> fmt::Debug for VaultOpener<K> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("VaultOpener")
    }
}

#[cfg(feature = "vault-open")]
impl<K: KeyEncryptionKey> VaultOpener<K> {
    /// An opener over `pool` (its login role must be a member of [`crate::VAULT_ROLE`]) and `kek`.
    pub fn new(pool: PgPool, kek: K) -> Self {
        Self { pool, kek }
    }

    /// Decrypts the credential of `account` in `organization`, in memory only.
    pub async fn open(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<Credential, VaultError> {
        let result = self.open_inner(organization, account).await;
        log_op("vault.open", organization, account, &result, |c, e| {
            e.with(Field::AuthMethod, c.method.as_str())
        });
        result
    }

    async fn open_inner(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<Credential, VaultError> {
        let mut tx = vault_tx(&self.pool, organization).await?;
        let (ctx, sealed) = load(&mut tx, organization, account, false).await?;
        tx.rollback().await?;
        let secret = open(&self.kek, &ctx, &sealed).await?;
        Ok(Credential {
            method: ctx.method,
            secret,
        })
    }
}

/// Backup support (P16.02, ADR-0015): the IDs of every stored mailbox credential, read by
/// [`crate::backup`] into a replay set. Runs on the backup's own connection (a superuser or `BYPASSRLS` role); the
/// credentials themselves are only ever copied as ciphertext, never opened.
pub(crate) async fn backup_live_ids(
    conn: &mut sqlx::PgConnection,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT id::text FROM provider_secrets ORDER BY id")
        .fetch_all(conn)
        .await
}

/// Restore support (P16.02, ADR-0015): deletes every restored mailbox credential that a newer replay set no longer
/// lists (deleted on disconnect or revoke after the backup was taken), so a deleted secret never comes back.
/// Returns the number of credentials deleted.
pub(crate) async fn restore_purge(
    conn: &mut sqlx::PgConnection,
    live: &[String],
) -> Result<u64, sqlx::Error> {
    Ok(
        sqlx::query("DELETE FROM provider_secrets WHERE NOT (id = ANY ($1::text[]::uuid[]))")
            .bind(live)
            .execute(conn)
            .await?
            .rows_affected(),
    )
}

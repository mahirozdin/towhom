// SPDX-License-Identifier: AGPL-3.0-only
//! BYOK keys in the credential vault (P13.04; blueprint §11.1; ADR-0005, ADR-0012 D-21; I-10;
//! docs/architecture/ai-gateway.md#managed-ai-and-byok--decision).
//!
//! A member's own model-provider API key is sealed exactly like a mailbox credential (module [`super`]): a fresh
//! DEK per key under XChaCha20-Poly1305, the DEK wrapped by the organization's KEK, both in `byok_secrets`
//! (vault role only, organization RLS). One key per organization, user and provider.
//!
//! * The associated data binds the sealed key to its organization, user, row ID, provider, the optional custom
//!   base URL and the KEK version; the wrapped DEK to its organization, user and KEK version. A row copied to
//!   another member, provider or tenant, or whose URL was changed (an attacker redirecting the key), does not open.
//! * [`ByokWriter`] stores (with the consent version), lists metadata and deletes; it never opens. Opening
//!   ([`ByokOpener`]) is compiled only with feature `vault-open` (connection-manager only, `arch:check`
//!   ARCH-VAULT).
//! * Revoke is a hard `DELETE`: the key is gone at once. The row also goes with the membership (cascade).
//! * Logs carry IDs, key version and outcome codes only — never the key, the provider name or the URL.

use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use domain::id::{OrganizationId, UserId, Uuid};
use domain::log::{Event, Field, Level};
use sqlx::Row;
use sqlx::postgres::PgPool;
use zeroize::Zeroizing;

#[cfg(feature = "vault-open")]
use super::split;
use super::{
    DEK_LEN, KeyEncryptionKey, NONCE_LEN, SECRET_FORMAT_V1, SealedSecret, SecretBytes, VaultError,
    assemble, new_secret_id, vault_tx,
};

/// Longest provider ID (`byok_secrets.provider`).
pub const MAX_PROVIDER_LEN: usize = 64;
/// Longest custom base URL (`byok_secrets.base_url`).
pub const MAX_BASE_URL_LEN: usize = 2048;
/// Longest consent version token (`byok_secrets.consent_version`).
pub const MAX_CONSENT_VERSION_LEN: usize = 64;

const DEK_AAD_LABEL: &[u8] = b"towhom/byok-dek/v1";
const SECRET_AAD_LABEL: &[u8] = b"towhom/byok-secret/v1";

/// `true` for a provider ID: `[a-z0-9][a-z0-9._-]{0,63}`.
pub fn is_provider(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=MAX_PROVIDER_LEN).contains(&b.len())
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
        })
}

/// `true` for a consent version token: `[A-Za-z0-9._-]{1,64}`.
pub fn is_consent_version(s: &str) -> bool {
    (1..=MAX_CONSENT_VERSION_LEN).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

/// `true` for a storable base URL shape (the SSRF guard checks the target itself before storing and before use).
fn is_base_url(s: &str) -> bool {
    (9..=MAX_BASE_URL_LEN).contains(&s.len()) && s.starts_with("https://")
}

/// Where a BYOK key belongs; bound into both associated data blocks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ByokContext<'a> {
    organization: OrganizationId,
    user: UserId,
    secret_id: Uuid,
    provider: &'a str,
    base_url: Option<&'a str>,
}

fn dek_aad(ctx: &ByokContext<'_>, version: u32) -> Vec<u8> {
    let mut aad = Vec::with_capacity(DEK_AAD_LABEL.len() + 37);
    aad.extend_from_slice(DEK_AAD_LABEL);
    aad.push(0);
    aad.extend_from_slice(ctx.organization.uuid().as_bytes());
    aad.extend_from_slice(ctx.user.uuid().as_bytes());
    aad.extend_from_slice(&version.to_be_bytes());
    aad
}

fn secret_aad(ctx: &ByokContext<'_>, version: u32) -> Result<Vec<u8>, VaultError> {
    let provider = ctx.provider.as_bytes();
    let url = ctx.base_url.unwrap_or_default().as_bytes();
    let provider_len = u8::try_from(provider.len()).map_err(|_| VaultError::InvalidSecret)?;
    let url_len = u16::try_from(url.len()).map_err(|_| VaultError::InvalidSecret)?;
    let mut aad = Vec::with_capacity(SECRET_AAD_LABEL.len() + 60 + provider.len() + url.len());
    aad.push(SECRET_FORMAT_V1);
    aad.extend_from_slice(SECRET_AAD_LABEL);
    aad.push(0);
    aad.extend_from_slice(ctx.organization.uuid().as_bytes());
    aad.extend_from_slice(ctx.user.uuid().as_bytes());
    aad.extend_from_slice(ctx.secret_id.as_bytes());
    aad.push(provider_len);
    aad.extend_from_slice(provider);
    aad.push(u8::from(ctx.base_url.is_some()));
    aad.extend_from_slice(&url_len.to_be_bytes());
    aad.extend_from_slice(url);
    aad.extend_from_slice(&version.to_be_bytes());
    Ok(aad)
}

async fn seal<K: KeyEncryptionKey>(
    kek: &K,
    ctx: &ByokContext<'_>,
    key: &SecretBytes,
) -> Result<SealedSecret, VaultError> {
    if key.expose().is_empty() || key.expose().len() > super::MAX_SECRET_LEN {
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
        return Err(VaultError::InvalidKeys);
    }
    let sealed = XChaCha20Poly1305::new_from_slice(dek.as_slice())
        .map_err(|_| VaultError::InvalidKeys)?
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: key.expose(),
                aad: &secret_aad(ctx, version)?,
            },
        )
        .map_err(|_| VaultError::Authentication)?;
    Ok(SealedSecret {
        ciphertext: assemble(&wrapped, &sealed)?,
        nonce,
        key_version: version,
    })
}

#[cfg(feature = "vault-open")]
async fn open<K: KeyEncryptionKey>(
    kek: &K,
    ctx: &ByokContext<'_>,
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
                aad: &secret_aad(ctx, sealed.key_version)?,
            },
        )
        .map(SecretBytes::new)
        .map_err(|_| VaultError::Authentication)
}

/// Logs one BYOK vault operation through the allowlisted schema: IDs, key version and codes only.
fn log_op<T>(
    name: &'static str,
    organization: OrganizationId,
    user: UserId,
    result: &Result<T, VaultError>,
    extra: impl FnOnce(&T, Event) -> Event,
) {
    let base = |level| {
        Event::new(level, name)
            .with(Field::OrganizationId, organization.uuid())
            .with(Field::UserId, user.uuid())
    };
    let event = match result {
        Ok(v) => extra(v, base(Level::Info).with(Field::Outcome, "ok")),
        Err(e) => base(Level::Warn)
            .with(Field::Outcome, "error")
            .with(Field::ErrorCode, e.code()),
    };
    domain::log::emit(&event);
}

/// What the vault tells about a stored BYOK key: never the key itself, not even a part of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ByokKeyInfo {
    /// `byok_secrets.id` (changes when the key is replaced).
    pub id: Uuid,
    /// Provider ID.
    pub provider: String,
    /// Custom base URL, if one was given.
    pub base_url: Option<String>,
    /// Version of the consent text the member accepted.
    pub consent_version: String,
    /// When the consent was given (Unix ms).
    pub consented_at_ms: i64,
    /// KEK version that wraps the key.
    pub key_version: u32,
}

/// One key to store.
pub struct NewByokKey<'a> {
    /// Provider ID (`[a-z0-9][a-z0-9._-]{0,63}`).
    pub provider: &'a str,
    /// Optional custom `https` base URL, already checked by the SSRF guard.
    pub base_url: Option<&'a str>,
    /// Version of the consent text the member accepted (`[A-Za-z0-9._-]{1,64}`).
    pub consent_version: &'a str,
    /// The API key (redacted in `Debug`).
    pub key: &'a SecretBytes,
}

impl fmt::Debug for NewByokKey<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NewByokKey")
            .field("provider_len", &self.provider.len())
            .field("custom_url", &self.base_url.is_some())
            .field("key", &"<redacted>")
            .finish()
    }
}

/// The single writer of `byok_secrets`: seals and stores, lists metadata, deletes. It cannot open a key.
pub struct ByokWriter<K> {
    pool: PgPool,
    kek: K,
}

impl<K> fmt::Debug for ByokWriter<K> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ByokWriter")
    }
}

impl<K: KeyEncryptionKey> ByokWriter<K> {
    /// A writer over `pool` (its login role must be a member of [`crate::VAULT_ROLE`]) and `kek`.
    pub fn new(pool: PgPool, kek: K) -> Self {
        Self { pool, kek }
    }

    /// Stores the key of `user` for `key.provider`, replacing an earlier one (new row ID, new consent time).
    /// `user` must be a member of `organization`, else [`VaultError::UnknownAccount`].
    pub async fn store(
        &self,
        organization: OrganizationId,
        user: UserId,
        key: &NewByokKey<'_>,
    ) -> Result<ByokKeyInfo, VaultError> {
        let result = self.store_inner(organization, user, key).await;
        log_op(
            "vault.byok_store",
            organization,
            user,
            &result,
            |info, e| {
                e.with(Field::SecretId, info.id)
                    .with(Field::KeyVersion, info.key_version)
            },
        );
        result
    }

    async fn store_inner(
        &self,
        organization: OrganizationId,
        user: UserId,
        key: &NewByokKey<'_>,
    ) -> Result<ByokKeyInfo, VaultError> {
        if !is_provider(key.provider)
            || !is_consent_version(key.consent_version)
            || key.base_url.is_some_and(|u| !is_base_url(u))
        {
            return Err(VaultError::InvalidSecret);
        }
        let ctx = ByokContext {
            organization,
            user,
            secret_id: new_secret_id()?,
            provider: key.provider,
            base_url: key.base_url,
        };
        let sealed = seal(&self.kek, &ctx, key.key).await?;
        let mut tx = vault_tx(&self.pool, organization).await?;
        sqlx::query(
            "DELETE FROM byok_secrets WHERE organization_id = $1::uuid AND user_id = $2::uuid AND provider = $3",
        )
        .bind(organization.to_string())
        .bind(user.to_string())
        .bind(key.provider)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query(
            "INSERT INTO byok_secrets (id, organization_id, user_id, provider, base_url, ciphertext, nonce,
                                       key_version, consent_version, consented_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, now())
             RETURNING (extract(epoch FROM consented_at) * 1000)::bigint",
        )
        .bind(ctx.secret_id.to_string())
        .bind(organization.to_string())
        .bind(user.to_string())
        .bind(key.provider)
        .bind(key.base_url)
        .bind(&sealed.ciphertext)
        .bind(sealed.nonce.as_slice())
        .bind(i32::try_from(sealed.key_version).map_err(|_| VaultError::InvalidKeys)?)
        .bind(key.consent_version)
        .fetch_one(&mut *tx)
        .await?;
        let consented_at_ms: i64 = row.try_get(0)?;
        tx.commit().await?;
        Ok(ByokKeyInfo {
            id: ctx.secret_id,
            provider: key.provider.to_owned(),
            base_url: key.base_url.map(str::to_owned),
            consent_version: key.consent_version.to_owned(),
            consented_at_ms,
            key_version: sealed.key_version,
        })
    }

    /// Deletes the key of `user` for `provider` at once (revoke, consent withdrawn). `true` when one was deleted.
    pub async fn delete(
        &self,
        organization: OrganizationId,
        user: UserId,
        provider: &str,
    ) -> Result<bool, VaultError> {
        let result = async {
            let mut tx = vault_tx(&self.pool, organization).await?;
            let n = sqlx::query(
                "DELETE FROM byok_secrets
                  WHERE organization_id = $1::uuid AND user_id = $2::uuid AND provider = $3",
            )
            .bind(organization.to_string())
            .bind(user.to_string())
            .bind(provider)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            tx.commit().await?;
            Ok(n > 0)
        }
        .await;
        log_op("vault.byok_delete", organization, user, &result, |c, e| {
            e.with(Field::Changed, *c)
        });
        result
    }

    /// The keys `user` stored in `organization`, by provider — metadata only, no secret material.
    pub async fn list(
        &self,
        organization: OrganizationId,
        user: UserId,
    ) -> Result<Vec<ByokKeyInfo>, VaultError> {
        let mut tx = vault_tx(&self.pool, organization).await?;
        let rows = sqlx::query(
            "SELECT id::text, provider, base_url, consent_version,
                    (extract(epoch FROM consented_at) * 1000)::bigint, key_version
               FROM byok_secrets
              WHERE organization_id = $1::uuid AND user_id = $2::uuid
              ORDER BY provider",
        )
        .bind(organization.to_string())
        .bind(user.to_string())
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        rows.into_iter()
            .map(|r| {
                let id: String = r.try_get(0)?;
                let key_version: i32 = r.try_get(5)?;
                Ok(ByokKeyInfo {
                    id: id.parse().map_err(|_| VaultError::Malformed)?,
                    provider: r.try_get(1)?,
                    base_url: r.try_get(2)?,
                    consent_version: r.try_get(3)?,
                    consented_at_ms: r.try_get(4)?,
                    key_version: u32::try_from(key_version).map_err(|_| VaultError::Malformed)?,
                })
            })
            .collect()
    }
}

/// A decrypted BYOK key, in memory only (feature `vault-open`, i.e. inside connection-manager).
#[cfg(feature = "vault-open")]
pub struct ByokKey {
    /// Provider ID.
    pub provider: String,
    /// Custom base URL bound to the key; re-check it with the SSRF guard before every connection.
    pub base_url: Option<String>,
    /// The API key (zeroized on drop, redacted in `Debug`).
    pub key: SecretBytes,
}

#[cfg(feature = "vault-open")]
impl fmt::Debug for ByokKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ByokKey")
            .field("custom_url", &self.base_url.is_some())
            .field("key", &self.key)
            .finish_non_exhaustive()
    }
}

/// Reads and decrypts BYOK keys through the vault role. Compiled only with feature `vault-open`.
#[cfg(feature = "vault-open")]
pub struct ByokOpener<K> {
    pool: PgPool,
    kek: K,
}

#[cfg(feature = "vault-open")]
impl<K> fmt::Debug for ByokOpener<K> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ByokOpener")
    }
}

#[cfg(feature = "vault-open")]
impl<K: KeyEncryptionKey> ByokOpener<K> {
    /// An opener over `pool` (its login role must be a member of [`crate::VAULT_ROLE`]) and `kek`.
    pub fn new(pool: PgPool, kek: K) -> Self {
        Self { pool, kek }
    }

    /// Decrypts the key of `user` for `provider` in `organization`, in memory only.
    pub async fn open(
        &self,
        organization: OrganizationId,
        user: UserId,
        provider: &str,
    ) -> Result<ByokKey, VaultError> {
        let result = self.open_inner(organization, user, provider).await;
        log_op("vault.byok_open", organization, user, &result, |_, e| e);
        result
    }

    async fn open_inner(
        &self,
        organization: OrganizationId,
        user: UserId,
        provider: &str,
    ) -> Result<ByokKey, VaultError> {
        let mut tx = vault_tx(&self.pool, organization).await?;
        let row = sqlx::query(
            "SELECT id::text, base_url, ciphertext, nonce, key_version FROM byok_secrets
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND provider = $3",
        )
        .bind(organization.to_string())
        .bind(user.to_string())
        .bind(provider)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(VaultError::NotFound)?;
        tx.rollback().await?;
        let id: String = row.try_get(0)?;
        let base_url: Option<String> = row.try_get(1)?;
        let ciphertext: Vec<u8> = row.try_get(2)?;
        let nonce: Vec<u8> = row.try_get(3)?;
        let key_version: i32 = row.try_get(4)?;
        let sealed = SealedSecret {
            ciphertext,
            nonce: nonce
                .as_slice()
                .try_into()
                .map_err(|_| VaultError::Malformed)?,
            key_version: u32::try_from(key_version).map_err(|_| VaultError::Malformed)?,
        };
        let ctx = ByokContext {
            organization,
            user,
            secret_id: id.parse().map_err(|_| VaultError::Malformed)?,
            provider,
            base_url: base_url.as_deref(),
        };
        let key = open(&self.kek, &ctx, &sealed).await?;
        Ok(ByokKey {
            provider: provider.to_owned(),
            base_url,
            key,
        })
    }
}

/// Backup support (P16.02, ADR-0015): the IDs of every stored BYOK key, read by [`crate::backup`] into a replay set
/// (ciphertext is copied, never opened).
pub(crate) async fn backup_live_ids(
    conn: &mut sqlx::PgConnection,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT id::text FROM byok_secrets ORDER BY id")
        .fetch_all(conn)
        .await
}

/// Restore support (P16.02, ADR-0015): deletes every restored BYOK key that a newer replay set no longer lists
/// (revoked or consent withdrawn after the backup). Returns the number of keys deleted.
pub(crate) async fn restore_purge(
    conn: &mut sqlx::PgConnection,
    live: &[String],
) -> Result<u64, sqlx::Error> {
    Ok(
        sqlx::query("DELETE FROM byok_secrets WHERE NOT (id = ANY ($1::text[]::uuid[]))")
            .bind(live)
            .execute(conn)
            .await?
            .rows_affected(),
    )
}

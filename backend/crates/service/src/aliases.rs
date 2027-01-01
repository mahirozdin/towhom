// SPDX-License-Identifier: AGPL-3.0-only
//! From aliases (P12.21, owner decision KR39, ADR-0027; blueprint §8.5, I-06, I-08, I-09, I-11;
//! `.claude/rules/tenancy.md`, `.claude/rules/sync-send.md`).
//!
//! The From addresses a draft may use, per mailbox account:
//!
//! * **The account's own address** (`email_enc`), always usable.
//! * **JMAP identities**: what the provider offers (`Identity/get`), read live through the draft port and never
//!   stored; the provider vouches for them, so they are usable at once. A JMAP account declares no aliases.
//! * **Declared aliases** of an IMAP/SMTP account (`sender_aliases`): the address field-encrypted, found by a
//!   tenant-scoped keyed hash ([`HashPurpose::SenderAlias`]). An alias is `unverified` until it is verified once
//!   ([`Service::verify_sender_alias`], a human action): one short, fixed test message `From` the alias `To` the
//!   account's own address through the account's SMTP submission server. Provider acceptance → `verified` for good;
//!   a refusal of the sender → `failed` (verify again after fixing the provider's settings); anything else is
//!   `provider_unavailable` and the status stays. The test message is composed in memory and dropped (I-06).
//!
//! **The name recipients see** (P21.07, [`Service::set_sender_name`], `mailbox_accounts.sender_name_enc`): one per account,
//! chosen by its owner and never guessed. A JMAP identity keeps its own name; every other address uses the account's.
//!
//! Listing needs a draft grant (the composer's From picker); declaring, verifying, removing and naming need `manage` and are
//! first-party only (`accounts:manage` is not grantable to agents). An ungranted account answers `not_found`.
//! Every change is audited (`account.alias.add`, `.verify`, `.remove`, `account.sender_name.set`, `.clear`; the audit trail
//! holds no address and no name).
//! [`Service::sender_plan`] + [`finish_sender`] check a draft's `from` against the same list.

use std::fmt;

use domain::id::{MailboxAccountId, Uuid};
use provider_core::{AccountRef, DraftMessage, ProviderErrorKind};
use provider_sync::send::SendError;
use storage::audit::{self, AuditEvent, AuditOutcome};
use storage::field::{FieldContext, FieldKeyring, HashPurpose};
use tenancy::authz::{Authorized, Permission};

use crate::drafts::{
    DRAFT_SCOPES, DraftContent, DraftsConfig, SENDER_NAME_FIELD, Sender, compose_from, is_address,
    parse_sender_name, send_error,
};
use crate::{Caller, Service, ServiceError, new_id, now_ms};

/// Most live declared aliases of one account.
pub const MAX_ALIASES: i64 = 20;

/// Where a sender address comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SenderSource {
    /// The account's own address.
    Account,
    /// A JMAP identity of the provider (read live).
    Provider,
    /// An alias the user declared for an IMAP/SMTP account.
    Declared,
}

/// A sender address's verification state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SenderStatus {
    /// Usable as `from`.
    Verified,
    /// Declared, not verified yet.
    Unverified,
    /// The provider refused the alias as sender at its test submission.
    Failed,
}

impl SenderStatus {
    fn parse(s: &str) -> Result<Self, ServiceError> {
        match s {
            "verified" => Ok(Self::Verified),
            "unverified" => Ok(Self::Unverified),
            "failed" => Ok(Self::Failed),
            _ => Err(ServiceError::Internal("sender_alias_status")),
        }
    }
}

/// One sender address as listed. `Debug` hides the address and name (personal data).
#[derive(Clone, PartialEq, Eq)]
pub struct SenderAddressView {
    /// The declared alias (only [`SenderSource::Declared`]).
    pub alias: Option<Uuid>,
    /// The address.
    pub address: String,
    /// The name recipients see: a provider identity's own, else the account's.
    pub name: Option<String>,
    /// Where it comes from.
    pub source: SenderSource,
    /// Its state.
    pub status: SenderStatus,
    /// When a declared alias was verified (Unix ms).
    pub verified_at_ms: Option<i64>,
}

impl SenderAddressView {
    /// Whether a draft may use it as `from`.
    pub fn usable(&self) -> bool {
        self.status == SenderStatus::Verified
    }
}

impl fmt::Debug for SenderAddressView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SenderAddressView")
            .field("alias", &self.alias)
            .field("source", &self.source)
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

/// What a draft's `from` resolves to inside the transaction; [`finish_sender`] completes it after.
pub(crate) enum SenderPlan {
    /// The address is settled (own address or a verified declared alias).
    Ready(Sender),
    /// A JMAP identity, to be confirmed at the provider: the address as requested, with the account's name for an
    /// identity without one.
    Identity(Sender),
}

/// Unicode case folding for address comparison (`Ayşe@Örnek.test` = `ayşe@örnek.test`).
fn fold(a: &str) -> String {
    a.trim().to_lowercase()
}

/// The name a provider identity carries, if any.
fn own_name(name: String) -> Option<String> {
    (!name.trim().is_empty()).then_some(name)
}

fn not_usable() -> ServiceError {
    ServiceError::BadRequest("from is not a usable sender address of this account")
}

/// Completes `plan` after the transaction: a JMAP identity must be one the provider offers now (its own spelling is
/// used). A provider without identities refuses the address; a provider failure is `provider_unavailable`.
pub(crate) async fn finish_sender(
    config: &DraftsConfig,
    account: &AccountRef,
    plan: SenderPlan,
) -> Result<Sender, ServiceError> {
    match plan {
        SenderPlan::Ready(a) => Ok(a),
        SenderPlan::Identity(wanted) => {
            let identities = match config.port.sender_identities(account).await {
                Ok(list) => list,
                Err(SendError::Provider(e)) if e.kind() == ProviderErrorKind::Unsupported => {
                    Vec::new()
                }
                Err(e) => return Err(send_error(e)),
            };
            let key = fold(&wanted.address);
            identities
                .into_iter()
                .find(|i| fold(&i.email) == key)
                .filter(|i| is_address(&i.email))
                .map(|i| Sender {
                    address: i.email,
                    name: own_name(i.name).or(wanted.name),
                })
                .ok_or_else(not_usable)
        }
    }
}

/// The one-time test message of `alias` to `own` (P12.21): short, fixed, bilingual (the product ships English and
/// Turkish), plain text. Composed in memory only.
fn check_message(alias: &str, own: &str) -> Result<DraftMessage, ServiceError> {
    let content = DraftContent {
        to: vec![own.to_owned()],
        cc: Vec::new(),
        bcc: Vec::new(),
        subject: "ToWhom sender address check".to_owned(),
        body_text: format!(
            "ToWhom checked that your mail provider lets this mailbox send as {alias}. \
             No action is needed; you can delete this message.\r\n\r\n\
             ToWhom, posta sağlayıcınızın bu posta kutusunun {alias} adresiyle gönderim yapmasına izin verdiğini \
             denetledi. Bir şey yapmanız gerekmiyor; bu iletiyi silebilirsiniz.\r\n"
        ),
        rich: None,
        from: None,
    };
    compose_from(
        &Sender::bare(alias),
        &content,
        &crate::drafts::Threading::default(),
        &[],
    )
}

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

pub(crate) fn first_party_only() -> Result<(), ServiceError> {
    if crate::agents::current_agent().is_some() {
        Err(ServiceError::ScopeRequired)
    } else {
        Ok(())
    }
}

/// A stored alias row, decrypted.
struct AliasRow {
    id: Uuid,
    address: String,
    status: SenderStatus,
    verified_at_ms: Option<i64>,
}

impl AliasRow {
    fn view(self, name: Option<String>) -> SenderAddressView {
        SenderAddressView {
            alias: Some(self.id),
            address: self.address,
            name,
            source: SenderSource::Declared,
            status: self.status,
            verified_at_ms: self.verified_at_ms,
        }
    }
}

impl Service {
    async fn account_protocol(
        auth: &mut Authorized,
        account: MailboxAccountId,
    ) -> Result<String, ServiceError> {
        sqlx::query_scalar("SELECT protocol FROM mailbox_accounts WHERE id = $1::uuid")
            .bind(account.to_string())
            .fetch_optional(&mut *auth.tx)
            .await?
            .ok_or(ServiceError::NotFound)
    }

    fn keys(&self, auth: &Authorized) -> Result<FieldKeyring, ServiceError> {
        self.accounts_config()?.keyring(auth.context.organization)
    }

    /// The live declared aliases of `account`, oldest first, decrypted.
    async fn alias_rows(
        &self,
        auth: &mut Authorized,
        account: MailboxAccountId,
        only: Option<Uuid>,
    ) -> Result<Vec<AliasRow>, ServiceError> {
        let keys = self.keys(auth)?;
        let rows: Vec<(String, Vec<u8>, String, Option<i64>)> = sqlx::query_as(
            "SELECT id::text, address_enc, status,
                    (extract(epoch FROM verified_at) * 1000)::bigint
               FROM sender_aliases
              WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL
                AND ($2::uuid IS NULL OR id = $2::uuid)
              ORDER BY created_at, id",
        )
        .bind(account.to_string())
        .bind(only.map(|u| u.to_string()))
        .fetch_all(&mut *auth.tx)
        .await?;
        rows.into_iter()
            .map(|(id, enc, status, verified)| {
                let id: Uuid = id
                    .parse()
                    .map_err(|_| ServiceError::Internal("unreadable_id"))?;
                let plain = keys
                    .decrypt(&FieldContext::new("sender_aliases.address_enc", id), &enc)
                    .map_err(|_| ServiceError::Internal("field_decrypt"))?;
                Ok(AliasRow {
                    id,
                    address: String::from_utf8(plain.to_vec())
                        .map_err(|_| ServiceError::Internal("field_decrypt"))?,
                    status: SenderStatus::parse(&status)?,
                    verified_at_ms: verified,
                })
            })
            .collect()
    }

    async fn record_sender_event(
        &self,
        auth: &mut Authorized,
        caller: &Caller,
        action: &str,
        outcome: AuditOutcome,
        target: (&'static str, Uuid),
        request_id: Option<&str>,
    ) -> Result<(), ServiceError> {
        let mut event = AuditEvent::new(
            auth.context.organization,
            crate::agents::audit_actor(caller.user),
            action,
            outcome,
            now_ms(),
        );
        event.target = Some(target);
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map(|_| ())
            .map_err(audit_err)
    }

    /// Resolves a draft's `from` inside the transaction: none or the account's own address → the own address; an
    /// IMAP/SMTP account → a live `verified` declared alias (its stored spelling); a JMAP account → an identity to
    /// confirm at the provider ([`finish_sender`]). Anything else is 400.
    pub(crate) async fn sender_plan(
        &self,
        auth: &mut Authorized,
        account: MailboxAccountId,
        from: Option<&str>,
    ) -> Result<SenderPlan, ServiceError> {
        let own = self.account_sender(auth, account).await?;
        let Some(from) = from.filter(|f| fold(f) != fold(&own.address)) else {
            return Ok(SenderPlan::Ready(own));
        };
        if !is_address(from) {
            return Err(not_usable());
        }
        if Self::account_protocol(auth, account).await? == "jmap" {
            return Ok(SenderPlan::Identity(Sender {
                address: from.to_owned(),
                name: own.name,
            }));
        }
        let keys = self.keys(auth)?;
        for h in keys.lookup_candidates(HashPurpose::SenderAlias, from) {
            let id: Option<String> = sqlx::query_scalar(
                "SELECT id::text FROM sender_aliases
                  WHERE mailbox_account_id = $1::uuid AND address_hash = $2 AND hash_key_version = $3
                    AND deleted_at IS NULL AND status = 'verified'",
            )
            .bind(account.to_string())
            .bind(h.digest.as_slice())
            .bind(i32::try_from(h.key_version).map_err(|_| ServiceError::Internal("field_keys"))?)
            .fetch_optional(&mut *auth.tx)
            .await?;
            if let Some(id) = id {
                let id: Uuid = id
                    .parse()
                    .map_err(|_| ServiceError::Internal("unreadable_id"))?;
                let row = self.alias_rows(auth, account, Some(id)).await?;
                return row
                    .into_iter()
                    .next()
                    .map(|r| {
                        SenderPlan::Ready(Sender {
                            address: r.address,
                            name: own.name,
                        })
                    })
                    .ok_or_else(not_usable);
            }
        }
        Err(not_usable())
    }

    /// `GET /v1/accounts/{account}/sender-addresses`: the own address, then the JMAP identities (other than the own
    /// address) or the declared aliases; and whether the account takes declared aliases (IMAP/SMTP).
    pub async fn list_sender_addresses(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
    ) -> Result<(Vec<SenderAddressView>, bool), ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        Self::require_scopes(&mut auth, account, DRAFT_SCOPES, ServiceError::NotFound).await?;
        self.charge(&auth, Some(account))?;
        let own = self.account_sender(&mut auth, account).await?;
        let jmap = Self::account_protocol(&mut auth, account).await? == "jmap";
        let declared = if jmap {
            Vec::new()
        } else {
            self.alias_rows(&mut auth, account, None).await?
        };
        let reference = AccountRef::new(auth.context.organization, account);
        drop(auth);
        let mut out = vec![SenderAddressView {
            alias: None,
            address: own.address,
            name: own.name.clone(),
            source: SenderSource::Account,
            status: SenderStatus::Verified,
            verified_at_ms: None,
        }];
        if jmap {
            let config = self.drafts_config()?;
            let identities = match config.port.sender_identities(&reference).await {
                Ok(list) => list,
                Err(SendError::Provider(e)) if e.kind() == ProviderErrorKind::Unsupported => {
                    Vec::new()
                }
                Err(e) => return Err(send_error(e)),
            };
            for i in identities {
                if !is_address(&i.email) || out.iter().any(|o| fold(&o.address) == fold(&i.email)) {
                    continue;
                }
                out.push(SenderAddressView {
                    alias: None,
                    address: i.email,
                    name: own_name(i.name).or_else(|| own.name.clone()),
                    source: SenderSource::Provider,
                    status: SenderStatus::Verified,
                    verified_at_ms: None,
                });
            }
        } else {
            out.extend(declared.into_iter().map(|r| r.view(own.name.clone())));
        }
        Ok((out, !jmap))
    }

    /// `PUT /v1/accounts/{account}/sender-name` (P21.07): sets the name recipients see, or removes it (an empty name).
    /// Answers the own address with it. `Idempotency-Key`: format only, a repeat sets the same name.
    pub async fn set_sender_name(
        &self,
        caller: &Caller,
        key: &str,
        account: MailboxAccountId,
        name: &str,
        request_id: Option<&str>,
    ) -> Result<SenderAddressView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        self.require_manage(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let name = parse_sender_name(name)?;
        let own = self.account_sender(&mut auth, account).await?;
        if own.name != name {
            let enc = name
                .as_deref()
                .map(|n| {
                    self.keys(&auth)?
                        .encrypt(
                            &FieldContext::new(SENDER_NAME_FIELD, account.uuid()),
                            n.as_bytes(),
                        )
                        .map_err(|_| ServiceError::Internal("field_encrypt"))
                })
                .transpose()?;
            sqlx::query("UPDATE mailbox_accounts SET sender_name_enc = $2 WHERE id = $1::uuid")
                .bind(account.to_string())
                .bind(enc)
                .execute(&mut *auth.tx)
                .await?;
            self.record_sender_event(
                &mut auth,
                caller,
                if name.is_some() {
                    "account.sender_name.set"
                } else {
                    "account.sender_name.clear"
                },
                AuditOutcome::Succeeded,
                ("mailbox_account", account.uuid()),
                request_id,
            )
            .await?;
            auth.tx.commit().await?;
        }
        Ok(SenderAddressView {
            alias: None,
            address: own.address,
            name,
            source: SenderSource::Account,
            status: SenderStatus::Verified,
            verified_at_ms: None,
        })
    }

    /// `POST /v1/accounts/{account}/sender-addresses` with `Idempotency-Key: key`: declares an unverified alias of
    /// an IMAP/SMTP account.
    pub async fn add_sender_alias(
        &self,
        caller: &Caller,
        key: &str,
        account: MailboxAccountId,
        address: &str,
        request_id: Option<&str>,
    ) -> Result<SenderAddressView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let address = address.trim();
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        self.require_manage(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        if !is_address(address) {
            return Err(ServiceError::BadRequest(
                "address must be a bare address (local@domain)",
            ));
        }
        if Self::account_protocol(&mut auth, account).await? == "jmap" {
            return Err(ServiceError::BadRequest(
                "a JMAP account's aliases are its provider identities",
            ));
        }
        let own = self.account_sender(&mut auth, account).await?;
        if fold(&own.address) == fold(address) {
            return Err(ServiceError::BadRequest(
                "the account's own address is not an alias",
            ));
        }
        let keys = self.keys(&auth)?;
        for h in keys.lookup_candidates(HashPurpose::SenderAlias, address) {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM sender_aliases
                  WHERE mailbox_account_id = $1::uuid AND address_hash = $2 AND hash_key_version = $3
                    AND deleted_at IS NULL)",
            )
            .bind(account.to_string())
            .bind(h.digest.as_slice())
            .bind(i32::try_from(h.key_version).map_err(|_| ServiceError::Internal("field_keys"))?)
            .fetch_one(&mut *auth.tx)
            .await?;
            if exists {
                return Err(ServiceError::Conflict);
            }
        }
        let live: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sender_aliases WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(account.to_string())
        .fetch_one(&mut *auth.tx)
        .await?;
        if live >= MAX_ALIASES {
            return Err(ServiceError::BadRequest("at most 20 aliases per account"));
        }
        let id = new_id()?;
        let enc = keys
            .encrypt(
                &FieldContext::new("sender_aliases.address_enc", id),
                address.as_bytes(),
            )
            .map_err(|_| ServiceError::Internal("field_encrypt"))?;
        let hash = keys.lookup_hash(HashPurpose::SenderAlias, address);
        let inserted = sqlx::query(
            "INSERT INTO sender_aliases (id, organization_id, mailbox_account_id, address_enc, address_hash,
                                         hash_key_version, created_by_membership_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid)",
        )
        .bind(id.to_string())
        .bind(auth.context.organization.to_string())
        .bind(account.to_string())
        .bind(enc)
        .bind(hash.digest.as_slice())
        .bind(i32::try_from(hash.key_version).map_err(|_| ServiceError::Internal("field_keys"))?)
        .bind(auth.context.membership.to_string())
        .execute(&mut *auth.tx)
        .await;
        match inserted {
            Ok(_) => {}
            // A concurrent declaration of the same address won the live-key race.
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                return Err(ServiceError::Conflict);
            }
            Err(e) => return Err(e.into()),
        }
        self.record_sender_event(
            &mut auth,
            caller,
            "account.alias.add",
            AuditOutcome::Succeeded,
            ("sender_alias", id),
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(SenderAddressView {
            alias: Some(id),
            address: address.to_owned(),
            name: own.name,
            source: SenderSource::Declared,
            status: SenderStatus::Unverified,
            verified_at_ms: None,
        })
    }

    /// `DELETE /v1/accounts/{account}/sender-addresses/{alias}`: tombstones the alias.
    pub async fn remove_sender_alias(
        &self,
        caller: &Caller,
        key: &str,
        account: MailboxAccountId,
        alias: Uuid,
        request_id: Option<&str>,
    ) -> Result<(), ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        self.require_manage(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let n = sqlx::query(
            "UPDATE sender_aliases SET deleted_at = now()
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND deleted_at IS NULL",
        )
        .bind(alias.to_string())
        .bind(account.to_string())
        .execute(&mut *auth.tx)
        .await?
        .rows_affected();
        if n == 0 {
            return Err(ServiceError::NotFound);
        }
        self.record_sender_event(
            &mut auth,
            caller,
            "account.alias.remove",
            AuditOutcome::Succeeded,
            ("sender_alias", alias),
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(())
    }

    /// `POST /v1/accounts/{account}/sender-addresses/{alias}/verify`: the one test submission (a human action). An
    /// already verified alias answers at once.
    pub async fn verify_sender_alias(
        &self,
        caller: &Caller,
        key: &str,
        account: MailboxAccountId,
        alias: Uuid,
        request_id: Option<&str>,
    ) -> Result<SenderAddressView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let config = self.drafts_config()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        self.require_manage(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let row = self
            .alias_rows(&mut auth, account, Some(alias))
            .await?
            .into_iter()
            .next()
            .ok_or(ServiceError::NotFound)?;
        let own = self.account_sender(&mut auth, account).await?;
        if row.status == SenderStatus::Verified {
            return Ok(row.view(own.name));
        }
        let reference = AccountRef::new(auth.context.organization, account);
        drop(auth);
        let message = check_message(&row.address, &own.address)?;
        let outcome = config.port.sender_check(&reference, &message).await;
        drop(message);
        let status = match outcome {
            Ok(()) => SenderStatus::Verified,
            Err(SendError::Provider(e))
                if matches!(
                    e.kind(),
                    ProviderErrorKind::PermissionDenied | ProviderErrorKind::Permanent
                ) =>
            {
                SenderStatus::Failed
            }
            Err(e) => return Err(send_error(e)),
        };
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        self.require_manage(&mut auth, account).await?;
        sqlx::query(
            "UPDATE sender_aliases
                SET status = $3, verified_at = CASE WHEN $3 = 'verified' THEN now() END
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND deleted_at IS NULL
                AND status <> 'verified'",
        )
        .bind(alias.to_string())
        .bind(account.to_string())
        .bind(match status {
            SenderStatus::Verified => "verified",
            _ => "failed",
        })
        .execute(&mut *auth.tx)
        .await?;
        self.record_sender_event(
            &mut auth,
            caller,
            "account.alias.verify",
            if status == SenderStatus::Verified {
                AuditOutcome::Succeeded
            } else {
                AuditOutcome::Failed
            },
            ("sender_alias", alias),
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        // Removed or verified elsewhere meanwhile: answer what the store holds now.
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let now = self
            .alias_rows(&mut auth, account, Some(alias))
            .await?
            .into_iter()
            .next()
            .ok_or(ServiceError::NotFound)?;
        Ok(now.view(own.name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_check_message_goes_from_the_alias_to_the_own_address_only() {
        let m = check_message("satış@örnek.test", "owner@example.test").expect("compose");
        let raw = String::from_utf8_lossy(m.raw()).into_owned();
        let head = raw.split("\r\n\r\n").next().unwrap_or_default();
        assert!(head.contains("From: satış@örnek.test\r\n"), "{head}");
        assert!(head.contains("To: owner@example.test\r\n"), "{head}");
        assert!(!head.to_ascii_lowercase().contains("\r\ncc:"));
        assert!(!head.to_ascii_lowercase().contains("\r\nbcc:"));
        assert!(
            head.contains("Message-ID: <"),
            "a stable Message-ID for the SMTP submission"
        );
    }

    #[test]
    fn addresses_compare_with_unicode_case_folding() {
        assert_eq!(fold(" Ayşe@Örnek.TEST "), fold("ayşe@örnek.test"));
        assert_ne!(fold("a@example.test"), fold("b@example.test"));
    }

    #[test]
    fn a_view_hides_the_address_in_debug() {
        let v = SenderAddressView {
            alias: None,
            address: "secret-person@example.test".into(),
            name: Some("Secret Person".into()),
            source: SenderSource::Provider,
            status: SenderStatus::Verified,
            verified_at_ms: None,
        };
        let shown = format!("{v:?}");
        assert!(
            !shown.contains("secret-person") && !shown.contains("Secret"),
            "{shown}"
        );
        assert!(v.usable());
    }
}

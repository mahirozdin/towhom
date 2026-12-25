// SPDX-License-Identifier: AGPL-3.0-only
//! The approval queue (P14.03, UX-16; blueprint §12.2, §13.2; ADR-0011; I-06, I-08, I-09, I-11;
//! `.claude/rules/ai-agents.md`).
//!
//! MVP is draft-only: an agent never sends on a scope alone. The path is request → human decision → send:
//!
//! * **Request** ([`Service::request_approval`], agents only, the grant lists the high-risk `mail:send`): the agent
//!   hands over the exact content; it is saved as the draft's next revision (from the revision the agent names;
//!   stale → `conflict`) and the approval is bound to the keyed hash of the exact payload ([`payload_hash`]:
//!   action, account, draft, that revision, recipients, subject, body — taken from the parse of the very message
//!   saved), the recipient set ([`recipients_hash`]), the action and an expiry. The member must hold a send grant on
//!   the account. Nothing is sent. Both hashes are HMAC-SHA-256 under the organization's field hash key
//!   ([`HashKey::Keyed`], P14.16), with the key version stored in `hash_key_version`; a row without a version was
//!   recorded before and holds the unkeyed SHA-256 ([`HashKey::Unkeyed`]), which still verifies.
//! * **Queue** ([`Service::list_approvals`]): a member sees the approvals of accounts they can send from; an agent
//!   only its own requests. IDs, hashes and times only.
//! * **Exact preview** ([`Service::approval_preview`], first-party): the provider draft is fetched and parsed
//!   transiently (never stored, I-06) and its hash recomputed: a draft edited since (another revision) or changed at
//!   the provider no longer matches and is `conflict`. What the human sees is exactly what the hash covers.
//! * **Decide** ([`Service::decide_approval`], first-party only — `approvals:decide` is never grantable): a pending,
//!   unexpired approval; approving names the payload hash of the preview the human saw and re-checks the draft
//!   revision, so any change in between invalidates it. Audited with the decider, never content.
//! * **Send** ([`Service::redeem_approval`], from `send_draft` for an agent): an approved, unexpired, unused approval
//!   of this agent, bound to the same account, draft and revision, is claimed for the send's operation (single use;
//!   a replay of the same Idempotency-Key reaches the engine's replay). Revocation is re-checked by the token check
//!   of that request and the quota by its charge, and the bound draft by [`Service::verify_claimed`] (same revision,
//!   same payload hash at the provider; P14.07), immediately before the send is recorded.

use std::collections::HashMap;

use domain::id::{DraftId, MailboxAccountId, OperationId, Uuid};
use provider_core::AccountRef;
use sha2::{Digest, Sha256};
use storage::audit::{self, AuditActor, AuditEvent, AuditOutcome};
use storage::field::{FieldKeyring, HashPurpose};
use tenancy::authz::Permission;

use crate::agents::current_agent;
use crate::drafts::{DraftContent, SEND_SCOPES};
use crate::{Caller, Service, ServiceError, has_grant, new_id, now_ms};

/// Default lifetime of a pending approval.
pub const DEFAULT_TTL_S: i64 = 86_400;
/// Shortest lifetime an agent may ask for.
pub const MIN_TTL_S: i64 = 60;
/// Longest lifetime an agent may ask for.
pub const MAX_TTL_S: i64 = 7 * 86_400;
/// Most approvals one queue answer carries.
pub const MAX_LISTED: usize = 200;

/// The scope an agent grant needs to ask for a send approval.
const SEND_SCOPE: &str = "mail:send";

/// An approval's state as the queue shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalStatus {
    /// Waiting for a human.
    Pending,
    /// Approved and not used yet.
    Approved,
    /// Denied.
    Denied,
    /// Its expiry passed before it was decided or used.
    Expired,
    /// Approved and used by its send.
    Used,
}

impl ApprovalStatus {
    fn parse(s: &str) -> Result<Self, ServiceError> {
        Ok(match s {
            "pending" => Self::Pending,
            "approved" => Self::Approved,
            "denied" => Self::Denied,
            "expired" => Self::Expired,
            "used" => Self::Used,
            _ => return Err(ServiceError::Internal("unmapped_enum")),
        })
    }

    /// The wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Denied => "denied",
            Self::Expired => "expired",
            Self::Used => "used",
        }
    }
}

/// A human decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Allow the action once.
    Approve,
    /// Refuse it.
    Deny,
}

/// One approval as listed (no content).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalView {
    /// The approval.
    pub id: Uuid,
    /// The action it allows once (`send`, …).
    pub action: String,
    /// The account.
    pub account: MailboxAccountId,
    /// The bound draft.
    pub draft: Option<DraftId>,
    /// The bound draft revision.
    pub draft_revision: Option<i64>,
    /// The requesting agent's name.
    pub requester_name: String,
    /// Hash of the exact payload (keyed per tenant; see [`HashKey`]).
    pub payload_hash: [u8; 32],
    /// Field hash key version of the hashes; `None` = recorded before P14.16 (unkeyed SHA-256).
    pub hash_key_version: Option<u32>,
    /// Its state.
    pub status: ApprovalStatus,
    /// Expiry (Unix ms).
    pub expires_at_ms: i64,
    /// Creation (Unix ms).
    pub created_at_ms: i64,
    /// Decision time (Unix ms).
    pub decided_at_ms: Option<i64>,
    /// The send that used it.
    pub operation: Option<OperationId>,
    /// Row revision.
    pub revision: i64,
}

/// The exact content an approval is bound to, read transiently from the provider draft. `Debug` shows only counts.
#[derive(Clone, PartialEq, Eq)]
pub struct ApprovalPreview {
    /// The approval.
    pub approval: ApprovalView,
    /// The account's own address (`From` of the draft).
    pub from: String,
    /// The exact content.
    pub content: DraftContent,
}

impl std::fmt::Debug for ApprovalPreview {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApprovalPreview")
            .field("approval", &self.approval)
            .field("content", &self.content)
            .finish_non_exhaustive()
    }
}

/// How an approval's hashes are made (P14.16, review P14-R0-3; data-model.md: recipients appear only as keyed
/// hashes).
#[derive(Clone, Copy, Debug)]
pub enum HashKey<'a> {
    /// The unkeyed SHA-256 of approvals recorded before P14.16 (`hash_key_version` NULL): verify only, never written.
    Unkeyed,
    /// HMAC-SHA-256 under the organization's field hash key of this version (what a new approval stores).
    Keyed(&'a FieldKeyring, u32),
}

impl HashKey<'_> {
    /// The hash of `label` followed by `material`; `None` for a key version the keyring does not hold.
    fn hash(&self, purpose: HashPurpose, label: &[u8], material: &[u8]) -> Option<[u8; 32]> {
        match self {
            Self::Unkeyed => {
                let mut h = Sha256::new();
                h.update(label);
                h.update(material);
                Some(h.finalize().into())
            }
            Self::Keyed(keys, version) => {
                let mut data = Vec::with_capacity(label.len() + material.len());
                data.extend_from_slice(label);
                data.extend_from_slice(material);
                keys.digest_with(*version, purpose, &data).map(|k| k.digest)
            }
        }
    }
}

/// The hash of the exact payload an approval binds: action, account, draft, revision and the content (recipients in
/// their order, subject, body), unambiguously encoded. Bcc recipients (P12.01) are bound too: appended only when
/// there are any, so the hash of a payload without blind recipients is unchanged (approvals recorded before stay
/// valid). `None` when `key` names a version the keyring does not hold.
pub fn payload_hash(
    key: &HashKey<'_>,
    action: &str,
    account: MailboxAccountId,
    draft: DraftId,
    revision: i64,
    content: &DraftContent,
) -> Option<[u8; 32]> {
    let mut fields = serde_json::json!([
        action,
        account.to_string(),
        draft.to_string(),
        revision,
        content.to,
        content.cc,
        content.subject,
        content.body_text,
    ]);
    if !content.bcc.is_empty()
        && let Some(list) = fields.as_array_mut()
    {
        list.push(serde_json::json!({ "bcc": content.bcc }));
    }
    key.hash(
        HashPurpose::ApprovalPayload,
        b"towhom.approval.v1\n",
        fields.to_string().as_bytes(),
    )
}

/// The hash of the recipient set (To, Cc and Bcc, case-insensitive, order-free). `None` when `key` names a version
/// the keyring does not hold.
pub fn recipients_hash(key: &HashKey<'_>, content: &DraftContent) -> Option<[u8; 32]> {
    let mut all: Vec<String> = content
        .to
        .iter()
        .chain(&content.cc)
        .chain(&content.bcc)
        .map(|a| a.to_lowercase())
        .collect();
    all.sort();
    all.dedup();
    key.hash(
        HashPurpose::ApprovalRecipients,
        b"towhom.recipients.v1\n",
        all.join("\n").as_bytes(),
    )
}

/// Lowercase hex of a hash.
pub fn hex(hash: &[u8; 32]) -> String {
    hash.iter().map(|b| format!("{b:02x}")).collect()
}

/// The content and `From` of a raw draft as the parser reads it: the top-level plain-text body, the To, Cc and Bcc
/// addresses and the decoded subject. Both the request and the preview hash this form, so the preview shows exactly
/// what the hash covers.
pub fn read_draft(raw: &[u8]) -> Result<(String, DraftContent), ServiceError> {
    let parsed = mime::parse(raw, &mime::Limits::default())
        .map_err(|_| ServiceError::Internal("draft_unreadable"))?;
    let addresses = |list: &[mime::Mailbox]| -> Vec<String> {
        list.iter().filter_map(|m| m.address.clone()).collect()
    };
    let body = parsed
        .body
        .iter()
        .find(|p| p.nested_depth == 0 && p.kind == mime::TextKind::Plain)
        .map(|p| p.text.clone())
        .unwrap_or_default();
    let from = parsed
        .headers
        .from
        .first()
        .and_then(|m| m.address.clone())
        .unwrap_or_default();
    Ok((
        from,
        DraftContent {
            to: addresses(&parsed.headers.to),
            cc: addresses(&parsed.headers.cc),
            bcc: addresses(&parsed.headers.bcc),
            subject: parsed.headers.subject.clone().unwrap_or_default(),
            body_text: body,
            rich: None,
            from: None,
        },
    ))
}

/// The draft copy `a` already says what `b` asks for: the same To and Cc addresses (case-insensitive, in order), subject
/// (as the saved copy reads back, [`subject_text`]) and plain text (line endings and trailing white space aside). Bcc
/// is not compared: an approval keeps the copy's own.
pub(crate) fn same_text(a: &DraftContent, b: &DraftContent) -> bool {
    let list =
        |l: &[String]| -> Vec<String> { l.iter().map(|s| s.trim().to_lowercase()).collect() };
    let text = |t: &str| t.replace("\r\n", "\n").trim_end().to_owned();
    list(&a.to) == list(&b.to)
        && list(&a.cc) == list(&b.cc)
        && subject_text(&a.subject) == subject_text(&b.subject)
        && text(&a.body_text) == text(&b.body_text)
}

/// A subject as [`read_draft`] reads it back from a saved copy (P14 review r1, P14-R0-5): the composer turns control
/// characters into spaces, and the parser keeps an unstructured header as single-spaced text without leading or
/// trailing white space or byte-order marks, cut to [`mime::Limits::max_header_chars`] characters. The same request
/// therefore compares equal to its own saved copy; idempotent on an already read subject.
fn subject_text(subject: &str) -> String {
    let max = mime::Limits::default().max_header_chars;
    let mut out = String::with_capacity(subject.len());
    let mut count = 0;
    let mut pending_space = false;
    for c in subject.chars() {
        let c = if c.is_control() { ' ' } else { c };
        if c.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if c == '\u{feff}' {
            continue;
        }
        let needed = usize::from(pending_space) + 1;
        if count + needed > max {
            break;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(c);
        count += needed;
    }
    out
}

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

fn parse_hex(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, chunk) in s.as_bytes().chunks(2).enumerate() {
        out[i] = u8::from_str_radix(std::str::from_utf8(chunk).ok()?, 16).ok()?;
    }
    Some(out)
}

/// `SELECT` of [`Row`] from `approvals a` joined to `agent_grants r` (the requester).
macro_rules! select_approvals {
    () => {
        "SELECT a.id::text, a.action, a.mailbox_account_id::text, a.draft_id::text, a.draft_revision,
       coalesce(r.principal_id, ''), a.exact_payload_hash,
       CASE WHEN a.operation_id IS NOT NULL THEN 'used'
            WHEN a.decision IN ('pending', 'approved') AND a.expires_at <= now() THEN 'expired'
            ELSE a.decision END,
       (extract(epoch FROM a.expires_at) * 1000)::bigint, (extract(epoch FROM a.created_at) * 1000)::bigint,
       (extract(epoch FROM a.decided_at) * 1000)::bigint, a.operation_id::text, a.revision, a.requester_id::text,
       a.hash_key_version
           FROM approvals a
           LEFT JOIN agent_grants r ON r.organization_id = a.organization_id AND r.id = a.requester_id
                                   AND a.requester_type = 'agent'"
    };
}

type Row = (
    String,
    String,
    String,
    Option<String>,
    Option<i64>,
    String,
    Vec<u8>,
    String,
    i64,
    i64,
    Option<i64>,
    Option<String>,
    i64,
    String,
    Option<i32>,
);

fn view(r: Row) -> Result<(ApprovalView, Uuid), ServiceError> {
    let bad = || ServiceError::Internal("unreadable_approval");
    let payload_hash: [u8; 32] = r.6.as_slice().try_into().map_err(|_| bad())?;
    Ok((
        ApprovalView {
            id: r.0.parse().map_err(|_| bad())?,
            action: r.1,
            account: r.2.parse().map_err(|_| bad())?,
            draft: r.3.map(|d| d.parse().map_err(|_| bad())).transpose()?,
            draft_revision: r.4,
            requester_name: r.5,
            payload_hash,
            hash_key_version: r
                .14
                .map(|v| u32::try_from(v).map_err(|_| bad()))
                .transpose()?,
            status: ApprovalStatus::parse(&r.7)?,
            expires_at_ms: r.8,
            created_at_ms: r.9,
            decided_at_ms: r.10,
            operation: r.11.map(|o| o.parse().map_err(|_| bad())).transpose()?,
            revision: r.12,
        },
        r.13.parse().map_err(|_| bad())?,
    ))
}

async fn load(
    conn: &mut sqlx::PgConnection,
    id: Uuid,
    lock: bool,
) -> Result<Option<(ApprovalView, Uuid)>, ServiceError> {
    let query = if lock {
        sqlx::query_as(concat!(
            select_approvals!(),
            " WHERE a.id = $1::uuid FOR UPDATE OF a"
        ))
    } else {
        sqlx::query_as(concat!(select_approvals!(), " WHERE a.id = $1::uuid"))
    };
    let row: Option<Row> = query
        .bind(id.to_string())
        .fetch_optional(&mut *conn)
        .await?;
    row.map(view).transpose()
}

impl Service {
    /// `POST /v1/approvals` with `Idempotency-Key: key` (agents only): saves `content` as the draft's next revision
    /// after `base_revision` and records a pending send approval bound to it, expiring after `expires_in_s`.
    #[allow(clippy::too_many_arguments)]
    pub async fn request_approval(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        draft: DraftId,
        base_revision: i64,
        content: &DraftContent,
        expires_in_s: Option<i64>,
    ) -> Result<ApprovalView, ServiceError> {
        crate::actions::validate_key(key)?;
        content.validate()?;
        if content.to.is_empty() && content.cc.is_empty() {
            return Err(ServiceError::BadRequest(
                "a send approval needs at least one recipient",
            ));
        }
        // P12.01: an agent adds no blind recipients (no hidden recipient by default; the MCP tool has no field).
        if !content.bcc.is_empty() {
            return Err(ServiceError::BadRequest(
                "an agent cannot add blind recipients",
            ));
        }
        // P12.20: an approval binds the plain-text payload it hashes and previews; a rich body is a human's draft.
        if content.rich.is_some() {
            return Err(ServiceError::BadRequest(
                "an approval binds a plain-text draft",
            ));
        }
        if base_revision < 1 {
            return Err(ServiceError::BadRequest(
                "draft_revision must be at least 1",
            ));
        }
        let ttl = expires_in_s.unwrap_or(DEFAULT_TTL_S);
        if !(MIN_TTL_S..=MAX_TTL_S).contains(&ttl) {
            return Err(ServiceError::BadRequest("expires_in_s must be 60-604800"));
        }
        let config = self.drafts_config()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let account = Self::draft_account(&mut auth, draft)
            .await?
            .ok_or(ServiceError::NotFound)?;
        Self::require_scopes(&mut auth, account, SEND_SCOPES, ServiceError::NotFound).await?;
        // Agents only, with mail:send listed: a human sends directly (checked after visibility, so nothing about
        // an invisible draft is revealed).
        let agent = current_agent()
            .filter(|a| a.scopes.iter().any(|s| s == SEND_SCOPE))
            .ok_or(ServiceError::ScopeRequired)?;
        self.charge(&auth, Some(account))?;
        let repeated: Option<String> = sqlx::query_scalar(
            "SELECT id::text FROM approvals WHERE requester_id = $1::uuid AND idempotency_key = $2",
        )
        .bind(agent.grant.to_string())
        .bind(key)
        .fetch_optional(&mut *auth.tx)
        .await?;
        if let Some(id) = repeated {
            // P14.27: the retry of a request whose answer was lost answers the same approval: the same draft and
            // expiry, from the revision before the one the approval binds (REST) or from that revision itself (a
            // composite retry that re-read the draft, MCP `mail.messages.reply`), and a copy that still says the
            // same text. Anything else under the key is `conflict`.
            let id: Uuid = id
                .parse()
                .map_err(|_| ServiceError::Internal("unreadable_id"))?;
            let (approval, _) = load(&mut auth.tx, id, false)
                .await?
                .ok_or(ServiceError::Conflict)?;
            let revision = approval.draft_revision.ok_or(ServiceError::Conflict)?;
            if approval.draft != Some(draft)
                || approval.account != account
                || !(revision - 1..=revision).contains(&base_revision)
                || approval.expires_at_ms - approval.created_at_ms != ttl * 1000
            {
                return Err(ServiceError::Conflict);
            }
            let reference = AccountRef::new(auth.context.organization, account);
            drop(auth);
            let current = Self::current_copy(&config, &reference, draft, revision)
                .await
                .map_err(|_| ServiceError::Conflict)?;
            let (_, existing) = read_draft(&current)?;
            if !same_text(&existing, content) {
                return Err(ServiceError::Conflict);
            }
            return Ok(approval);
        }
        // P12.24: the agent's content replaces the draft but keeps the Bcc of the current copy at `base_revision`
        // exactly, so the member's blind recipients are never dropped (and the human approves them in the preview).
        let current = Self::current_copy(
            &config,
            &AccountRef::new(auth.context.organization, account),
            draft,
            base_revision,
        )
        .await?;
        let (_, existing) = read_draft(&current)?;
        let content = DraftContent {
            bcc: existing.bcc,
            ..content.clone()
        };
        content.validate()?;
        // P14.20: a reply draft stays a reply: the rewrite keeps the draft's own `In-Reply-To` and `References`.
        let threading = crate::drafts::Threading::of_draft(&current);
        drop(current);
        let message = self
            .compose_for(&mut auth, account, &content, &threading)
            .await?;
        let (_, exact) = read_draft(message.raw())?;
        let organization = auth.context.organization;
        let mark = crate::drafts::save_digest(auth.context.membership, key, draft, base_revision);
        drop(auth);
        // P14.16: keyed per tenant under the current field hash key version (derived before the draft is touched).
        let keys = self.accounts_config()?.keyring(organization)?;
        let key_version = i32::try_from(keys.current_version())
            .map_err(|_| ServiceError::Internal("field_keys"))?;
        let reference = AccountRef::new(organization, account);
        let turn = config.turns.take(draft).await;
        let record = Self::save_edit(
            &config,
            turn,
            reference,
            draft,
            base_revision,
            message,
            mark,
        )
        .await?;
        let hasher = HashKey::Keyed(&keys, keys.current_version());
        let unheld = || ServiceError::Internal("field_keys");
        let hash = payload_hash(&hasher, "send", account, draft, record.revision, &exact)
            .ok_or_else(unheld)?;
        let recipients = recipients_hash(&hasher, &exact).ok_or_else(unheld)?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let id = new_id()?;
        let inserted = sqlx::query(
            "INSERT INTO approvals (id, organization_id, requester_type, requester_id, action, exact_payload_hash,
                                    mailbox_account_id, recipients_hash, expires_at, draft_id, draft_revision,
                                    idempotency_key, hash_key_version)
             VALUES ($1::uuid, $2::uuid, 'agent', $3::uuid, 'send', $4, $5::uuid, $6,
                     now() + make_interval(secs => $7::float8), $8::uuid, $9, $10, $11)",
        )
        .bind(id.to_string())
        .bind(organization.to_string())
        .bind(agent.grant.to_string())
        .bind(hash.to_vec())
        .bind(account.to_string())
        .bind(recipients.to_vec())
        .bind(ttl as f64)
        .bind(draft.to_string())
        .bind(record.revision)
        .bind(key)
        .bind(key_version)
        .execute(&mut *auth.tx)
        .await;
        match inserted {
            Ok(_) => {}
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                return Err(ServiceError::Conflict);
            }
            Err(e) => return Err(e.into()),
        }
        let mut event = AuditEvent::new(
            organization,
            AuditActor::Agent(agent.grant),
            "approval.request",
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("approval", id));
        event.approval = Some(id);
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        let (approval, _) = load(&mut auth.tx, id, false)
            .await?
            .ok_or(ServiceError::Internal("approval_vanished"))?;
        // P14.05: `approval.requested` (metadata only: IDs, action, revision, expiry).
        crate::webhooks::emit_event(
            &mut auth.tx,
            organization,
            Some(account),
            None,
            "approval.requested",
            serde_json::json!({
                "approval_id": id.to_string(),
                "action": approval.action,
                "draft_id": draft.to_string(),
                "draft_revision": record.revision,
                "expires_at": crate::streams::rfc3339_ms(approval.expires_at_ms),
            }),
        )
        .await?;
        auth.tx.commit().await?;
        Ok(approval)
    }

    /// `GET /v1/approvals`: a member's queue (approvals of accounts they can send from), an agent's own requests;
    /// pending first, then newest.
    pub async fn list_approvals(&self, caller: &Caller) -> Result<Vec<ApprovalView>, ServiceError> {
        let agent = current_agent();
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let rows: Vec<Row> = sqlx::query_as(concat!(
            select_approvals!(),
            " WHERE ($1::uuid IS NULL OR (a.requester_type = 'agent' AND a.requester_id = $1::uuid))
              ORDER BY (a.decision = 'pending' AND a.operation_id IS NULL AND a.expires_at > now()) DESC,
                       a.created_at DESC, a.id DESC
              LIMIT 1000"
        ))
            .bind(agent.as_ref().map(|a| a.grant.to_string()))
            .fetch_all(&mut *auth.tx)
            .await?;
        let membership = auth.context.membership;
        let mut sendable: HashMap<MailboxAccountId, bool> = HashMap::new();
        let mut out = Vec::new();
        for row in rows {
            let (approval, _) = view(row)?;
            let allowed = match sendable.get(&approval.account) {
                Some(v) => *v,
                None => {
                    let v =
                        has_grant(&mut auth.tx, approval.account, membership, SEND_SCOPES).await?;
                    sendable.insert(approval.account, v);
                    v
                }
            };
            if allowed {
                out.push(approval);
                if out.len() == MAX_LISTED {
                    break;
                }
            }
        }
        Ok(out)
    }

    /// Steps shared by preview and decide: a first-party caller, the approval visible (RLS) on an account the
    /// member can send from (a read-only grantee `403`, anyone else `404`).
    async fn approval_for_decider(
        &self,
        caller: &Caller,
        id: Uuid,
        lock: bool,
        charge: bool,
    ) -> Result<(tenancy::authz::Authorized, ApprovalView), ServiceError> {
        if current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let (approval, _) = load(&mut auth.tx, id, lock)
            .await?
            .ok_or(ServiceError::NotFound)?;
        Self::require_scopes(
            &mut auth,
            approval.account,
            SEND_SCOPES,
            ServiceError::NotFound,
        )
        .await?;
        if charge {
            self.charge(&auth, Some(approval.account))?;
        }
        Ok((auth, approval))
    }

    /// The bound draft read from the provider, checked against the approval: the same revision and the same
    /// payload hash, else `conflict`.
    async fn verified_content(
        &self,
        organization: domain::id::OrganizationId,
        approval: &ApprovalView,
    ) -> Result<(String, DraftContent), ServiceError> {
        let (Some(draft), Some(revision)) = (approval.draft, approval.draft_revision) else {
            return Err(ServiceError::DraftConflict);
        };
        let config = self.drafts_config()?;
        let reference = AccountRef::new(organization, approval.account);
        let (record, raw) = config
            .port
            .fetch(&reference, draft)
            .await
            .map_err(crate::drafts::send_error)?
            .ok_or(ServiceError::DraftConflict)?;
        if record.revision != revision {
            return Err(ServiceError::DraftConflict);
        }
        let (from, content) = read_draft(&raw)?;
        // P14.16: recomputed with the key version stored on the row (none = an unkeyed row recorded before); a
        // version this deployment no longer holds cannot be verified and is refused like any mismatch.
        let keys;
        let hasher = match approval.hash_key_version {
            None => HashKey::Unkeyed,
            Some(version) => {
                keys = self.accounts_config()?.keyring(organization)?;
                HashKey::Keyed(&keys, version)
            }
        };
        if payload_hash(
            &hasher,
            &approval.action,
            approval.account,
            draft,
            revision,
            &content,
        ) != Some(approval.payload_hash)
        {
            return Err(ServiceError::DraftConflict);
        }
        Ok((from, content))
    }

    /// `GET /v1/approvals/{id}` (first-party): the approval and the exact content it is bound to, verified.
    pub async fn approval_preview(
        &self,
        caller: &Caller,
        id: Uuid,
    ) -> Result<ApprovalPreview, ServiceError> {
        let (auth, approval) = self.approval_for_decider(caller, id, false, true).await?;
        let organization = auth.context.organization;
        drop(auth);
        let (from, content) = self.verified_content(organization, &approval).await?;
        Ok(ApprovalPreview {
            approval,
            from,
            content,
        })
    }

    /// `POST /v1/approvals/{id}/decide` with `Idempotency-Key: key` (first-party): approves or denies a pending,
    /// unexpired approval. Approving needs the payload hash of the preview the human saw and a draft still at the
    /// bound revision with that content.
    pub async fn decide_approval(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        id: Uuid,
        verdict: Verdict,
        seen_hash: &str,
    ) -> Result<ApprovalView, ServiceError> {
        crate::actions::validate_key(key)?;
        let seen = parse_hex(seen_hash).ok_or(ServiceError::BadRequest(
            "payload_hash must be 64 hex characters",
        ))?;
        let (auth, approval) = self.approval_for_decider(caller, id, false, true).await?;
        let organization = auth.context.organization;
        drop(auth);
        if approval.status != ApprovalStatus::Pending || seen != approval.payload_hash {
            return Err(ServiceError::Conflict);
        }
        if verdict == Verdict::Approve {
            self.verified_content(organization, &approval).await?;
        }
        let (mut auth, _) = self.approval_for_decider(caller, id, true, false).await?;
        let decision = match verdict {
            Verdict::Approve => "approved",
            Verdict::Deny => "denied",
        };
        let updated = sqlx::query(
            "UPDATE approvals SET decision = $2, decided_by_membership_id = $3::uuid, decided_at = now()
              WHERE id = $1::uuid AND decision = 'pending' AND expires_at > now() AND revision = $4
                AND exact_payload_hash = $5",
        )
        .bind(id.to_string())
        .bind(decision)
        .bind(auth.context.membership.to_string())
        .bind(approval.revision)
        .bind(seen.to_vec())
        .execute(&mut *auth.tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(ServiceError::Conflict);
        }
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(caller.user),
            match verdict {
                Verdict::Approve => "approval.approve",
                Verdict::Deny => "approval.deny",
            },
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("approval", id));
        event.approval = Some(id);
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        let (decided, _) = load(&mut auth.tx, id, false)
            .await?
            .ok_or(ServiceError::Internal("approval_vanished"))?;
        // P14.05: `approval.decided` (metadata only: IDs, action, decision).
        crate::webhooks::emit_event(
            &mut auth.tx,
            organization,
            Some(decided.account),
            None,
            "approval.decided",
            serde_json::json!({
                "approval_id": id.to_string(),
                "action": decided.action,
                "decision": decision,
            }),
        )
        .await?;
        auth.tx.commit().await?;
        Ok(decided)
    }

    /// The send step of an agent (from `send_draft`, inside its tenant transaction after the grant and quota
    /// checks): claims `approval` for `operation`. It must be this agent's approved, unexpired send approval of
    /// `account`, `draft` and `revision`; already used is `conflict` unless it was used by the operation this
    /// Idempotency-Key recorded (a replay, which returns that operation's ID). An approval of another agent, tenant
    /// or account is `404`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn redeem_approval(
        conn: &mut sqlx::PgConnection,
        agent: Uuid,
        approval: Uuid,
        account: MailboxAccountId,
        draft: DraftId,
        revision: i64,
        key: &str,
        operation: OperationId,
    ) -> Result<OperationId, ServiceError> {
        let (view, requester) = load(conn, approval, true)
            .await?
            .ok_or(ServiceError::NotFound)?;
        if requester != agent || view.account != account {
            return Err(ServiceError::NotFound);
        }
        if view.action != "send"
            || view.draft != Some(draft)
            || view.draft_revision != Some(revision)
        {
            return Err(ServiceError::Conflict);
        }
        match view.status {
            ApprovalStatus::Approved => {}
            ApprovalStatus::Used => {
                let used = view.operation.ok_or(ServiceError::Conflict)?;
                let replay: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM operation_dedupe WHERE id = $1::uuid AND dedupe_key = $2)",
                )
                .bind(used.to_string())
                .bind(key)
                .fetch_one(&mut *conn)
                .await?;
                return if replay {
                    Ok(used)
                } else {
                    Err(ServiceError::Conflict)
                };
            }
            _ => return Err(ServiceError::Conflict),
        }
        let claimed = sqlx::query(
            "UPDATE approvals SET operation_id = $2::uuid
              WHERE id = $1::uuid AND decision = 'approved' AND operation_id IS NULL AND expires_at > now()",
        )
        .bind(approval.to_string())
        .bind(operation.to_string())
        .execute(&mut *conn)
        .await?;
        if claimed.rows_affected() != 1 {
            return Err(ServiceError::Conflict);
        }
        Ok(operation)
    }

    /// The re-check right before an agent's send is recorded (P14.07, E15): the claimed approval's draft, read from
    /// the provider again, must still be at the bound revision with the approved payload hash — a recipient or any
    /// other change made after the decision (an edit, or a provider copy changed outside ToWhom) is `conflict`.
    pub(crate) async fn verify_claimed(
        &self,
        organization: domain::id::OrganizationId,
        approval: Uuid,
    ) -> Result<(), ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        let (view, _) = load(&mut tx, approval, false)
            .await?
            .ok_or(ServiceError::Conflict)?;
        tx.rollback().await?;
        self.verified_content(organization, &view).await.map(|_| ())
    }

    /// Releases a claim whose send was not recorded (the engine refused it), so the approval stays usable.
    pub(crate) async fn release_approval(
        &self,
        organization: domain::id::OrganizationId,
        approval: Uuid,
        operation: OperationId,
    ) -> Result<(), ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        sqlx::query(
            "UPDATE approvals SET operation_id = NULL
              WHERE id = $1::uuid AND operation_id = $2::uuid
                AND NOT EXISTS (SELECT 1 FROM operation_dedupe WHERE id = $2::uuid)",
        )
        .bind(approval.to_string())
        .bind(operation.to_string())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type Edit = Box<dyn Fn(&mut DraftContent)>;

    fn ph(
        action: &str,
        account: MailboxAccountId,
        draft: DraftId,
        revision: i64,
        c: &DraftContent,
    ) -> [u8; 32] {
        payload_hash(&HashKey::Unkeyed, action, account, draft, revision, c).expect("unkeyed")
    }

    fn rh(c: &DraftContent) -> [u8; 32] {
        recipients_hash(&HashKey::Unkeyed, c).expect("unkeyed")
    }

    fn ring(organization: &str, roots: &[(u32, &[u8])], current: u32) -> FieldKeyring {
        FieldKeyring::derive(organization.parse().expect("org"), roots, current).expect("keyring")
    }

    const ROOT_1: &[u8] = b"approval-test-root-1-0123456789abcdef";
    const ROOT_2: &[u8] = b"approval-test-root-2-fedcba9876543210";
    const ORG_1: &str = "01900000-0000-7000-8000-0000000000a1";
    const ORG_2: &str = "01900000-0000-7000-8000-0000000000a2";

    #[test]
    fn keyed_hashes_are_tenant_scoped_versioned_and_never_the_unkeyed_sha() {
        // P14.16 (P14-R0-3): the stored hashes are keyed per tenant; the unkeyed form remains only to verify rows
        // recorded before, and a key version that is not held verifies nothing.
        let (account, draft) = ids();
        let c = content();
        let a = ring(ORG_1, &[(1, ROOT_1)], 1);
        let b = ring(ORG_2, &[(1, ROOT_1)], 1);
        let rotated = ring(ORG_1, &[(1, ROOT_1), (2, ROOT_2)], 2);
        let keyed = |k: &HashKey<'_>| payload_hash(k, "send", account, draft, 2, &c);
        let ka = keyed(&HashKey::Keyed(&a, 1)).expect("held");
        assert_eq!(keyed(&HashKey::Keyed(&a, 1)), Some(ka), "deterministic");
        assert_ne!(
            ka,
            ph("send", account, draft, 2, &c),
            "not the plain SHA-256"
        );
        assert_ne!(Some(ka), keyed(&HashKey::Keyed(&b, 1)), "tenant-scoped");
        assert_eq!(
            keyed(&HashKey::Keyed(&rotated, 1)),
            Some(ka),
            "an old version still verifies"
        );
        assert_ne!(keyed(&HashKey::Keyed(&rotated, 2)), Some(ka));
        assert_eq!(
            keyed(&HashKey::Keyed(&a, 2)),
            None,
            "an unheld version is refused"
        );
        // The payload and recipient hashes of one tenant never coincide, and any change still changes the hash.
        let ra = recipients_hash(&HashKey::Keyed(&a, 1), &c).expect("held");
        assert_ne!(ra, rh(&c));
        assert_ne!(Some(ra), recipients_hash(&HashKey::Keyed(&b, 1), &c));
        assert_eq!(recipients_hash(&HashKey::Keyed(&a, 7), &c), None);
        let mut swapped = c.clone();
        std::mem::swap(&mut swapped.to, &mut swapped.cc);
        assert_eq!(
            recipients_hash(&HashKey::Keyed(&a, 1), &swapped),
            Some(ra),
            "still the set"
        );
        assert_ne!(
            payload_hash(&HashKey::Keyed(&a, 1), "send", account, draft, 2, &swapped),
            Some(ka)
        );
        let mut added = c.clone();
        added.to.push("x@example.test".to_owned());
        assert_ne!(recipients_hash(&HashKey::Keyed(&a, 1), &added), Some(ra));
    }

    fn content() -> DraftContent {
        DraftContent {
            to: vec!["a@example.test".to_owned()],
            cc: vec!["B@Example.test".to_owned()],
            bcc: Vec::new(),
            subject: "Toplantı".to_owned(),
            body_text: "Merhaba,\r\nyarın.".to_owned(),
            rich: None,
            from: None,
        }
    }

    fn ids() -> (MailboxAccountId, DraftId) {
        (
            "01900000-0000-7000-8000-00000001a001".parse().expect("id"),
            "01900000-0000-7000-8000-0000000de001".parse().expect("id"),
        )
    }

    #[test]
    fn any_change_of_the_bound_payload_changes_the_hash() {
        let (account, draft) = ids();
        let base = ph("send", account, draft, 2, &content());
        assert_eq!(base, ph("send", account, draft, 2, &content()));
        let other_account: MailboxAccountId =
            "01900000-0000-7000-8000-00000001a002".parse().expect("id");
        let other_draft: DraftId = "01900000-0000-7000-8000-0000000de002".parse().expect("id");
        assert_ne!(base, ph("delete", account, draft, 2, &content()));
        assert_ne!(base, ph("send", other_account, draft, 2, &content()));
        assert_ne!(base, ph("send", account, other_draft, 2, &content()));
        assert_ne!(base, ph("send", account, draft, 3, &content()));
        let edits: Vec<Edit> = vec![
            Box::new(|c| c.to.push("x@example.test".to_owned())),
            Box::new(|c| c.to[0] = "evil@example.test".to_owned()),
            Box::new(|c| std::mem::swap(&mut c.to, &mut c.cc)),
            Box::new(|c| c.subject.push(' ')),
            Box::new(|c| c.body_text = "Merhaba,\nyarın.".to_owned()),
            Box::new(|c| c.bcc.push("gizli@example.test".to_owned())),
        ];
        for edit in edits {
            let mut c = content();
            edit(&mut c);
            assert_ne!(base, ph("send", account, draft, 2, &c));
        }
        // Field boundaries cannot be shifted: moving text between subject and body is another payload.
        let mut a = content();
        a.subject = "ab".to_owned();
        a.body_text = "c".to_owned();
        let mut b = content();
        b.subject = "a".to_owned();
        b.body_text = "bc".to_owned();
        assert_ne!(
            ph("send", account, draft, 2, &a),
            ph("send", account, draft, 2, &b)
        );
    }

    #[test]
    fn the_recipient_hash_is_the_set() {
        let mut swapped = content();
        swapped.to = vec!["b@example.test".to_owned()];
        swapped.cc = vec!["A@EXAMPLE.TEST".to_owned()];
        assert_eq!(rh(&content()), rh(&swapped));
        let mut added = content();
        added.cc.push("c@example.test".to_owned());
        assert_ne!(rh(&content()), rh(&added));
        // P12.01: a hidden recipient added after the decision changes the set.
        let mut blind = content();
        blind.bcc.push("gizli@example.test".to_owned());
        assert_ne!(rh(&content()), rh(&blind));
    }

    #[test]
    fn hashes_without_blind_recipients_keep_their_v1_value() {
        // The v1 encoding before Bcc existed: approvals recorded then must still verify.
        let (account, draft) = ids();
        let c = content();
        let fields = serde_json::json!([
            "send",
            account.to_string(),
            draft.to_string(),
            2,
            c.to,
            c.cc,
            c.subject,
            c.body_text,
        ]);
        let mut h = Sha256::new();
        h.update(b"towhom.approval.v1\n");
        h.update(fields.to_string().as_bytes());
        let v1: [u8; 32] = h.finalize().into();
        assert_eq!(ph("send", account, draft, 2, &c), v1);
    }

    #[test]
    fn hex_round_trips_and_refuses_bad_input() {
        let (account, draft) = ids();
        let h = ph("send", account, draft, 1, &content());
        assert_eq!(parse_hex(&hex(&h)), Some(h));
        assert_eq!(parse_hex(&hex(&h).to_uppercase()), Some(h));
        assert_eq!(parse_hex(""), None);
        assert_eq!(parse_hex(&"g".repeat(64)), None);
        assert_eq!(parse_hex(&hex(&h)[..62]), None);
    }

    #[test]
    fn the_composed_draft_reads_back_as_its_content() {
        let c = content();
        let raw = crate::drafts::compose(
            "gönderen@örnek.test",
            &c,
            1_800_000_000_000,
            "id@örnek.test",
        );
        let (from, read) = read_draft(&raw).expect("read");
        assert_eq!(from, "gönderen@örnek.test");
        assert_eq!(read.to, vec!["a@example.test"]);
        assert_eq!(read.cc, vec!["B@example.test"]);
        assert!(read.bcc.is_empty());
        assert_eq!(read.subject, "Toplantı");
        assert!(
            read.body_text.starts_with("Merhaba,"),
            "{:?}",
            read.body_text
        );
        assert!(read.body_text.contains("yarın."));
        let mut blind = content();
        blind.bcc = vec!["gizli@örnek.test".to_owned()];
        let raw = crate::drafts::compose("a@example.test", &blind, 0, "id2@example.test");
        let read = read_draft(&raw).expect("read").1;
        assert_eq!(read.bcc, vec!["gizli@örnek.test"]);
        assert_eq!(read.to, vec!["a@example.test"]);
    }

    /// P14 review r1 (P14-R0-5): a request is the same text as its own saved copy whatever white space, control
    /// characters or byte-order marks its subject has, while a subject that differs in a visible character is not.
    #[test]
    fn a_request_matches_its_own_saved_copy_whatever_its_subject_spacing() {
        for subject in [
            "Re:  Rapor   ve  fatura",
            "  Toplantı\tyarın  ",
            "a\u{feff}b\u{7}c",
            "Satır\r\nkırığı",
            "",
            &"ş ".repeat(1500),
        ] {
            let mut c = content();
            c.subject = subject.to_owned();
            let raw = crate::drafts::compose("a@example.test", &c, 0, "id3@example.test");
            let read = read_draft(&raw).expect("read").1;
            assert!(
                same_text(&read, &c),
                "{subject:?} read back as {:?}",
                read.subject
            );
            let mut other = c.clone();
            other.subject = format!("!{subject}");
            assert!(!same_text(&read, &other), "{subject:?}");
        }
    }
}

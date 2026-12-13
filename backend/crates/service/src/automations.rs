// SPDX-License-Identifier: AGPL-3.0-only
//! Automation policies, draft-only (P14.10; blueprint §12.1–12.3, docs/architecture/automation.md; ADR-0011, I-08,
//! I-09, I-11).
//!
//! `/v1/automations` keeps the caller's own explicit, revocable automation policies. Every call runs the usual steps
//! (organization, authorization `MailboxRead`, quota) in one tenant transaction (RLS); a policy belongs to the
//! member who created it, so another member's or another tenant's policy is `404`.
//!
//! * **Definition** ([`AutomationPolicy::parse`], `contracts/policy-schema/automation-policy.v1.schema.json`): strict
//!   JSON (unknown or duplicate keys refused), bounded, no SQL, regex or code. MVP is draft-only (I-08): any
//!   `send_mode` other than `draft_only` is `422 send_mode_not_allowed`. The §12.3 guardrails are checked when the
//!   definition is saved: no new recipients, no attachments, loop protection (RFC 3834) always on, every
//!   human-confirmation category kept, a non-empty sender allowlist, a future expiry at most
//!   [`MAX_EXPIRY_DAYS`] ahead. `account_id` must be an account the caller holds a draft-capable grant on: no grant
//!   is `422 account_not_granted` exactly like an unknown account (existence never revealed), a read-only grant is
//!   `403`.
//! * **Lifecycle**: a new policy is a `draft`; `PATCH` with the current `revision` (server-owned, +1 on every change;
//!   a stale one is `409 stale_revision`) replaces the definition (back to `draft`: a changed policy is never live
//!   before it is enabled again) and/or sets `enabled` / `paused`. A policy past `expires_at` reads `expired` and
//!   cannot be enabled (`409 policy_expired`) until a new definition gives it a new expiry. The **kill switch**
//!   (`POST …/kill`) revokes the policy for good and cancels its unfinished runs; a revoked policy cannot change
//!   (`409 policy_revoked`). Every change is audited with the policy revision (never the definition).
//! * **Dry run** (`GET …/dry-run`): the deterministic policy validator ([`evaluate`]) over the newest
//!   [`DRY_RUN_WINDOW`] live, non-draft messages of the policy's account, oldest first like arriving mail: for each,
//!   `draft` (what the policy would prepare) or `blocked` with the first guardrail that stops it. It writes nothing,
//!   creates no draft and sends nothing; the answer carries IDs, times and codes only (I-06).
//!
//! The validator is fail-closed: an unclassified message, a stale classification or an unknown sender type blocks;
//! a top category or reason code that needs a human (finance, legal, security, phishing) blocks. Executing a policy
//! on live triggers and policy-bound auto-send are post-MVP (P19.03); nothing here reaches the provider.

use std::collections::HashMap;

use domain::id::{MailboxAccountId, MembershipId, MessageId, Uuid};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::postgres::PgConnection;
use storage::audit::{self, AuditActor, AuditEvent, AuditOutcome};
use storage::field::FieldContext;
use tenancy::authz::Permission;

use crate::drafts::parse_rfc3339_ms;
use crate::streams::rfc3339_ms;
use crate::{Caller, READ_SCOPES, Service, ServiceError, has_grant, new_id, now_ms};

/// Longest definition text.
pub const MAX_DEFINITION_BYTES: usize = 16_384;
/// Longest policy name, in characters.
pub const MAX_NAME_CHARS: usize = 80;
/// Most sender allowlist entries.
pub const MAX_ALLOWLIST: usize = 50;
/// Longest allowlist entry (RFC 5321 path limit).
pub const MAX_ALLOWLIST_ENTRY: usize = 254;
/// Highest `max_drafts_per_day`.
pub const MAX_DRAFTS_PER_DAY: u32 = 100;
/// Highest `max_drafts_per_thread`.
pub const MAX_DRAFTS_PER_THREAD: u32 = 10;
/// Highest `budget_units_per_day`.
pub const MAX_BUDGET_UNITS: u32 = 1_000_000;
/// Furthest expiry, in days from now.
pub const MAX_EXPIRY_DAYS: i64 = 366;
/// Live policies one member may keep (engineering bound).
pub const MAX_POLICIES_PER_MEMBER: i64 = 100;
/// Newest live messages a dry run evaluates.
pub const DRY_RUN_WINDOW: i64 = 200;
/// Results a dry run lists, newest first (the counts cover the whole window).
pub const DRY_RUN_ITEMS: usize = 50;

/// The only send mode MVP accepts (I-08).
pub const DRAFT_ONLY: &str = "draft_only";
/// Every send mode the schema names; all but [`DRAFT_ONLY`] are refused in MVP.
pub const SEND_MODES: &[&str] = &["draft_only", "approval_required", "auto_if_policy_passes"];
/// Categories that always need a human (§12.3); a policy can list them, never drop one.
pub const APPROVAL_CATEGORIES: &[&str] = &[
    "payment",
    "account_change",
    "credential",
    "legal_commitment",
    "contract",
    "sensitive_personal_data",
    "confidential_attachment",
    "unknown_sender",
];
/// Grant scopes that may hold a draft on an account.
pub(crate) const DRAFT_SCOPES: &[&str] = &["draft", "send_as", "send_on_behalf", "manage"];

/// Top categories that stand for bulk mail (`exclude_bulk`).
const BULK_CATEGORIES: &[&str] = &["newsletter", "promotion", "social"];
/// Top categories that need a human (payment, legal and contracts, account security).
const HUMAN_CATEGORIES: &[&str] = &["finance", "legal", "security"];
/// Classification reason codes that need a human.
const HUMAN_REASONS: &[&str] = &["security_alert", "phishing_suspected"];

/// The trigger that starts a policy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Trigger {
    /// Every new message of the account.
    MessageReceived,
    /// A classified message whose top category is this taxonomy v1 category.
    MessageClassified(String),
}

/// A decoded, validated policy definition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutomationPolicy {
    /// Display name (the owner's own text).
    pub name: String,
    /// The account the policy works on.
    pub account: MailboxAccountId,
    /// What starts it.
    pub trigger: Trigger,
    /// Lowercased exact addresses and domains.
    pub sender_allowlist: Vec<String>,
    /// Newsletter, promotion and social mail stays out.
    pub exclude_bulk: bool,
    /// `draft`, optionally `reply_with_template`.
    pub allowed_actions: Vec<String>,
    /// The template of `reply_with_template`.
    pub template: Option<Uuid>,
    /// Drafts per UTC day.
    pub max_drafts_per_day: u32,
    /// Drafts per thread.
    pub max_drafts_per_thread: u32,
    /// Expiry (Unix ms).
    pub expires_at_ms: i64,
    /// Budget units per day.
    pub budget_units_per_day: u32,
    canonical: String,
}

/// Why a definition is refused (422 `invalid_policy`; the code is the error message).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PolicyError(pub &'static str);

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RawTrigger {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    category: Option<String>,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RawConditions {
    sender_allowlist: Vec<String>,
    #[serde(default = "yes")]
    exclude_bulk: bool,
    #[serde(default = "yes")]
    exclude_auto_submitted: bool,
}

fn all_categories() -> Vec<String> {
    APPROVAL_CATEGORIES
        .iter()
        .map(|c| (*c).to_owned())
        .collect()
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RawPolicy {
    name: String,
    account_id: String,
    trigger: RawTrigger,
    conditions: RawConditions,
    allowed_actions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    template_id: Option<String>,
    send_mode: String,
    max_drafts_per_day: u32,
    max_drafts_per_thread: u32,
    #[serde(default)]
    allow_new_recipients: bool,
    #[serde(default)]
    allow_attachments: bool,
    #[serde(default = "all_categories")]
    approval_required_for: Vec<String>,
    expires_at: String,
    #[serde(default)]
    budget_units_per_day: u32,
}

/// The taxonomy v1 category labels (the decision engine's fixed task set).
fn categories() -> Vec<&'static str> {
    decision_engine::TaskRegistry::taxonomy_v1()
        .task("category")
        .map(|t| t.labels.iter().map(|l| l.name).collect())
        .unwrap_or_default()
}

/// An exact address (`local@domain`) or an exact domain, lowercased; `None` when it is neither.
fn allowlist_entry(raw: &str) -> Option<String> {
    let s = raw.to_ascii_lowercase();
    if s.len() < 3 || s.len() > MAX_ALLOWLIST_ENTRY || !s.is_ascii() {
        return None;
    }
    let domain_ok = |d: &str| {
        d.contains('.')
            && !d.starts_with('.')
            && !d.ends_with('.')
            && !d.contains("..")
            && d.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-')
    };
    match s.split_once('@') {
        Some((local, domain)) => {
            let local_ok = !local.is_empty()
                && local
                    .bytes()
                    .all(|c| c.is_ascii_graphic() && !matches!(c, b'@' | b'*' | b'"' | b'\\'));
            (local_ok && !domain.contains('@') && domain_ok(domain)).then_some(s)
        }
        None => domain_ok(&s).then_some(s),
    }
}

impl AutomationPolicy {
    /// Decodes and validates `text` at `now_ms`. The account is only parsed here; the caller checks the grant.
    pub fn parse(text: &str, now_ms: i64) -> Result<Self, PolicyError> {
        if text.len() > MAX_DEFINITION_BYTES {
            return Err(PolicyError("too_large"));
        }
        let raw: RawPolicy =
            serde_json::from_str(text).map_err(|_| PolicyError("schema_violation"))?;
        let name = raw.name.trim().to_owned();
        if name.is_empty()
            || name.chars().count() > MAX_NAME_CHARS
            || name.chars().any(char::is_control)
        {
            return Err(PolicyError("invalid_name"));
        }
        let account: MailboxAccountId = raw
            .account_id
            .parse()
            .map_err(|_| PolicyError("account_not_granted"))?;
        // I-08: MVP is draft-only; every send mode is refused (the schema names them, so they are not unknown).
        if !SEND_MODES.contains(&raw.send_mode.as_str()) {
            return Err(PolicyError("schema_violation"));
        }
        if raw.send_mode != DRAFT_ONLY {
            return Err(PolicyError("send_mode_not_allowed"));
        }
        // §12.3 guardrails.
        if raw.allow_new_recipients {
            return Err(PolicyError("new_recipients_not_allowed"));
        }
        if raw.allow_attachments {
            return Err(PolicyError("attachments_not_allowed"));
        }
        if !raw.conditions.exclude_auto_submitted {
            return Err(PolicyError("loop_protection_required"));
        }
        let mut seen = Vec::new();
        for c in &raw.approval_required_for {
            if !APPROVAL_CATEGORIES.contains(&c.as_str()) || seen.contains(c) {
                return Err(PolicyError("schema_violation"));
            }
            seen.push(c.clone());
        }
        if APPROVAL_CATEGORIES
            .iter()
            .any(|c| !raw.approval_required_for.iter().any(|x| x == c))
        {
            return Err(PolicyError("guardrail_weakened"));
        }
        let trigger = match (raw.trigger.kind.as_str(), &raw.trigger.category) {
            ("message.received", None) => Trigger::MessageReceived,
            ("message.classified", Some(c)) => {
                if !categories().contains(&c.as_str()) {
                    return Err(PolicyError("unknown_category"));
                }
                Trigger::MessageClassified(c.clone())
            }
            ("message.received" | "message.classified", _) => {
                return Err(PolicyError("invalid_trigger"));
            }
            _ => return Err(PolicyError("schema_violation")),
        };
        let list = &raw.conditions.sender_allowlist;
        if list.is_empty() {
            return Err(PolicyError("sender_allowlist_required"));
        }
        if list.len() > MAX_ALLOWLIST {
            return Err(PolicyError("too_many_senders"));
        }
        let mut sender_allowlist = Vec::new();
        for e in list {
            let e = allowlist_entry(e).ok_or(PolicyError("invalid_sender"))?;
            if sender_allowlist.contains(&e) {
                return Err(PolicyError("duplicate_sender"));
            }
            sender_allowlist.push(e);
        }
        let actions = &raw.allowed_actions;
        let valid_actions = !actions.is_empty()
            && actions.len() <= 2
            && actions
                .iter()
                .all(|a| a == "draft" || a == "reply_with_template")
            && !(actions.len() == 2 && actions[0] == actions[1]);
        if !valid_actions {
            return Err(PolicyError("schema_violation"));
        }
        let wants_template = actions.iter().any(|a| a == "reply_with_template");
        let template = match (&raw.template_id, wants_template) {
            (Some(t), true) => Some(
                t.parse::<Uuid>()
                    .map_err(|_| PolicyError("invalid_template"))?,
            ),
            (None, false) => None,
            (None, true) => return Err(PolicyError("template_required")),
            (Some(_), false) => return Err(PolicyError("template_unexpected")),
        };
        if !(1..=MAX_DRAFTS_PER_DAY).contains(&raw.max_drafts_per_day)
            || !(1..=MAX_DRAFTS_PER_THREAD).contains(&raw.max_drafts_per_thread)
            || raw.budget_units_per_day > MAX_BUDGET_UNITS
        {
            return Err(PolicyError("limit_out_of_range"));
        }
        let expires_at_ms =
            parse_rfc3339_ms(&raw.expires_at).ok_or(PolicyError("schema_violation"))?;
        if expires_at_ms <= now_ms {
            return Err(PolicyError("expiry_in_past"));
        }
        if expires_at_ms > now_ms + MAX_EXPIRY_DAYS * 86_400_000 {
            return Err(PolicyError("expiry_too_far"));
        }
        let mut canon = raw;
        canon.name = name.clone();
        canon.account_id = account.to_string();
        canon.conditions.sender_allowlist = sender_allowlist.clone();
        canon.template_id = template.map(|t| t.to_string());
        canon.approval_required_for = all_categories();
        canon.expires_at = rfc3339_ms(expires_at_ms);
        let canonical =
            serde_json::to_string(&canon).map_err(|_| PolicyError("schema_violation"))?;
        Ok(AutomationPolicy {
            name,
            account,
            trigger,
            sender_allowlist,
            exclude_bulk: canon.conditions.exclude_bulk,
            allowed_actions: canon.allowed_actions,
            template,
            max_drafts_per_day: canon.max_drafts_per_day,
            max_drafts_per_thread: canon.max_drafts_per_thread,
            expires_at_ms,
            budget_units_per_day: canon.budget_units_per_day,
            canonical,
        })
    }

    /// The canonical JSON text stored (defaults filled, allowlist lowercased, expiry in UTC).
    pub fn canonical_json(&self) -> &str {
        &self.canonical
    }

    fn triggers_json(&self) -> String {
        match &self.trigger {
            Trigger::MessageReceived => r#"[{"type":"message.received"}]"#.to_owned(),
            Trigger::MessageClassified(c) => {
                serde_json::json!([{"type": "message.classified", "category": c}]).to_string()
            }
        }
    }

    fn allows_sender(&self, sender: &str) -> bool {
        let domain = sender.rsplit_once('@').map(|(_, d)| d);
        self.sender_allowlist
            .iter()
            .any(|e| e == sender || (!e.contains('@') && Some(e.as_str()) == domain))
    }
}

/// What the validator knows about one message (metadata and the decision engine's output only).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MessageFacts {
    /// The From address, lowercased (`None`: none or unreadable).
    pub sender: Option<String>,
    /// The message is answered already.
    pub answered: bool,
    /// A current classification exists (same message revision).
    pub classified: bool,
    /// Its top `sender_type` label.
    pub sender_type: Option<String>,
    /// Its top category label.
    pub top_category: Option<String>,
    /// Its reason codes.
    pub reason_codes: Vec<String>,
}

/// Why the policy would not prepare a draft for a message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockReason {
    /// The trigger's category is not the message's top category.
    TriggerMismatch,
    /// No current classification (fail closed).
    Unclassified,
    /// The thread is answered already (loop protection).
    AlreadyReplied,
    /// No readable sender.
    NoSender,
    /// The account's own address sent it (loop protection).
    OwnSender,
    /// The sender is not on the allowlist (unknown senders need a human).
    SenderNotAllowlisted,
    /// Automated or mixed sender (RFC 3834: automated-to-automated stays off).
    AutomatedSender,
    /// The sender type is not known (fail closed).
    UncertainSender,
    /// Newsletter, promotion or social mail with `exclude_bulk`.
    Bulk,
    /// Payment, legal, account security or phishing: a human decides.
    NeedsHuman,
    /// `max_drafts_per_thread` reached.
    ThreadLimit,
    /// `max_drafts_per_day` reached.
    DailyLimit,
}

impl BlockReason {
    /// Wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TriggerMismatch => "trigger_mismatch",
            Self::Unclassified => "unclassified",
            Self::AlreadyReplied => "already_replied",
            Self::NoSender => "no_sender",
            Self::OwnSender => "own_sender",
            Self::SenderNotAllowlisted => "sender_not_allowlisted",
            Self::AutomatedSender => "automated_sender",
            Self::UncertainSender => "uncertain_sender",
            Self::Bulk => "bulk",
            Self::NeedsHuman => "needs_human",
            Self::ThreadLimit => "thread_limit",
            Self::DailyLimit => "daily_limit",
        }
    }
}

/// The deterministic policy validator for one message (limits are applied by the caller): the first guardrail
/// that stops it, or `Ok` when the policy would prepare a draft. `own` is the account's own address, lowercased.
pub fn evaluate(policy: &AutomationPolicy, m: &MessageFacts, own: &str) -> Result<(), BlockReason> {
    if let Trigger::MessageClassified(c) = &policy.trigger {
        if !m.classified {
            return Err(BlockReason::Unclassified);
        }
        if m.top_category.as_deref() != Some(c.as_str()) {
            return Err(BlockReason::TriggerMismatch);
        }
    }
    if m.answered {
        return Err(BlockReason::AlreadyReplied);
    }
    let Some(sender) = m.sender.as_deref() else {
        return Err(BlockReason::NoSender);
    };
    if sender == own {
        return Err(BlockReason::OwnSender);
    }
    if !policy.allows_sender(sender) {
        return Err(BlockReason::SenderNotAllowlisted);
    }
    match (m.classified, m.sender_type.as_deref()) {
        (true, Some("human")) => {}
        (true, Some("automated" | "mixed")) => return Err(BlockReason::AutomatedSender),
        _ => return Err(BlockReason::UncertainSender),
    }
    if policy.exclude_bulk
        && m.top_category
            .as_deref()
            .is_some_and(|c| BULK_CATEGORIES.contains(&c))
    {
        return Err(BlockReason::Bulk);
    }
    if m.top_category
        .as_deref()
        .is_some_and(|c| HUMAN_CATEGORIES.contains(&c))
        || m.reason_codes
            .iter()
            .any(|r| HUMAN_REASONS.contains(&r.as_str()))
    {
        return Err(BlockReason::NeedsHuman);
    }
    Ok(())
}

/// Lifecycle state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolicyStatus {
    /// Saved, not live.
    Draft,
    /// Live (would run on triggers).
    Enabled,
    /// Paused by the owner.
    Paused,
    /// Past `expires_at`.
    Expired,
    /// Killed for good.
    Revoked,
}

impl PolicyStatus {
    /// Wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Enabled => "enabled",
            Self::Paused => "paused",
            Self::Expired => "expired",
            Self::Revoked => "revoked",
        }
    }

    fn parse(s: &str) -> Result<Self, ServiceError> {
        Ok(match s {
            "draft" => Self::Draft,
            "enabled" => Self::Enabled,
            "paused" => Self::Paused,
            "expired" => Self::Expired,
            "revoked" => Self::Revoked,
            _ => return Err(ServiceError::Internal("unreadable_policy")),
        })
    }
}

/// One of the caller's policies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutomationView {
    /// The policy.
    pub id: Uuid,
    /// Display name.
    pub name: String,
    /// Its account.
    pub account: MailboxAccountId,
    /// Lifecycle state (an elapsed expiry reads `expired`).
    pub status: PolicyStatus,
    /// Server-owned revision (+1 on every change).
    pub revision: u64,
    /// Expiry (Unix ms).
    pub expires_at_ms: i64,
    /// Canonical definition JSON.
    pub definition: String,
}

/// The status a `PATCH` asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetStatus {
    /// Make it live.
    Enabled,
    /// Pause it.
    Paused,
}

/// `PATCH /v1/automations/{id}`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutomationUpdate {
    /// The revision the change is based on.
    pub revision: u64,
    /// A new definition text.
    pub definition: Option<String>,
    /// A new status.
    pub status: Option<TargetStatus>,
}

/// One message of a dry run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DryRunItem {
    /// The message.
    pub message: MessageId,
    /// Receive time (Unix ms).
    pub received_at_ms: i64,
    /// `None`: the policy would prepare a draft; else why not.
    pub blocked: Option<BlockReason>,
}

/// `GET /v1/automations/{id}/dry-run`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DryRun {
    /// The policy.
    pub id: Uuid,
    /// Its revision evaluated.
    pub revision: u64,
    /// Its status (a dry run works in every state).
    pub status: PolicyStatus,
    /// Messages evaluated.
    pub evaluated: u64,
    /// Drafts the policy would prepare.
    pub would_draft: u64,
    /// Messages blocked.
    pub blocked: u64,
    /// Always 0: MVP is draft-only (I-08).
    pub would_send: u64,
    /// The window held all live mail of the account.
    pub window_complete: bool,
    /// Newest first, at most [`DRY_RUN_ITEMS`].
    pub items: Vec<DryRunItem>,
}

fn invalid(e: PolicyError) -> ServiceError {
    ServiceError::InvalidPolicy(e.0)
}

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

const POLICY_COLUMNS: &str = "id::text AS id, mailbox_account_id::text AS account, status, revision, \
     (extract(epoch FROM expires_at) * 1000)::bigint AS expires_at_ms, definition::text AS definition, update_key, \
     update_digest";

#[derive(sqlx::FromRow)]
struct PolicyRow {
    id: String,
    account: String,
    status: String,
    revision: i64,
    expires_at_ms: Option<i64>,
    definition: String,
    update_key: Option<String>,
    update_digest: Option<Vec<u8>>,
}

impl PolicyRow {
    fn uuid(&self) -> Result<Uuid, ServiceError> {
        self.id
            .parse()
            .map_err(|_| ServiceError::Internal("unreadable_policy"))
    }

    fn revision(&self) -> Result<u64, ServiceError> {
        u64::try_from(self.revision).map_err(|_| ServiceError::Internal("unreadable_policy"))
    }

    fn status(&self, now: i64) -> Result<PolicyStatus, ServiceError> {
        let stored = PolicyStatus::parse(&self.status)?;
        let elapsed = self.expires_at_ms.is_none_or(|e| e <= now);
        Ok(match stored {
            PolicyStatus::Draft | PolicyStatus::Enabled | PolicyStatus::Paused if elapsed => {
                PolicyStatus::Expired
            }
            s => s,
        })
    }

    fn view(&self, now: i64) -> Result<AutomationView, ServiceError> {
        let bad = || ServiceError::Internal("unreadable_policy");
        let def: serde_json::Value = serde_json::from_str(&self.definition).map_err(|_| bad())?;
        Ok(AutomationView {
            id: self.uuid()?,
            name: def["name"].as_str().unwrap_or_default().to_owned(),
            account: self.account.parse().map_err(|_| bad())?,
            status: self.status(now)?,
            revision: self.revision()?,
            expires_at_ms: self.expires_at_ms.unwrap_or(0),
            definition: self.definition.clone(),
        })
    }
}

/// The caller's own live policy (`for_update` locks it), else 404.
async fn mine(
    conn: &mut PgConnection,
    membership: MembershipId,
    id: Uuid,
    for_update: bool,
) -> Result<PolicyRow, ServiceError> {
    let sql = format!(
        "SELECT {POLICY_COLUMNS} FROM automation_policies
          WHERE id = $1::uuid AND membership_id = $2::uuid AND deleted_at IS NULL{}",
        if for_update { " FOR UPDATE" } else { "" }
    );
    sqlx::query_as::<_, PolicyRow>(sqlx::AssertSqlSafe(sql))
        .bind(id.to_string())
        .bind(membership.to_string())
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(ServiceError::NotFound)
}

/// A draft-capable grant on `account`: none at all is `422 account_not_granted` (like an unknown account), a
/// read-only grant is `403`.
async fn require_draft_grant(
    conn: &mut PgConnection,
    account: MailboxAccountId,
    membership: MembershipId,
) -> Result<(), ServiceError> {
    if has_grant(conn, account, membership, DRAFT_SCOPES).await? {
        Ok(())
    } else if has_grant(conn, account, membership, READ_SCOPES).await? {
        Err(ServiceError::ScopeRequired)
    } else {
        Err(ServiceError::InvalidPolicy("account_not_granted"))
    }
}

fn update_digest(update: &AutomationUpdate) -> Vec<u8> {
    let canonical = format!(
        "towhom.automation.update.v1\n{}\n{}\n{}",
        update.revision,
        update
            .status
            .map_or("-", |s| if s == TargetStatus::Enabled {
                "enabled"
            } else {
                "paused"
            }),
        update.definition.as_deref().unwrap_or("-")
    );
    Sha256::digest(canonical.as_bytes()).to_vec()
}

impl Service {
    async fn audit_automation(
        &self,
        auth: &mut tenancy::authz::Authorized,
        caller: &Caller,
        action: &'static str,
        policy: Uuid,
        revision: u64,
        request_id: Option<&str>,
    ) -> Result<(), ServiceError> {
        let actor = match crate::agents::current_agent() {
            Some(a) => AuditActor::Agent(a.grant),
            None => AuditActor::User(caller.user),
        };
        let mut event = AuditEvent::new(
            auth.context.organization,
            actor,
            action,
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("automation_policy", policy));
        event.policy_version = Some(revision);
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        Ok(())
    }

    /// `GET /v1/automations`: the caller's live policies, oldest first.
    pub async fn list_automations(
        &self,
        caller: &Caller,
    ) -> Result<Vec<AutomationView>, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let sql = format!(
            "SELECT {POLICY_COLUMNS} FROM automation_policies
              WHERE membership_id = $1::uuid AND deleted_at IS NULL ORDER BY created_at, id"
        );
        let rows: Vec<PolicyRow> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
            .bind(auth.context.membership.to_string())
            .fetch_all(&mut *auth.tx)
            .await?;
        let now = now_ms();
        rows.iter().map(|r| r.view(now)).collect()
    }

    /// `GET /v1/automations/{id}`.
    pub async fn get_automation(
        &self,
        caller: &Caller,
        id: Uuid,
    ) -> Result<AutomationView, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        mine(&mut auth.tx, auth.context.membership, id, false)
            .await?
            .view(now_ms())
    }

    /// `POST /v1/automations` with `Idempotency-Key: key`: validates and stores a draft policy.
    pub async fn create_automation(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        definition: &str,
    ) -> Result<AutomationView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let membership = auth.context.membership;
        let organization = auth.context.organization;
        let digest = Sha256::digest(definition.as_bytes()).to_vec();
        let prior: Option<(String, Option<Vec<u8>>)> = sqlx::query_as(
            "SELECT id::text, create_digest FROM automation_policies
              WHERE membership_id = $1::uuid AND create_key = $2",
        )
        .bind(membership.to_string())
        .bind(key)
        .fetch_optional(&mut *auth.tx)
        .await?;
        if let Some((id, d)) = prior {
            if d.as_deref() != Some(digest.as_slice()) {
                return Err(ServiceError::Conflict);
            }
            let id: Uuid = id
                .parse()
                .map_err(|_| ServiceError::Internal("unreadable_policy"))?;
            return mine(&mut auth.tx, membership, id, false)
                .await?
                .view(now_ms());
        }
        let now = now_ms();
        let policy = AutomationPolicy::parse(definition, now).map_err(invalid)?;
        require_draft_grant(&mut auth.tx, policy.account, membership).await?;
        let live: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM automation_policies
              WHERE membership_id = $1::uuid AND deleted_at IS NULL AND status <> 'revoked'",
        )
        .bind(membership.to_string())
        .fetch_one(&mut *auth.tx)
        .await?;
        if live >= MAX_POLICIES_PER_MEMBER {
            return Err(ServiceError::InvalidPolicy("too_many_policies"));
        }
        let id = new_id()?;
        sqlx::query(
            "INSERT INTO automation_policies (id, organization_id, membership_id, mailbox_account_id, definition,
                                              triggers, allowed_actions, budget_units_per_day, status, expires_at,
                                              create_key, create_digest)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::jsonb, $6::jsonb, $7, $8, 'draft',
                     to_timestamp($9::float8 / 1000), $10, $11)",
        )
        .bind(id.to_string())
        .bind(organization.to_string())
        .bind(membership.to_string())
        .bind(policy.account.to_string())
        .bind(policy.canonical_json())
        .bind(policy.triggers_json())
        .bind(&policy.allowed_actions)
        .bind(i32::try_from(policy.budget_units_per_day).unwrap_or(i32::MAX))
        .bind(policy.expires_at_ms)
        .bind(key)
        .bind(&digest)
        .execute(&mut *auth.tx)
        .await?;
        let view = mine(&mut auth.tx, membership, id, false).await?.view(now)?;
        self.audit_automation(
            &mut auth,
            caller,
            "automation.create",
            id,
            view.revision,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `PATCH /v1/automations/{id}` with `Idempotency-Key: key`: a new definition (back to draft) and/or a new
    /// status, based on `update.revision`.
    pub async fn update_automation(
        &self,
        caller: &Caller,
        id: Uuid,
        key: &str,
        request_id: Option<&str>,
        update: &AutomationUpdate,
    ) -> Result<AutomationView, ServiceError> {
        crate::actions::validate_key(key)?;
        if update.definition.is_none() && update.status.is_none() {
            return Err(ServiceError::BadRequest("nothing to change"));
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let membership = auth.context.membership;
        let row = mine(&mut auth.tx, membership, id, true).await?;
        let digest = update_digest(update);
        let now = now_ms();
        // A repeat of the last successful change answers the policy again.
        if row.update_key.as_deref() == Some(key) {
            if row.update_digest.as_deref() == Some(digest.as_slice()) {
                return row.view(now);
            }
            return Err(ServiceError::Conflict);
        }
        let status = row.status(now)?;
        if status == PolicyStatus::Revoked {
            return Err(ServiceError::PolicyState("policy_revoked"));
        }
        if row.revision()? != update.revision {
            return Err(ServiceError::PolicyState("stale_revision"));
        }
        let mut account: MailboxAccountId = row
            .account
            .parse()
            .map_err(|_| ServiceError::Internal("unreadable_policy"))?;
        let mut expires_at_ms = row.expires_at_ms.unwrap_or(0);
        let mut new_status = status.as_str();
        let mut actions: Vec<&'static str> = Vec::new();
        if let Some(text) = &update.definition {
            let policy = AutomationPolicy::parse(text, now).map_err(invalid)?;
            require_draft_grant(&mut auth.tx, policy.account, membership).await?;
            sqlx::query(
                "UPDATE automation_policies
                    SET mailbox_account_id = $2::uuid, definition = $3::jsonb, triggers = $4::jsonb,
                        allowed_actions = $5, budget_units_per_day = $6, expires_at = to_timestamp($7::float8 / 1000)
                  WHERE id = $1::uuid",
            )
            .bind(id.to_string())
            .bind(policy.account.to_string())
            .bind(policy.canonical_json())
            .bind(policy.triggers_json())
            .bind(&policy.allowed_actions)
            .bind(i32::try_from(policy.budget_units_per_day).unwrap_or(i32::MAX))
            .bind(policy.expires_at_ms)
            .execute(&mut *auth.tx)
            .await?;
            account = policy.account;
            expires_at_ms = policy.expires_at_ms;
            // A changed policy is never live before it is enabled again.
            new_status = "draft";
            actions.push("automation.update");
        }
        match update.status {
            Some(TargetStatus::Enabled) => {
                if expires_at_ms <= now {
                    return Err(ServiceError::PolicyState("policy_expired"));
                }
                // The grant is re-checked when the policy goes live (it may have been revoked since saving).
                require_draft_grant(&mut auth.tx, account, membership).await?;
                new_status = "enabled";
                actions.push("automation.enable");
            }
            Some(TargetStatus::Paused) => {
                if new_status == "expired" {
                    return Err(ServiceError::PolicyState("policy_expired"));
                }
                new_status = "paused";
                actions.push("automation.pause");
            }
            None => {}
        }
        sqlx::query(
            "UPDATE automation_policies SET status = $2, update_key = $3, update_digest = $4 WHERE id = $1::uuid",
        )
        .bind(id.to_string())
        .bind(new_status)
        .bind(key)
        .bind(&digest)
        .execute(&mut *auth.tx)
        .await?;
        let view = mine(&mut auth.tx, membership, id, false).await?.view(now)?;
        for action in actions {
            self.audit_automation(&mut auth, caller, action, id, view.revision, request_id)
                .await?;
        }
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `POST /v1/automations/{id}/kill` with `Idempotency-Key: key`: the kill switch. Revokes the policy for good
    /// and cancels its unfinished runs; a repeat answers the revoked policy.
    pub async fn kill_automation(
        &self,
        caller: &Caller,
        id: Uuid,
        key: &str,
        request_id: Option<&str>,
    ) -> Result<AutomationView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let membership = auth.context.membership;
        let row = mine(&mut auth.tx, membership, id, true).await?;
        let now = now_ms();
        if PolicyStatus::parse(&row.status)? == PolicyStatus::Revoked {
            return row.view(now);
        }
        sqlx::query("UPDATE automation_policies SET status = 'revoked' WHERE id = $1::uuid")
            .bind(id.to_string())
            .execute(&mut *auth.tx)
            .await?;
        sqlx::query(
            "UPDATE automation_runs SET state = 'cancelled'
              WHERE policy_id = $1::uuid AND state IN ('queued', 'running', 'awaiting_approval')",
        )
        .bind(id.to_string())
        .execute(&mut *auth.tx)
        .await?;
        let view = mine(&mut auth.tx, membership, id, false).await?.view(now)?;
        self.audit_automation(
            &mut auth,
            caller,
            "automation.kill",
            id,
            view.revision,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `GET /v1/automations/{id}/dry-run`: the validator over recent mail of the policy's account; writes nothing.
    pub async fn dry_run_automation(
        &self,
        caller: &Caller,
        id: Uuid,
    ) -> Result<DryRun, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let membership = auth.context.membership;
        let organization = auth.context.organization;
        let row = mine(&mut auth.tx, membership, id, false).await?;
        let now = now_ms();
        let view = row.view(now)?;
        // Mail of the account needs a live grant now (any scope); without one there is nothing to evaluate.
        if !has_grant(&mut auth.tx, view.account, membership, READ_SCOPES).await? {
            return Err(ServiceError::NotFound);
        }
        // Stored definitions were validated when saved; the expiry no longer has to be in the future here.
        let policy = parse_stored(&row.definition)?;
        let keys = self.accounts_config()?.keyring(organization)?;
        let email_enc: Vec<u8> =
            sqlx::query_scalar("SELECT email_enc FROM mailbox_accounts WHERE id = $1::uuid")
                .bind(view.account.to_string())
                .fetch_optional(&mut *auth.tx)
                .await?
                .ok_or(ServiceError::NotFound)?;
        // Fail closed: without the account's own address loop protection cannot be checked.
        let own = keys
            .decrypt(
                &FieldContext::new("mailbox_accounts.email_enc", view.account.uuid()),
                &email_enc,
            )
            .ok()
            .and_then(|b| String::from_utf8(b.to_vec()).ok())
            .map(|s| s.to_ascii_lowercase())
            .ok_or(ServiceError::Internal("unreadable_account"))?;
        type Row = (
            String,
            String,
            i64,
            i16,
            Option<String>,
            Option<Vec<u8>>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<Vec<String>>,
            Option<bool>,
        );
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT m.id::text, m.thread_id::text, (extract(epoch FROM m.received_at) * 1000)::bigint, m.flags,
                    p.id::text, p.address_enc, c.status, c.sender_type, c.task_outputs::text, c.reason_codes,
                    c.message_revision = m.revision
               FROM messages m
               LEFT JOIN LATERAL (
                   SELECT q.id, q.address_enc FROM participants q
                    WHERE q.message_id = m.id AND q.role = 'from'
                    ORDER BY q.position LIMIT 1) p ON true
               LEFT JOIN classifications c ON c.message_id = m.id
              WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL AND (m.flags & 8) = 0
              ORDER BY m.received_at DESC, m.id
              LIMIT $2",
        )
        .bind(view.account.to_string())
        .bind(DRY_RUN_WINDOW + 1)
        .fetch_all(&mut *auth.tx)
        .await?;
        drop(auth);
        let window_complete = rows.len() as i64 <= DRY_RUN_WINDOW;
        let bad = || ServiceError::Internal("unreadable_message");
        let mut evaluated = Vec::new();
        for (
            mid,
            thread,
            received,
            flags,
            pid,
            enc,
            status,
            sender_type,
            outputs,
            reasons,
            current,
        ) in rows.into_iter().take(DRY_RUN_WINDOW as usize)
        {
            let sender = match (pid, enc) {
                (Some(pid), Some(enc)) => {
                    let row: Uuid = pid.parse().map_err(|_| bad())?;
                    keys.decrypt(&FieldContext::new("participants.address_enc", row), &enc)
                        .ok()
                        .and_then(|b| String::from_utf8(b.to_vec()).ok())
                        .map(|s| s.to_ascii_lowercase())
                }
                _ => None,
            };
            let classified = status.as_deref() == Some("classified") && current == Some(true);
            let facts = MessageFacts {
                sender,
                answered: flags & 4 != 0,
                classified,
                sender_type: if classified { sender_type } else { None },
                top_category: if classified {
                    outputs.as_deref().and_then(top_category)
                } else {
                    None
                },
                reason_codes: if classified {
                    reasons.unwrap_or_default()
                } else {
                    Vec::new()
                },
            };
            let message: MessageId = mid.parse().map_err(|_| bad())?;
            evaluated.push((message, thread, received, facts));
        }
        // Oldest first, like arriving mail, so the per-thread and per-day limits count in order.
        evaluated.reverse();
        let mut per_thread: HashMap<String, u32> = HashMap::new();
        let mut per_day: HashMap<i64, u32> = HashMap::new();
        let mut items = Vec::new();
        let (mut drafts, mut blocked) = (0u64, 0u64);
        for (message, thread, received, facts) in evaluated {
            let day = received.div_euclid(86_400_000);
            let verdict = evaluate(&policy, &facts, &own).and_then(|()| {
                if per_thread.get(&thread).copied().unwrap_or(0) >= policy.max_drafts_per_thread {
                    Err(BlockReason::ThreadLimit)
                } else if per_day.get(&day).copied().unwrap_or(0) >= policy.max_drafts_per_day {
                    Err(BlockReason::DailyLimit)
                } else {
                    Ok(())
                }
            });
            match verdict {
                Ok(()) => {
                    *per_thread.entry(thread).or_default() += 1;
                    *per_day.entry(day).or_default() += 1;
                    drafts += 1;
                }
                Err(_) => blocked += 1,
            }
            items.push(DryRunItem {
                message,
                received_at_ms: received,
                blocked: verdict.err(),
            });
        }
        let evaluated = items.len() as u64;
        items.reverse();
        items.truncate(DRY_RUN_ITEMS);
        Ok(DryRun {
            id,
            revision: view.revision,
            status: view.status,
            evaluated,
            would_draft: drafts,
            blocked,
            would_send: 0,
            window_complete,
            items,
        })
    }
}

/// A stored canonical definition read back: validated when saved, so only the expiry checks are relaxed.
fn parse_stored(text: &str) -> Result<AutomationPolicy, ServiceError> {
    let bad = || ServiceError::Internal("unreadable_policy");
    let v: serde_json::Value = serde_json::from_str(text).map_err(|_| bad())?;
    let expires = v["expires_at"]
        .as_str()
        .and_then(parse_rfc3339_ms)
        .ok_or_else(bad)?;
    // Evaluate as of just before the expiry: every other rule applies unchanged.
    AutomationPolicy::parse(text, expires - 1).map_err(|_| bad())
}

/// The highest-scoring `category` label of a classification's `task_outputs`.
fn top_category(outputs: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(outputs).ok()?;
    v["tasks"]["category"]
        .as_object()?
        .iter()
        .filter_map(|(label, p)| p.as_f64().map(|p| (label, p)))
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(label, _)| label.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn top_category_is_the_highest_label() {
        let outputs =
            r#"{"calibrated":true,"tasks":{"category":{"support":0.7,"finance":0.2,"legal":0.1}}}"#;
        assert_eq!(top_category(outputs).as_deref(), Some("support"));
        assert_eq!(top_category(r#"{"tasks":{}}"#), None);
        assert_eq!(top_category("not json"), None);
    }

    #[test]
    fn allowlist_entries_are_exact_addresses_or_domains() {
        assert_eq!(
            allowlist_entry("Example.ORG").as_deref(),
            Some("example.org")
        );
        assert_eq!(
            allowlist_entry("Help@Partner.example").as_deref(),
            Some("help@partner.example")
        );
        for bad in [
            "*.example.org",
            "localhost",
            "a@b",
            "@example.org",
            "a b@x.org",
            "ex..org",
            "çok.example",
        ] {
            assert_eq!(allowlist_entry(bad), None, "{bad}");
        }
    }
}

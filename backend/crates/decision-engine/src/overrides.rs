// SPDX-License-Identifier: AGPL-3.0-only
//! User overrides (P10.01; blueprint §4.3, §10.5; docs/architecture/decision-engine.md "User overrides").
//!
//! An override is an explicit user choice, not a classification rule (I-05): VIP or never-important for a sender,
//! Screener allow/deny for a sender, an importance, category or task correction for one message (the task correction,
//! P10.07 / ADR-0024: `action_required` / `reply_expected` do not apply, so only that view loses the message). Overrides are stored in
//! `user_overrides`, apart from model outputs, and applied last (pipeline step H): the user's `priorities` row keeps
//! the model's own decision and reason codes (`model_decision`, `model_reason_codes`) beside what the user sees
//! (`decision`, `reason_codes`, `provenance`). Nothing here reads a model version, so an override survives every
//! model upgrade: the next commit of any model re-applies it.
//!
//! * **Newest wins.** One row per user, target and family (sender importance, sender Screener, message importance,
//!   message categories; unique indexes of migration 20261209000018). Among the overrides that decide importance
//!   for one message — the sender's VIP / never-important and the message's correction — the newest set one wins.
//! * **Reason codes.** VIP adds `vip_sender` in front of the model's codes; a correction to Important keeps the
//!   model's codes; not-important carries none (as from the model). Codes only, never text (I-06).
//! * **Immediate.** [`change_override`] applies a change to every priority row it touches in the same tenant
//!   transaction, for this user only. It never touches provider folders, labels or flags (I-07): it writes
//!   `user_overrides` and `priorities` and nothing else; P10.10 announces each moved row on its account's change
//!   feed (`priority.updated`, content-free) so the user's other devices follow.

use std::collections::BTreeSet;
use std::fmt;

use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgConnection;

use crate::announce::announce_priority;
use crate::calibration::{Decision, UserCorrections};
use crate::tasks::TaskRegistry;

/// Reason code a VIP override contributes.
pub const VIP_REASON: &str = "vip_sender";
/// Most reason codes a priority row stores (`priorities.reason_codes` check).
pub const MAX_PRIORITY_REASONS: usize = 16;

/// The kinds of §10.5, as stored in `user_overrides.kind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum OverrideKind {
    /// Always important (sender).
    Vip,
    /// Never important (sender).
    NeverImportant,
    /// Screener: let this sender in (sender).
    ScreenerAllow,
    /// Screener: keep this sender out of the inbox views (sender; nothing is deleted or moved).
    ScreenerDeny,
    /// Importance correction of one message.
    MessageCorrection,
    /// Category correction of one message.
    CategoryCorrection,
    /// Task correction of one message (P10.07, UX-08): `action_required` / `reply_expected` do not apply.
    TaskCorrection,
}

/// Which choice an override is: the newest override of a family replaces the older one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverrideFamily {
    /// VIP / never-important of a sender.
    SenderImportance,
    /// Screener allow / deny of a sender.
    Screener,
    /// Importance correction of a message.
    MessageImportance,
    /// Category correction of a message.
    MessageCategories,
    /// Task correction of a message.
    MessageTasks,
}

impl OverrideKind {
    /// Every kind.
    pub const ALL: [Self; 7] = [
        Self::Vip,
        Self::NeverImportant,
        Self::ScreenerAllow,
        Self::ScreenerDeny,
        Self::MessageCorrection,
        Self::CategoryCorrection,
        Self::TaskCorrection,
    ];

    /// `user_overrides.kind` and contract value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vip => "vip",
            Self::NeverImportant => "never_important",
            Self::ScreenerAllow => "screener_allow",
            Self::ScreenerDeny => "screener_deny",
            Self::MessageCorrection => "message_correction",
            Self::CategoryCorrection => "category_correction",
            Self::TaskCorrection => "task_correction",
        }
    }

    /// The kind named by `s`.
    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.as_str() == s)
    }

    /// Whether the override names a sender (else one message).
    pub fn is_sender(self) -> bool {
        matches!(
            self,
            Self::Vip | Self::NeverImportant | Self::ScreenerAllow | Self::ScreenerDeny
        )
    }

    /// The family whose newest override wins.
    pub fn family(self) -> OverrideFamily {
        match self {
            Self::Vip | Self::NeverImportant => OverrideFamily::SenderImportance,
            Self::ScreenerAllow | Self::ScreenerDeny => OverrideFamily::Screener,
            Self::MessageCorrection => OverrideFamily::MessageImportance,
            Self::CategoryCorrection => OverrideFamily::MessageCategories,
            Self::TaskCorrection => OverrideFamily::MessageTasks,
        }
    }

    fn decides_importance(self) -> bool {
        matches!(
            self,
            Self::Vip | Self::NeverImportant | Self::MessageCorrection
        )
    }
}

/// The value an override carries (`user_overrides.value`): labels only, never text (I-06).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OverrideValue {
    /// Sender kinds carry nothing.
    Empty,
    /// `message_correction`: what the user said, and what the model had decided when they said it (the per-user
    /// threshold shift counts corrections against the model, [`corrections_from`]).
    Importance {
        /// `Important` or `NotImportant`.
        to: Decision,
        /// The model's decision for this user at that moment.
        model: Decision,
    },
    /// `category_correction`: the categories the message belongs to (taxonomy labels, may be empty).
    Categories(Vec<&'static str>),
    /// `task_correction`: the tasks that do not apply to the message (from [`CORRECTABLE_TASKS`], distinct, at least
    /// one): their reason codes leave the user's view, the importance stays.
    Tasks(Vec<&'static str>),
}

/// Tasks a `task_correction` can turn off (P10.07, UX-08): each is also the reason code the task contributes, and
/// the reason code is what the Action Required / Awaiting Reply views select on.
pub const CORRECTABLE_TASKS: [&str; 2] = ["action_required", "reply_expected"];

/// The [`CORRECTABLE_TASKS`] entry named `s`.
pub fn correctable_task(s: &str) -> Option<&'static str> {
    CORRECTABLE_TASKS.into_iter().find(|t| *t == s)
}

/// Why an override could not be read or written.
#[derive(Debug)]
pub enum OverrideError {
    /// The message is gone or not visible to this tenant.
    MessageGone,
    /// A sender override for a message without a sender (no `From` participant).
    NoSender,
    /// The kind and value do not fit; a static, content-free description.
    Invalid(&'static str),
    /// The database refused.
    Database(sqlx::Error),
}

impl fmt::Display for OverrideError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MessageGone => f.write_str("message gone"),
            Self::NoSender => f.write_str("message has no sender"),
            Self::Invalid(why) => write!(f, "invalid override: {why}"),
            Self::Database(_) => f.write_str("database error"),
        }
    }
}

impl std::error::Error for OverrideError {}

impl From<sqlx::Error> for OverrideError {
    fn from(e: sqlx::Error) -> Self {
        Self::Database(e)
    }
}

impl OverrideValue {
    /// Checks the value against its kind (`to` is Important or NotImportant; categories are taxonomy labels).
    pub fn check(&self, kind: OverrideKind) -> Result<(), OverrideError> {
        match (kind, self) {
            (k, Self::Empty) if k.is_sender() => Ok(()),
            (
                OverrideKind::MessageCorrection,
                Self::Importance {
                    to: Decision::Important | Decision::NotImportant,
                    ..
                },
            ) => Ok(()),
            (OverrideKind::MessageCorrection, _) => Err(OverrideError::Invalid(
                "message_correction needs importance important or not_important",
            )),
            (OverrideKind::CategoryCorrection, Self::Categories(c)) => {
                let labels = category_labels();
                let unique: BTreeSet<&str> = c.iter().copied().collect();
                if unique.len() != c.len() || !c.iter().all(|l| labels.contains(l)) {
                    return Err(OverrideError::Invalid(
                        "category_correction needs distinct taxonomy categories",
                    ));
                }
                Ok(())
            }
            (OverrideKind::CategoryCorrection, _) => Err(OverrideError::Invalid(
                "category_correction needs categories",
            )),
            (OverrideKind::TaskCorrection, Self::Tasks(t)) => {
                let unique: BTreeSet<&str> = t.iter().copied().collect();
                if t.is_empty()
                    || unique.len() != t.len()
                    || !t.iter().all(|x| correctable_task(x).is_some())
                {
                    return Err(OverrideError::Invalid(
                        "task_correction needs distinct tasks action_required or reply_expected",
                    ));
                }
                Ok(())
            }
            (OverrideKind::TaskCorrection, _) => {
                Err(OverrideError::Invalid("task_correction needs tasks"))
            }
            _ => Err(OverrideError::Invalid("sender overrides carry no value")),
        }
    }

    fn to_json(&self) -> Value {
        match self {
            Self::Empty => json!({}),
            Self::Importance { to, model } => {
                json!({"importance": to.as_str(), "model": model.as_str()})
            }
            Self::Categories(c) => json!({ "categories": c }),
            // `{"action_required": false}`: the task is off for this message.
            Self::Tasks(t) => {
                Value::Object(t.iter().map(|x| ((*x).to_owned(), json!(false))).collect())
            }
        }
    }

    fn from_json(kind: OverrideKind, v: &Value) -> Self {
        match kind {
            OverrideKind::MessageCorrection => {
                let d = |k: &str| v.get(k).and_then(Value::as_str).and_then(parse_decision);
                match (d("importance"), d("model")) {
                    (Some(to), model) => Self::Importance {
                        to,
                        model: model.unwrap_or(Decision::Pending),
                    },
                    // Unreadable: no importance choice (never a guess).
                    (None, _) => Self::Empty,
                }
            }
            OverrideKind::CategoryCorrection => {
                let labels = category_labels();
                Self::Categories(
                    v.get("categories")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .filter_map(|s| labels.iter().find(|l| **l == s).copied())
                                .collect()
                        })
                        .unwrap_or_default(),
                )
            }
            OverrideKind::TaskCorrection => Self::Tasks(
                CORRECTABLE_TASKS
                    .into_iter()
                    .filter(|t| v.get(*t).and_then(Value::as_bool) == Some(false))
                    .collect(),
            ),
            _ => Self::Empty,
        }
    }
}

/// Taxonomy v1 category labels.
pub fn category_labels() -> Vec<&'static str> {
    TaskRegistry::taxonomy_v1()
        .task("category")
        .map(|t| t.labels.iter().map(|l| l.name).collect())
        .unwrap_or_default()
}

/// `priorities.decision` value back to a [`Decision`].
pub fn parse_decision(s: &str) -> Option<Decision> {
    [
        Decision::Important,
        Decision::NotImportant,
        Decision::NeedsReview,
        Decision::Pending,
    ]
    .into_iter()
    .find(|d| d.as_str() == s)
}

/// One stored override, as it applies to one message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserOverride {
    /// Kind.
    pub kind: OverrideKind,
    /// Value.
    pub value: OverrideValue,
    /// When it was last set (Unix microseconds, `updated_at`): the newest wins.
    pub set_at_us: i64,
    /// Row ID, the tie-breaker of equal times.
    pub id: String,
}

/// Whether the user sees the model's decision or their own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provenance {
    /// The model's (calibrated) decision.
    Model,
    /// An explicit user override.
    UserOverride,
}

impl Provenance {
    /// `priorities.provenance` and contract value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::UserOverride => "user_override",
        }
    }
}

/// Screener state of a sender.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenerChoice {
    /// Allowed in.
    Allow,
    /// Kept out of the inbox views.
    Deny,
}

/// What the user sees for one message once overrides are applied.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Applied {
    /// Decision shown.
    pub decision: Decision,
    /// Reason codes shown (codes only).
    pub reason_codes: Vec<String>,
    /// Model or user override.
    pub provenance: Provenance,
    /// The newest Screener choice for the sender, if any.
    pub screener: Option<ScreenerChoice>,
    /// The user's category correction, if any.
    pub categories: Option<Vec<&'static str>>,
}

/// The tasks the user turned off for the message (their newest `task_correction`), empty when none.
fn tasks_off(overrides: &[UserOverride]) -> Vec<&'static str> {
    newest(
        overrides
            .iter()
            .filter(|o| o.kind == OverrideKind::TaskCorrection),
    )
    .map(|o| match &o.value {
        OverrideValue::Tasks(t) => t.clone(),
        _ => Vec::new(),
    })
    .unwrap_or_default()
}

fn newest<'a>(it: impl Iterator<Item = &'a UserOverride>) -> Option<&'a UserOverride> {
    it.max_by(|a, b| (a.set_at_us, &a.id).cmp(&(b.set_at_us, &b.id)))
}

/// Applies the user's overrides for one message to the model's decision (pipeline step H). `overrides` are every
/// override that names the message or its sender; their order does not matter.
pub fn apply_overrides(
    model_decision: Decision,
    model_reasons: &[String],
    overrides: &[UserOverride],
) -> Applied {
    let screener = newest(
        overrides
            .iter()
            .filter(|o| o.kind.family() == OverrideFamily::Screener),
    )
    .map(|o| match o.kind {
        OverrideKind::ScreenerAllow => ScreenerChoice::Allow,
        _ => ScreenerChoice::Deny,
    });
    let categories = newest(
        overrides
            .iter()
            .filter(|o| o.kind == OverrideKind::CategoryCorrection),
    )
    .and_then(|o| match &o.value {
        OverrideValue::Categories(c) => Some(c.clone()),
        _ => None,
    });
    let deciding = newest(overrides.iter().filter(|o| {
        o.kind.decides_importance()
            && !(o.kind == OverrideKind::MessageCorrection && o.value == OverrideValue::Empty)
    }));
    let model_codes = || {
        let mut seen = BTreeSet::new();
        model_reasons
            .iter()
            .filter(|r| seen.insert(r.as_str()))
            .cloned()
            .collect::<Vec<_>>()
    };
    let (decision, reason_codes, provenance) = match deciding {
        None => {
            let codes = if model_decision == Decision::NotImportant {
                Vec::new()
            } else {
                model_codes()
            };
            (model_decision, codes, Provenance::Model)
        }
        Some(o) => match (o.kind, &o.value) {
            (OverrideKind::Vip, _) => {
                let mut codes = vec![VIP_REASON.to_owned()];
                if model_decision != Decision::NotImportant {
                    codes.extend(model_codes().into_iter().filter(|c| c != VIP_REASON));
                }
                (Decision::Important, codes, Provenance::UserOverride)
            }
            (
                OverrideKind::MessageCorrection,
                OverrideValue::Importance {
                    to: Decision::Important,
                    ..
                },
            ) => {
                let codes = if model_decision == Decision::NotImportant {
                    Vec::new()
                } else {
                    model_codes()
                };
                (Decision::Important, codes, Provenance::UserOverride)
            }
            _ => (Decision::NotImportant, Vec::new(), Provenance::UserOverride),
        },
    };
    // P10.07: a task correction takes only that task's reason code out of the view (the message leaves Action
    // Required / Awaiting Reply); the decision and provenance of importance stay as they are.
    let off = tasks_off(overrides);
    let mut reason_codes: Vec<String> = reason_codes
        .into_iter()
        .filter(|c| !off.contains(&c.as_str()))
        .collect();
    reason_codes.truncate(MAX_PRIORITY_REASONS);
    Applied {
        decision,
        reason_codes,
        provenance,
        screener,
        categories,
    }
}

/// The user's importance corrections against the model, from their `message_correction` overrides only (never
/// opens): the input of the per-user threshold shift ([`UserCorrections::shift`]).
pub fn corrections_from(overrides: &[UserOverride]) -> UserCorrections {
    let mut c = UserCorrections::default();
    for o in overrides {
        if let OverrideValue::Importance { to, model } = o.value {
            match (to, model) {
                (Decision::Important, m) if m != Decision::Important => c.marked_important += 1,
                (Decision::NotImportant, Decision::Important) => c.marked_not_important += 1,
                _ => {}
            }
        }
    }
    c
}

/// The message an override request names, inside the caller's tenant transaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OverrideTarget {
    /// Tenant (must equal the transaction's scope).
    pub organization: OrganizationId,
    /// Account holding the message.
    pub mailbox_account: MailboxAccountId,
    /// The message (sender kinds: the message whose `From` names the sender).
    pub message: MessageId,
    /// User whose choice it is.
    pub user: UserId,
}

/// Set or clear one override.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OverrideChange {
    /// Set (replacing the family's older choice).
    Set(OverrideKind, OverrideValue),
    /// Remove the kind's override for the target (a missing one is not an error).
    Clear(OverrideKind),
}

/// The user's priority of the named message after a change.
#[derive(Clone, Debug, PartialEq)]
pub struct PriorityView {
    /// Decision shown.
    pub decision: Decision,
    /// Reason codes shown.
    pub reason_codes: Vec<String>,
    /// Model or user override.
    pub provenance: Provenance,
    /// Calibrated `important` probability of the model (`None`: pending or uncalibrated).
    pub score: Option<f32>,
    /// Screener choice for the sender.
    pub screener: Option<ScreenerChoice>,
    /// The user's category correction.
    pub categories: Option<Vec<&'static str>>,
    /// How many of the user's priority rows the change re-applied (the named message included).
    pub reapplied: u64,
}

/// The `From` sender of a live message: its keyed lookup hash and key version (no address).
async fn sender_of(
    conn: &mut PgConnection,
    target: &OverrideTarget,
) -> Result<Option<(Vec<u8>, i32)>, OverrideError> {
    let live: Option<bool> = sqlx::query_scalar(
        "SELECT true FROM messages
          WHERE organization_id = $1::uuid AND mailbox_account_id = $2::uuid AND id = $3::uuid
            AND deleted_at IS NULL",
    )
    .bind(target.organization.to_string())
    .bind(target.mailbox_account.to_string())
    .bind(target.message.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    if live.is_none() {
        return Err(OverrideError::MessageGone);
    }
    let row = sqlx::query(
        "SELECT keyed_lookup_hash, lookup_key_version FROM participants
          WHERE message_id = $1::uuid AND role = 'from' ORDER BY position LIMIT 1",
    )
    .bind(target.message.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|r| (r.get::<Vec<u8>, _>(0), r.get::<i32, _>(1))))
}

/// Every override of `user` that names `message` or its sender.
pub async fn overrides_for_message(
    conn: &mut PgConnection,
    user: UserId,
    message: MessageId,
) -> Result<Vec<UserOverride>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT o.kind, o.value::text, (extract(epoch FROM o.updated_at) * 1000000)::bigint, o.id::text
           FROM user_overrides o
          WHERE o.user_id = $1::uuid
            AND (o.message_id = $2::uuid
                 OR (o.sender_hash IS NOT NULL AND EXISTS (
                        SELECT 1 FROM participants p
                         WHERE p.message_id = $2::uuid AND p.role = 'from'
                           AND p.position = (SELECT min(q.position) FROM participants q
                                              WHERE q.message_id = $2::uuid AND q.role = 'from')
                           AND p.keyed_lookup_hash = o.sender_hash
                           AND p.lookup_key_version = o.sender_key_version)))",
    )
    .bind(user.to_string())
    .bind(message.to_string())
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|r| {
            let kind = OverrideKind::parse(&r.get::<String, _>(0))?;
            let value: Value = serde_json::from_str(&r.get::<String, _>(1)).unwrap_or(Value::Null);
            Some(UserOverride {
                kind,
                value: OverrideValue::from_json(kind, &value),
                set_at_us: r.get(2),
                id: r.get(3),
            })
        })
        .collect())
}

/// The user's `message_correction` overrides (for [`corrections_from`]).
pub async fn user_corrections(
    conn: &mut PgConnection,
    user: UserId,
) -> Result<UserCorrections, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT value::text FROM user_overrides WHERE user_id = $1::uuid AND kind = 'message_correction'",
    )
    .bind(user.to_string())
    .fetch_all(&mut *conn)
    .await?;
    let list: Vec<UserOverride> = rows
        .into_iter()
        .map(|r| UserOverride {
            kind: OverrideKind::MessageCorrection,
            value: OverrideValue::from_json(
                OverrideKind::MessageCorrection,
                &serde_json::from_str(&r.get::<String, _>(0)).unwrap_or(Value::Null),
            ),
            set_at_us: 0,
            id: String::new(),
        })
        .collect();
    Ok(corrections_from(&list))
}

/// Re-applies the user's overrides to their priority row of `message` (no row: nothing). Returns the result.
async fn reapply(
    conn: &mut PgConnection,
    user: UserId,
    message: MessageId,
) -> Result<Option<(Applied, Option<f32>)>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT COALESCE(model_decision, decision), model_reason_codes, reason_codes, model_decision IS NULL, score
           FROM priorities WHERE user_id = $1::uuid AND message_id = $2::uuid FOR UPDATE",
    )
    .bind(user.to_string())
    .bind(message.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let model = parse_decision(&row.get::<String, _>(0)).unwrap_or(Decision::Pending);
    // A row decided before migration 18 has its model codes in `reason_codes`.
    let legacy: bool = row.get(3);
    let model_reasons: Vec<String> = if legacy { row.get(2) } else { row.get(1) };
    let score: Option<f32> = row.get(4);
    let overrides = overrides_for_message(conn, user, message).await?;
    let applied = apply_overrides(model, &model_reasons, &overrides);
    sqlx::query(
        "UPDATE priorities SET decision = $3, reason_codes = $4, provenance = $5,
                               model_decision = $6, model_reason_codes = $7
          WHERE user_id = $1::uuid AND message_id = $2::uuid",
    )
    .bind(user.to_string())
    .bind(message.to_string())
    .bind(applied.decision.as_str())
    .bind(&applied.reason_codes)
    .bind(applied.provenance.as_str())
    .bind(model.as_str())
    .bind(&model_reasons)
    .execute(&mut *conn)
    .await?;
    Ok(Some((applied, score)))
}

/// Orders a user's override changes against the classification commits of the same user: a transaction-level
/// advisory lock per user, exclusive for [`change_override`], shared for `commit_classification` (commits never
/// wait for each other). A commit therefore reads the overrides either before an override change starts (and the
/// change re-applies its row afterwards) or after it committed, never in between with a stale result written
/// last. Held until the transaction ends.
pub(crate) async fn lock_user_overrides(
    conn: &mut PgConnection,
    user: UserId,
    exclusive: bool,
) -> Result<(), sqlx::Error> {
    let sql = if exclusive {
        "SELECT pg_advisory_xact_lock(hashtextextended('towhom.user_overrides:' || $1, 0))"
    } else {
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('towhom.user_overrides:' || $1, 0))"
    };
    sqlx::query(sql)
        .bind(user.to_string())
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// The user's current priority of `target.message` with their overrides applied, read only (nothing is written):
/// the answer to a replayed override request. `MessageGone` when the message is gone or has no priority row.
pub async fn priority_view(
    conn: &mut PgConnection,
    target: &OverrideTarget,
) -> Result<PriorityView, OverrideError> {
    sender_of(conn, target).await?;
    let row = sqlx::query(
        "SELECT COALESCE(model_decision, decision), model_reason_codes, reason_codes, model_decision IS NULL, score
           FROM priorities WHERE user_id = $1::uuid AND message_id = $2::uuid",
    )
    .bind(target.user.to_string())
    .bind(target.message.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Err(OverrideError::MessageGone);
    };
    let model = parse_decision(&row.get::<String, _>(0)).unwrap_or(Decision::Pending);
    let legacy: bool = row.get(3);
    let model_reasons: Vec<String> = if legacy { row.get(2) } else { row.get(1) };
    let overrides = overrides_for_message(conn, target.user, target.message).await?;
    let applied = apply_overrides(model, &model_reasons, &overrides);
    Ok(PriorityView {
        decision: applied.decision,
        reason_codes: applied.reason_codes,
        provenance: applied.provenance,
        score: row.get(4),
        screener: applied.screener,
        categories: applied.categories,
        reapplied: 0,
    })
}

/// Sets or clears one override of `target.user` and applies it at once to every priority row of that user it
/// touches (the named message, and for a sender kind every message of that sender), inside the caller's tenant
/// transaction (`tenancy::scoped`, RLS, I-09). The named message gets a visible `pending` priority row when the model
/// has not decided it for this user yet, so the choice shows before the first classification. Provider state is
/// never touched (I-07).
pub async fn change_override(
    conn: &mut PgConnection,
    target: &OverrideTarget,
    change: &OverrideChange,
) -> Result<PriorityView, OverrideError> {
    let kind = match change {
        OverrideChange::Set(k, _) | OverrideChange::Clear(k) => *k,
    };
    if let OverrideChange::Set(k, v) = change
        && *k != OverrideKind::MessageCorrection
    {
        v.check(*k)?;
    }
    lock_user_overrides(conn, target.user, true).await?;
    let sender = sender_of(conn, target).await?;
    let org = target.organization.to_string();
    let user = target.user.to_string();
    let account = target.mailbox_account.to_string();
    let message = target.message.to_string();
    // The named message's priority row (a visible `pending` until the model decides; the commit replaces it).
    sqlx::query(
        "INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, decision,
                                 model_decision)
         VALUES (uuidv7(), $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'pending', 'pending')
         ON CONFLICT (user_id, message_id) DO NOTHING",
    )
    .bind(&org)
    .bind(&user)
    .bind(&account)
    .bind(&message)
    .execute(&mut *conn)
    .await?;
    if kind.is_sender() {
        let Some((hash, key_version)) = &sender else {
            return Err(OverrideError::NoSender);
        };
        // Set replaces the family's older choice; Clear removes that kind only, never its opposite (P10-R0-9).
        let family_importance = kind.family() == OverrideFamily::SenderImportance;
        let clear_only: Option<&str> = match change {
            OverrideChange::Clear(k) => Some(k.as_str()),
            OverrideChange::Set(..) => None,
        };
        sqlx::query(
            "DELETE FROM user_overrides
              WHERE user_id = $1::uuid AND sender_hash = $2 AND sender_key_version = $3
                AND (kind IN ('vip', 'never_important')) = $4
                AND ($5::text IS NULL OR kind = $5)",
        )
        .bind(&user)
        .bind(hash)
        .bind(key_version)
        .bind(family_importance)
        .bind(clear_only)
        .execute(&mut *conn)
        .await?;
        if let OverrideChange::Set(k, v) = change {
            sqlx::query(
                "INSERT INTO user_overrides (id, organization_id, user_id, sender_hash, sender_key_version, kind,
                                             value, created_at, updated_at)
                 VALUES (uuidv7(), $1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, clock_timestamp(), clock_timestamp())",
            )
            .bind(&org)
            .bind(&user)
            .bind(hash)
            .bind(key_version)
            .bind(k.as_str())
            .bind(v.to_json().to_string())
            .execute(&mut *conn)
            .await?;
        }
    } else {
        let value = match change {
            OverrideChange::Set(
                OverrideKind::MessageCorrection,
                OverrideValue::Importance { to, .. },
            ) => {
                // Record what the model had decided for this user when they corrected it.
                let model: Option<String> = sqlx::query_scalar(
                    "SELECT COALESCE(model_decision, decision) FROM priorities
                      WHERE user_id = $1::uuid AND message_id = $2::uuid",
                )
                .bind(&user)
                .bind(&message)
                .fetch_optional(&mut *conn)
                .await?;
                let v = OverrideValue::Importance {
                    to: *to,
                    model: model
                        .as_deref()
                        .and_then(parse_decision)
                        .unwrap_or(Decision::Pending),
                };
                v.check(kind)?;
                Some(v)
            }
            OverrideChange::Set(OverrideKind::TaskCorrection, OverrideValue::Tasks(given)) => {
                // A task correction adds to the message's earlier one: turning off Awaiting Reply never brings
                // back Action Required (one action per view, P10.07). `clear` removes the whole correction.
                OverrideValue::Tasks(given.clone()).check(kind)?;
                let stored: Option<String> = sqlx::query_scalar(
                    "SELECT value::text FROM user_overrides
                      WHERE user_id = $1::uuid AND message_id = $2::uuid AND kind = 'task_correction'",
                )
                .bind(&user)
                .bind(&message)
                .fetch_optional(&mut *conn)
                .await?;
                let before = stored
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .map(|v| OverrideValue::from_json(kind, &v));
                let mut all: Vec<&'static str> = match before {
                    Some(OverrideValue::Tasks(t)) => t,
                    _ => Vec::new(),
                };
                for t in given {
                    if !all.contains(t) {
                        all.push(t);
                    }
                }
                let merged: Vec<&'static str> = CORRECTABLE_TASKS
                    .into_iter()
                    .filter(|t| all.contains(t))
                    .collect();
                Some(OverrideValue::Tasks(merged))
            }
            OverrideChange::Set(_, v) => {
                v.check(kind)?;
                Some(v.clone())
            }
            OverrideChange::Clear(_) => None,
        };
        sqlx::query(
            "DELETE FROM user_overrides WHERE user_id = $1::uuid AND message_id = $2::uuid AND kind = $3",
        )
        .bind(&user)
        .bind(&message)
        .bind(kind.as_str())
        .execute(&mut *conn)
        .await?;
        if let Some(v) = value {
            sqlx::query(
                "INSERT INTO user_overrides (id, organization_id, user_id, mailbox_account_id, message_id, kind,
                                             value, created_at, updated_at)
                 VALUES (uuidv7(), $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::jsonb, clock_timestamp(),
                         clock_timestamp())",
            )
            .bind(&org)
            .bind(&user)
            .bind(&account)
            .bind(&message)
            .bind(kind.as_str())
            .bind(v.to_json().to_string())
            .execute(&mut *conn)
            .await?;
        }
    }
    // Every priority row of this user the change touches: the named message, and the sender's other messages.
    let mut touched: Vec<String> = vec![message.clone()];
    if let (true, Some((hash, key_version))) = (kind.is_sender(), &sender) {
        let more: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT p.message_id::text FROM priorities p
               JOIN participants pa ON pa.message_id = p.message_id AND pa.role = 'from'
              WHERE p.user_id = $1::uuid AND pa.keyed_lookup_hash = $2 AND pa.lookup_key_version = $3
                AND p.message_id <> $4::uuid
              ORDER BY 1",
        )
        .bind(&user)
        .bind(hash)
        .bind(key_version)
        .bind(&message)
        .fetch_all(&mut *conn)
        .await?;
        touched.extend(more);
    }
    let mut named = None;
    let mut reapplied = 0u64;
    for m in &touched {
        let Ok(id) = m.parse::<MessageId>() else {
            continue;
        };
        if let Some(r) = reapply(conn, target.user, id).await? {
            reapplied += 1;
            // P10.10: every moved row reaches the user's other devices through its account's change feed.
            let live = sqlx::query(
                "SELECT mailbox_account_id::text, revision FROM messages WHERE id = $1::uuid AND deleted_at IS NULL",
            )
            .bind(m)
            .fetch_optional(&mut *conn)
            .await?;
            if let Some(row) = live
                && let Ok(account) = row.get::<String, _>(0).parse::<MailboxAccountId>()
            {
                announce_priority(
                    conn,
                    target.organization,
                    account,
                    id,
                    target.user,
                    row.get::<i64, _>(1),
                )
                .await?;
            }
            if *m == message {
                named = Some(r);
            }
        }
    }
    let Some((applied, score)) = named else {
        return Err(OverrideError::MessageGone);
    };
    Ok(PriorityView {
        decision: applied.decision,
        reason_codes: applied.reason_codes,
        provenance: applied.provenance,
        score,
        screener: applied.screener,
        categories: applied.categories,
        reapplied,
    })
}

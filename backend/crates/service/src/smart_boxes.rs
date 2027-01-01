// SPDX-License-Identifier: AGPL-3.0-only
//! Custom smart boxes (P10.04; blueprint §4.4, docs/product/smart-boxes.md "Custom smart boxes"; ADR-0019, I-05,
//! I-07, I-09, I-11).
//!
//! `/v1/smart-boxes` keeps the caller's own boxes. Every call runs the usual steps (organization, authorization
//! `MailboxRead` — a box is the caller's view state, like an override —, quota) in one tenant transaction (RLS).
//! A member without any live mailbox grant has no mail to box: listing and creating answer `404`, like for a
//! non-member.
//!
//! * **Create** (`POST`): the definition text is decoded by `domain::smart_box` for the caller's [`TenantScope`]
//!   (the caller's live grants: an `account_id` outside them is `422`, exactly like an unknown one) and must be
//!   `version` 1. Its labels must survive the decision engine's cleaning (else `422 label_unusable`). The box is
//!   stored as a `draft` with the canonical JSON, and one background-lane `box.rescore` job per granted account
//!   is enqueued (transactional outbox). The `Idempotency-Key` is unique per membership: the same key and
//!   definition replay the box, another definition is `409`.
//! * **Preview** (`GET …/{id}/preview`): the box's matches on existing mail from the versioned score cache, the
//!   coverage (how many in-scope messages are scored for the current box version, model and message revision) and,
//!   once coverage is complete, the clarification step: a description that matches nothing, or everything, of the
//!   scored mail does not tell mail apart, so the client asks the user to rephrase with examples. Preview never
//!   promises understanding: pending messages are counted, never guessed.
//! * **Confirm / edit** (`PATCH`): `confirm` turns a draft into an active box (explicit confirmation before a box
//!   is used); a new definition must carry the stored `version + 1` (a stale edit is `409`). An edit that keeps
//!   the labels re-keys the cached scores at once (no model run); a label change leaves them stale and enqueues
//!   background rescoring of the affected messages only.
//! * **Delete**: a tombstone; its cached scores are removed.
//! * **Webhooks** (P14.13): create, edit/confirm, delete and a rescoring run that committed scores queue the owner's
//!   `box.updated` event in the same transaction.
//! * **Rescoring** ([`Service::rescore_smart_box`]): the `box.rescore` job's work for one account: in-scope messages
//!   whose cache key is not current are scored by a [`BoxScorer`] (the decision model in the background lane) and
//!   committed by `decision_engine::commit_box_score`, which discards stale results.
//!
//! Query filters are plain list filters over metadata (account, receive time, sender address/domain, attachment,
//! unread), evaluated on a bounded newest-first window of the caller's granted mail; they are not classification
//! rules. Nothing here touches the provider: no folder, label or flag is written (I-07). Responses carry IDs,
//! numbers and the caller's own definition — never message content.

use std::sync::Arc;

use decision_engine::{
    ActiveModel, BoxCommit, BoxScore, BoxScoreTarget, BoxTask, ScoreKey, TAXONOMY_VERSION,
    commit_box_score, rekey_box_scores,
};
use domain::id::{MailboxAccountId, MembershipId, MessageId, OrganizationId, Uuid};
use domain::smart_box::{BoxDefinition, Filter, Op, Predicate, TenantScope, Value};
use sha2::{Digest, Sha256};
use sqlx::postgres::PgConnection;
use storage::field::{FieldContext, FieldKeyring};
use storage::jobs::{self, Lane, NewJob};
use tenancy::authz::Permission;

pub use decision_engine::BoxTask as ScoringTask;

use crate::{Caller, READ_SCOPES, Service, ServiceError, has_grant, new_id, now_ms};

/// Job type of the background rescoring of one box on one account.
pub const RESCORE_JOB: &str = "box.rescore";
/// Newest live messages of the caller's granted accounts a preview or rescoring pass looks at.
pub const SCAN_WINDOW: i64 = 2_000;
/// Matches a preview answers, best first.
pub const PREVIEW_MATCHES: usize = 50;
/// Live boxes one member may keep (engineering bound on top of the plan's custom smart box count, P15.01).
pub const MAX_BOXES_PER_MEMBER: i64 = 200;

/// The decision model a deployment serves now; scores of any other model are stale.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SmartBoxConfig {
    /// `model_version` of the active decision model.
    pub active_model: String,
}

/// Draft (being previewed) or active (confirmed by the user).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoxStatus {
    /// Scored and previewed, not yet confirmed.
    Draft,
    /// Confirmed by the user.
    Active,
}

impl BoxStatus {
    /// Wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Active => "active",
        }
    }

    fn parse(s: &str) -> Result<Self, ServiceError> {
        match s {
            "draft" => Ok(Self::Draft),
            "active" => Ok(Self::Active),
            _ => Err(ServiceError::Internal("unreadable_box")),
        }
    }
}

/// One of the caller's boxes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SmartBoxView {
    /// The box.
    pub id: Uuid,
    /// Display name (the caller's own text).
    pub name: String,
    /// Definition version.
    pub version: u32,
    /// Draft or active.
    pub status: BoxStatus,
    /// Canonical definition JSON (contracts/box-schema).
    pub definition: String,
}

/// How much of the box's in-scope mail is scored for its current key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BoxCoverage {
    /// In-scope messages in the scanned window.
    pub candidates: u64,
    /// Of those, scored for the current box version, model and message revision.
    pub scored: u64,
    /// Every candidate is scored.
    pub complete: bool,
    /// The window held all of the caller's live mail (else older mail is not covered yet).
    pub window_complete: bool,
}

/// One matching message.
#[derive(Clone, Debug, PartialEq)]
pub struct BoxMatch {
    /// The message.
    pub message: MessageId,
    /// Its account.
    pub account: MailboxAccountId,
    /// Receive time (Unix ms).
    pub received_at_ms: i64,
    /// The box score.
    pub score: f32,
}

/// Why the user is asked to rephrase the description.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Clarification {
    /// No scored message matches.
    NoMatches,
    /// Every scored message matches.
    MatchesEverything,
}

impl Clarification {
    /// Wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoMatches => "no_matches",
            Self::MatchesEverything => "matches_everything",
        }
    }
}

/// `GET /v1/smart-boxes/{id}/preview`.
#[derive(Clone, Debug, PartialEq)]
pub struct BoxPreview {
    /// The box.
    pub id: Uuid,
    /// Version previewed.
    pub version: u32,
    /// Draft or active.
    pub status: BoxStatus,
    /// The model whose scores count (`None`: no model configured, nothing counts as scored).
    pub model_version: Option<String>,
    /// Coverage.
    pub coverage: BoxCoverage,
    /// Matches, best first, at most [`PREVIEW_MATCHES`].
    pub matches: Vec<BoxMatch>,
    /// Set once coverage is complete and the description does not tell mail apart.
    pub clarification: Option<Clarification>,
}

/// `PATCH /v1/smart-boxes/{id}`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BoxUpdate {
    /// A new definition text (its `version` must be the stored one + 1).
    pub definition: Option<String>,
    /// Confirm a draft (`true`); `false` is refused (an active box is not turned back into a draft).
    pub confirm: Option<bool>,
}

/// What [`BoxScorer::score`] answers: one entry per message, in order.
pub type ScoreFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Vec<Option<Vec<f32>>>> + Send + 'a>>;

/// The decision model in the background lane, as the rescoring job sees it: calibrated label scores per message
/// (definition order), or `None` when the model could not answer now (the message stays unscored, never hidden).
/// Scoring may fetch the message transiently from the provider (P10.12), so it is asynchronous; it runs outside
/// any database transaction.
pub trait BoxScorer: Send {
    /// The model that scores (must be the active one for the scores to be kept).
    fn model_version(&self) -> &str;
    /// Scores `task`'s labels for each message (`(message, revision)`).
    fn score<'a>(
        &'a mut self,
        task: &'a BoxTask,
        messages: &'a [(MessageId, u64)],
    ) -> ScoreFuture<'a>;
}

/// What one rescoring pass did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RescoreOutcome {
    /// Cache rows written.
    pub scored: u64,
    /// Messages the model could not answer now.
    pub pending: u64,
    /// Results discarded as stale (message, box or model changed meanwhile).
    pub stale: u64,
    /// In-scope messages of the account still not scored for the current key after this pass (beyond the pass
    /// limit, not answered, or stale): `0` means the account's coverage of the box is complete (P10.12).
    pub remaining: u64,
}

impl Service {
    /// Sets the active decision model whose cached scores count.
    pub fn with_smart_boxes(mut self, config: SmartBoxConfig) -> Self {
        self.smart_boxes = Some(Arc::new(config));
        self
    }

    fn active_model(&self) -> Option<String> {
        self.smart_boxes.as_ref().map(|c| c.active_model.clone())
    }

    /// The decision model whose box scores count (`None`: no model configured). A rescoring job whose scorer
    /// serves another model can only produce stale results, so its runner ends the job instead (P10.19).
    pub fn smart_box_model(&self) -> Option<&str> {
        self.smart_boxes.as_ref().map(|c| c.active_model.as_str())
    }

    /// `GET /v1/smart-boxes`: the caller's live boxes, oldest first.
    pub async fn list_smart_boxes(
        &self,
        caller: &Caller,
    ) -> Result<Vec<SmartBoxView>, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        some_grant(&mut auth.tx, auth.context.membership).await?;
        let rows: Vec<BoxRow> = sqlx::query_as(BOX_SELECT_MINE_ALL)
            .bind(auth.context.membership.to_string())
            .fetch_all(&mut *auth.tx)
            .await?;
        rows.into_iter().map(BoxRow::view).collect()
    }

    /// `GET /v1/smart-boxes/{id}`.
    pub async fn get_smart_box(
        &self,
        caller: &Caller,
        id: Uuid,
    ) -> Result<SmartBoxView, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        mine(&mut auth.tx, auth.context.membership, id, false)
            .await?
            .view()
    }

    /// `POST /v1/smart-boxes` with `Idempotency-Key: key`: decodes, stores a draft and enqueues its scoring.
    pub async fn create_smart_box(
        &self,
        caller: &Caller,
        key: &str,
        definition: &str,
    ) -> Result<SmartBoxView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let membership = auth.context.membership;
        let organization = auth.context.organization;
        let digest = Sha256::digest(definition.as_bytes()).to_vec();
        // A replay first: the same key and definition answer the box created with them.
        let prior: Option<(String, Vec<u8>)> = sqlx::query_as(
            "SELECT id::text, create_digest FROM smart_boxes
              WHERE membership_id = $1::uuid AND create_key = $2",
        )
        .bind(membership.to_string())
        .bind(key)
        .fetch_optional(&mut *auth.tx)
        .await?;
        if let Some((id, d)) = prior {
            if d != digest {
                return Err(ServiceError::Conflict);
            }
            let id: Uuid = id
                .parse()
                .map_err(|_| ServiceError::Internal("unreadable_box"))?;
            return mine(&mut auth.tx, membership, id, true).await?.view();
        }
        let accounts = some_grant(&mut auth.tx, membership).await?;
        let def = decode(definition, organization, &accounts)?;
        if def.version() != 1 {
            return Err(ServiceError::InvalidBox("version_must_be_1"));
        }
        let id = new_id()?;
        BoxTask::new(id, &def).map_err(|_| ServiceError::InvalidBox("label_unusable"))?;
        let live: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM smart_boxes WHERE membership_id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(membership.to_string())
        .fetch_one(&mut *auth.tx)
        .await?;
        if live >= MAX_BOXES_PER_MEMBER {
            return Err(ServiceError::InvalidBox("too_many_boxes"));
        }
        // P15.01: the plan's custom smart box count per member (config-driven matrix; §2.1 proposal until M11).
        let plan = crate::entitlements::organization_entitlements(
            &mut auth.tx,
            &self.entitlements,
            organization,
        )
        .await?;
        if !plan
            .values
            .custom_smart_boxes
            .allows_another(u64::try_from(live).unwrap_or(0))
        {
            return Err(ServiceError::InvalidBox("plan_limit_reached"));
        }
        sqlx::query(
            "INSERT INTO smart_boxes (id, organization_id, owner_scope, membership_id, name, definition, version,
                                      status, create_key, create_digest)
             VALUES ($1::uuid, $2::uuid, 'user', $3::uuid, $4, $5::jsonb, 1, 'draft', $6, $7)",
        )
        .bind(id.to_string())
        .bind(organization.to_string())
        .bind(membership.to_string())
        .bind(def.name())
        .bind(def.to_canonical_json())
        .bind(key)
        .bind(&digest)
        .execute(&mut *auth.tx)
        .await?;
        enqueue_rescore(&mut auth.tx, organization, id, &accounts).await?;
        box_updated(&mut auth.tx, organization, membership, id).await?;
        let view = mine(&mut auth.tx, membership, id, false).await?.view()?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `PATCH /v1/smart-boxes/{id}` with `Idempotency-Key: key`: confirms a draft and/or replaces the definition.
    pub async fn update_smart_box(
        &self,
        caller: &Caller,
        id: Uuid,
        key: &str,
        update: &BoxUpdate,
    ) -> Result<SmartBoxView, ServiceError> {
        crate::actions::validate_key(key)?;
        if update.definition.is_none() && update.confirm.is_none() {
            return Err(ServiceError::BadRequest("nothing to change"));
        }
        if update.confirm == Some(false) {
            return Err(ServiceError::BadRequest("confirm can only be true"));
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let membership = auth.context.membership;
        let organization = auth.context.organization;
        let row = mine(&mut auth.tx, membership, id, true).await?;
        if let Some(text) = &update.definition {
            let accounts = granted_accounts(&mut auth.tx, membership).await?;
            let def = decode(text, organization, &accounts)?;
            if def.version() != row.version_u32()?.saturating_add(1) {
                return Err(ServiceError::Conflict);
            }
            let task =
                BoxTask::new(id, &def).map_err(|_| ServiceError::InvalidBox("label_unusable"))?;
            let old = stored(&mut auth.tx, organization, &row.definition)
                .await
                .ok()
                .and_then(|d| BoxTask::new(id, &d).ok());
            sqlx::query(
                "UPDATE smart_boxes SET name = $2, definition = $3::jsonb, version = $4
                  WHERE id = $1::uuid",
            )
            .bind(id.to_string())
            .bind(def.name())
            .bind(def.to_canonical_json())
            .bind(i32::try_from(def.version()).map_err(|_| ServiceError::Conflict)?)
            .execute(&mut *auth.tx)
            .await?;
            match old {
                Some(old) if old.same_labels(&task) => {
                    rekey_box_scores(&mut auth.tx, old.version(), &task).await?;
                }
                _ => {}
            }
            // Filters may now take in mail that was never scored: the job scores only what is not current.
            enqueue_rescore(&mut auth.tx, organization, id, &accounts).await?;
        }
        if update.confirm == Some(true) {
            sqlx::query(
                "UPDATE smart_boxes SET status = 'active' WHERE id = $1::uuid AND status = 'draft'",
            )
            .bind(id.to_string())
            .execute(&mut *auth.tx)
            .await?;
        }
        box_updated(&mut auth.tx, organization, membership, id).await?;
        let view = mine(&mut auth.tx, membership, id, false).await?.view()?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `DELETE /v1/smart-boxes/{id}` with `Idempotency-Key: key`: tombstones the box and drops its cached scores.
    /// A repeat is `404`.
    pub async fn delete_smart_box(
        &self,
        caller: &Caller,
        id: Uuid,
        key: &str,
    ) -> Result<(), ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        mine(&mut auth.tx, auth.context.membership, id, true).await?;
        sqlx::query("UPDATE smart_boxes SET deleted_at = now() WHERE id = $1::uuid")
            .bind(id.to_string())
            .execute(&mut *auth.tx)
            .await?;
        sqlx::query("DELETE FROM semantic_box_matches WHERE box_id = $1::uuid")
            .bind(id.to_string())
            .execute(&mut *auth.tx)
            .await?;
        let (organization, membership) = (auth.context.organization, auth.context.membership);
        box_updated(&mut auth.tx, organization, membership, id).await?;
        auth.tx.commit().await?;
        Ok(())
    }

    /// `GET /v1/smart-boxes/{id}/preview`: matches, coverage and the clarification step.
    pub async fn preview_smart_box(
        &self,
        caller: &Caller,
        id: Uuid,
    ) -> Result<BoxPreview, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let membership = auth.context.membership;
        let organization = auth.context.organization;
        let row = mine(&mut auth.tx, membership, id, false).await?;
        let status = BoxStatus::parse(&row.status)?;
        let version = row.version_u32()?;
        let accounts = granted_accounts(&mut auth.tx, membership).await?;
        // Only the caller's granted accounts are scanned: an account that lost its grant is out of scope.
        let def = stored(&mut auth.tx, organization, &row.definition).await?;
        let keys = self.field_keys(&def, organization)?;
        let (candidates, window_complete) =
            in_scope(&mut auth.tx, &def, &accounts, keys.as_ref()).await?;
        let model = self.active_model();
        let mut scored = 0u64;
        let mut matched = Vec::new();
        if let Some(model) = &model {
            let ids: Vec<String> = candidates.iter().map(|c| c.message.to_string()).collect();
            let hits: Vec<(String, f32, bool)> = sqlx::query_as(
                "SELECT s.message_id::text, s.score, s.matched
                   FROM semantic_box_matches s
                   JOIN messages m ON m.id = s.message_id AND m.revision = s.message_revision
                  WHERE s.box_id = $1::uuid AND s.box_version = $2 AND s.model_version = $3
                    AND s.message_id = ANY($4::uuid[])",
            )
            .bind(id.to_string())
            .bind(i32::try_from(version).unwrap_or(i32::MAX))
            .bind(model)
            .bind(&ids)
            .fetch_all(&mut *auth.tx)
            .await?;
            scored = hits.len() as u64;
            for (m, score, is_match) in hits {
                if !is_match {
                    continue;
                }
                if let Some(c) = candidates.iter().find(|c| c.message.to_string() == m) {
                    matched.push(BoxMatch {
                        message: c.message,
                        account: c.account,
                        received_at_ms: c.received_at_ms,
                        score,
                    });
                }
            }
        }
        let total = candidates.len() as u64;
        let complete = model.is_some() && scored == total;
        let clarification = if complete && total > 0 {
            if matched.is_empty() {
                Some(Clarification::NoMatches)
            } else if matched.len() as u64 == total && total > 1 {
                Some(Clarification::MatchesEverything)
            } else {
                None
            }
        } else {
            None
        };
        matched.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then(b.received_at_ms.cmp(&a.received_at_ms))
        });
        matched.truncate(PREVIEW_MATCHES);
        Ok(BoxPreview {
            id,
            version,
            status,
            model_version: model,
            coverage: BoxCoverage {
                candidates: total,
                scored,
                complete,
                window_complete,
            },
            matches: matched,
            clarification,
        })
    }

    /// The `box.rescore` job for `box_id` on `account`: scores, at most `limit` at a time, the in-scope messages of
    /// the account whose cache key is not current, and commits each result through the versioned commit. The box's
    /// owner must still hold a live grant on the account (else nothing is done). Runs in a scoped transaction of
    /// `organization`; never touches the provider.
    pub async fn rescore_smart_box(
        &self,
        organization: OrganizationId,
        box_id: Uuid,
        account: MailboxAccountId,
        scorer: &mut dyn BoxScorer,
        limit: usize,
    ) -> Result<RescoreOutcome, ServiceError> {
        let mut out = RescoreOutcome::default();
        let Some(model) = self.active_model() else {
            return Err(ServiceError::Unavailable);
        };
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        let row: Option<(String, String, i32)> = sqlx::query_as(
            "SELECT membership_id::text, definition::text, version FROM smart_boxes
              WHERE id = $1::uuid AND owner_scope = 'user' AND deleted_at IS NULL",
        )
        .bind(box_id.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        let Some((membership, definition, version)) = row else {
            return Ok(out);
        };
        let membership: MembershipId = membership
            .parse()
            .map_err(|_| ServiceError::Internal("unreadable_box"))?;
        if !has_grant(&mut tx, account, membership, READ_SCOPES).await? {
            return Ok(out);
        }
        let def = stored(&mut tx, organization, &definition).await?;
        let task =
            BoxTask::new(box_id, &def).map_err(|_| ServiceError::Internal("unreadable_box"))?;
        let keys = self.field_keys(&def, organization)?;
        let (candidates, _) = in_scope(&mut tx, &def, &[account], keys.as_ref()).await?;
        let ids: Vec<String> = candidates.iter().map(|c| c.message.to_string()).collect();
        let current: Vec<String> = sqlx::query_scalar(
            "SELECT s.message_id::text FROM semantic_box_matches s
               JOIN messages m ON m.id = s.message_id AND m.revision = s.message_revision
              WHERE s.box_id = $1::uuid AND s.box_version = $2 AND s.model_version = $3
                AND s.message_id = ANY($4::uuid[])",
        )
        .bind(box_id.to_string())
        .bind(version)
        .bind(&model)
        .bind(&ids)
        .fetch_all(&mut *tx)
        .await?;
        let all: Vec<(MessageId, u64)> = candidates
            .iter()
            .filter(|c| !current.contains(&c.message.to_string()))
            .map(|c| (c.message, c.revision))
            .collect();
        let not_current = all.len() as u64;
        let todo: Vec<(MessageId, u64)> = all.into_iter().take(limit).collect();
        tx.commit().await?;
        out.remaining = not_current;
        if todo.is_empty() {
            return Ok(out);
        }
        let answers = scorer.score(&task, &todo).await;
        let active = ActiveModel {
            model_version: model,
            taxonomy_version: TAXONOMY_VERSION,
        };
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        for ((message, revision), answer) in todo.iter().zip(answers) {
            let Some(labels) = answer else {
                out.pending += 1;
                continue;
            };
            let score: BoxScore = task
                .score(&labels)
                .map_err(|_| ServiceError::Internal("box_score_output"))?;
            let key = ScoreKey {
                box_id,
                box_version: task.version(),
                model_version: scorer.model_version().to_owned(),
                message_revision: *revision,
            };
            let target = BoxScoreTarget {
                organization,
                mailbox_account: account,
                message: *message,
            };
            match commit_box_score(&mut tx, &target, &key, &score, &active).await? {
                BoxCommit::Committed => out.scored += 1,
                BoxCommit::Discarded(_) => out.stale += 1,
            }
        }
        if out.scored > 0 {
            // The box's matches changed.
            box_updated(&mut tx, organization, membership, box_id).await?;
        }
        tx.commit().await?;
        out.remaining = not_current.saturating_sub(out.scored);
        Ok(out)
    }

    /// Field keys, only when a filter names the sender (its address is decrypted for the comparison).
    fn field_keys(
        &self,
        def: &BoxDefinition,
        organization: OrganizationId,
    ) -> Result<Option<FieldKeyring>, ServiceError> {
        if def.filters().is_some_and(names_sender) {
            Ok(Some(self.accounts_config()?.keyring(organization)?))
        } else {
            Ok(None)
        }
    }
}

const BOX_COLUMNS: &str = "id::text, name, version, status, definition::text";
const BOX_SELECT_MINE_ALL: &str =
    "SELECT id::text, name, version, status, definition::text FROM smart_boxes
      WHERE membership_id = $1::uuid AND owner_scope = 'user' AND deleted_at IS NULL
      ORDER BY created_at, id";

#[derive(sqlx::FromRow)]
struct BoxRow {
    id: String,
    name: String,
    version: i32,
    status: String,
    definition: String,
}

impl BoxRow {
    fn version_u32(&self) -> Result<u32, ServiceError> {
        u32::try_from(self.version).map_err(|_| ServiceError::Internal("unreadable_box"))
    }

    fn view(self) -> Result<SmartBoxView, ServiceError> {
        let version = self.version_u32()?;
        Ok(SmartBoxView {
            id: self
                .id
                .parse()
                .map_err(|_| ServiceError::Internal("unreadable_box"))?,
            name: self.name,
            version,
            status: BoxStatus::parse(&self.status)?,
            definition: self.definition,
        })
    }
}

/// The caller's own live box (`for_update` locks it), else 404: another member's or tenant's box is not visible.
async fn mine(
    conn: &mut PgConnection,
    membership: MembershipId,
    id: Uuid,
    for_update: bool,
) -> Result<BoxRow, ServiceError> {
    let sql = format!(
        "SELECT {BOX_COLUMNS} FROM smart_boxes
          WHERE id = $1::uuid AND membership_id = $2::uuid AND owner_scope = 'user' AND deleted_at IS NULL{}",
        if for_update { " FOR UPDATE" } else { "" }
    );
    sqlx::query_as::<_, BoxRow>(sqlx::AssertSqlSafe(sql))
        .bind(id.to_string())
        .bind(membership.to_string())
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(ServiceError::NotFound)
}

/// [`granted_accounts`], or 404 for a member without any live grant: there is no mail to view, and the answer is
/// the same as for a non-member (existence is never revealed).
pub(crate) async fn some_grant(
    conn: &mut PgConnection,
    membership: MembershipId,
) -> Result<Vec<MailboxAccountId>, ServiceError> {
    let accounts = granted_accounts(conn, membership).await?;
    if accounts.is_empty() {
        Err(ServiceError::NotFound)
    } else {
        Ok(accounts)
    }
}

/// The accounts the member holds a live grant on (any scope), directly or through a team.
pub(crate) async fn granted_accounts(
    conn: &mut PgConnection,
    membership: MembershipId,
) -> Result<Vec<MailboxAccountId>, ServiceError> {
    let rows: Vec<String> = sqlx::query_scalar(concat!(
        "SELECT DISTINCT g.mailbox_account_id::text FROM mailbox_grants g
          WHERE g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
            AND ((g.grantee_type = 'member' AND g.grantee_membership_id = $1::uuid)
              OR (g.grantee_type = 'team' AND EXISTS (
                      SELECT 1 FROM team_members tm
                       WHERE tm.team_id = g.grantee_team_id AND tm.membership_id = $1::uuid)))",
        crate::agents::agent_account_filter!(),
        " ORDER BY 1"
    ))
    .bind(membership.to_string())
    .fetch_all(&mut *conn)
    .await?;
    rows.into_iter()
        .map(|a| {
            a.parse()
                .map_err(|_| ServiceError::Internal("unreadable_grant"))
        })
        .collect()
}

/// A stored definition read back. It was validated against the creator's grants when saved; an account it names
/// may have lost its grant (or been disconnected) since, which must not make the box unreadable, so it is decoded
/// against every account of the organization (row-level security keeps that to this tenant).
async fn stored(
    conn: &mut PgConnection,
    organization: OrganizationId,
    text: &str,
) -> Result<BoxDefinition, ServiceError> {
    let all: Vec<String> = sqlx::query_scalar("SELECT id::text FROM mailbox_accounts")
        .fetch_all(&mut *conn)
        .await?;
    let mut accounts: Vec<MailboxAccountId> = all.iter().filter_map(|a| a.parse().ok()).collect();
    // Accounts removed since: their IDs still decode, they just match no message.
    accounts.extend(referenced_accounts(text));
    BoxDefinition::parse(text, &TenantScope::new(organization, accounts))
        .map_err(|_| ServiceError::Internal("unreadable_box"))
}

/// Every UUID-shaped string of a stored definition (an account the box names), for [`stored`].
fn referenced_accounts(text: &str) -> Vec<MailboxAccountId> {
    text.split('"').filter_map(|s| s.parse().ok()).collect()
}

fn decode(
    text: &str,
    organization: OrganizationId,
    accounts: &[MailboxAccountId],
) -> Result<BoxDefinition, ServiceError> {
    BoxDefinition::parse(
        text,
        &TenantScope::new(organization, accounts.iter().copied()),
    )
    .map_err(|e| ServiceError::InvalidBox(e.kind().code()))
}

async fn enqueue_rescore(
    conn: &mut PgConnection,
    organization: OrganizationId,
    box_id: Uuid,
    accounts: &[MailboxAccountId],
) -> Result<(), ServiceError> {
    for a in accounts {
        let mut job = NewJob::new(organization, RESCORE_JOB, Lane::Backfill);
        job.account = Some(*a);
        job.ref_id = Some(box_id);
        job.coalesce = true;
        jobs::enqueue(conn, &job, now_ms())
            .await
            .map_err(|_| ServiceError::Internal("enqueue"))?;
    }
    Ok(())
}

/// One live message's filterable metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Facts {
    message: MessageId,
    account: MailboxAccountId,
    revision: u64,
    received_at_ms: i64,
    unread: bool,
    has_attachment: bool,
    sender: Option<String>,
}

/// The in-scope messages among the newest [`SCAN_WINDOW`] live messages of `accounts`, newest first, and whether
/// the window held all of them.
async fn in_scope(
    conn: &mut PgConnection,
    def: &BoxDefinition,
    accounts: &[MailboxAccountId],
    keys: Option<&FieldKeyring>,
) -> Result<(Vec<Facts>, bool), ServiceError> {
    let ids: Vec<String> = accounts.iter().map(|a| a.to_string()).collect();
    type Row = (
        String,
        String,
        i64,
        i64,
        i16,
        bool,
        Option<String>,
        Option<Vec<u8>>,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT m.id::text, m.mailbox_account_id::text, m.revision,
                (extract(epoch FROM m.received_at) * 1000)::bigint, m.flags,
                EXISTS (SELECT 1 FROM attachment_meta a WHERE a.message_id = m.id),
                p.id::text, p.address_enc
           FROM messages m
           LEFT JOIN LATERAL (
               SELECT q.id, q.address_enc FROM participants q
                WHERE q.message_id = m.id AND q.role = 'from'
                ORDER BY q.position LIMIT 1) p ON true
          WHERE m.mailbox_account_id = ANY($1::uuid[]) AND m.deleted_at IS NULL
          ORDER BY m.received_at DESC, m.id
          LIMIT $2",
    )
    .bind(&ids)
    .bind(SCAN_WINDOW + 1)
    .fetch_all(&mut *conn)
    .await?;
    let window_complete = rows.len() as i64 <= SCAN_WINDOW;
    let now = now_ms();
    let bad = || ServiceError::Internal("unreadable_message");
    let mut out = Vec::new();
    for (id, account, revision, received, flags, attach, pid, enc) in
        rows.into_iter().take(SCAN_WINDOW as usize)
    {
        let sender = match (keys, pid, enc) {
            (Some(keys), Some(pid), Some(enc)) => {
                let row: Uuid = pid.parse().map_err(|_| bad())?;
                keys.decrypt(&FieldContext::new("participants.address_enc", row), &enc)
                    .ok()
                    .and_then(|b| String::from_utf8(b.to_vec()).ok())
                    .map(|s| s.to_lowercase())
            }
            _ => None,
        };
        let facts = Facts {
            message: id.parse().map_err(|_| bad())?,
            account: account.parse().map_err(|_| bad())?,
            revision: u64::try_from(revision).map_err(|_| bad())?,
            received_at_ms: received,
            unread: flags & 1 == 0,
            has_attachment: attach,
            sender,
        };
        if def.filters().is_none_or(|f| matches(f, &facts, now)) {
            out.push(facts);
        }
    }
    Ok((out, window_complete))
}

fn names_sender(f: &Filter) -> bool {
    match f {
        Filter::All(c) | Filter::Any(c) => c.iter().any(names_sender),
        Filter::Not(c) => names_sender(c),
        Filter::Predicate(p) => matches!(
            p.field,
            domain::smart_box::Field::SenderAddress | domain::smart_box::Field::SenderDomain
        ),
    }
}

/// Evaluates an allowlisted filter on one message's metadata. A message without a sender never equals a sender
/// value (and so is in every `not_in` of senders).
fn matches(f: &Filter, m: &Facts, now_ms: i64) -> bool {
    match f {
        Filter::All(c) => c.iter().all(|f| matches(f, m, now_ms)),
        Filter::Any(c) => c.iter().any(|f| matches(f, m, now_ms)),
        Filter::Not(c) => !matches(c, m, now_ms),
        Filter::Predicate(p) => predicate(p, m, now_ms),
    }
}

fn predicate(p: &Predicate, m: &Facts, now_ms: i64) -> bool {
    use domain::smart_box::Field;
    let domain = m
        .sender
        .as_deref()
        .and_then(|s| s.rsplit_once('@'))
        .map(|(_, d)| d);
    let text = match p.field {
        Field::SenderAddress => m.sender.as_deref(),
        Field::SenderDomain => domain,
        _ => None,
    };
    match (&p.field, &p.op, &p.value) {
        (Field::AccountId, Op::In, Value::Accounts(a)) => a.contains(&m.account),
        (Field::AccountId, Op::NotIn, Value::Accounts(a)) => !a.contains(&m.account),
        (Field::ReceivedAt, Op::LastDays, Value::Days(d)) => {
            m.received_at_ms >= now_ms - i64::from(*d) * 86_400_000
        }
        (Field::ReceivedAt, Op::After, Value::Instant(t)) => m.received_at_ms >= t.0,
        (Field::ReceivedAt, Op::Before, Value::Instant(t)) => m.received_at_ms < t.0,
        (Field::HasAttachment, Op::Eq, Value::Bool(b)) => m.has_attachment == *b,
        (Field::Unread, Op::Eq, Value::Bool(b)) => m.unread == *b,
        (Field::SenderAddress | Field::SenderDomain, Op::Eq, Value::Text(v)) => text == Some(v),
        (Field::SenderAddress | Field::SenderDomain, Op::In, Value::TextList(v)) => {
            text.is_some_and(|t| v.iter().any(|x| x == t))
        }
        (Field::SenderAddress | Field::SenderDomain, Op::NotIn, Value::TextList(v)) => {
            !text.is_some_and(|t| v.iter().any(|x| x == t))
        }
        // The decoder accepts only the pairs above; anything else matches nothing.
        _ => false,
    }
}

/// `box.updated` for `box_id` at its current revision, to its owner's endpoints only (P14.13, webhook outbox in the
/// caller's tenant transaction): the definition, status or matches changed, or the box was deleted. IDs and the
/// revision only, never the definition (I-06).
async fn box_updated(
    conn: &mut sqlx::PgConnection,
    organization: OrganizationId,
    membership: MembershipId,
    box_id: Uuid,
) -> Result<(), ServiceError> {
    let revision: i64 = sqlx::query_scalar("SELECT revision FROM smart_boxes WHERE id = $1::uuid")
        .bind(box_id.to_string())
        .fetch_one(&mut *conn)
        .await?;
    crate::webhooks::emit_data(
        conn,
        organization,
        None,
        Some(membership),
        "box.updated",
        &storage::webhook_outbox::WebhookData::new()
            .id("box_id", box_id)
            .int("revision", revision.max(1)),
    )
    .await?;
    Ok(())
}

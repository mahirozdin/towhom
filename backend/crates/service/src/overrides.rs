// SPDX-License-Identifier: AGPL-3.0-only
//! Classification overrides (P10.01; blueprint §4.3, §10.5; ADR-0019, I-05, I-07, I-09, I-11).
//!
//! `POST /v1/classifications/{message_id}/override` sets or clears one explicit user choice for the message or its
//! sender: VIP, never important, Screener allow/deny, an importance, a category or a task correction (P10.07). The service runs its
//! usual steps (organization, authorization `MailboxRead`, a live grant of any scope on the message's account, quota)
//! in one tenant transaction, then `decision_engine::change_override` stores the choice (the newest one of its family
//! replaces the older) and applies it at once to every priority row of this user it touches. The choice is the
//! user's own view state: it never reaches the provider (no folder, label or flag change, I-07) and never another
//! member or tenant. The answer is the user's priority of the named message: decision, reason codes, provenance.
//!
//! The `Idempotency-Key` is recorded per user (`override_requests`: SHA-256 of the key and of the request). A retry
//! with the same key and request answers the current priority without applying the choice again, so a lost answer
//! retried after a newer choice cannot undo it; the same key with another request is `409 conflict`. The key is
//! recorded in the same transaction as the choice: a refused request does not use it up.

use decision_engine::{
    Decision, OverrideChange, OverrideError, OverrideKind, OverrideTarget, OverrideValue,
    category_labels, change_override, correctable_task, priority_view,
};
use domain::id::{MailboxAccountId, MessageId};
use sha2::{Digest, Sha256};
use tenancy::authz::Permission;

pub use decision_engine::{PriorityView, Provenance, ScreenerChoice};

use crate::{Caller, Service, ServiceError, require_read};

/// A request to set or clear one override, as the API receives it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OverrideRequest {
    /// `user_overrides.kind` value.
    pub kind: String,
    /// `true`: remove the kind's override instead of setting it.
    pub clear: bool,
    /// `message_correction`: `important` or `not_important`.
    pub importance: Option<String>,
    /// `category_correction`: taxonomy categories.
    pub categories: Option<Vec<String>>,
    /// `task_correction` (P10.07): the tasks that do not apply (`action_required`, `reply_expected`).
    pub tasks: Option<Vec<String>>,
}

impl OverrideRequest {
    fn change(&self) -> Result<OverrideChange, ServiceError> {
        let kind = OverrideKind::parse(&self.kind)
            .ok_or(ServiceError::BadRequest("unknown override kind"))?;
        let fits = match kind {
            OverrideKind::MessageCorrection => self.categories.is_none() && self.tasks.is_none(),
            OverrideKind::CategoryCorrection => self.importance.is_none() && self.tasks.is_none(),
            OverrideKind::TaskCorrection => self.importance.is_none() && self.categories.is_none(),
            _ => self.importance.is_none() && self.categories.is_none() && self.tasks.is_none(),
        };
        if !fits {
            return Err(ServiceError::BadRequest(
                "importance only with message_correction, categories only with category_correction, tasks only with task_correction",
            ));
        }
        if self.clear {
            if self.importance.is_some() || self.categories.is_some() || self.tasks.is_some() {
                return Err(ServiceError::BadRequest("a clear carries no value"));
            }
            return Ok(OverrideChange::Clear(kind));
        }
        let value = match kind {
            OverrideKind::MessageCorrection => OverrideValue::Importance {
                to: match self.importance.as_deref() {
                    Some("important") => Decision::Important,
                    Some("not_important") => Decision::NotImportant,
                    _ => {
                        return Err(ServiceError::BadRequest(
                            "message_correction needs importance important or not_important",
                        ));
                    }
                },
                // Filled in from the user's priority row by the engine.
                model: Decision::Pending,
            },
            OverrideKind::CategoryCorrection => {
                let labels = category_labels();
                let given = self.categories.as_ref().ok_or(ServiceError::BadRequest(
                    "category_correction needs categories",
                ))?;
                let mut out = Vec::with_capacity(given.len());
                for g in given {
                    let l = labels
                        .iter()
                        .find(|l| **l == g.as_str())
                        .ok_or(ServiceError::BadRequest("unknown category"))?;
                    out.push(*l);
                }
                OverrideValue::Categories(out)
            }
            OverrideKind::TaskCorrection => {
                let given = self
                    .tasks
                    .as_ref()
                    .ok_or(ServiceError::BadRequest("task_correction needs tasks"))?;
                let mut out = Vec::with_capacity(given.len());
                for g in given {
                    out.push(correctable_task(g).ok_or(ServiceError::BadRequest("unknown task"))?);
                }
                OverrideValue::Tasks(out)
            }
            _ => OverrideValue::Empty,
        };
        value.check(kind).map_err(|e| match e {
            OverrideError::Invalid(why) => ServiceError::BadRequest(why),
            _ => ServiceError::BadRequest("invalid override"),
        })?;
        Ok(OverrideChange::Set(kind, value))
    }
}

impl OverrideRequest {
    /// SHA-256 over the message and the request, length-prefixed fields (no ambiguity between fields).
    fn digest(&self, message: MessageId) -> Vec<u8> {
        let mut h = Sha256::new();
        let mut field = |b: &[u8]| {
            h.update((b.len() as u64).to_be_bytes());
            h.update(b);
        };
        field(message.to_string().as_bytes());
        field(self.kind.as_bytes());
        field(&[u8::from(self.clear)]);
        field(self.importance.as_deref().unwrap_or("\0").as_bytes());
        match &self.categories {
            None => field(b"\0"),
            Some(c) => {
                field(&(c.len() as u64).to_be_bytes());
                for x in c {
                    field(x.as_bytes());
                }
            }
        }
        // Appended only when present, so the digest of every earlier request kind stays as it was.
        if let Some(t) = &self.tasks {
            field(b"tasks");
            field(&(t.len() as u64).to_be_bytes());
            for x in t {
                field(x.as_bytes());
            }
        }
        h.finalize().to_vec()
    }
}

fn override_error(e: OverrideError) -> ServiceError {
    match e {
        OverrideError::MessageGone => ServiceError::NotFound,
        OverrideError::NoSender => {
            ServiceError::BadRequest("the message has no sender for a sender override")
        }
        OverrideError::Invalid(why) => ServiceError::BadRequest(why),
        OverrideError::Database(_) => ServiceError::Internal("database"),
    }
}

impl Service {
    /// `POST /v1/classifications/{message}/override` with `Idempotency-Key: key`: sets or clears one override of the
    /// caller and answers their priority of the message. A retry with the same key and request is a replay (the
    /// current priority, nothing applied again); the same key with another request is a conflict.
    pub async fn change_override(
        &self,
        caller: &Caller,
        message: MessageId,
        key: &str,
        request: &OverrideRequest,
    ) -> Result<PriorityView, ServiceError> {
        crate::actions::validate_key(key)?;
        let change = request.change()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        // The message's account, under the tenant's RLS: unknown, foreign or deleted → 404.
        let account: Option<String> = sqlx::query_scalar(
            "SELECT mailbox_account_id::text FROM messages WHERE id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(message.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let account: MailboxAccountId = account
            .and_then(|a| a.parse().ok())
            .ok_or(ServiceError::NotFound)?;
        require_read(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let target = OverrideTarget {
            organization: auth.context.organization,
            mailbox_account: account,
            message,
            user: auth.context.user,
        };
        // Record the key first: a concurrent request with the same key waits here for this one's outcome.
        let digest = request.digest(message);
        let fresh: Option<String> = sqlx::query_scalar(
            "INSERT INTO override_requests (id, organization_id, user_id, key_hash, request_digest)
             VALUES (uuidv7(), $1::uuid, $2::uuid, $3, $4)
             ON CONFLICT ON CONSTRAINT override_requests_user_key_key DO NOTHING
             RETURNING id::text",
        )
        .bind(target.organization.to_string())
        .bind(target.user.to_string())
        .bind(Sha256::digest(key.as_bytes()).to_vec())
        .bind(&digest)
        .fetch_optional(&mut *auth.tx)
        .await?;
        if fresh.is_none() {
            let earlier: Vec<u8> = sqlx::query_scalar(
                "SELECT request_digest FROM override_requests
                  WHERE organization_id = $1::uuid AND user_id = $2::uuid AND key_hash = $3",
            )
            .bind(target.organization.to_string())
            .bind(target.user.to_string())
            .bind(Sha256::digest(key.as_bytes()).to_vec())
            .fetch_one(&mut *auth.tx)
            .await?;
            if earlier != digest {
                return Err(ServiceError::Conflict);
            }
            let view = priority_view(&mut auth.tx, &target)
                .await
                .map_err(override_error)?;
            auth.tx.commit().await?;
            return Ok(view);
        }
        let view = change_override(&mut auth.tx, &target, &change)
            .await
            .map_err(override_error)?;
        auth.tx.commit().await?;
        Ok(view)
    }
}

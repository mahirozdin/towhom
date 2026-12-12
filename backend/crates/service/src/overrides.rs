// SPDX-License-Identifier: AGPL-3.0-only
//! Classification overrides (P10.01; blueprint §4.3, §10.5; ADR-0019, I-05, I-07, I-09, I-11).
//!
//! `POST /v1/classifications/{message_id}/override` sets or clears one explicit user choice for the message or its
//! sender: VIP, never important, Screener allow/deny, an importance or a category correction. The service runs its
//! usual steps (organization, authorization `MailboxRead`, a live grant of any scope on the message's account, quota)
//! in one tenant transaction, then `decision_engine::change_override` stores the choice (the newest one of its family
//! replaces the older) and applies it at once to every priority row of this user it touches. The choice is the
//! user's own view state: it never reaches the provider (no folder, label or flag change, I-07) and never another
//! member or tenant. The answer is the user's priority of the named message: decision, reason codes, provenance.

use decision_engine::{
    Decision, OverrideChange, OverrideError, OverrideKind, OverrideTarget, OverrideValue,
    category_labels, change_override,
};
use domain::id::{MailboxAccountId, MessageId};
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
}

impl OverrideRequest {
    fn change(&self) -> Result<OverrideChange, ServiceError> {
        let kind = OverrideKind::parse(&self.kind)
            .ok_or(ServiceError::BadRequest("unknown override kind"))?;
        let fits = match kind {
            OverrideKind::MessageCorrection => self.categories.is_none(),
            OverrideKind::CategoryCorrection => self.importance.is_none(),
            _ => self.importance.is_none() && self.categories.is_none(),
        };
        if !fits {
            return Err(ServiceError::BadRequest(
                "importance only with message_correction, categories only with category_correction",
            ));
        }
        if self.clear {
            if self.importance.is_some() || self.categories.is_some() {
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
            _ => OverrideValue::Empty,
        };
        value.check(kind).map_err(|e| match e {
            OverrideError::Invalid(why) => ServiceError::BadRequest(why),
            _ => ServiceError::BadRequest("invalid override"),
        })?;
        Ok(OverrideChange::Set(kind, value))
    }
}

impl Service {
    /// `POST /v1/classifications/{message}/override` with `Idempotency-Key: key`: sets or clears one override of the
    /// caller and answers their priority of the message. A repeat sets the same choice again (newest wins).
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
        let view = change_override(&mut auth.tx, &target, &change)
            .await
            .map_err(|e| match e {
                OverrideError::MessageGone => ServiceError::NotFound,
                OverrideError::NoSender => {
                    ServiceError::BadRequest("the message has no sender for a sender override")
                }
                OverrideError::Invalid(why) => ServiceError::BadRequest(why),
                OverrideError::Database(_) => ServiceError::Internal("database"),
            })?;
        auth.tx.commit().await?;
        Ok(view)
    }
}

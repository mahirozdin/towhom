// SPDX-License-Identifier: AGPL-3.0-only
//! History backfill plan, progress and control (P8.23; blueprint §8.2, ADR-0007, I-06, I-09, I-11).
//!
//! The user's offline-scope choice for one mailbox account — the recent window, an optional older history start and
//! the opt-in full archive — becomes the account's `sync.backfill` job (`provider_sync::backfill_job`), which the
//! worker steps in the backfill lane. Every call runs the service steps (organization, authorization, account grant,
//! quota) in one tenant transaction:
//!
//! * [`Service::backfill`] (`GET /v1/accounts/{id}/backfill`) — any live grant on the account; the current backfill
//!   and its progress, or `None`;
//! * [`Service::set_backfill_plan`] (`PUT …/backfill`) — a `manage` grant (read-only `403`, anyone else `404`); the
//!   same choice as the live backfill keeps it (a repeat changes nothing), another choice cancels it and starts the
//!   new plan from the beginning;
//! * [`Service::control_backfill`] (`PATCH …/backfill`) — a `manage` grant; desired state `running` / `paused` /
//!   `cancelled` of the live backfill. No backfill, or a finished one asked to run or pause, is `409 conflict`;
//!   cancelling a cancelled backfill answers it again.
//!
//! The answers carry the plan's dates, the stage and counters only: never a provider key, subject or address.

use domain::id::MailboxAccountId;
use domain::mail::Timestamp;
use provider_sync::backfill::{BackfillPlan, BackfillStage};
use provider_sync::backfill_job::{self, BackfillJobError, Control, ControlOutcome, ViewStatus};
use tenancy::authz::{Authorized, Permission};

use crate::{
    Caller, MODIFY_SCOPES, READ_SCOPES, Service, ServiceError, has_grant, now_ms, require_read,
};

/// The user's offline-scope choice for one account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BackfillChoice {
    /// Start of the recent window (Unix ms).
    pub recent_since_ms: i64,
    /// Start of the older history to fetch (Unix ms), before `recent_since_ms`; `None` = none.
    pub history_since_ms: Option<i64>,
    /// Also fetch the full archive.
    pub full_archive: bool,
}

/// A desired run state of the account's backfill.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackfillControl {
    /// Run (resume a paused backfill).
    Running,
    /// Pause.
    Paused,
    /// Cancel for good.
    Cancelled,
}

/// The run state shown to the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackfillStatus {
    /// The account has no backfill.
    None,
    /// Being fetched.
    Running,
    /// Paused.
    Paused,
    /// Cancelled.
    Cancelled,
    /// Every stage finished.
    Done,
    /// Gave up.
    Failed,
}

impl BackfillStatus {
    /// The contract value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Running => "running",
            Self::Paused => "paused",
            Self::Cancelled => "cancelled",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

/// The account's backfill as the API answers it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackfillView {
    /// The account.
    pub account: MailboxAccountId,
    /// Run state.
    pub status: BackfillStatus,
    /// The plan (absent when there is no backfill).
    pub plan: Option<BackfillChoice>,
    /// The stage being fetched (`recent`, `flagged`, `history`, `full`), while running or paused.
    pub stage: Option<&'static str>,
    /// Items handled in that stage.
    pub stage_done: u64,
    /// Synced items in that stage.
    pub stage_total: u64,
    /// Finished stages.
    pub stages_done: u64,
    /// Stages in the plan.
    pub stages_total: u64,
    /// Bodies fetched so far (transiently; nothing is stored).
    pub fetched: u64,
    /// Items skipped (gone at the provider).
    pub skipped: u64,
}

fn stage_name(stage: BackfillStage) -> &'static str {
    match stage {
        BackfillStage::Recent => "recent",
        BackfillStage::Flagged => "flagged",
        BackfillStage::History => "history",
        BackfillStage::Full => "full",
    }
}

fn job_error(e: BackfillJobError) -> ServiceError {
    match e {
        BackfillJobError::Keys | BackfillJobError::Unreadable => {
            ServiceError::Internal("backfill_state")
        }
        BackfillJobError::Database => ServiceError::Internal("database"),
    }
}

fn to_view(account: MailboxAccountId, view: Option<backfill_job::BackfillView>) -> BackfillView {
    let Some(v) = view else {
        return BackfillView {
            account,
            status: BackfillStatus::None,
            plan: None,
            stage: None,
            stage_done: 0,
            stage_total: 0,
            stages_done: 0,
            stages_total: 0,
            fetched: 0,
            skipped: 0,
        };
    };
    BackfillView {
        account,
        status: match v.status {
            ViewStatus::Running => BackfillStatus::Running,
            ViewStatus::Paused => BackfillStatus::Paused,
            ViewStatus::Cancelled => BackfillStatus::Cancelled,
            ViewStatus::Done => BackfillStatus::Done,
            ViewStatus::Failed => BackfillStatus::Failed,
        },
        plan: Some(BackfillChoice {
            recent_since_ms: v.plan.recent_since.0,
            history_since_ms: v.plan.history_since.map(|t| t.0),
            full_archive: v.plan.full_archive,
        }),
        stage: v.progress.stage.map(stage_name),
        stage_done: v.progress.stage_done,
        stage_total: v.progress.stage_total,
        stages_done: v.progress.stages_done as u64,
        stages_total: v.progress.stages_total as u64,
        fetched: v.fetched,
        skipped: v.skipped,
    }
}

impl Service {
    /// Step 3 for a change: a `manage` grant; a read-only grantee is 403, anyone else 404.
    pub(crate) async fn require_manage(
        &self,
        auth: &mut Authorized,
        account: MailboxAccountId,
    ) -> Result<(), ServiceError> {
        let membership = auth.context.membership;
        if has_grant(&mut auth.tx, account, membership, MODIFY_SCOPES).await? {
            return Ok(());
        }
        Err(
            if has_grant(&mut auth.tx, account, membership, READ_SCOPES).await? {
                ServiceError::ScopeRequired
            } else {
                ServiceError::NotFound
            },
        )
    }

    /// `GET /v1/accounts/{account}/backfill`: the current backfill and its progress.
    pub async fn backfill(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
    ) -> Result<BackfillView, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let keys = self.accounts_config()?.keyring(auth.context.organization)?;
        let view = backfill_job::view(&mut auth.tx, &keys, account)
            .await
            .map_err(job_error)?;
        auth.tx.commit().await?;
        Ok(to_view(account, view))
    }

    /// `PUT /v1/accounts/{account}/backfill` with `Idempotency-Key: key`: sets the account's backfill plan. The same
    /// choice as the live backfill keeps it as it is; another choice restarts from the beginning.
    pub async fn set_backfill_plan(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        key: &str,
        choice: &BackfillChoice,
    ) -> Result<BackfillView, ServiceError> {
        crate::actions::validate_key(key)?;
        if choice
            .history_since_ms
            .is_some_and(|h| h >= choice.recent_since_ms)
        {
            return Err(ServiceError::BadRequest(
                "history_since must be before recent_since",
            ));
        }
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        self.require_manage(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let keys = self.accounts_config()?.keyring(auth.context.organization)?;
        let mut plan = BackfillPlan::new(Timestamp(choice.recent_since_ms));
        plan.history_since = choice.history_since_ms.map(Timestamp);
        plan.full_archive = choice.full_archive;
        let view = backfill_job::replace_plan(&mut auth.tx, &keys, account, &plan, now_ms())
            .await
            .map_err(job_error)?;
        auth.tx.commit().await?;
        Ok(to_view(account, Some(view)))
    }

    /// `PATCH /v1/accounts/{account}/backfill` with `Idempotency-Key: key`: moves the live backfill to `desired`.
    pub async fn control_backfill(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        key: &str,
        desired: BackfillControl,
    ) -> Result<BackfillView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        self.require_manage(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let keys = self.accounts_config()?.keyring(auth.context.organization)?;
        let control = match desired {
            BackfillControl::Running => Control::Running,
            BackfillControl::Paused => Control::Paused,
            BackfillControl::Cancelled => Control::Cancelled,
        };
        let outcome = backfill_job::control(&mut auth.tx, &keys, account, control, now_ms())
            .await
            .map_err(job_error)?;
        match outcome {
            ControlOutcome::Applied(view) => {
                auth.tx.commit().await?;
                Ok(to_view(account, Some(view)))
            }
            ControlOutcome::NoBackfill | ControlOutcome::Finished(_) => {
                Err(ServiceError::NoLiveBackfill)
            }
        }
    }
}

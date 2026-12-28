// SPDX-License-Identifier: AGPL-3.0-only
//! Provider drafts and the send state machine (P8.09; blueprint §8.5, ADR-0007, ADR-0011, I-06, I-08;
//! `.claude/rules/sync-send.md`).
//!
//! * **Drafts** ([`SendEngine::create_draft`], [`SendEngine::update_draft`]): the composed message goes to the
//!   provider's Drafts through [`ProviderAdapter::save_draft`] (IMAP `APPEND`, JMAP `Email/import` +
//!   `Email/set`); the backend keeps only a [`DraftRecord`] — the provider key and an optimistic revision, never
//!   the content (I-06). An edit names the revision it was made from: a stale revision is
//!   [`SendError::Conflict`] before the provider is touched, so a draft body is never silently overwritten. A
//!   draft with a live send is read-only ([`SendError::DraftBusy`]).
//! * **Send request** ([`SendEngine::request_send`]): a human's Send (I-08; agent sends need an approval bound to
//!   the operation, checked by the service before this call) becomes one `operation_dedupe` row in
//!   `pending_undo` whose `due_at` ends the undo window. The same idempotency key with the same payload digest
//!   replays the first record; with another digest it is [`SendError::Conflict`] (409). A draft has at most one
//!   send that is live or may have been delivered.
//! * **Submission** ([`SendEngine::submit_one`], [`SendEngine::submit_due`]): an atomic claim moves a due
//!   `pending_undo` / `retry_wait` send to `submitting` (cancel is impossible from then on), then the adapter
//!   submits the draft under the operation key. A definite accept is `accepted`; a lost final reply after
//!   `DATA` (`ambiguous_submission`) is `unknown_outcome` — reconciled against Sent (its only exit is
//!   `sent_reconciled`, once its copy shows up there), **never resubmitted**; a failure before `DATA` that may heal is `retry_wait` with backoff (bounded attempts); the
//!   rest is `permanent`. A send whose pre-submission check failed in a way that may heal is postponed on the
//!   same retry path without reaching the provider ([`SendEngine::postpone`]).
//! * **Cancel** ([`SendEngine::cancel`]) is the same atomic claim towards `cancelled`, so a cancel and a
//!   submission of one send never both win.
//! * **Recovery** ([`SendEngine::recover`]): a send found in `submitting` when a worker takes the account
//!   (its previous holder died mid-submission) may have been delivered, so it becomes `unknown_outcome` and is
//!   never submitted again. SMTP cannot be exactly-once; the engine is at-most-once for automatic submission.
//! * **Reconciliation** ([`SendEngine::reconcile_sent`]): `accepted` → `sent_reconciled` once the message is
//!   seen in Sent (`accepted` is provider acceptance, not delivery).
//!
//! * **Scheduled send** (P8.10, [`SendEngine::schedule_send`]): only a draft that already exists at the provider
//!   can be scheduled — otherwise [`SendError::WaitingForSync`] and nothing is recorded (the client keeps the
//!   request and shows `waiting_for_sync`). The send waits in `scheduled` until its time; then the due scan
//!   fetches the provider copy transiently (headers, never stored) and submits it through the same atomic claim.
//!   ToWhom does not hand the message to a provider's native delayed submission: a message held by the provider
//!   could not be cancelled by an atomic claim nor after a credential revocation.
//! * **External edit** ([`SendEngine::pause_changed_drafts`], and the fetch at the due time): IMAP and JMAP
//!   messages are immutable, so a draft edited by another client is a new message and the scheduled copy is gone.
//!   The send is paused (`scheduled → provider_draft`, result `draft_changed`) instead of sent or failed; the
//!   worker notifies the user, who edits and schedules again. A scheduled send waiting in `retry_wait` has
//!   submitted nothing, so it pauses the same way, and its retry checks the draft first.
//! * **Revoke** ([`SendEngine::cancel_scheduled`]): downgrade, credential revocation or disconnect cancels the
//!   account's scheduled sends — scheduled, paused, or waiting to retry — with the reason as result code.
//!
//! [`MemorySendStore`] is the in-memory reference store; [`crate::pg::PgSendStore`] keeps the same semantics
//! in PostgreSQL (`provider_drafts`, `operation_dedupe`).

use std::collections::BTreeMap;
use std::fmt;
use std::future::{Future, poll_fn, ready};
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::task::Poll;

use domain::command::SendState;
use domain::error::{ProviderErrorKind, RecoveryPolicy};
use domain::id::{DraftId, MembershipId, OperationId};
use domain::mail::Timestamp;
use provider_core::{
    AccountRef, DraftMessage, FetchFields, ProviderAction, ProviderAdapter, ProviderCommand,
    ProviderError, ProviderKey, ProviderRef,
};

/// The stored code of a send state (`operation_dedupe.send_state`).
pub fn send_state_code(state: SendState) -> &'static str {
    match state {
        SendState::LocalDraft => "local_draft",
        SendState::ProviderDraft => "provider_draft",
        SendState::Scheduled => "scheduled",
        SendState::PendingUndo => "pending_undo",
        SendState::Submitting => "submitting",
        SendState::Accepted => "accepted",
        SendState::SentReconciled => "sent_reconciled",
        SendState::RetryWait => "retry_wait",
        SendState::Permanent => "permanent",
        SendState::UnknownOutcome => "unknown_outcome",
        SendState::Cancelled => "cancelled",
    }
}

/// Parses [`send_state_code`].
pub fn parse_send_state(code: &str) -> Option<SendState> {
    domain::command::SEND_STATES
        .into_iter()
        .find(|s| send_state_code(*s) == code)
}

/// `true` for a send that holds its draft: live, or possibly delivered. Only `cancelled`, `permanent`
/// (refused before delivery) and `provider_draft` (a paused scheduled send) free the draft.
pub fn holds_draft(state: SendState) -> bool {
    !matches!(
        state,
        SendState::Cancelled | SendState::Permanent | SendState::ProviderDraft
    )
}

/// The backend's reference to a provider draft (no content, I-06).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftRecord {
    /// The draft.
    pub id: DraftId,
    /// Its account.
    pub account: AccountRef,
    /// The member who composed it.
    pub created_by: MembershipId,
    /// The provider key of the current copy.
    pub key: ProviderKey,
    /// Optimistic revision (1 at creation, +1 per edit).
    pub revision: i64,
}

/// A send request as the service hands it over.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendRequest {
    /// The operation id (also the provider submission key).
    pub operation: OperationId,
    /// The draft to send.
    pub draft: DraftId,
    /// The draft revision the user saw when pressing Send (a later edit makes this a conflict).
    pub draft_revision: i64,
    /// The client's idempotency key.
    pub idempotency_key: String,
    /// SHA-256 of the request payload (dedupe rule: same key + other digest → conflict).
    pub digest: [u8; 32],
    /// The member who pressed Send (a human action, I-08).
    pub requested_by: MembershipId,
    /// Undo window of this send (ms); `None`: [`SendConfig::undo_window_ms`]. Not part of the digest, and a scheduled
    /// send ignores it (P20.06).
    pub undo_window_ms: Option<i64>,
}

/// A recorded send (`operation_dedupe` row of action `send`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendRecord {
    /// The operation id (provider submission key).
    pub operation: OperationId,
    /// The account.
    pub account: AccountRef,
    /// The draft.
    pub draft: DraftId,
    /// The provider key of the draft copy this send submits.
    pub draft_key: ProviderKey,
    /// The idempotency key.
    pub idempotency_key: String,
    /// Payload digest.
    pub digest: [u8; 32],
    /// The requesting member.
    pub requested_by: MembershipId,
    /// §8.5 state.
    pub state: SendState,
    /// End of the undo window, or the next retry.
    pub due_at: Timestamp,
    /// Submission attempts so far.
    pub attempts: u32,
    /// Error code of the last failure (a provider error kind, `draft_changed`, a [`ScheduleCancel`] reason).
    pub result_code: Option<String>,
    /// The time the user scheduled the send for; `None` for an immediate send (undo window).
    pub scheduled_for: Option<Timestamp>,
}

/// Why an account's scheduled sends are cancelled (blueprint §8.5: downgrade, revocation or disconnect cancels
/// scheduled and automation jobs).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ScheduleCancel {
    /// The plan no longer includes scheduled send.
    PlanDowngraded,
    /// The provider credentials were revoked.
    CredentialsRevoked,
    /// The account was disconnected.
    AccountDisconnected,
}

impl ScheduleCancel {
    /// The stored result code.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PlanDowngraded => "plan_downgraded",
            Self::CredentialsRevoked => "credentials_revoked",
            Self::AccountDisconnected => "account_disconnected",
        }
    }
}

/// Result code of a scheduled send paused because its provider draft changed externally.
pub const DRAFT_CHANGED: &str = "draft_changed";

/// A compare-and-set state change of one send.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendChange {
    /// Applies only while the send is in one of these states.
    pub from: Vec<SendState>,
    /// The new state.
    pub to: SendState,
    /// A state the change passes through without storing it (both steps must be legal): a postponed send takes the
    /// claim and the failure of a submission in one atomic change, so it never rests in `submitting`.
    pub via: Option<SendState>,
    /// Applies only when `due_at <= due_by` (the claim of a due send).
    pub due_by: Option<Timestamp>,
    /// New `due_at`, if any.
    pub due_at: Option<Timestamp>,
    /// Counts one submission attempt.
    pub count_attempt: bool,
    /// Takes the attempt the claim counted back: nothing was tried (P20.13).
    pub refund_attempt: bool,
    /// New result code (`None` keeps the old one).
    pub result_code: Option<&'static str>,
}

impl SendChange {
    fn new(from: &[SendState], to: SendState) -> Self {
        Self {
            from: from.to_vec(),
            to,
            via: None,
            due_by: None,
            due_at: None,
            count_attempt: false,
            refund_attempt: false,
            result_code: None,
        }
    }

    /// The change of the attempt count.
    pub(crate) fn attempts(&self) -> i32 {
        i32::from(self.count_attempt) - i32::from(self.refund_attempt)
    }
}

/// A send-store failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SendStoreError {
    /// The id or key is taken by another payload, or the draft revision moved.
    Conflict,
    /// The draft has a live (or possibly delivered) send.
    Busy,
    /// No such draft or send in this account.
    NotFound,
    /// The store could not be reached; nothing is known to have changed.
    Unavailable,
    /// The store writes behind an account lease that is no longer held (expired or taken over): nothing changed.
    Fenced,
}

/// The persistence port of the send engine. Every method is scoped to the account (and its organization,
/// I-09): a record of another account does not exist for the caller.
pub trait SendStore {
    /// The draft, if it exists in this account.
    fn draft(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> impl Future<Output = Result<Option<DraftRecord>, SendStoreError>> + Send;

    /// Records a new draft (revision 1); an existing id is `Conflict`.
    fn insert_draft(
        &self,
        record: &DraftRecord,
    ) -> impl Future<Output = Result<DraftRecord, SendStoreError>> + Send;

    /// `true` when a send holds the draft (live or possibly delivered).
    fn draft_held(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> impl Future<Output = Result<bool, SendStoreError>> + Send;

    /// Points the draft at its new provider copy if its revision still is `expected` (`Conflict`) and no send
    /// holds it (`Busy`); returns the record with the next revision. `mark` (the digest of the request that made the
    /// copy) is recorded with it in the same commit, so whoever sees the new revision can also see whose it is.
    fn replace_draft_key(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
        key: &ProviderKey,
        mark: Option<&[u8; 32]>,
    ) -> impl Future<Output = Result<DraftRecord, SendStoreError>> + Send;

    /// Drops the draft with its ended sends if its revision still is `expected` (`Conflict`) and no send holds it
    /// (`Busy`), P21.05.
    fn delete_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
    ) -> impl Future<Output = Result<(), SendStoreError>> + Send;

    /// Records a send of the draft's current copy, due at `due_at` — in `pending_undo`, or with `scheduled` in
    /// `scheduled` with `scheduled_for = due_at` — atomically with the dedupe rule: the same key and digest
    /// return the first record (`false`), another digest or a moved draft revision is `Conflict`, a draft held
    /// by another send is `Busy`. `true` when this call created it.
    fn insert_send(
        &self,
        account: &AccountRef,
        request: &SendRequest,
        due_at: Timestamp,
        scheduled: bool,
    ) -> impl Future<Output = Result<(SendRecord, bool), SendStoreError>> + Send;

    /// The send, if it exists in this account.
    fn send(
        &self,
        account: &AccountRef,
        operation: OperationId,
    ) -> impl Future<Output = Result<Option<SendRecord>, SendStoreError>> + Send;

    /// Applies `change` atomically if the send matches it; `None` when it did not (state moved, not due yet).
    fn transition(
        &self,
        account: &AccountRef,
        operation: OperationId,
        change: &SendChange,
    ) -> impl Future<Output = Result<Option<SendRecord>, SendStoreError>> + Send;

    /// Sends in `scheduled` / `pending_undo` / `retry_wait` due at `now`, oldest due first, at most `limit`.
    fn due(
        &self,
        account: &AccountRef,
        now: Timestamp,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<OperationId>, SendStoreError>> + Send;

    /// Sends in `state`.
    fn in_state(
        &self,
        account: &AccountRef,
        state: SendState,
    ) -> impl Future<Output = Result<Vec<OperationId>, SendStoreError>> + Send;
}

/// A send-engine failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SendError {
    /// 409: a stale draft revision, or an idempotency key reused with another payload.
    Conflict,
    /// 409: the draft has a live or possibly delivered send (read-only until cancelled).
    DraftBusy,
    /// 404: no such draft or send in this account.
    NotFound,
    /// The send is already submitting or finished: too late to cancel.
    TooLate,
    /// The draft is not at the provider yet: a scheduled send waits until it is (`waiting_for_sync`).
    WaitingForSync,
    /// The provider refused or failed (draft save), or refused the mailbox sign-in of a submission
    /// ([`ProviderError::sign_in_refused`]).
    Provider(ProviderError),
    /// The store could not be reached.
    Unavailable,
    /// The account lease the store writes behind is no longer held: nothing changed, nothing may reach the provider.
    Fenced,
}

impl From<SendStoreError> for SendError {
    fn from(e: SendStoreError) -> Self {
        match e {
            SendStoreError::Conflict => Self::Conflict,
            SendStoreError::Busy => Self::DraftBusy,
            SendStoreError::NotFound => Self::NotFound,
            SendStoreError::Unavailable => Self::Unavailable,
            SendStoreError::Fenced => Self::Fenced,
        }
    }
}

impl fmt::Display for SendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict => f.write_str("conflict"),
            Self::DraftBusy => f.write_str("draft has a live send"),
            Self::NotFound => f.write_str("not found"),
            Self::TooLate => f.write_str("send already submitting or finished"),
            Self::WaitingForSync => f.write_str("draft not at the provider yet"),
            Self::Provider(e) => write!(f, "provider: {e}"),
            Self::Unavailable => f.write_str("send store unavailable"),
            Self::Fenced => f.write_str("account lease lost"),
        }
    }
}

impl std::error::Error for SendError {}

/// Engine settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SendConfig {
    /// Undo window after Send (ms) when the request names none.
    pub undo_window_ms: i64,
    /// Submission attempts before a retryable failure becomes permanent.
    pub max_attempts: u32,
    /// First retry delay (ms), doubled per attempt.
    pub retry_base_ms: i64,
    /// Longest retry delay (ms).
    pub retry_max_ms: i64,
}

impl Default for SendConfig {
    fn default() -> Self {
        Self {
            undo_window_ms: 10_000,
            max_attempts: 5,
            retry_base_ms: 30_000,
            retry_max_ms: 30 * 60_000,
        }
    }
}

/// States a submission claim starts from.
const CLAIMABLE: [SendState; 3] = [
    SendState::Scheduled,
    SendState::PendingUndo,
    SendState::RetryWait,
];
/// States a scheduled send is cancelled from on downgrade, revocation or disconnect (paused included).
const SCHEDULED_CANCELLABLE: [SendState; 3] = [
    SendState::Scheduled,
    SendState::ProviderDraft,
    SendState::RetryWait,
];
/// States a scheduled send is paused from when its provider draft changed externally: it has submitted nothing.
const PAUSABLE: [SendState; 2] = [SendState::Scheduled, SendState::RetryWait];
/// States a cancel starts from (before `submitting`; a paused scheduled send included).
const CANCELLABLE: [SendState; 4] = [
    SendState::ProviderDraft,
    SendState::Scheduled,
    SendState::PendingUndo,
    SendState::RetryWait,
];

/// Whether two keys name the same provider copy. The key of a saved Gmail draft does not carry the message's Gmail id, the
/// sync's key of the same copy does (P20.11).
fn same_copy(a: &ProviderKey, b: &ProviderKey) -> bool {
    match (a, b) {
        (ProviderKey::Imap(a), ProviderKey::Imap(b)) => {
            (a.account, a.folder, a.uidvalidity, a.uid)
                == (b.account, b.folder, b.uidvalidity, b.uid)
        }
        _ => a == b,
    }
}

/// The draft and send engine of one account's worker or request.
pub struct SendEngine<'a, A, S> {
    adapter: &'a A,
    store: &'a S,
    config: SendConfig,
}

impl<'a, A: ProviderAdapter + Sync, S: SendStore + Sync> SendEngine<'a, A, S> {
    /// An engine over `adapter` and `store`.
    pub fn new(adapter: &'a A, store: &'a S, config: SendConfig) -> Self {
        Self {
            adapter,
            store,
            config,
        }
    }

    /// Saves a new draft at the provider and records it (revision 1).
    pub async fn create_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
        created_by: MembershipId,
        draft: &DraftMessage,
    ) -> Result<DraftRecord, SendError> {
        if self.store.draft(account, id).await?.is_some() {
            return Err(SendError::Conflict);
        }
        let key = self
            .adapter
            .save_draft(account, draft, None)
            .await
            .map_err(SendError::Provider)?;
        let record = DraftRecord {
            id,
            account: *account,
            created_by,
            key,
            revision: 1,
        };
        Ok(self.store.insert_draft(&record).await?)
    }

    /// Saves an edit made from `expected_revision`: the new copy replaces the old one at the provider and the
    /// record moves to the next revision. A stale revision or a live send refuses before the provider is
    /// touched. A send requested in the short window between that check and the record finds its copy replaced:
    /// the submission then fails visibly (`not_found` → `permanent`), it is never sent twice. When another process saved
    /// the draft in that window (P21.16), this edit is the conflict and the copy it wrote goes to Trash.
    pub async fn update_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected_revision: i64,
        draft: &DraftMessage,
    ) -> Result<DraftRecord, SendError> {
        self.update_draft_marked(account, id, expected_revision, draft, None)
            .await
    }

    /// [`Self::update_draft`], recording `mark` (a digest of the request, never its content) with the new revision,
    /// so that a request whose answer was lost can be told from another editor's (P12.34, P21.15).
    pub async fn update_draft_marked(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected_revision: i64,
        draft: &DraftMessage,
        mark: Option<&[u8; 32]>,
    ) -> Result<DraftRecord, SendError> {
        let current = self
            .store
            .draft(account, id)
            .await?
            .ok_or(SendError::NotFound)?;
        if current.revision != expected_revision {
            return Err(SendError::Conflict);
        }
        // Before the provider write: replacing the copy a queued send points at would lose that send's message.
        if self.store.draft_held(account, id).await? {
            return Err(SendError::DraftBusy);
        }
        let key = self
            .adapter
            .save_draft(account, draft, Some(&current.key))
            .await
            .map_err(SendError::Provider)?;
        let saved = self
            .store
            .replace_draft_key(account, id, expected_revision, &key, mark)
            .await;
        if saved == Err(SendStoreError::Conflict) {
            self.trash_refused_copy(account, id, key).await;
        }
        Ok(saved?)
    }

    /// P21.16: the draft moved while this edit was written, so its copy `key` would stay in Drafts beside the recorded
    /// one. Best effort: a copy that cannot be moved stays. Only for a moved revision: when a send took the draft or the
    /// record went away, this copy may be the only one left. Nor when the record names this very copy: without UIDPLUS
    /// two saves of one `Message-ID` can get the same key.
    async fn trash_refused_copy(&self, account: &AccountRef, id: DraftId, key: ProviderKey) {
        let Ok(Some(now)) = self.store.draft(account, id).await else {
            return;
        };
        if same_copy(&now.key, &key) {
            return;
        }
        let copy = ProviderRef::new(*account, key);
        let command = ProviderCommand::new(
            OperationId::from_uuid(id.uuid()),
            copy,
            ProviderAction::Trash,
        );
        let _ = self.adapter.apply(&command).await;
    }

    /// Deletes the draft (P21.05, a human's action): its provider copy moves to Trash, then the record goes. A draft held
    /// by a send is refused before the provider is touched; a send requested in the short window after that check
    /// finds its copy gone and fails visibly, as in [`Self::update_draft`]. A copy the provider no longer has (deleted
    /// or edited in another client, or moved by an earlier try whose answer was lost) drops the record and answers
    /// [`SendError::NotFound`].
    pub async fn delete_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
        operation: OperationId,
    ) -> Result<(), SendError> {
        let current = self
            .store
            .draft(account, id)
            .await?
            .ok_or(SendError::NotFound)?;
        if self.store.draft_held(account, id).await? {
            return Err(SendError::DraftBusy);
        }
        let copy = ProviderRef::new(*account, current.key.clone());
        let command = ProviderCommand::new(operation, copy, ProviderAction::Trash);
        let gone = match self.adapter.apply(&command).await {
            Ok(_) => false,
            Err(e) if e.kind() == ProviderErrorKind::NotFound => true,
            Err(e) => return Err(SendError::Provider(e)),
        };
        self.store
            .delete_draft(account, id, current.revision)
            .await?;
        if gone {
            Err(SendError::NotFound)
        } else {
            Ok(())
        }
    }

    /// Records a human's Send of the draft (`pending_undo` until the undo window ends). Idempotent per key.
    pub async fn request_send(
        &self,
        account: &AccountRef,
        request: &SendRequest,
        now: Timestamp,
    ) -> Result<SendRecord, SendError> {
        let window = request.undo_window_ms.unwrap_or(self.config.undo_window_ms);
        let due = Timestamp(now.0.saturating_add(window.max(0)));
        let (record, _created) = self.store.insert_send(account, request, due, false).await?;
        Ok(record)
    }

    /// Schedules a human's Send of the draft for `send_at` (a time already past is due at `now`). Only a draft
    /// that exists at the provider can be scheduled: otherwise [`SendError::WaitingForSync`], nothing recorded.
    /// Idempotent per key like [`Self::request_send`].
    pub async fn schedule_send(
        &self,
        account: &AccountRef,
        request: &SendRequest,
        send_at: Timestamp,
        now: Timestamp,
    ) -> Result<SendRecord, SendError> {
        if self.store.draft(account, request.draft).await?.is_none() {
            return Err(SendError::WaitingForSync);
        }
        let due = Timestamp(send_at.0.max(now.0));
        match self.store.insert_send(account, request, due, true).await {
            // The draft went away between the two calls.
            Err(SendStoreError::NotFound) => Err(SendError::WaitingForSync),
            r => Ok(r?.0),
        }
    }

    /// Sync saw these provider keys vanish (another client edited or deleted the draft): every scheduled send
    /// of one of them that has submitted nothing — waiting for its time, or waiting to retry after a postponement or
    /// a failure before anything was sent — is paused (`provider_draft`, [`DRAFT_CHANGED`]) and returned so the user
    /// can be told.
    pub async fn pause_changed_drafts(
        &self,
        account: &AccountRef,
        vanished: &[ProviderKey],
    ) -> Result<Vec<SendRecord>, SendError> {
        let mut out = Vec::new();
        if vanished.is_empty() {
            return Ok(out);
        }
        for state in PAUSABLE {
            for op in self.store.in_state(account, state).await? {
                let Some(s) = self.store.send(account, op).await? else {
                    continue;
                };
                if s.scheduled_for.is_some()
                    && vanished.iter().any(|k| same_copy(k, &s.draft_key))
                    && let Some(r) = self.pause(account, op).await?
                {
                    out.push(r);
                }
            }
        }
        Ok(out)
    }

    async fn pause(
        &self,
        account: &AccountRef,
        operation: OperationId,
    ) -> Result<Option<SendRecord>, SendError> {
        let change = SendChange {
            result_code: Some(DRAFT_CHANGED),
            ..SendChange::new(&PAUSABLE, SendState::ProviderDraft)
        };
        Ok(self.store.transition(account, operation, &change).await?)
    }

    /// Downgrade, revocation or disconnect: cancels every scheduled send of the account that has not started
    /// submitting (scheduled, paused or waiting to retry); immediate sends are left alone. Returns the cancelled.
    pub async fn cancel_scheduled(
        &self,
        account: &AccountRef,
        reason: ScheduleCancel,
    ) -> Result<Vec<SendRecord>, SendError> {
        let change = SendChange {
            result_code: Some(reason.as_str()),
            ..SendChange::new(&SCHEDULED_CANCELLABLE, SendState::Cancelled)
        };
        let mut out = Vec::new();
        for state in SCHEDULED_CANCELLABLE {
            for op in self.store.in_state(account, state).await? {
                let Some(s) = self.store.send(account, op).await? else {
                    continue;
                };
                if s.scheduled_for.is_none() {
                    continue;
                }
                if let Some(r) = self.store.transition(account, op, &change).await? {
                    out.push(r);
                }
            }
        }
        Ok(out)
    }

    /// Cancels the send if it has not started submitting (atomic claim); a cancelled send stays cancelled.
    pub async fn cancel(
        &self,
        account: &AccountRef,
        operation: OperationId,
    ) -> Result<SendRecord, SendError> {
        let change = SendChange::new(&CANCELLABLE, SendState::Cancelled);
        if let Some(r) = self.store.transition(account, operation, &change).await? {
            return Ok(r);
        }
        let current = self
            .store
            .send(account, operation)
            .await?
            .ok_or(SendError::NotFound)?;
        if current.state == SendState::Cancelled {
            Ok(current)
        } else {
            Err(SendError::TooLate)
        }
    }

    /// Submits every send due at `now` (undo window over, retry due), oldest first, at most `limit`.
    pub async fn submit_due(
        &self,
        account: &AccountRef,
        now: Timestamp,
        limit: u32,
    ) -> Result<Vec<SendRecord>, SendError> {
        let mut out = Vec::new();
        for op in self.store.due(account, now, limit).await? {
            out.push(self.submit_one(account, op, now).await?);
        }
        Ok(out)
    }

    /// Claims the send if it is due and submits it once. A scheduled send — at its time or on a retry — first
    /// checks its provider draft ([`Self::check_scheduled_draft`]). A send that is not due, already claimed or
    /// finished is returned unchanged (nothing is submitted).
    ///
    /// A refused mailbox sign-in is [`SendError::Provider`], not a result of the send: it keeps its due time, no attempt
    /// is charged and it waits for a new credential (P20.13). A refusal by the submission server alone is a failed
    /// attempt like any other.
    pub async fn submit_one(
        &self,
        account: &AccountRef,
        operation: OperationId,
        now: Timestamp,
    ) -> Result<SendRecord, SendError> {
        let current = self
            .store
            .send(account, operation)
            .await?
            .ok_or(SendError::NotFound)?;
        if !CLAIMABLE.contains(&current.state) || current.due_at > now {
            return Ok(current);
        }
        if current.scheduled_for.is_some()
            && let Some(paused) = self.check_scheduled_draft(account, &current).await?
        {
            return Ok(paused);
        }
        let claim = SendChange {
            due_by: Some(now),
            count_attempt: true,
            ..SendChange::new(&[current.state], SendState::Submitting)
        };
        let claimed = self.store.transition(account, operation, &claim).await?;
        let Some(claimed) = claimed else {
            return self
                .store
                .send(account, operation)
                .await?
                .ok_or(SendError::NotFound);
        };
        let draft = ProviderRef::new(*account, claimed.draft_key.clone());
        let told = AtomicBool::new(false);
        let tell = || told.store(true, Ordering::SeqCst);
        let mut submission = pin!(self.adapter.submit_telling(&draft, operation, &tell));
        // The adapter tells while it is polled, so nothing has to wake this up.
        let result = poll_fn(|cx| match submission.as_mut().poll(cx) {
            Poll::Ready(r) => Poll::Ready(Some(r)),
            Poll::Pending if told.load(Ordering::SeqCst) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        })
        .await;
        let Some(result) = result else {
            // P22.45: accepted, recorded at once; the adapter ends its work (the Sent copy, the draft) either way.
            let accepted = SendChange::new(&[SendState::Submitting], SendState::Accepted);
            let recorded = self.store.transition(account, operation, &accepted).await;
            let _ = submission.await;
            return match recorded? {
                Some(r) => Ok(r),
                None => self
                    .store
                    .send(account, operation)
                    .await?
                    .ok_or(SendError::NotFound),
            };
        };
        let outcome = match result {
            Ok(_) => SendChange::new(&[SendState::Submitting], SendState::Accepted),
            Err(e) if e.sign_in_refused() => {
                let waiting = SendChange {
                    refund_attempt: true,
                    result_code: Some(e.kind().as_str()),
                    ..SendChange::new(&[SendState::Submitting], SendState::RetryWait)
                };
                self.store.transition(account, operation, &waiting).await?;
                return Err(SendError::Provider(e));
            }
            Err(e) => self.failure(&claimed, e, now),
        };
        match self.store.transition(account, operation, &outcome).await? {
            Some(r) => Ok(r),
            // Recovered meanwhile (another worker took the account): its decision stands.
            None => self
                .store
                .send(account, operation)
                .await?
                .ok_or(SendError::NotFound),
        }
    }

    /// Postpones the due send `operation` without submitting it: its pre-submission check (the worker's Sent check)
    /// failed with `error`, a failure that may heal ([`retryable_before_submission`]). The send takes the transient
    /// retry path of a failed submission — one attempt counted, then `retry_wait` with the same backoff, or
    /// `permanent` once the attempts are used up — in **one** atomic change that passes through `submitting` without
    /// storing it ([`SendChange::via`]): a crash or a lost lease can never leave a send that reached nothing in
    /// `submitting`, which [`Self::recover`] would take for possibly delivered. Nothing reaches the provider. A send
    /// that is not due, already claimed or finished is returned unchanged.
    pub async fn postpone(
        &self,
        account: &AccountRef,
        operation: OperationId,
        now: Timestamp,
        error: ProviderError,
    ) -> Result<SendRecord, SendError> {
        let current = self
            .store
            .send(account, operation)
            .await?
            .ok_or(SendError::NotFound)?;
        if !CLAIMABLE.contains(&current.state) || current.due_at > now {
            return Ok(current);
        }
        // The decision a failed submission of this attempt would get (its claim counts the attempt).
        let claimed = SendRecord {
            attempts: current.attempts.saturating_add(1),
            ..current.clone()
        };
        let mut change = SendChange {
            from: vec![current.state],
            via: Some(SendState::Submitting),
            due_by: Some(now),
            count_attempt: true,
            ..self.failure(&claimed, error, now)
        };
        if change.to == SendState::UnknownOutcome {
            // Nothing was submitted, so nothing can have been delivered.
            change.to = SendState::Permanent;
        }
        match self.store.transition(account, operation, &change).await? {
            Some(r) => Ok(r),
            // Claimed, cancelled or postponed meanwhile: that decision stands.
            None => self
                .store
                .send(account, operation)
                .await?
                .ok_or(SendError::NotFound),
        }
    }

    /// A due scheduled send (`scheduled`, or `retry_wait` after a postponement or a failure before anything was
    /// sent): fetch its provider copy transiently (headers only, never stored). Gone → the draft was changed
    /// externally → paused. A refused mailbox sign-in is reported; any other fetch failure lets the submission run its
    /// normal course.
    async fn check_scheduled_draft(
        &self,
        account: &AccountRef,
        current: &SendRecord,
    ) -> Result<Option<SendRecord>, SendError> {
        let operation = current.operation;
        let draft = ProviderRef::new(*account, current.draft_key.clone());
        match self
            .adapter
            .fetch_message(&draft, FetchFields::Headers)
            .await
        {
            Err(e) if e.kind() == ProviderErrorKind::NotFound => {
                Ok(Some(match self.pause(account, operation).await? {
                    Some(r) => r,
                    // Cancelled or claimed meanwhile: that decision stands.
                    None => self
                        .store
                        .send(account, operation)
                        .await?
                        .ok_or(SendError::NotFound)?,
                }))
            }
            Err(e) if e.sign_in_refused() => Err(SendError::Provider(e)),
            _ => Ok(None),
        }
    }

    fn failure(&self, claimed: &SendRecord, e: ProviderError, now: Timestamp) -> SendChange {
        let kind = e.kind();
        let mut change = SendChange {
            result_code: Some(kind.as_str()),
            ..SendChange::new(&[SendState::Submitting], SendState::Permanent)
        };
        let before_data = match kind {
            // No final reply after `DATA`: maybe delivered. Reconcile, never resend.
            ProviderErrorKind::AmbiguousSubmission => {
                change.to = SendState::UnknownOutcome;
                return change;
            }
            _ => retryable_before_submission(&e),
        };
        if before_data && claimed.attempts < self.config.max_attempts {
            let shift = claimed.attempts.saturating_sub(1).min(20);
            let backoff = self
                .config
                .retry_base_ms
                .saturating_mul(1i64 << shift)
                .min(self.config.retry_max_ms);
            let wait = e.retry_after().map_or(backoff, |d| {
                i64::try_from(d.as_millis()).unwrap_or(i64::MAX)
            });
            change.to = SendState::RetryWait;
            change.due_at = Some(Timestamp(now.0.saturating_add(wait.max(0))));
        }
        change
    }

    /// After taking the account: every send left in `submitting` may have been delivered, so it becomes
    /// `unknown_outcome` (reconcile against Sent, never resubmit). Returns how many.
    pub async fn recover(&self, account: &AccountRef) -> Result<usize, SendError> {
        let change = SendChange {
            result_code: Some(ProviderErrorKind::AmbiguousSubmission.as_str()),
            ..SendChange::new(&[SendState::Submitting], SendState::UnknownOutcome)
        };
        let mut n = 0;
        for op in self.store.in_state(account, SendState::Submitting).await? {
            if self.store.transition(account, op, &change).await?.is_some() {
                n += 1;
            }
        }
        Ok(n)
    }

    /// The accepted (or `unknown_outcome`: delivered after all) send was found in Sent.
    pub async fn reconcile_sent(
        &self,
        account: &AccountRef,
        operation: OperationId,
    ) -> Result<SendRecord, SendError> {
        let change = SendChange::new(
            &[SendState::Accepted, SendState::UnknownOutcome],
            SendState::SentReconciled,
        );
        if let Some(r) = self.store.transition(account, operation, &change).await? {
            return Ok(r);
        }
        let current = self
            .store
            .send(account, operation)
            .await?
            .ok_or(SendError::NotFound)?;
        if current.state == SendState::SentReconciled {
            Ok(current)
        } else {
            Err(SendError::Conflict)
        }
    }
}

/// Whether a provider failure before anything was submitted may heal, so the send waits and retries
/// (`retry_wait`, bounded attempts): a refusal by the submission server's login, a transient failure or a rate
/// limit. Used for a submission that failed before `DATA` and for a failed pre-submission check.
pub fn retryable_before_submission(e: &ProviderError) -> bool {
    e.kind() == ProviderErrorKind::Unauthorized
        || matches!(
            e.recovery(),
            RecoveryPolicy::Backoff | RecoveryPolicy::RetryAfter
        )
}

/// Checks a change against the domain transition table (stores refuse an illegal one as "no match"); a change
/// [`via`](SendChange::via) a state is legal when both of its steps are.
pub fn legal(from: SendState, change: &SendChange) -> bool {
    change.from.contains(&from)
        && match change.via {
            Some(via) => from.can_transition(via) && via.can_transition(change.to),
            None => from.can_transition(change.to),
        }
}

#[derive(Default)]
struct MemoryState {
    drafts: BTreeMap<DraftId, DraftRecord>,
    sends: BTreeMap<OperationId, SendRecord>,
}

/// The in-memory reference [`SendStore`] (tests, development). One lock makes every call atomic.
#[derive(Default)]
pub struct MemorySendStore {
    state: Mutex<MemoryState>,
}

impl MemorySendStore {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, MemoryState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Every send of the account (tests).
    pub fn sends(&self, account: &AccountRef) -> Vec<SendRecord> {
        self.lock()
            .sends
            .values()
            .filter(|s| s.account == *account)
            .cloned()
            .collect()
    }

    fn do_insert_send(
        &self,
        account: &AccountRef,
        request: &SendRequest,
        due_at: Timestamp,
        scheduled: bool,
    ) -> Result<(SendRecord, bool), SendStoreError> {
        let mut st = self.lock();
        if let Some(existing) = st.sends.values().find(|s| {
            s.account.account() == account.account() && s.idempotency_key == request.idempotency_key
        }) {
            return if existing.account == *account && existing.digest == request.digest {
                Ok((existing.clone(), false))
            } else {
                Err(SendStoreError::Conflict)
            };
        }
        let draft = st
            .drafts
            .get(&request.draft)
            .filter(|d| d.account == *account)
            .ok_or(SendStoreError::NotFound)?;
        if draft.revision != request.draft_revision {
            return Err(SendStoreError::Conflict);
        }
        if st.sends.contains_key(&request.operation) {
            return Err(SendStoreError::Conflict);
        }
        if st
            .sends
            .values()
            .any(|s| s.draft == request.draft && holds_draft(s.state))
        {
            return Err(SendStoreError::Busy);
        }
        let record = SendRecord {
            operation: request.operation,
            account: *account,
            draft: request.draft,
            draft_key: draft.key.clone(),
            idempotency_key: request.idempotency_key.clone(),
            digest: request.digest,
            requested_by: request.requested_by,
            state: if scheduled {
                SendState::Scheduled
            } else {
                SendState::PendingUndo
            },
            due_at,
            attempts: 0,
            result_code: None,
            scheduled_for: scheduled.then_some(due_at),
        };
        st.sends.insert(request.operation, record.clone());
        Ok((record, true))
    }

    fn do_transition(
        &self,
        account: &AccountRef,
        operation: OperationId,
        change: &SendChange,
    ) -> Result<Option<SendRecord>, SendStoreError> {
        let mut st = self.lock();
        let Some(s) = st
            .sends
            .get_mut(&operation)
            .filter(|s| s.account == *account)
        else {
            return Err(SendStoreError::NotFound);
        };
        if !legal(s.state, change) || change.due_by.is_some_and(|by| s.due_at > by) {
            return Ok(None);
        }
        s.state = change.to;
        if let Some(d) = change.due_at {
            s.due_at = d;
        }
        s.attempts = s.attempts.saturating_add_signed(change.attempts());
        if let Some(code) = change.result_code {
            s.result_code = Some(code.to_owned());
        }
        Ok(Some(s.clone()))
    }
}

impl SendStore for MemorySendStore {
    fn draft(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> impl Future<Output = Result<Option<DraftRecord>, SendStoreError>> + Send {
        ready(Ok(self
            .lock()
            .drafts
            .get(&id)
            .filter(|d| d.account == *account)
            .cloned()))
    }

    fn insert_draft(
        &self,
        record: &DraftRecord,
    ) -> impl Future<Output = Result<DraftRecord, SendStoreError>> + Send {
        let mut st = self.lock();
        ready(match st.drafts.entry(record.id) {
            std::collections::btree_map::Entry::Occupied(_) => Err(SendStoreError::Conflict),
            std::collections::btree_map::Entry::Vacant(v) => Ok(v
                .insert(DraftRecord {
                    revision: 1,
                    ..record.clone()
                })
                .clone()),
        })
    }

    fn draft_held(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> impl Future<Output = Result<bool, SendStoreError>> + Send {
        ready(Ok(self.lock().sends.values().any(|s| {
            s.account == *account && s.draft == id && holds_draft(s.state)
        })))
    }

    fn replace_draft_key(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
        key: &ProviderKey,
        _mark: Option<&[u8; 32]>,
    ) -> impl Future<Output = Result<DraftRecord, SendStoreError>> + Send {
        let mut st = self.lock();
        let busy = st
            .sends
            .values()
            .any(|s| s.draft == id && holds_draft(s.state));
        ready(
            match st.drafts.get_mut(&id).filter(|d| d.account == *account) {
                None => Err(SendStoreError::NotFound),
                Some(d) if d.revision != expected => Err(SendStoreError::Conflict),
                Some(_) if busy => Err(SendStoreError::Busy),
                Some(d) => {
                    d.key = key.clone();
                    d.revision += 1;
                    Ok(d.clone())
                }
            },
        )
    }

    fn delete_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
    ) -> impl Future<Output = Result<(), SendStoreError>> + Send {
        let mut st = self.lock();
        let busy = st
            .sends
            .values()
            .any(|s| s.draft == id && holds_draft(s.state));
        ready(match st.drafts.get(&id).filter(|d| d.account == *account) {
            None => Err(SendStoreError::NotFound),
            Some(d) if d.revision != expected => Err(SendStoreError::Conflict),
            Some(_) if busy => Err(SendStoreError::Busy),
            Some(_) => {
                st.drafts.remove(&id);
                st.sends.retain(|_, s| s.draft != id);
                Ok(())
            }
        })
    }

    fn insert_send(
        &self,
        account: &AccountRef,
        request: &SendRequest,
        due_at: Timestamp,
        scheduled: bool,
    ) -> impl Future<Output = Result<(SendRecord, bool), SendStoreError>> + Send {
        ready(self.do_insert_send(account, request, due_at, scheduled))
    }

    fn send(
        &self,
        account: &AccountRef,
        operation: OperationId,
    ) -> impl Future<Output = Result<Option<SendRecord>, SendStoreError>> + Send {
        ready(Ok(self
            .lock()
            .sends
            .get(&operation)
            .filter(|s| s.account == *account)
            .cloned()))
    }

    fn transition(
        &self,
        account: &AccountRef,
        operation: OperationId,
        change: &SendChange,
    ) -> impl Future<Output = Result<Option<SendRecord>, SendStoreError>> + Send {
        ready(self.do_transition(account, operation, change))
    }

    fn due(
        &self,
        account: &AccountRef,
        now: Timestamp,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<OperationId>, SendStoreError>> + Send {
        let st = self.lock();
        let mut due: Vec<(Timestamp, OperationId)> = st
            .sends
            .values()
            .filter(|s| s.account == *account && CLAIMABLE.contains(&s.state) && s.due_at <= now)
            .map(|s| (s.due_at, s.operation))
            .collect();
        due.sort();
        ready(Ok(due
            .into_iter()
            .take(limit as usize)
            .map(|(_, op)| op)
            .collect()))
    }

    fn in_state(
        &self,
        account: &AccountRef,
        state: SendState,
    ) -> impl Future<Output = Result<Vec<OperationId>, SendStoreError>> + Send {
        ready(Ok(self
            .lock()
            .sends
            .values()
            .filter(|s| s.account == *account && s.state == state)
            .map(|s| s.operation)
            .collect()))
    }
}

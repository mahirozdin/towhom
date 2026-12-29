// SPDX-License-Identifier: AGPL-3.0-only
//! `provider-core`: The `ProviderAdapter` trait, typed provider errors and the capability model.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Implemented in P5.12
//! (blueprint §7.1, ADR-0006 "Canonical adapter contract", docs/architecture/providers.md):
//!
//! * [`ProviderAdapter`] — the one canonical contract every adapter implements (`provider-imap`,
//!   `provider-jmap`, the [`fake`] provider): `capabilities`, `bootstrap`, `changes`, `fetch_message`,
//!   `search`, `apply`, `save_draft` (P8.09), `submit`, `outgoing_message_id` and `remove_draft` (P20.04),
//!   `file_sent_copy` (P20.20).
//! * [`ProviderError`] — a typed error: one [`ProviderErrorKind`] of the §7.1 taxonomy (with its one
//!   recovery policy) plus the provider's `Retry-After`. It never carries mail content, provider
//!   messages or credentials.
//! * The capability model is `domain::capability` (re-exported here); adapters report what an
//!   account really supports and refuse a command whose capability is missing (`unsupported`).
//! * [`fake`] — a deterministic in-memory provider with scripted failures, for tests and for
//!   development without real mail (blueprint §15.2).
//!
//! Identity rules (ADR-0006): provider ids are opaque ([`ProviderKey`]); IMAP keys carry the ToWhom
//! folder id from the account's folder map, owned by the sync layer. Provider cursors and page tokens
//! are [`OpaqueCursor`]s: redacted in `Debug`, never shown to clients (I-03). Payloads are transient:
//! the backend never persists a body or raw MIME (I-06), and [`MessagePayload`]'s `Debug` prints only
//! the length.

use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

pub use domain::capability::{Capabilities, Capability};
pub use domain::error::ProviderErrorKind;
use domain::error::{DomainError, RecoveryPolicy};
use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp};
pub use domain::provider::{OpaqueCursor, ProviderKey, ProviderThreadId};

pub mod fake;

/// Adapter result.
pub type Result<T> = std::result::Result<T, ProviderError>;

/// Counts the provider commands an adapter got an answer to (P20.07a), refused ones included. The sync worker
/// watches it: a long listing whose commands are answered is alive, one that gets no answer hangs. Clones share the
/// counter; it holds a number only.
#[derive(Clone, Debug, Default)]
pub struct Progress(Arc<AtomicU64>);

impl Progress {
    /// A command was answered.
    pub fn tick(&self) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }

    /// The answers so far.
    pub fn count(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }
}

/// A typed provider failure: the taxonomy kind and, for `rate_limited`, the provider's `Retry-After`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ProviderError {
    kind: ProviderErrorKind,
    retry_after: Option<Duration>,
    source: ErrorSource,
    code: Option<&'static str>,
    connection_lost: bool,
}

/// Where a failure came from (P20.13): only a refusal of the mailbox's own sign-in stops the account (ADR-0033).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum ErrorSource {
    /// The mailbox server (IMAP or JMAP).
    #[default]
    Mailbox,
    /// The submission server alone: reading mail may still work.
    Submission,
    /// ToWhom's own store: the vault, the account row or a key. `unauthorized` from here means that the credential is
    /// gone or its grant was withdrawn; nothing was tried at the provider.
    Vault,
}

impl ProviderError {
    /// An error of `kind` without a retry hint.
    pub fn new(kind: ProviderErrorKind) -> Self {
        Self {
            kind,
            retry_after: None,
            source: ErrorSource::Mailbox,
            code: None,
            connection_lost: false,
        }
    }

    /// The same error with the adapter's own stable code for the log (P20.31), such as `imap_timeout`. A code names the
    /// failure only: no address, server text or mail content.
    pub fn with_code(self, code: &'static str) -> Self {
        Self {
            code: Some(code),
            ..self
        }
    }

    /// The same error, marked as the loss of an established mailbox connection (closed, broken or silent): the same call
    /// may succeed on a new one. Whether the provider carried out the lost call is not known.
    pub fn as_connection_lost(self) -> Self {
        Self {
            connection_lost: true,
            ..self
        }
    }

    /// The code for the log: the adapter's, or the kind's when it gave none.
    pub fn code(&self) -> &'static str {
        self.code.unwrap_or_else(|| self.kind.as_str())
    }

    /// The mailbox connection was lost ([`Self::as_connection_lost`]).
    pub fn connection_lost(&self) -> bool {
        self.connection_lost
    }

    /// The same error, reported by `source`.
    pub fn from_source(self, source: ErrorSource) -> Self {
        Self { source, ..self }
    }

    /// Where the failure came from.
    pub fn source(&self) -> ErrorSource {
        self.source
    }

    /// The account cannot sign in to its mailbox until its credential is renewed: the server refused it, or it is
    /// gone. A refusal by the submission server alone is not one.
    pub fn sign_in_refused(&self) -> bool {
        self.kind == ProviderErrorKind::Unauthorized && self.source != ErrorSource::Submission
    }

    /// Attaches the provider's `Retry-After`.
    pub fn with_retry_after(self, after: Duration) -> Self {
        Self {
            retry_after: Some(after),
            ..self
        }
    }

    /// The taxonomy kind.
    pub fn kind(&self) -> ProviderErrorKind {
        self.kind
    }

    /// The provider's `Retry-After`, when it sent one.
    pub fn retry_after(&self) -> Option<Duration> {
        self.retry_after
    }

    /// The one recovery policy of the kind (ADR-0006, `domain::error`).
    pub fn recovery(&self) -> RecoveryPolicy {
        self.kind.recovery()
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "provider error: {}", self.kind)
    }
}

impl std::error::Error for ProviderError {}

impl From<ProviderErrorKind> for ProviderError {
    fn from(kind: ProviderErrorKind) -> Self {
        Self::new(kind)
    }
}

impl From<ProviderError> for DomainError {
    fn from(e: ProviderError) -> Self {
        Self::Provider(e.kind)
    }
}

/// The mailbox account an adapter call is for, always bound to its organization (I-09): an account
/// named under another organization does not exist for the caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct AccountRef {
    organization: OrganizationId,
    account: MailboxAccountId,
}

impl AccountRef {
    /// An account of an organization.
    pub fn new(organization: OrganizationId, account: MailboxAccountId) -> Self {
        Self {
            organization,
            account,
        }
    }

    /// The owning organization.
    pub fn organization(&self) -> OrganizationId {
        self.organization
    }

    /// The mailbox account.
    pub fn account(&self) -> MailboxAccountId {
        self.account
    }
}

/// One provider message of one account. A key of another account is `not_found`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ProviderRef {
    account: AccountRef,
    key: ProviderKey,
}

impl ProviderRef {
    /// A message reference.
    pub fn new(account: AccountRef, key: ProviderKey) -> Self {
        Self { account, key }
    }

    /// The account the call is for.
    pub fn account(&self) -> &AccountRef {
        &self.account
    }

    /// The provider key.
    pub fn key(&self) -> &ProviderKey {
        &self.key
    }

    /// `true` when the key belongs to the referenced account.
    pub fn is_consistent(&self) -> bool {
        self.key.account() == self.account.account
    }
}

/// A provider draft to submit (the draft must exist at the provider before any send).
pub type ProviderDraftRef = ProviderRef;

/// Message metadata as the provider reports it. No body, snippet or attachment bytes (I-06).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct RemoteMessage {
    /// Provider identity.
    pub key: ProviderKey,
    /// Provider thread id (Gmail `X-GM-THRID`, JMAP `threadId`) when the provider has one.
    pub thread: Option<ProviderThreadId>,
    /// Folders or labels holding the message.
    pub locations: Vec<FolderId>,
    /// Provider flags.
    pub flags: MessageFlags,
    /// Server receive time.
    pub received_at: Timestamp,
    /// RFC 822 size in octets.
    pub size: u64,
    /// Threading header values (blueprint §8.6); empty when the adapter did not read them.
    pub headers: ThreadHeaders,
}

/// The header values the threader reads (blueprint §8.6, ADR-0006): `Message-ID`, `In-Reply-To`,
/// `References` (ids without angle brackets) and the decoded subject. Transient input only: the sync
/// store keeps tenant-keyed hashes of them, never the values (I-06), and `Debug` shows only counts.
#[derive(Clone, Default, PartialEq, Eq, Hash)]
pub struct ThreadHeaders {
    /// `Message-ID` (not assumed unique).
    pub message_id: Option<String>,
    /// `In-Reply-To` ids.
    pub in_reply_to: Vec<String>,
    /// `References` ids, thread root first.
    pub references: Vec<String>,
    /// Decoded subject (used only through `domain::mail::normalize_subject`).
    pub subject: Option<String>,
}

impl ThreadHeaders {
    /// No header was read: the message can thread only by the provider's thread id.
    pub fn is_empty(&self) -> bool {
        self.message_id.is_none()
            && self.in_reply_to.is_empty()
            && self.references.is_empty()
            && self.subject.is_none()
    }
}

impl fmt::Debug for ThreadHeaders {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ThreadHeaders")
            .field("message_id", &self.message_id.is_some())
            .field("in_reply_to", &self.in_reply_to.len())
            .field("references", &self.references.len())
            .field("subject", &self.subject.is_some())
            .finish()
    }
}

/// One page of an initial (or controlled re-) snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotPage {
    /// Messages of this page.
    pub messages: Vec<RemoteMessage>,
    /// Token for the next page; `None` on the last page.
    pub next_page: Option<OpaqueCursor>,
    /// On the last page only: the delta cursor to continue with `changes`. It is taken before the
    /// first page, so mail that arrives during the snapshot is replayed (duplicates are normal).
    pub delta_cursor: Option<OpaqueCursor>,
    /// Folders the provider lists but refused to open for this snapshot (P20.12), on every page of it. Nothing is known
    /// about them: a stored message there is not gone, and a stored location there stays. JMAP: empty.
    pub unreadable: Vec<FolderId>,
}

/// One provider-side change.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum RemoteChange {
    /// New message or changed metadata.
    Upsert(RemoteMessage),
    /// The key no longer exists (expunged, moved away, UID re-mapped).
    Vanished(ProviderKey),
}

impl RemoteChange {
    /// The key the change is about.
    pub fn key(&self) -> &ProviderKey {
        match self {
            Self::Upsert(m) => &m.key,
            Self::Vanished(k) => k,
        }
    }
}

/// One page of incremental changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChangePage {
    /// Changes in provider order.
    pub changes: Vec<RemoteChange>,
    /// Cursor after this page (committed atomically with the metadata, `.claude/rules/sync-send.md`).
    pub cursor: OpaqueCursor,
    /// More changes are waiting after `cursor`.
    pub more: bool,
    /// Folders the provider lists but refused to open for this page (P20.12): a stored location there stays, even when an
    /// `Upsert` does not name it. JMAP: empty.
    pub unreadable: Vec<FolderId>,
}

/// How much of a message to fetch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FetchFields {
    /// The header block only.
    Headers,
    /// The whole raw message.
    Full,
}

/// A fetched message: transient, never persisted by the backend (I-06). `Debug` shows only the size.
#[derive(Clone, PartialEq, Eq)]
pub struct MessagePayload {
    key: ProviderKey,
    flags: MessageFlags,
    raw: Vec<u8>,
}

impl MessagePayload {
    /// A payload.
    pub fn new(key: ProviderKey, flags: MessageFlags, raw: Vec<u8>) -> Self {
        Self { key, flags, raw }
    }

    /// The provider key.
    pub fn key(&self) -> &ProviderKey {
        &self.key
    }

    /// The flags at fetch time.
    pub fn flags(&self) -> MessageFlags {
        self.flags
    }

    /// The fetched bytes (header block or full message).
    pub fn raw(&self) -> &[u8] {
        &self.raw
    }
}

impl fmt::Debug for MessagePayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessagePayload")
            .field("key", &self.key)
            .field("flags", &self.flags)
            .field("raw_len", &self.raw.len())
            .finish()
    }
}

/// A draft to persist at the provider (IMAP `APPEND` to Drafts, JMAP `Email/import` + `Email/set`): the RFC 5322
/// message the user composed. Transient: the backend hands it to the adapter and keeps only the resulting
/// provider key (I-06). `Debug` shows only the length.
#[derive(Clone, PartialEq, Eq)]
pub struct DraftMessage {
    raw: Vec<u8>,
}

impl DraftMessage {
    /// A draft from its raw RFC 5322 bytes.
    pub fn new(raw: Vec<u8>) -> Self {
        Self { raw }
    }

    /// The raw message.
    pub fn raw(&self) -> &[u8] {
        &self.raw
    }
}

impl fmt::Debug for DraftMessage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DraftMessage")
            .field("raw_len", &self.raw.len())
            .finish()
    }
}

/// A sender identity the provider offers for an account (JMAP `Identity`, RFC 8621 §6; P12.21, ADR-0027): an address
/// the provider lets the account send as, with its display name. Read live and never stored; `Debug` hides the address
/// and name (personal data, I-15).
#[derive(Clone, PartialEq, Eq)]
pub struct SenderIdentity {
    /// The identity's address (`email`).
    pub email: String,
    /// Its display name (`name`, may be empty).
    pub name: String,
}

impl fmt::Debug for SenderIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SenderIdentity")
            .field("email_len", &self.email.len())
            .field("name_len", &self.name.len())
            .finish()
    }
}

/// A server-side search. `Debug` redacts the text (search terms are user content).
#[derive(Clone, PartialEq, Eq)]
pub struct ProviderQuery {
    /// Free text.
    pub text: String,
    /// Restrict to one folder.
    pub folder: Option<FolderId>,
    /// Page size.
    pub limit: u32,
    /// Page token from a previous [`SearchPage`].
    pub page: Option<OpaqueCursor>,
}

impl ProviderQuery {
    /// A first-page query.
    pub fn new(text: impl Into<String>, limit: u32) -> Self {
        Self {
            text: text.into(),
            folder: None,
            limit,
            page: None,
        }
    }
}

impl fmt::Debug for ProviderQuery {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderQuery")
            .field("text", &"<redacted>")
            .field("folder", &self.folder)
            .field("limit", &self.limit)
            .field("page", &self.page)
            .finish()
    }
}

/// A page of search hits.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchPage {
    /// Matching keys in provider order.
    pub hits: Vec<ProviderKey>,
    /// Token for the next page.
    pub next_page: Option<OpaqueCursor>,
}

/// A desired-state provider action (never a toggle: replaying it changes nothing).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ProviderAction {
    /// Set `\Seen`.
    SetSeen(bool),
    /// Set `\Flagged`.
    SetFlagged(bool),
    /// Label membership (label-model accounts only).
    SetLabel {
        /// The label.
        label: FolderId,
        /// Desired membership.
        present: bool,
    },
    /// Move to a folder.
    Move {
        /// Destination.
        to: FolderId,
    },
    /// Archive with the account's archive semantics.
    Archive,
    /// Move to Trash.
    Trash,
}

impl ProviderAction {
    /// The capability the action needs.
    pub fn required_capability(&self) -> Option<Capability> {
        match self {
            Self::SetLabel { .. } => Some(Capability::Labels),
            Self::Archive => Some(Capability::Archive),
            Self::SetSeen(_) | Self::SetFlagged(_) | Self::Move { .. } | Self::Trash => None,
        }
    }
}

/// An action on one message, carrying the operation's stable id.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ProviderCommand {
    /// The operation (outbox entry) id.
    pub operation: OperationId,
    /// The target message.
    pub target: ProviderRef,
    /// Desired state.
    pub action: ProviderAction,
    /// Only for [`ProviderAction::Move`] (P20.26): the further folders the message is in afterwards. A provider whose
    /// messages are in a set of mailboxes (JMAP) sets exactly these and the destination; IMAP takes the destination.
    pub also: Vec<FolderId>,
    /// Only for [`ProviderAction::Move`] (P22.33): a folder the message is not in afterwards. It matters where a move
    /// keeps the message's other folders (Gmail labels); elsewhere the message leaves its folder with the move.
    pub from: Option<FolderId>,
}

impl ProviderCommand {
    /// A command.
    pub fn new(operation: OperationId, target: ProviderRef, action: ProviderAction) -> Self {
        Self {
            operation,
            target,
            action,
            also: Vec::new(),
            from: None,
        }
    }

    /// The same command with the further folders of a move.
    #[must_use]
    pub fn also_in(mut self, folders: Vec<FolderId>) -> Self {
        self.also = folders;
        self
    }

    /// The same command with the folder a move takes the message out of.
    #[must_use]
    pub fn out_of(mut self, folder: Option<FolderId>) -> Self {
        self.from = folder;
        self
    }
}

/// Result of [`ProviderAdapter::apply`].
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CommandOutcome {
    /// `false` when the provider said the message already was in the desired state (nothing was written).
    pub applied: bool,
    /// The message's new key when the provider re-keyed it (IMAP move: new folder and UID).
    pub new_key: Option<ProviderKey>,
}

/// Result of [`ProviderAdapter::submit`]. `Accepted` is provider acceptance, never delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SubmissionOutcome {
    /// The provider accepted the submission now.
    Accepted,
    /// This operation key was already accepted; nothing was sent again.
    AlreadyAccepted,
}

/// The canonical provider contract (blueprint §7.1, ADR-0006). Futures are `Send` so the worker can
/// run adapters on a multi-threaded runtime. Every method refuses an account of another
/// organization, an unknown account and a key of another account with `not_found`.
pub trait ProviderAdapter {
    /// What the account really supports.
    fn capabilities(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Capabilities>> + Send;

    /// One page of a full snapshot; `page` is the previous page's `next_page`. Pages run newest
    /// first (blueprint §8.2: the first page is the newest mail, so the inbox is usable before the
    /// full history), and a page token keeps the snapshot's watermark.
    fn bootstrap(
        &self,
        account: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> impl Future<Output = Result<SnapshotPage>> + Send;

    /// Changes after `cursor`. A cursor the provider no longer honors is `cursor_invalid` (resync).
    fn changes(
        &self,
        account: &AccountRef,
        cursor: OpaqueCursor,
    ) -> impl Future<Output = Result<ChangePage>> + Send;

    /// Fetches a message for transient processing (never persisted, I-06).
    fn fetch_message(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> impl Future<Output = Result<MessagePayload>> + Send;

    /// The envelope header fields (`From`, `Sender`, `To`, `Cc`, `Bcc`, `Reply-To`, `Subject`, `Date`; more is allowed)
    /// of `messages` of one account, for transient processing (P20.08, ADR-0032; never persisted, I-06). One entry per
    /// message, in order: `None` when the provider no longer has it or answers nothing readable for it. Any other
    /// failure fails the whole call. The default reads one message at a time; an adapter with a bulk read overrides it.
    fn fetch_headers(
        &self,
        messages: &[ProviderRef],
    ) -> impl Future<Output = Result<Vec<Option<MessagePayload>>>> + Send
    where
        Self: Sync,
    {
        async move {
            let mut out = Vec::with_capacity(messages.len());
            for message in messages {
                out.push(
                    match self.fetch_message(message, FetchFields::Headers).await {
                        Ok(payload) => Some(payload),
                        Err(e) if e.kind() == ProviderErrorKind::NotFound => None,
                        Err(e) => return Err(e),
                    },
                );
            }
            Ok(out)
        }
    }

    /// Server-side search (`unsupported` without the capability).
    fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> impl Future<Output = Result<SearchPage>> + Send;

    /// Applies a desired-state action.
    fn apply(
        &self,
        command: &ProviderCommand,
    ) -> impl Future<Output = Result<CommandOutcome>> + Send;

    /// Persists `draft` in the account's Drafts (flags `\Draft` + `\Seen`) and returns its provider key; with
    /// `replaces`, the earlier copy of the same draft is then removed (an edit replaces the provider draft, it
    /// never adds a second one; an already-gone earlier copy is not an error). No Drafts folder is
    /// `unsupported`.
    fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> impl Future<Output = Result<ProviderKey>> + Send;

    /// Submits a provider draft under the operation key `key`. The same key never sends twice; a
    /// lost final reply is `ambiguous_submission` (reconcile, never resend).
    fn submit(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
    ) -> impl Future<Output = Result<SubmissionOutcome>> + Send;

    /// [`Self::submit`] that calls `accepted` once, at the moment the provider accepted the submission, when it has more to
    /// do after that (P22.45: the Sent copy, the draft, the end of the connection). From then on the result is `Ok`. The
    /// default never calls it: the accept is the result.
    fn submit_telling(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
        accepted: &(dyn Fn() + Send + Sync),
    ) -> impl Future<Output = Result<SubmissionOutcome>> + Send {
        let _ = accepted;
        self.submit(draft, key)
    }

    /// The largest message, in octets, the provider says it takes from this account (P21.06): the announced SMTP `SIZE`
    /// and IMAP `APPENDLIMIT`, or the JMAP upload limit. `None`: it announces none. May open a connection.
    fn message_limit(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Option<u64>>> + Send {
        let _ = account;
        std::future::ready(Ok(None))
    }

    /// The `Message-ID` the submission of a draft under `operation` puts on the wire (P20.04, ADR-0031), before
    /// anything is sent: `draft_headers` is the draft's header block, `draft_id` its own `Message-ID` without angle
    /// brackets. The same draft and operation always give the same id, so the pre-submission Sent check and every
    /// retry look for the id [`Self::submit`] uses. The default is the draft's own id: the provider submits the draft
    /// object itself (JMAP). IMAP/SMTP submits a message with an id of its own.
    fn outgoing_message_id(
        &self,
        account: &AccountRef,
        operation: OperationId,
        draft_headers: &[u8],
        draft_id: &str,
    ) -> impl Future<Output = Result<String>> + Send {
        let _ = (account, operation, draft_headers);
        std::future::ready(Ok(draft_id.to_owned()))
    }

    /// Removes the provider draft of a send whose copy is confirmed in Sent (P20.04, ADR-0031): exactly the message
    /// `draft` names, only inside the account's Drafts and only while its own `Message-ID` still is `message_id`. A
    /// draft that is already gone, or a key that now names something else, is `Ok` and changes nothing. The default
    /// does nothing: submitting moved the draft object out of Drafts (JMAP).
    fn remove_draft(
        &self,
        draft: &ProviderDraftRef,
        message_id: &str,
    ) -> impl Future<Output = Result<()>> + Send {
        let _ = (draft, message_id);
        std::future::ready(Ok(()))
    }

    /// Files the sender's copy of the mail that [`Self::submit`] sent for `draft` under `operation`, when that call could
    /// not (P20.20): the same bytes with the same `Message-ID`, into Sent, and only while Sent holds no message with that
    /// id. Never submits. Call only for a definitely accepted send. A draft that is gone is `not_found`. The default does
    /// nothing: the provider keeps the copy itself.
    fn file_sent_copy(
        &self,
        draft: &ProviderDraftRef,
        operation: OperationId,
    ) -> impl Future<Output = Result<()>> + Send {
        let _ = (draft, operation);
        std::future::ready(Ok(()))
    }

    /// Keys of the messages `folder` holds now whose own `Message-ID` header equals `message_id` (the header's
    /// canonical id — comments and folding whitespace dropped, the parse `mime::message_id` does — compared as
    /// [`domain::mail::normalize_message_id`] forms: no angle brackets, case ignored; the same form the
    /// reconciliation's keyed hash is taken of), read at the provider and never from synced state. A Message-ID is not unique:
    /// every match is returned. Read-only (IMAP: `EXAMINE` + `BODY.PEEK` header fetch, never `\Seen`; JMAP:
    /// `Email/query` with `inMailbox` + `header`). The worker asks it of each Sent folder right before a submission:
    /// only a Message-ID that Sent did not hold then makes a later copy in Sent evidence of that submission.
    fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> impl Future<Output = Result<Vec<ProviderKey>>> + Send;

    /// The sender identities the provider offers for the account (P12.21, ADR-0027: JMAP `Identity/get`), read live.
    /// A protocol without identities (IMAP/SMTP) is `unsupported`, the default.
    fn sender_identities(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Vec<SenderIdentity>>> + Send {
        let _ = account;
        std::future::ready(Err(ProviderError::new(ProviderErrorKind::Unsupported)))
    }

    /// Submits `message`, the one-time test message of a declared From alias (P12.21, ADR-0027), through the account's
    /// submission server: envelope sender = its `From`, recipients = its `To`. `Ok` is the provider's acceptance; a
    /// refusal of the sender is `permission_denied` (or `permanent`), a lost final reply `ambiguous_submission`. It
    /// is never stored, appended to Sent or retried. A protocol without SMTP submission is `unsupported`, the
    /// default.
    fn submit_sender_check(
        &self,
        account: &AccountRef,
        message: &DraftMessage,
    ) -> impl Future<Output = Result<()>> + Send {
        let _ = (account, message);
        std::future::ready(Err(ProviderError::new(ProviderErrorKind::Unsupported)))
    }
}

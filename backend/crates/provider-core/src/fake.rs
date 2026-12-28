// SPDX-License-Identifier: AGPL-3.0-only
//! Deterministic fake provider (P5.12; blueprint §7.1, §15.2; ADR-0006).
//!
//! An in-memory [`ProviderAdapter`] for tests and for development without real mail. It has no clock,
//! no randomness and no I/O: the same calls on the same state give the same results, cursors included.
//!
//! * Accounts are registered with their organization ([`FakeAccount`]); every call checks the
//!   organization, the account and the key's account, and answers `not_found` otherwise.
//! * Mail arrives through [`FakeProvider::deliver`] / [`FakeProvider::vanish`], which append to a
//!   per-account change log. `bootstrap` pages over messages newest arrival first (the §8.2 order:
//!   the first page is the newest mail) and ends with a delta cursor taken before its first page;
//!   `changes` reads the log from a cursor.
//! * [`FakeProvider::invalidate_cursors`] makes every earlier cursor and page token `cursor_invalid`
//!   (the UIDVALIDITY change / `cannotCalculateChanges` case).
//! * Commands are desired state; an IMAP move re-keys the message (new folder, next UID, as with
//!   UIDPLUS) and logs `Vanished(old)` + `Upsert(new)`.
//! * Drafts ([`FakeAccount::with_drafts`]) are saved as new messages in the Drafts folder (`\Draft` +
//!   `\Seen`, next UID); a replaced draft vanishes. [`FakeProvider::draft_count`] counts them.
//! * [`ProviderAdapter::find_by_message_id`] reads a message's own `Message-ID` from its metadata headers, else
//!   from its raw header block (a saved draft), and compares the normalized forms
//!   ([`domain::mail::normalize_message_id`]).
//! * Submission is deduplicated by operation key; the same key for another draft is `conflict`.
//!   [`FakeProvider::sent_count`] counts what the provider really accepted (an ambiguous one included).
//! * Scripted failures ([`FakeProvider::script`]) fire once, in order, per account and [`Op`], with an
//!   optional `Retry-After`, either before the effect (state untouched) or after it ([`Effect::After`]:
//!   the provider did it but the reply was lost — the `ambiguous_submission` case).
//!
//! Cursor strings are an internal detail of this adapter; they stay on the backend (I-03).

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::future::{Future, ready};
use std::num::NonZeroU32;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use domain::capability::{ArchiveSemantics, Capabilities, Capability};
use domain::error::ProviderErrorKind;
use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp, normalize_message_id};
use domain::provider::{ImapKey, OpaqueCursor, ProviderKey};

use crate::{
    AccountRef, ChangePage, CommandOutcome, DraftMessage, ErrorSource, FetchFields, MessagePayload,
    ProviderAction, ProviderAdapter, ProviderCommand, ProviderDraftRef, ProviderError,
    ProviderQuery, ProviderRef, RemoteChange, RemoteMessage, Result, SearchPage, SenderIdentity,
    SnapshotPage, SubmissionOutcome, ThreadHeaders,
};

/// An adapter operation, for scripting failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Op {
    /// `capabilities`.
    Capabilities,
    /// `bootstrap`.
    Bootstrap,
    /// `changes`.
    Changes,
    /// `fetch_message`.
    Fetch,
    /// `fetch_headers` (P20.08): one call, whatever the number of messages.
    FetchHeaders,
    /// `search`.
    Search,
    /// `apply`.
    Apply,
    /// `save_draft`.
    SaveDraft,
    /// `submit`.
    Submit,
    /// `file_sent_copy` (P20.20).
    FileSentCopy,
    /// `find_by_message_id`.
    FindByMessageId,
    /// `sender_identities` (P12.21).
    SenderIdentities,
    /// `submit_sender_check` (P12.21).
    SenderCheck,
}

/// When a scripted failure is reported relative to the operation's effect.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Effect {
    /// Fail before doing anything: provider state is untouched.
    #[default]
    Before,
    /// Do the operation, then report the failure (the reply was lost).
    After,
}

/// A failure to inject into the next matching call.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ScriptedFailure {
    error: ProviderError,
    effect: Effect,
}

impl ScriptedFailure {
    /// A failure of `kind`, before the effect.
    pub fn new(kind: ProviderErrorKind) -> Self {
        Self {
            error: ProviderError::new(kind),
            effect: Effect::Before,
        }
    }

    /// The mailbox connection was lost before the effect; `code` is the adapter's code (P20.31).
    pub fn connection_lost(code: &'static str) -> Self {
        Self {
            error: ProviderError::new(ProviderErrorKind::Transient)
                .with_code(code)
                .as_connection_lost(),
            effect: Effect::Before,
        }
    }

    /// The submission server reports it, not the mailbox server.
    pub fn from_submission(self) -> Self {
        Self {
            error: self.error.from_source(ErrorSource::Submission),
            ..self
        }
    }

    /// Adds a `Retry-After`.
    pub fn retry_after(self, after: Duration) -> Self {
        Self {
            error: self.error.with_retry_after(after),
            ..self
        }
    }

    /// Sets when the failure is reported.
    pub fn effect(self, effect: Effect) -> Self {
        Self { effect, ..self }
    }
}

/// A fake mailbox account.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FakeAccount {
    organization: OrganizationId,
    account: MailboxAccountId,
    capabilities: Capabilities,
    inbox: FolderId,
    trash: FolderId,
    archive: Option<FolderId>,
    drafts: Option<FolderId>,
}

impl FakeAccount {
    /// An account with its capabilities and its Inbox and Trash folders.
    pub fn new(
        organization: OrganizationId,
        account: MailboxAccountId,
        capabilities: Capabilities,
        inbox: FolderId,
        trash: FolderId,
    ) -> Self {
        Self {
            organization,
            account,
            capabilities,
            inbox,
            trash,
            archive: None,
            drafts: None,
        }
    }

    /// The `\Drafts` folder (needed by `save_draft`).
    pub fn with_drafts(self, drafts: FolderId) -> Self {
        Self {
            drafts: Some(drafts),
            ..self
        }
    }

    /// The `\Archive` folder (for [`ArchiveSemantics::ArchiveFolder`]).
    pub fn with_archive(self, archive: FolderId) -> Self {
        Self {
            archive: Some(archive),
            ..self
        }
    }
}

struct Stored {
    meta: RemoteMessage,
    raw: Vec<u8>,
}

struct AccountState {
    config: FakeAccount,
    epoch: u64,
    next_seq: u64,
    max_uid: u32,
    /// Messages by arrival sequence (snapshot pages run newest first, search oldest first).
    messages: BTreeMap<u64, Stored>,
    log: Vec<RemoteChange>,
    submissions: BTreeMap<OperationId, ProviderKey>,
    sent: u64,
    script: VecDeque<(Op, ScriptedFailure)>,
    /// Calls so far, refused ones included.
    calls: HashMap<Op, u64>,
    /// P12.21: the identities offered (`None` = the protocol has none: `unsupported`).
    identities: Option<Vec<SenderIdentity>>,
    /// P12.21: senders the submission server refuses (lowercase).
    refused_senders: Vec<String>,
    /// P12.21: the raw test messages accepted by `submit_sender_check`.
    sender_checks: Vec<Vec<u8>>,
}

impl AccountState {
    fn find(&self, key: &ProviderKey) -> Option<u64> {
        self.messages
            .iter()
            .find(|(_, s)| &s.meta.key == key)
            .map(|(seq, _)| *seq)
    }

    fn note_uid(&mut self, key: &ProviderKey) {
        if let ProviderKey::Imap(k) = key {
            self.max_uid = self.max_uid.max(k.uid.get());
        }
    }

    fn take_failure(&mut self, op: Op) -> Option<ScriptedFailure> {
        let i = self.script.iter().position(|(o, _)| *o == op)?;
        self.script.remove(i).map(|(_, f)| f)
    }

    fn delta_cursor(&self, pos: usize) -> OpaqueCursor {
        cursor(format!("fake:{}:{}:{pos}", self.config.account, self.epoch))
    }
}

fn cursor(value: String) -> OpaqueCursor {
    // Built from UUIDs and integers only: never empty, short, no control characters.
    OpaqueCursor::new(value).expect("fake cursor is a valid opaque value")
}

fn not_found() -> ProviderError {
    ProviderError::new(ProviderErrorKind::NotFound)
}

fn invalid() -> ProviderError {
    ProviderError::new(ProviderErrorKind::CursorInvalid)
}

fn unsupported() -> ProviderError {
    ProviderError::new(ProviderErrorKind::Unsupported)
}

/// Parses `<prefix>:<account>:<n>:<n>…` with exactly `N` numbers for this account.
fn parse_token<const N: usize>(
    token: &OpaqueCursor,
    prefix: &str,
    account: MailboxAccountId,
) -> Option<[u64; N]> {
    let mut parts = token.expose().split(':');
    if parts.next()? != prefix || parts.next()? != account.to_string() {
        return None;
    }
    let mut out = [0u64; N];
    for slot in &mut out {
        *slot = parts.next()?.parse().ok()?;
    }
    parts.next().is_none().then_some(out)
}

/// The deterministic fake provider.
pub struct FakeProvider {
    page_size: usize,
    accounts: Mutex<BTreeMap<MailboxAccountId, AccountState>>,
}

impl FakeProvider {
    /// An empty provider whose snapshot, change and search pages hold at most `page_size` items.
    pub fn new(page_size: usize) -> Self {
        Self {
            page_size: page_size.max(1),
            accounts: Mutex::new(BTreeMap::new()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, BTreeMap<MailboxAccountId, AccountState>> {
        self.accounts.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Registers (or replaces) an account.
    pub fn add_account(&self, config: FakeAccount) {
        self.lock().insert(
            config.account,
            AccountState {
                config,
                epoch: 0,
                next_seq: 1,
                max_uid: 0,
                messages: BTreeMap::new(),
                log: Vec::new(),
                submissions: BTreeMap::new(),
                sent: 0,
                script: VecDeque::new(),
                calls: HashMap::new(),
                identities: None,
                refused_senders: Vec::new(),
                sender_checks: Vec::new(),
            },
        );
    }

    /// Runs `f` on the account's state for setup helpers; a wrong organization or unknown account is
    /// a test-setup bug.
    fn with_setup<T>(&self, account: &AccountRef, f: impl FnOnce(&mut AccountState) -> T) -> T {
        let mut accounts = self.lock();
        let state = accounts
            .get_mut(&account.account())
            .filter(|s| s.config.organization == account.organization())
            .expect("fake account is registered under this organization");
        f(state)
    }

    /// New mail (or new metadata for an existing key) arrives at the provider.
    pub fn deliver(&self, account: &AccountRef, message: RemoteMessage, raw: Vec<u8>) {
        assert_eq!(
            message.key.account(),
            account.account(),
            "key of this account"
        );
        self.with_setup(account, |s| {
            s.note_uid(&message.key);
            s.log.push(RemoteChange::Upsert(message.clone()));
            match s.find(&message.key) {
                Some(seq) => {
                    s.messages.insert(seq, Stored { meta: message, raw });
                }
                None => {
                    let seq = s.next_seq;
                    s.next_seq += 1;
                    s.messages.insert(seq, Stored { meta: message, raw });
                }
            }
        });
    }

    /// The message is expunged at the provider (no-op for an unknown key).
    pub fn vanish(&self, account: &AccountRef, key: &ProviderKey) {
        self.with_setup(account, |s| {
            if let Some(seq) = s.find(key) {
                s.messages.remove(&seq);
                s.log.push(RemoteChange::Vanished(key.clone()));
            }
        });
    }

    /// Every earlier cursor and page token of the account becomes `cursor_invalid`.
    pub fn invalidate_cursors(&self, account: &AccountRef) {
        self.with_setup(account, |s| s.epoch += 1);
    }

    /// Queues a failure for the account's next `op` call (failures fire in queue order).
    pub fn script(&self, account: &AccountRef, op: Op, failure: ScriptedFailure) {
        self.with_setup(account, |s| s.script.push_back((op, failure)));
    }

    /// Scripted failures not yet fired.
    pub fn pending_failures(&self, account: &AccountRef) -> usize {
        self.with_setup(account, |s| s.script.len())
    }

    /// Submissions the provider actually accepted (an ambiguous one included).
    pub fn sent_count(&self, account: &AccountRef) -> u64 {
        self.with_setup(account, |s| s.sent)
    }

    /// Drafts currently held in the account's Drafts folder.
    pub fn draft_count(&self, account: &AccountRef) -> usize {
        self.with_setup(account, |s| match s.config.drafts {
            Some(d) => s
                .messages
                .values()
                .filter(|m| m.meta.locations.contains(&d))
                .count(),
            None => 0,
        })
    }

    /// Messages currently in the account's Trash folder.
    pub fn trash_count(&self, account: &AccountRef) -> usize {
        self.with_setup(account, |s| {
            s.messages
                .values()
                .filter(|m| m.meta.locations.contains(&s.config.trash))
                .count()
        })
    }

    /// P12.21: the account offers these sender identities (a JMAP account's `Identity/get`).
    pub fn set_identities(&self, account: &AccountRef, identities: Vec<SenderIdentity>) {
        self.with_setup(account, |s| s.identities = Some(identities));
    }

    /// P12.21: the account's submission server refuses `sender` as envelope sender (`permission_denied`).
    pub fn refuse_sender(&self, account: &AccountRef, sender: &str) {
        self.with_setup(account, |s| s.refused_senders.push(sender.to_lowercase()));
    }

    /// P12.21: the raw test messages `submit_sender_check` accepted for the account, in order.
    pub fn sender_checks(&self, account: &AccountRef) -> Vec<Vec<u8>> {
        self.with_setup(account, |s| s.sender_checks.clone())
    }

    /// Resolves the account, fires a scripted failure for `op`, and runs `f`.
    fn call<T>(
        &self,
        account: &AccountRef,
        op: Op,
        f: impl FnOnce(&mut AccountState, usize) -> Result<T>,
    ) -> Result<T> {
        let mut accounts = self.lock();
        let state = accounts
            .get_mut(&account.account())
            .filter(|s| s.config.organization == account.organization())
            .ok_or_else(not_found)?;
        *state.calls.entry(op).or_default() += 1;
        let failure = state.take_failure(op);
        if let Some(ScriptedFailure {
            error,
            effect: Effect::Before,
        }) = failure
        {
            return Err(error);
        }
        let result = f(state, self.page_size);
        match failure {
            Some(ScriptedFailure { error, .. }) if result.is_ok() => Err(error),
            _ => result,
        }
    }

    fn do_bootstrap(
        &self,
        account: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> Result<SnapshotPage> {
        self.call(account, Op::Bootstrap, |s, size| {
            // Newest arrival first: the first page is the newest mail, each token names the oldest
            // arrival already returned, so mail arriving meanwhile is never paged (it is replayed).
            let (before, logpos) = match &page {
                None => (u64::MAX, s.log.len() as u64),
                Some(t) => {
                    let [epoch, before, logpos] =
                        parse_token::<3>(t, "fake-snap", s.config.account).ok_or_else(invalid)?;
                    if epoch != s.epoch || logpos > s.log.len() as u64 {
                        return Err(invalid());
                    }
                    (before, logpos)
                }
            };
            let mut rest = s.messages.range(..before).rev();
            let taken: Vec<(u64, RemoteMessage)> = rest
                .by_ref()
                .take(size)
                .map(|(seq, m)| (*seq, m.meta.clone()))
                .collect();
            let more = rest.next().is_some();
            let oldest = taken.last().map(|(seq, _)| *seq);
            let messages = taken.into_iter().map(|(_, m)| m).collect();
            Ok(match (more, oldest) {
                (true, Some(seq)) => SnapshotPage {
                    messages,
                    next_page: Some(cursor(format!(
                        "fake-snap:{}:{}:{seq}:{logpos}",
                        s.config.account, s.epoch
                    ))),
                    delta_cursor: None,
                    unreadable: Vec::new(),
                },
                _ => SnapshotPage {
                    messages,
                    next_page: None,
                    delta_cursor: Some(s.delta_cursor(logpos as usize)),
                    unreadable: Vec::new(),
                },
            })
        })
    }

    fn do_changes(&self, account: &AccountRef, from: OpaqueCursor) -> Result<ChangePage> {
        self.call(account, Op::Changes, |s, size| {
            let [epoch, pos] =
                parse_token::<2>(&from, "fake", s.config.account).ok_or_else(invalid)?;
            let pos = usize::try_from(pos).map_err(|_| invalid())?;
            if epoch != s.epoch || pos > s.log.len() {
                return Err(invalid());
            }
            let end = (pos + size).min(s.log.len());
            Ok(ChangePage {
                changes: s.log[pos..end].to_vec(),
                cursor: s.delta_cursor(end),
                more: end < s.log.len(),
                unreadable: Vec::new(),
            })
        })
    }

    fn do_fetch(&self, message: &ProviderRef, fields: FetchFields) -> Result<MessagePayload> {
        self.call(message.account(), Op::Fetch, |s, _| {
            if !message.is_consistent() {
                return Err(not_found());
            }
            let seq = s.find(message.key()).ok_or_else(not_found)?;
            let stored = &s.messages[&seq];
            let raw = match fields {
                FetchFields::Full => stored.raw.clone(),
                FetchFields::Headers => header_block(&stored.raw).to_vec(),
            };
            Ok(MessagePayload::new(
                stored.meta.key.clone(),
                stored.meta.flags,
                raw,
            ))
        })
    }

    fn do_fetch_headers(&self, messages: &[ProviderRef]) -> Result<Vec<Option<MessagePayload>>> {
        let Some(first) = messages.first() else {
            return Ok(Vec::new());
        };
        self.call(first.account(), Op::FetchHeaders, |s, _| {
            Ok(messages
                .iter()
                .map(|m| {
                    if m.account() != first.account() || !m.is_consistent() {
                        return None;
                    }
                    let stored = &s.messages[&s.find(m.key())?];
                    Some(MessagePayload::new(
                        stored.meta.key.clone(),
                        stored.meta.flags,
                        header_block(&stored.raw).to_vec(),
                    ))
                })
                .collect())
        })
    }

    /// How often `op` was called for `account` (tests).
    pub fn calls(&self, account: &AccountRef, op: Op) -> u64 {
        self.with_setup(account, |s| s.calls.get(&op).copied().unwrap_or(0))
    }

    fn do_search(&self, account: &AccountRef, query: ProviderQuery) -> Result<SearchPage> {
        self.call(account, Op::Search, |s, _| {
            if !s.config.capabilities.supports(Capability::ServerSearch) {
                return Err(unsupported());
            }
            let offset = match &query.page {
                None => 0,
                Some(t) => {
                    let [offset] =
                        parse_token::<1>(t, "fake-search", s.config.account).ok_or_else(invalid)?;
                    usize::try_from(offset).map_err(|_| invalid())?
                }
            };
            let needle = query.text.to_lowercase();
            let matching: Vec<_> = s
                .messages
                .values()
                .filter(|m| query.folder.is_none_or(|f| m.meta.locations.contains(&f)))
                .filter(|m| {
                    String::from_utf8_lossy(&m.raw)
                        .to_lowercase()
                        .contains(&needle)
                })
                .map(|m| m.meta.key.clone())
                .collect();
            let limit = usize::try_from(query.limit.max(1)).unwrap_or(usize::MAX);
            let end = offset.saturating_add(limit).min(matching.len());
            let hits = matching.get(offset..end).unwrap_or_default().to_vec();
            let next_page = (end < matching.len())
                .then(|| cursor(format!("fake-search:{}:{end}", s.config.account)));
            Ok(SearchPage { hits, next_page })
        })
    }

    fn do_apply(&self, command: &ProviderCommand) -> Result<CommandOutcome> {
        self.call(command.target.account(), Op::Apply, |s, _| {
            if !command.target.is_consistent() {
                return Err(not_found());
            }
            let caps = s.config.capabilities;
            if command
                .action
                .required_capability()
                .is_some_and(|c| !caps.supports(c))
            {
                return Err(unsupported());
            }
            let seq = s.find(command.target.key()).ok_or_else(not_found)?;
            let mut meta = s.messages[&seq].meta.clone();
            let destination = match command.action {
                ProviderAction::SetSeen(seen) => {
                    meta.flags.seen = seen;
                    None
                }
                ProviderAction::SetFlagged(flagged) => {
                    meta.flags.flagged = flagged;
                    None
                }
                ProviderAction::SetLabel { label, present } => {
                    set_location(&mut meta.locations, label, present);
                    None
                }
                ProviderAction::Move { to } => Some(to),
                ProviderAction::Trash => Some(s.config.trash),
                ProviderAction::Archive => match caps.archive {
                    ArchiveSemantics::ArchiveFolder => {
                        Some(s.config.archive.ok_or_else(unsupported)?)
                    }
                    ArchiveSemantics::RemoveInboxLabel => {
                        set_location(&mut meta.locations, s.config.inbox, false);
                        None
                    }
                    ArchiveSemantics::None => return Err(unsupported()),
                },
            };
            let old_key = meta.key.clone();
            let mut new_key = None;
            if let Some(to) = destination {
                meta.locations = vec![to];
                if matches!(command.action, ProviderAction::Move { .. })
                    && matches!(meta.key, ProviderKey::Jmap(_))
                {
                    for f in &command.also {
                        set_location(&mut meta.locations, *f, true);
                    }
                }
                if let ProviderKey::Imap(k) = &meta.key
                    && k.folder != to
                {
                    let uid = s.max_uid.checked_add(1).and_then(NonZeroU32::new);
                    let uid = uid.ok_or(ProviderError::new(ProviderErrorKind::Permanent))?;
                    s.max_uid = uid.get();
                    let mut moved = *k;
                    moved.folder = to;
                    moved.uid = uid;
                    meta.key = ProviderKey::Imap(moved);
                    new_key = Some(meta.key.clone());
                }
            }
            let stored = s.messages.get_mut(&seq).ok_or_else(not_found)?;
            if stored.meta == meta {
                return Ok(CommandOutcome {
                    applied: false,
                    new_key: None,
                });
            }
            stored.meta = meta.clone();
            if new_key.is_some() {
                s.log.push(RemoteChange::Vanished(old_key));
            }
            s.log.push(RemoteChange::Upsert(meta));
            Ok(CommandOutcome {
                applied: true,
                new_key,
            })
        })
    }

    fn do_save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> Result<ProviderKey> {
        self.call(account, Op::SaveDraft, |s, _| {
            let drafts = s.config.drafts.ok_or_else(unsupported)?;
            if replaces.is_some_and(|k| k.account() != s.config.account) {
                return Err(not_found());
            }
            let uid = s.max_uid.checked_add(1).and_then(NonZeroU32::new);
            let uid = uid.ok_or(ProviderError::new(ProviderErrorKind::Permanent))?;
            s.max_uid = uid.get();
            let key = ProviderKey::Imap(ImapKey {
                account: s.config.account,
                folder: drafts,
                uidvalidity: NonZeroU32::MIN,
                uid,
                gm_msgid: None,
            });
            let seq = s.next_seq;
            s.next_seq += 1;
            let meta = RemoteMessage {
                key: key.clone(),
                thread: None,
                locations: vec![drafts],
                flags: MessageFlags {
                    seen: true,
                    draft: true,
                    ..MessageFlags::default()
                },
                received_at: Timestamp(i64::try_from(seq).unwrap_or(i64::MAX)),
                size: draft.raw().len() as u64,
                headers: ThreadHeaders::default(),
            };
            s.messages.insert(
                seq,
                Stored {
                    meta: meta.clone(),
                    raw: draft.raw().to_vec(),
                },
            );
            s.log.push(RemoteChange::Upsert(meta));
            if let Some(old) = replaces
                && let Some(old_seq) = s.find(old)
            {
                s.messages.remove(&old_seq);
                s.log.push(RemoteChange::Vanished(old.clone()));
            }
            Ok(key)
        })
    }

    fn do_submit(&self, draft: &ProviderDraftRef, key: OperationId) -> Result<SubmissionOutcome> {
        self.call(draft.account(), Op::Submit, |s, _| {
            if !draft.is_consistent() {
                return Err(not_found());
            }
            if !s.config.capabilities.supports(Capability::Drafts) {
                return Err(unsupported());
            }
            if let Some(previous) = s.submissions.get(&key) {
                return if previous == draft.key() {
                    Ok(SubmissionOutcome::AlreadyAccepted)
                } else {
                    Err(ProviderError::new(ProviderErrorKind::Conflict))
                };
            }
            s.find(draft.key()).ok_or_else(not_found)?;
            s.submissions.insert(key, draft.key().clone());
            s.sent += 1;
            Ok(SubmissionOutcome::Accepted)
        })
    }

    /// Only the failures and the missing draft: the fake has no Sent folder of its own.
    fn do_file_sent_copy(&self, draft: &ProviderDraftRef) -> Result<()> {
        self.call(draft.account(), Op::FileSentCopy, |s, _| {
            s.find(draft.key()).map(|_| ()).ok_or_else(not_found)
        })
    }

    fn do_sender_identities(&self, account: &AccountRef) -> Result<Vec<SenderIdentity>> {
        self.call(account, Op::SenderIdentities, |s, _| {
            s.identities.clone().ok_or_else(unsupported)
        })
    }

    fn do_submit_sender_check(&self, account: &AccountRef, message: &DraftMessage) -> Result<()> {
        self.call(account, Op::SenderCheck, |s, _| {
            let from = header_field(message.raw(), "from")
                .ok_or_else(|| ProviderError::new(ProviderErrorKind::Permanent))?;
            if header_field(message.raw(), "to").is_none() {
                return Err(ProviderError::new(ProviderErrorKind::Permanent));
            }
            if s.refused_senders.contains(&from.to_lowercase()) {
                return Err(ProviderError::new(ProviderErrorKind::PermissionDenied));
            }
            s.sender_checks.push(message.raw().to_vec());
            Ok(())
        })
    }

    fn do_find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> Result<Vec<ProviderKey>> {
        let wanted = normalize_message_id(message_id);
        self.call(account, Op::FindByMessageId, |s, _| {
            Ok(s.messages
                .values()
                .filter(|m| m.meta.locations.contains(&folder))
                .filter(|m| own_message_id(m).is_some_and(|id| normalize_message_id(&id) == wanted))
                .map(|m| m.meta.key.clone())
                .collect())
        })
    }
}

/// The value of the first `name:` field of the raw header block (unfolded, trimmed), if any.
fn header_field(raw: &[u8], name: &str) -> Option<String> {
    let end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or(raw.len());
    String::from_utf8_lossy(&raw[..end])
        .split("\r\n")
        .find_map(|line| {
            let (n, value) = line.split_once(':')?;
            n.trim()
                .eq_ignore_ascii_case(name)
                .then(|| value.trim().to_owned())
        })
}

/// The own `Message-ID` of a stored message (without angle brackets): the metadata's header value, else the
/// `Message-ID:` field of the raw header block (a saved draft keeps its headers only in its raw bytes).
fn own_message_id(stored: &Stored) -> Option<String> {
    if let Some(id) = &stored.meta.headers.message_id {
        return Some(id.clone());
    }
    let end = stored
        .raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or(stored.raw.len());
    String::from_utf8_lossy(&stored.raw[..end])
        .split("\r\n")
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.trim().eq_ignore_ascii_case("message-id").then(|| {
                value
                    .trim()
                    .trim_start_matches('<')
                    .trim_end_matches('>')
                    .to_owned()
            })
        })
}

fn set_location(locations: &mut Vec<FolderId>, folder: FolderId, present: bool) {
    let has = locations.contains(&folder);
    if present && !has {
        locations.push(folder);
    } else if !present && has {
        locations.retain(|f| *f != folder);
    }
}

/// The header block of `raw` with its closing empty line.
fn header_block(raw: &[u8]) -> &[u8] {
    let end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map_or(raw.len(), |i| i + 4);
    &raw[..end]
}

impl ProviderAdapter for FakeProvider {
    fn capabilities(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Capabilities>> + Send {
        ready(self.call(account, Op::Capabilities, |s, _| Ok(s.config.capabilities)))
    }

    fn message_limit(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Option<u64>>> + Send {
        ready(self.call(account, Op::Capabilities, |s, _| {
            Ok(s.config.capabilities.attachment_size_limit)
        }))
    }

    fn bootstrap(
        &self,
        account: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> impl Future<Output = Result<SnapshotPage>> + Send {
        ready(self.do_bootstrap(account, page))
    }

    fn changes(
        &self,
        account: &AccountRef,
        cursor: OpaqueCursor,
    ) -> impl Future<Output = Result<ChangePage>> + Send {
        ready(self.do_changes(account, cursor))
    }

    fn fetch_message(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> impl Future<Output = Result<MessagePayload>> + Send {
        ready(self.do_fetch(message, fields))
    }

    fn fetch_headers(
        &self,
        messages: &[ProviderRef],
    ) -> impl Future<Output = Result<Vec<Option<MessagePayload>>>> + Send {
        ready(self.do_fetch_headers(messages))
    }

    fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> impl Future<Output = Result<SearchPage>> + Send {
        ready(self.do_search(account, query))
    }

    fn apply(
        &self,
        command: &ProviderCommand,
    ) -> impl Future<Output = Result<CommandOutcome>> + Send {
        ready(self.do_apply(command))
    }

    fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> impl Future<Output = Result<ProviderKey>> + Send {
        ready(self.do_save_draft(account, draft, replaces))
    }

    fn submit(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
    ) -> impl Future<Output = Result<SubmissionOutcome>> + Send {
        ready(self.do_submit(draft, key))
    }

    fn file_sent_copy(
        &self,
        draft: &ProviderDraftRef,
        _: OperationId,
    ) -> impl Future<Output = Result<()>> + Send {
        ready(self.do_file_sent_copy(draft))
    }

    fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> impl Future<Output = Result<Vec<ProviderKey>>> + Send {
        ready(self.do_find_by_message_id(account, folder, message_id))
    }

    fn sender_identities(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Vec<SenderIdentity>>> + Send {
        ready(self.do_sender_identities(account))
    }

    fn submit_sender_check(
        &self,
        account: &AccountRef,
        message: &DraftMessage,
    ) -> impl Future<Output = Result<()>> + Send {
        ready(self.do_submit_sender_check(account, message))
    }
}

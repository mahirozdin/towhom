// SPDX-License-Identifier: AGPL-3.0-only
//! The API process's provider port (P8.24, first wired in P8 review r1; docs/architecture/sync.md "API ports over the
//! adapters").
//!
//! The service layer's mailbox ports — body and attachment streams (`service::streams::AdapterStreams`), provider
//! search (`service::search::AdapterSearch`), drafts and sends (`service::drafts::EngineDrafts`) and, through the
//! streams, remote content — each take one [`ProviderAdapter`] that serves every account. [`ConnectedAccounts`] is
//! that adapter in production: a call for an account opens it through the same [`Connector`] the worker uses
//! (account row, preset servers, vault credential or OAuth token; I-10), enumerates its provider mailboxes (so
//! IMAP knows the special-use folders such as Drafts) and hands it the folder map the worker keeps in `folders`
//! (message keys carry ToWhom folder ids). Every call on an open account reads the stored folder map again and, when
//! the worker added or removed a folder since, enumerates the mailboxes and hands the adapter the new map, so a
//! newly synced folder is searched at once (P8.32). A list that misses a stored folder is asked for a second time
//! (P20.12); this process never deletes a folder. An open account stays open for [`OPEN_TTL`] after its last answered call
//! and is dropped after any failed one or when its row changed, so a changed credential or a broken connection is opened
//! again; at most [`MAX_OPEN`] accounts stay open per process.
//!
//! **Refused sign-in (P20.13, ADR-0033).** The account's `connection_state` is read with the folder map: an account in
//! `auth_required` is answered `unauthorized` before any network call. When this process meets the refusal first, it
//! remembers the revision of the account row and leaves the account alone until that revision changes (the worker or the
//! user moved the state) or [`REFUSAL_PAUSE`] ends. An open account is dropped when the revision changes, so a renewed
//! credential is used at once. Accounts are opened one call at a time, so parallel calls sign in once.
//!
//! **A session closed while idle (P20.31).** Providers close a quiet session long before [`OPEN_TTL`]. When a call on a
//! reused session finds its connection lost ([`ProviderError::connection_lost`]), it is repeated once on a new session.
//! Repeated are reads, flag and label actions and the calls that look before they write. A draft save is not, nor is a
//! move, delete or archive (without `MOVE`, IMAP copies the message and then removes it): the lost one may have left a
//! copy, so a reused session is checked first ([`MailboxAdapter::check_connection`]) and a call that is lost all the
//! same fails; repeating it is the caller's decision. A submission and a sender check are never repeated, nor are the
//! calls with a sync cursor, which belongs to one session.
//!
//! **Given up (P22.45).** A read (message, headers, search) runs on a task of its own. When its caller goes away (the reader
//! went on to another message) while a command of it is on the shared connection, the command is finished within
//! [`FINISH_WITHIN`] and its answer dropped, so the connection stays and the next call needs no new sign-in. A longer one
//! is cut, and one that is not on the connection ends at once.
//!
//! **Not answered (P23.17).** A provider can leave a command without an answer and without an error for up to the command
//! timeout. The sender and subject of new mail wait behind it, so a header read, and opening an account, that is not done
//! after [`PATIENCE`] is tried once more on a new connection: at most once per [`SECOND_TRY_EVERY`] and account, because
//! that is another sign-in. The first header read goes on beside it, and the first good answer counts. Other reads that
//! wait on the same lost connection join the new one, which costs no sign-in.
//!
//! It holds no lease and writes nothing: syncing stays the worker's. Nothing is persisted here (I-06); errors are
//! taxonomy kinds only (a revoked credential is `unauthorized`).

use std::collections::HashMap;
use std::future::poll_fn;
use std::pin::pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::{Duration, Instant};

use domain::id::{FolderId, OperationId};
use domain::log::{self, Slow};
use provider_core::{
    AccountRef, Capabilities, ChangePage, CommandOutcome, DraftMessage, FetchFields,
    MessagePayload, OpaqueCursor, ProviderAction, ProviderAdapter, ProviderCommand,
    ProviderDraftRef, ProviderError, ProviderErrorKind, ProviderKey, ProviderQuery, ProviderRef,
    SearchPage, SnapshotPage, SubmissionOutcome,
};
use provider_sync::folders::FolderMap;
use sqlx::Row;
use sqlx::postgres::PgPool;

use crate::connector::{Connector, MailboxAdapter, list_confirmed};
use crate::jobs::tenant_tx;

/// How long an open account stays open after its last answered call.
pub const OPEN_TTL: Duration = Duration::from_secs(300);
/// How long this process leaves an account alone after a refused sign-in, unless its row changed [TARGET].
pub const REFUSAL_PAUSE: Duration = Duration::from_secs(300);
/// How long a command whose caller went away may still take before it is cut together with its connection [TARGET].
pub const FINISH_WITHIN: Duration = Duration::from_secs(3);
/// How long a header read or opening an account may take before it is tried once more on a new connection [TARGET].
pub const PATIENCE: Duration = Duration::from_secs(8);
/// How often one account may get such a second try at most [TARGET].
pub const SECOND_TRY_EVERY: Duration = Duration::from_secs(60);
/// Most accounts one process keeps open.
pub const MAX_OPEN: usize = 256;

/// The state of the account row that a sign-in belongs to: its revision moves with every change of the connection state.
type Revision = i64;

/// One open account.
struct Opened<A> {
    /// When a call on it was last answered.
    at: Instant,
    adapter: Arc<A>,
    /// The folder map it was last given.
    map: FolderMap,
    revision: Revision,
}

/// What the database says about an account.
#[derive(Clone)]
struct Stored {
    auth_required: bool,
    revision: Revision,
    map: FolderMap,
}

/// The adapter of one call.
struct Handle<A> {
    adapter: Arc<A>,
    /// The revision it was opened at.
    revision: Revision,
    /// An earlier call opened it: its connection may have been closed since.
    reused: bool,
}

impl<A> std::ops::Deref for Handle<A> {
    type Target = A;
    fn deref(&self) -> &A {
        &self.adapter
    }
}

type Open<A> = HashMap<AccountRef, Opened<A>>;

/// The adapter a read runs on, and since when; `None` while the account is being opened.
type Reading<A> = Mutex<Option<(Arc<A>, Instant)>>;

/// Every account of the deployment, each opened on demand through `C` (see the module docs).
pub struct ConnectedAccounts<C: Connector> {
    connector: C,
    pool: PgPool,
    open_ttl: Duration,
    refusal_pause: Duration,
    patience: Duration,
    open: Mutex<Open<C::Adapter>>,
    /// Accounts whose sign-in was refused: when, and at which revision.
    refused: Mutex<HashMap<AccountRef, (Instant, Revision)>>,
    /// When an account last got a second try.
    tried_again: Mutex<HashMap<AccountRef, Instant>>,
    /// Held while an account is opened.
    opening: Mutex<HashMap<AccountRef, Arc<tokio::sync::Mutex<()>>>>,
}

impl<C: Connector> std::fmt::Debug for ConnectedAccounts<C> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectedAccounts").finish_non_exhaustive()
    }
}

fn unauthorized() -> ProviderError {
    ProviderError::new(ProviderErrorKind::Unauthorized)
}

/// Runs `$call` on the account's session, and once more on a new one when it lost a reused one (P20.31). Only for calls
/// that may run twice.
macro_rules! repeatable {
    ($self:ident, $account:ident, $a:ident => $call:expr) => {{
        let $a = $self.adapter($account).await?;
        let first = $call.await;
        let first = $self.settle($account, &$a, first);
        match $self.again($account, &$a, &first).await? {
            None => first,
            Some($a) => {
                let second = $call.await;
                $self.settle($account, &$a, second)
            }
        }
    }};
}

impl<C: Connector> ConnectedAccounts<C> {
    /// Accounts opened through `connector`; folder maps read from the application pool `pool`.
    pub fn new(connector: C, pool: PgPool) -> Self {
        Self {
            connector,
            pool,
            open_ttl: OPEN_TTL,
            refusal_pause: REFUSAL_PAUSE,
            patience: PATIENCE,
            open: Mutex::new(HashMap::new()),
            refused: Mutex::default(),
            tried_again: Mutex::default(),
            opening: Mutex::default(),
        }
    }

    /// The same port with another time that an unused account stays open than [`OPEN_TTL`] (tests).
    pub fn with_open_ttl(mut self, ttl: Duration) -> Self {
        self.open_ttl = ttl;
        self
    }

    /// The same port with another patience than [`PATIENCE`] (tests).
    pub fn with_patience(mut self, patience: Duration) -> Self {
        self.patience = patience;
        self
    }

    /// The same port with another pause after a refused sign-in than [`REFUSAL_PAUSE`] (tests).
    pub fn with_refusal_pause(mut self, pause: Duration) -> Self {
        self.refusal_pause = pause;
        self
    }

    /// Accounts open right now (tests).
    pub fn open_count(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Open<C::Adapter>> {
        self.open.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The account's connection state and its stored live folders (the worker's folder map).
    async fn stored(&self, account: &AccountRef) -> Result<Stored, ProviderError> {
        let unavailable = |_| ProviderError::new(ProviderErrorKind::Transient);
        let mut tx = tenant_tx(&self.pool, account.organization())
            .await
            .map_err(|_| ProviderError::new(ProviderErrorKind::Transient))?;
        let row: Option<(String, Revision)> = sqlx::query_as(
            "SELECT connection_state, revision FROM mailbox_accounts WHERE id = $1::uuid",
        )
        .bind(account.account().to_string())
        .fetch_optional(&mut *tx)
        .await
        .map_err(unavailable)?;
        // Disconnected: no credential is left to sign in with.
        let (state, revision) = row.ok_or_else(unauthorized)?;
        let rows = sqlx::query(
            "SELECT provider_id, id::text FROM folders WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(account.account().to_string())
        .fetch_all(&mut *tx)
        .await
        .map_err(unavailable)?;
        let _ = tx.commit().await;
        let map = rows
            .iter()
            .map(|r| {
                let id: &str = r.try_get(1).map_err(unavailable)?;
                let id = id
                    .parse::<domain::id::Uuid>()
                    .map_err(|_| ProviderError::new(ProviderErrorKind::Permanent))?;
                Ok((
                    r.try_get::<String, _>(0).map_err(unavailable)?,
                    FolderId::from_uuid(id),
                ))
            })
            .collect::<Result<FolderMap, ProviderError>>()?;
        Ok(Stored {
            auth_required: state == "auth_required",
            revision,
            map,
        })
    }

    /// `Err` while the account must not sign in: its credential waits for renewal, or this process saw the refusal.
    fn may_sign_in(&self, account: &AccountRef, stored: &Stored) -> Result<(), ProviderError> {
        if stored.auth_required {
            self.lock().remove(account);
            return Err(unauthorized());
        }
        let mut refused = self.refused.lock().unwrap_or_else(|p| p.into_inner());
        match refused.get(account) {
            Some((at, revision))
                if *revision == stored.revision && at.elapsed() < self.refusal_pause =>
            {
                Err(unauthorized())
            }
            Some(_) => {
                refused.remove(account);
                Ok(())
            }
            None => Ok(()),
        }
    }

    /// Whether the account may get a second try now (module docs, "Not answered"); if so, it had it.
    fn may_try_again(&self, account: &AccountRef) -> bool {
        let mut tried = self.tried_again.lock().unwrap_or_else(|p| p.into_inner());
        tried.retain(|_, at| at.elapsed() < SECOND_TRY_EVERY);
        if tried.contains_key(account) {
            return false;
        }
        tried.insert(*account, Instant::now());
        true
    }

    fn note_refusal(&self, account: &AccountRef, revision: Revision, e: &ProviderError) {
        if e.sign_in_refused() {
            let mut refused = self.refused.lock().unwrap_or_else(|p| p.into_inner());
            refused.retain(|_, (at, _)| at.elapsed() < self.refusal_pause);
            refused.insert(*account, (Instant::now(), revision));
        }
    }

    /// The account's open adapter with the map it was last given, if it was opened at `revision`.
    fn warm(
        &self,
        account: &AccountRef,
        revision: Revision,
    ) -> Option<(Arc<C::Adapter>, FolderMap)> {
        let mut open = self.lock();
        let usable = open
            .get(account)
            .is_some_and(|o| o.at.elapsed() < self.open_ttl && o.revision == revision);
        if !usable {
            open.remove(account);
            return None;
        }
        open.get(account)
            .map(|o| (o.adapter.clone(), o.map.clone()))
    }

    /// The open adapter of `account`, opening it when needed. A reused one that turns out to be lost while its folder
    /// map is refreshed is replaced once (P20.31).
    async fn adapter(&self, account: &AccountRef) -> Result<Handle<C::Adapter>, ProviderError> {
        match self.current(account).await? {
            Ok(handle) => Ok(handle),
            Err(_lost) => self.current(account).await?,
        }
    }

    /// The open adapter of `account`, opening it when needed. An open adapter whose stored folder map changed
    /// since it was last given one enumerates the mailboxes again and gets the new map (P8.32). The inner error: the
    /// connection of a reused adapter was lost, and the adapter is forgotten.
    async fn current(
        &self,
        account: &AccountRef,
    ) -> Result<Result<Handle<C::Adapter>, ProviderError>, ProviderError> {
        let mut stored = self.stored(account).await?;
        self.may_sign_in(account, &stored)?;
        let mut warm = self.warm(account, stored.revision);
        if warm.is_none() {
            let gate = {
                let mut opening = self.opening.lock().unwrap_or_else(|p| p.into_inner());
                opening.retain(|_, gate| Arc::strong_count(gate) > 1);
                opening.entry(*account).or_default().clone()
            };
            let _opening = gate.lock().await;
            // Another call may have opened the account, or met a refusal, meanwhile.
            stored = self.stored(account).await?;
            self.may_sign_in(account, &stored)?;
            warm = self.warm(account, stored.revision);
            if warm.is_none() {
                let revision = stored.revision;
                let adapter = self
                    .open(account, stored)
                    .await
                    .inspect_err(|e| self.note_refusal(account, revision, e))?;
                return Ok(Ok(Handle {
                    adapter,
                    revision,
                    reused: false,
                }));
            }
        }
        let Some((adapter, given)) = warm else {
            return Err(ProviderError::new(ProviderErrorKind::Transient));
        };
        let Stored { map, revision, .. } = stored;
        if map != given {
            let refreshed = list_confirmed(adapter.as_ref(), account, &map).await;
            if let Err(e) = refreshed {
                self.forget(account, &adapter);
                self.note_refusal(account, revision, &e);
                return if e.connection_lost() {
                    Ok(Err(e))
                } else {
                    Err(e)
                };
            }
            adapter.use_folder_map(&map);
            if let Some(entry) = self.lock().get_mut(account)
                && Arc::ptr_eq(&entry.adapter, &adapter)
            {
                entry.map = map;
            }
        }
        Ok(Ok(Handle {
            adapter,
            revision,
            reused: true,
        }))
    }

    /// Opens `account`, and once more when that is not answered in time (module docs, "Not answered").
    async fn open(
        &self,
        account: &AccountRef,
        stored: Stored,
    ) -> Result<Arc<C::Adapter>, ProviderError> {
        let _slow = Slow::after(log::SLOW, "account_open");
        let mut first = Box::pin(self.open_account(account, stored.clone()));
        if let Ok(opened) = tokio::time::timeout(self.patience, &mut first).await {
            return opened;
        }
        if !self.may_try_again(account) {
            return first.await;
        }
        drop(first);
        self.open_account(account, stored).await
    }

    /// Connects `account` and keeps it open.
    async fn open_account(
        &self,
        account: &AccountRef,
        stored: Stored,
    ) -> Result<Arc<C::Adapter>, ProviderError> {
        let adapter = self.connector.connect(account).await?;
        list_confirmed(&adapter, account, &stored.map).await?;
        adapter.use_folder_map(&stored.map);
        let adapter = Arc::new(adapter);
        let mut open = self.lock();
        open.retain(|_, o| o.at.elapsed() < self.open_ttl);
        if open.len() >= MAX_OPEN
            && let Some(oldest) = open.iter().min_by_key(|(_, o)| o.at).map(|(k, _)| *k)
        {
            open.remove(&oldest);
        }
        open.insert(
            *account,
            Opened {
                at: Instant::now(),
                adapter: adapter.clone(),
                map: stored.map,
                revision: stored.revision,
            },
        );
        Ok(adapter)
    }

    /// Forgets the adapter of a failed call (the next call opens the account again) and remembers a refused sign-in. An
    /// answered call keeps the account open for another [`OPEN_TTL`] (P23.17).
    fn settle<T>(
        &self,
        account: &AccountRef,
        used: &Handle<C::Adapter>,
        r: provider_core::Result<T>,
    ) -> provider_core::Result<T> {
        match &r {
            Ok(_) => {
                if let Some(o) = self.lock().get_mut(account)
                    && Arc::ptr_eq(&o.adapter, &used.adapter)
                {
                    o.at = Instant::now();
                }
            }
            Err(e) => {
                self.note_refusal(account, used.revision, e);
                self.forget(account, &used.adapter);
            }
        }
        r
    }

    /// Drops `adapter`, unless another one took its place.
    fn forget(&self, account: &AccountRef, adapter: &Arc<C::Adapter>) {
        let mut open = self.lock();
        if open
            .get(account)
            .is_some_and(|o| Arc::ptr_eq(&o.adapter, adapter))
        {
            open.remove(account);
        }
    }

    /// A new session for a call that lost the connection of the reused one, `used` (P20.31); `None`: `result` is final.
    async fn again<T>(
        &self,
        account: &AccountRef,
        used: &Handle<C::Adapter>,
        result: &provider_core::Result<T>,
    ) -> provider_core::Result<Option<Handle<C::Adapter>>> {
        match result {
            Err(e) if used.reused && e.connection_lost() => self.adapter(account).await.map(Some),
            _ => Ok(None),
        }
    }

    /// Reads the headers; `reading` says on which adapter, and since when.
    async fn read_headers(
        &self,
        account: &AccountRef,
        messages: &[ProviderRef],
        reading: &Reading<C::Adapter>,
    ) -> provider_core::Result<Vec<Option<MessagePayload>>> {
        repeatable!(self, account, a => {
            let messages = messages.to_vec();
            *reading.lock().unwrap_or_else(|p| p.into_inner()) = Some((a.adapter.clone(), Instant::now()));
            finished(&a.adapter, |a| async move { a.fetch_headers(&messages).await })
        })
    }

    /// The account's session for a call that must not run twice: a reused one is asked first whether its connection
    /// still answers, and replaced once when it was lost (P20.31).
    async fn checked(&self, account: &AccountRef) -> provider_core::Result<Handle<C::Adapter>> {
        let used = self.adapter(account).await?;
        if !used.reused {
            return Ok(used);
        }
        let answered = used.check_connection().await;
        let answered = self.settle(account, &used, answered);
        match self.again(account, &used, &answered).await? {
            Some(new) => Ok(new),
            None => answered.map(|()| used),
        }
    }
}

/// Runs `read` on its own task (module docs, "Given up").
async fn finished<A, T, F>(
    adapter: &Arc<A>,
    read: impl FnOnce(Arc<A>) -> F,
) -> provider_core::Result<T>
where
    A: MailboxAdapter + 'static,
    T: Send + 'static,
    F: Future<Output = provider_core::Result<T>> + Send + 'static,
{
    let (mut answer, asked) = tokio::sync::oneshot::channel();
    let read = read(adapter.clone());
    let adapter = adapter.clone();
    tokio::spawn(async move {
        let mut read = pin!(read);
        let result = tokio::select! {
            biased;
            result = &mut read => result,
            () = answer.closed() => {
                // Only this task polls the read, so what it holds changes nowhere else.
                let rest = poll_fn(|cx| match adapter.commanding() {
                    true => read.as_mut().poll(cx).map(|_| ()),
                    false => Poll::Ready(()),
                });
                let _ = tokio::time::timeout(FINISH_WITHIN, rest).await;
                return;
            }
        };
        let _ = answer.send(result);
    });
    asked
        .await
        .unwrap_or_else(|_| Err(ProviderError::new(ProviderErrorKind::Transient)))
}

/// Whether running `action` twice leaves what running it once does. A move may be a copy and a removal (IMAP without
/// `MOVE`): lost between the two, a second run would leave a second copy (P20 review r1).
fn may_run_twice(action: ProviderAction) -> bool {
    match action {
        ProviderAction::SetSeen(_)
        | ProviderAction::SetFlagged(_)
        | ProviderAction::SetLabel { .. } => true,
        ProviderAction::Move { .. } | ProviderAction::Archive | ProviderAction::Trash => false,
    }
}

impl<C: Connector> ProviderAdapter for ConnectedAccounts<C> {
    async fn capabilities(&self, account: &AccountRef) -> provider_core::Result<Capabilities> {
        repeatable!(self, account, a => a.capabilities(account))
    }

    async fn bootstrap(
        &self,
        account: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> provider_core::Result<SnapshotPage> {
        let used = self.adapter(account).await?;
        let r = used.bootstrap(account, page).await;
        self.settle(account, &used, r)
    }

    async fn changes(
        &self,
        account: &AccountRef,
        cursor: OpaqueCursor,
    ) -> provider_core::Result<ChangePage> {
        let used = self.adapter(account).await?;
        let r = used.changes(account, cursor).await;
        self.settle(account, &used, r)
    }

    async fn fetch_message(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> provider_core::Result<MessagePayload> {
        let account = message.account();
        repeatable!(self, account, a => {
            let message = message.clone();
            finished(&a.adapter, |a| async move { a.fetch_message(&message, fields).await })
        })
    }

    /// `messages` belong to the account of the first one; the adapter refuses any other account.
    async fn fetch_headers(
        &self,
        messages: &[ProviderRef],
    ) -> provider_core::Result<Vec<Option<MessagePayload>>> {
        let Some(first) = messages.first() else {
            return Ok(Vec::new());
        };
        let account = first.account();
        // With the wait for the connection: new mail shows once this answered.
        let _slow = Slow::after(log::SLOW, "headers_read");
        let reading = Reading::default();
        let mut first = Box::pin(self.read_headers(account, messages, &reading));
        let mut left = self.patience;
        let stuck = loop {
            if let Ok(answer) = tokio::time::timeout(left, &mut first).await {
                return answer;
            }
            let now = reading.lock().unwrap_or_else(|p| p.into_inner());
            left = match &*now {
                // The account is still being opened, which has its own second try.
                None => self.patience,
                Some((adapter, since)) => match self.patience.checked_sub(since.elapsed()) {
                    Some(left) if !left.is_zero() => left,
                    _ => break adapter.clone(),
                },
            };
        };
        // Another call may have replaced that connection, or be about to: then this read only joins it.
        let current = self.lock().get(account).map(|o| o.adapter.clone());
        let mut kept = None;
        if current.is_some_and(|c| Arc::ptr_eq(&c, &stuck)) {
            if !self.may_try_again(account) {
                return first.await;
            }
            kept = self.lock().remove(account);
        }
        let mut second = Box::pin(self.read_headers(account, messages, &reading));
        let (answer, by_first) = tokio::select! {
            r = &mut first => match r {
                Ok(_) => (r, true),
                Err(_) => (second.await, false),
            },
            r = &mut second => match r {
                Ok(_) => (r, false),
                Err(_) => (first.await, true),
            },
        };
        // It was only slow: without a new one in its place it stays the account's connection.
        if by_first
            && answer.is_ok()
            && let Some(mut old) = kept
        {
            old.at = Instant::now();
            self.lock().entry(*account).or_insert(old);
        }
        answer
    }

    async fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> provider_core::Result<SearchPage> {
        repeatable!(self, account, a => {
            let (account, query) = (*account, query.clone());
            finished(&a.adapter, move |a| async move { a.search(&account, query).await })
        })
    }

    async fn apply(&self, command: &ProviderCommand) -> provider_core::Result<CommandOutcome> {
        let account = command.target.account();
        if may_run_twice(command.action) {
            return repeatable!(self, account, a => a.apply(command));
        }
        let used = self.checked(account).await?;
        let r = used.apply(command).await;
        self.settle(account, &used, r)
    }

    async fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> provider_core::Result<ProviderKey> {
        let used = self.checked(account).await?;
        let r = used.save_draft(account, draft, replaces).await;
        self.settle(account, &used, r)
    }

    async fn submit(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
    ) -> provider_core::Result<SubmissionOutcome> {
        let account = draft.account();
        let used = self.adapter(account).await?;
        let r = used.submit(draft, key).await;
        self.settle(account, &used, r)
    }

    async fn outgoing_message_id(
        &self,
        account: &AccountRef,
        operation: OperationId,
        draft_headers: &[u8],
        draft_id: &str,
    ) -> provider_core::Result<String> {
        repeatable!(self, account, a => a.outgoing_message_id(account, operation, draft_headers, draft_id))
    }

    async fn remove_draft(
        &self,
        draft: &ProviderDraftRef,
        message_id: &str,
    ) -> provider_core::Result<()> {
        let account = draft.account();
        repeatable!(self, account, a => a.remove_draft(draft, message_id))
    }

    async fn file_sent_copy(
        &self,
        draft: &ProviderDraftRef,
        operation: OperationId,
    ) -> provider_core::Result<()> {
        let account = draft.account();
        repeatable!(self, account, a => a.file_sent_copy(draft, operation))
    }

    async fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> provider_core::Result<Vec<ProviderKey>> {
        repeatable!(self, account, a => a.find_by_message_id(account, folder, message_id))
    }

    async fn message_limit(&self, account: &AccountRef) -> provider_core::Result<Option<u64>> {
        repeatable!(self, account, a => a.message_limit(account))
    }

    async fn sender_identities(
        &self,
        account: &AccountRef,
    ) -> provider_core::Result<Vec<provider_core::SenderIdentity>> {
        repeatable!(self, account, a => a.sender_identities(account))
    }

    async fn submit_sender_check(
        &self,
        account: &AccountRef,
        message: &DraftMessage,
    ) -> provider_core::Result<()> {
        let used = self.adapter(account).await?;
        let r = used.submit_sender_check(account, message).await;
        self.settle(account, &used, r)
    }
}

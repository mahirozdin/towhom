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
//! (P20.12); this process never deletes a folder. An open account is reused for [`OPEN_TTL`] and dropped after any
//! failed call, so a changed credential or a broken connection is opened again; at most [`MAX_OPEN`] accounts
//! stay open per process.
//!
//! **Refused sign-in (P20.13, ADR-0033).** The account's `connection_state` is read with the folder map: an account in
//! `auth_required` is answered `unauthorized` before any network call. When this process meets the refusal first, it
//! remembers the revision of the account row and leaves the account alone until that revision changes (the worker or the
//! user moved the state) or [`REFUSAL_PAUSE`] ends. An open account is dropped when the revision changes, so a renewed
//! credential is used at once. Accounts are opened one call at a time, so parallel calls sign in once.
//!
//! It holds no lease and writes nothing: syncing stays the worker's. Nothing is persisted here (I-06); errors are
//! taxonomy kinds only (a revoked credential is `unauthorized`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use domain::id::{FolderId, OperationId};
use provider_core::{
    AccountRef, Capabilities, ChangePage, CommandOutcome, DraftMessage, FetchFields,
    MessagePayload, OpaqueCursor, ProviderAdapter, ProviderCommand, ProviderDraftRef,
    ProviderError, ProviderErrorKind, ProviderKey, ProviderQuery, ProviderRef, SearchPage,
    SnapshotPage, SubmissionOutcome,
};
use provider_sync::folders::FolderMap;
use sqlx::Row;
use sqlx::postgres::PgPool;

use crate::connector::{Connector, MailboxAdapter, list_confirmed};
use crate::jobs::tenant_tx;

/// How long an opened account is reused.
pub const OPEN_TTL: Duration = Duration::from_secs(300);
/// How long this process leaves an account alone after a refused sign-in, unless its row changed [TARGET].
pub const REFUSAL_PAUSE: Duration = Duration::from_secs(300);
/// Most accounts one process keeps open.
pub const MAX_OPEN: usize = 256;

/// The state of the account row that a sign-in belongs to: its revision moves with every change of the connection state.
type Revision = i64;

/// One open account.
struct Opened<A> {
    at: Instant,
    adapter: Arc<A>,
    /// The folder map it was last given.
    map: FolderMap,
    revision: Revision,
}

/// What the database says about an account.
struct Stored {
    auth_required: bool,
    revision: Revision,
    map: FolderMap,
}

/// The adapter of one call, with the revision it was opened at.
struct Handle<A>(Arc<A>, Revision);

impl<A> std::ops::Deref for Handle<A> {
    type Target = A;
    fn deref(&self) -> &A {
        &self.0
    }
}

type Open<A> = HashMap<AccountRef, Opened<A>>;

/// Every account of the deployment, each opened on demand through `C` (see the module docs).
pub struct ConnectedAccounts<C: Connector> {
    connector: C,
    pool: PgPool,
    refusal_pause: Duration,
    open: Mutex<Open<C::Adapter>>,
    /// Accounts whose sign-in was refused: when, and at which revision.
    refused: Mutex<HashMap<AccountRef, (Instant, Revision)>>,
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

impl<C: Connector> ConnectedAccounts<C> {
    /// Accounts opened through `connector`; folder maps read from the application pool `pool`.
    pub fn new(connector: C, pool: PgPool) -> Self {
        Self {
            connector,
            pool,
            refusal_pause: REFUSAL_PAUSE,
            open: Mutex::new(HashMap::new()),
            refused: Mutex::default(),
            opening: Mutex::default(),
        }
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
            .is_some_and(|o| o.at.elapsed() < OPEN_TTL && o.revision == revision);
        if !usable {
            open.remove(account);
            return None;
        }
        open.get(account)
            .map(|o| (o.adapter.clone(), o.map.clone()))
    }

    /// The open adapter of `account`, opening it when needed. An open adapter whose stored folder map changed
    /// since it was last given one enumerates the mailboxes again and gets the new map (P8.32).
    async fn adapter(&self, account: &AccountRef) -> Result<Handle<C::Adapter>, ProviderError> {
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
                    .open_account(account, stored)
                    .await
                    .inspect_err(|e| self.note_refusal(account, revision, e))?;
                return Ok(Handle(adapter, revision));
            }
        }
        let Some((adapter, given)) = warm else {
            return Err(ProviderError::new(ProviderErrorKind::Transient));
        };
        let Stored { map, revision, .. } = stored;
        if map != given {
            let refreshed = list_confirmed(adapter.as_ref(), account, &map).await;
            if let Err(e) = refreshed {
                self.lock().remove(account);
                self.note_refusal(account, revision, &e);
                return Err(e);
            }
            adapter.use_folder_map(&map);
            if let Some(entry) = self.lock().get_mut(account)
                && Arc::ptr_eq(&entry.adapter, &adapter)
            {
                entry.map = map;
            }
        }
        Ok(Handle(adapter, revision))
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
        open.retain(|_, o| o.at.elapsed() < OPEN_TTL);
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

    /// Forgets the adapter of a failed call (the next call opens the account again) and remembers a refused sign-in.
    fn settle<T>(
        &self,
        account: &AccountRef,
        used: &Handle<C::Adapter>,
        r: provider_core::Result<T>,
    ) -> provider_core::Result<T> {
        if let Err(e) = &r {
            self.note_refusal(account, used.1, e);
            let mut open = self.lock();
            if open
                .get(account)
                .is_some_and(|o| Arc::ptr_eq(&o.adapter, &used.0))
            {
                open.remove(account);
            }
        }
        r
    }
}

impl<C: Connector> ProviderAdapter for ConnectedAccounts<C> {
    async fn capabilities(&self, account: &AccountRef) -> provider_core::Result<Capabilities> {
        let used = self.adapter(account).await?;
        let r = used.capabilities(account).await;
        self.settle(account, &used, r)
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
        let used = self.adapter(account).await?;
        let r = used.fetch_message(message, fields).await;
        self.settle(account, &used, r)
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
        let used = self.adapter(account).await?;
        let r = used.fetch_headers(messages).await;
        self.settle(account, &used, r)
    }

    async fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> provider_core::Result<SearchPage> {
        let used = self.adapter(account).await?;
        let r = used.search(account, query).await;
        self.settle(account, &used, r)
    }

    async fn apply(&self, command: &ProviderCommand) -> provider_core::Result<CommandOutcome> {
        let account = command.target.account();
        let used = self.adapter(account).await?;
        let r = used.apply(command).await;
        self.settle(account, &used, r)
    }

    async fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> provider_core::Result<ProviderKey> {
        let used = self.adapter(account).await?;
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
        let used = self.adapter(account).await?;
        let r = used
            .outgoing_message_id(account, operation, draft_headers, draft_id)
            .await;
        self.settle(account, &used, r)
    }

    async fn remove_draft(
        &self,
        draft: &ProviderDraftRef,
        message_id: &str,
    ) -> provider_core::Result<()> {
        let account = draft.account();
        let used = self.adapter(account).await?;
        let r = used.remove_draft(draft, message_id).await;
        self.settle(account, &used, r)
    }

    async fn file_sent_copy(
        &self,
        draft: &ProviderDraftRef,
        operation: OperationId,
    ) -> provider_core::Result<()> {
        let account = draft.account();
        let used = self.adapter(account).await?;
        let r = used.file_sent_copy(draft, operation).await;
        self.settle(account, &used, r)
    }

    async fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> provider_core::Result<Vec<ProviderKey>> {
        let used = self.adapter(account).await?;
        let r = used.find_by_message_id(account, folder, message_id).await;
        self.settle(account, &used, r)
    }

    async fn message_limit(&self, account: &AccountRef) -> provider_core::Result<Option<u64>> {
        let used = self.adapter(account).await?;
        let r = used.message_limit(account).await;
        self.settle(account, &used, r)
    }

    async fn sender_identities(
        &self,
        account: &AccountRef,
    ) -> provider_core::Result<Vec<provider_core::SenderIdentity>> {
        let used = self.adapter(account).await?;
        let r = used.sender_identities(account).await;
        self.settle(account, &used, r)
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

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
//! newly synced folder is searched at once (P8.32). An open account is reused for [`OPEN_TTL`] and dropped after any
//! failed call, so a changed credential or a broken connection is opened again; at most [`MAX_OPEN`] accounts
//! stay open per process.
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

use crate::connector::{ConnectError, Connector, MailboxAdapter};
use crate::jobs::tenant_tx;

/// How long an opened account is reused.
pub const OPEN_TTL: Duration = Duration::from_secs(300);
/// Most accounts one process keeps open.
pub const MAX_OPEN: usize = 256;

/// The open accounts: when each was opened, its adapter and the folder map it was last given.
type Open<A> = HashMap<AccountRef, (Instant, Arc<A>, FolderMap)>;

/// Every account of the deployment, each opened on demand through `C` (see the module docs).
pub struct ConnectedAccounts<C: Connector> {
    connector: C,
    pool: PgPool,
    open: Mutex<Open<C::Adapter>>,
}

impl<C: Connector> std::fmt::Debug for ConnectedAccounts<C> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectedAccounts").finish_non_exhaustive()
    }
}

fn connect_error(e: ConnectError) -> ProviderError {
    match e {
        ConnectError::Revoked => ProviderError::new(ProviderErrorKind::Unauthorized),
        ConnectError::Unavailable(p) => p,
    }
}

impl<C: Connector> ConnectedAccounts<C> {
    /// Accounts opened through `connector`; folder maps read from the application pool `pool`.
    pub fn new(connector: C, pool: PgPool) -> Self {
        Self {
            connector,
            pool,
            open: Mutex::new(HashMap::new()),
        }
    }

    /// Accounts open right now (tests).
    pub fn open_count(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Open<C::Adapter>> {
        self.open.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The account's stored live folders (the worker's folder map).
    async fn folder_map(&self, account: &AccountRef) -> Result<FolderMap, ProviderError> {
        let unavailable = |_| ProviderError::new(ProviderErrorKind::Transient);
        let mut tx = tenant_tx(&self.pool, account.organization())
            .await
            .map_err(|_| ProviderError::new(ProviderErrorKind::Transient))?;
        let rows = sqlx::query(
            "SELECT provider_id, id::text FROM folders WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(account.account().to_string())
        .fetch_all(&mut *tx)
        .await
        .map_err(unavailable)?;
        let _ = tx.commit().await;
        rows.iter()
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
            .collect()
    }

    /// The open adapter of `account`, opening it when needed. An open adapter whose stored folder map changed
    /// since it was last given one enumerates the mailboxes again and gets the new map (P8.32).
    async fn adapter(&self, account: &AccountRef) -> Result<Arc<C::Adapter>, ProviderError> {
        let warm = self
            .lock()
            .get(account)
            .filter(|(at, _, _)| at.elapsed() < OPEN_TTL)
            .map(|(_, a, map)| (a.clone(), map.clone()));
        if let Some((adapter, given)) = warm {
            let map = self.folder_map(account).await?;
            if map != given {
                let refreshed = MailboxAdapter::list_folders(adapter.as_ref(), account).await;
                if let Err(e) = refreshed {
                    self.lock().remove(account);
                    return Err(e);
                }
                adapter.use_folder_map(&map);
                if let Some(entry) = self.lock().get_mut(account)
                    && Arc::ptr_eq(&entry.1, &adapter)
                {
                    entry.2 = map;
                }
            }
            return Ok(adapter);
        }
        let adapter = self
            .connector
            .connect(account)
            .await
            .map_err(connect_error)?;
        MailboxAdapter::list_folders(&adapter, account).await?;
        let map = self.folder_map(account).await?;
        adapter.use_folder_map(&map);
        let adapter = Arc::new(adapter);
        let mut open = self.lock();
        open.retain(|_, (at, _, _)| at.elapsed() < OPEN_TTL);
        if open.len() >= MAX_OPEN
            && let Some(oldest) = open
                .iter()
                .min_by_key(|(_, (at, _, _))| *at)
                .map(|(k, _)| *k)
        {
            open.remove(&oldest);
        }
        open.insert(*account, (Instant::now(), adapter.clone(), map));
        Ok(adapter)
    }

    /// Forgets `account`'s adapter after a failed call (the next call opens it again).
    fn settle<T>(
        &self,
        account: &AccountRef,
        r: provider_core::Result<T>,
    ) -> provider_core::Result<T> {
        if r.is_err() {
            self.lock().remove(account);
        }
        r
    }
}

impl<C: Connector> ProviderAdapter for ConnectedAccounts<C> {
    async fn capabilities(&self, account: &AccountRef) -> provider_core::Result<Capabilities> {
        let r = self.adapter(account).await?.capabilities(account).await;
        self.settle(account, r)
    }

    async fn bootstrap(
        &self,
        account: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> provider_core::Result<SnapshotPage> {
        let r = self.adapter(account).await?.bootstrap(account, page).await;
        self.settle(account, r)
    }

    async fn changes(
        &self,
        account: &AccountRef,
        cursor: OpaqueCursor,
    ) -> provider_core::Result<ChangePage> {
        let r = self.adapter(account).await?.changes(account, cursor).await;
        self.settle(account, r)
    }

    async fn fetch_message(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> provider_core::Result<MessagePayload> {
        let account = message.account();
        let r = self
            .adapter(account)
            .await?
            .fetch_message(message, fields)
            .await;
        self.settle(account, r)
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
        let r = self.adapter(account).await?.fetch_headers(messages).await;
        self.settle(account, r)
    }

    async fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> provider_core::Result<SearchPage> {
        let r = self.adapter(account).await?.search(account, query).await;
        self.settle(account, r)
    }

    async fn apply(&self, command: &ProviderCommand) -> provider_core::Result<CommandOutcome> {
        let account = command.target.account();
        let r = self.adapter(account).await?.apply(command).await;
        self.settle(account, r)
    }

    async fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> provider_core::Result<ProviderKey> {
        let r = self
            .adapter(account)
            .await?
            .save_draft(account, draft, replaces)
            .await;
        self.settle(account, r)
    }

    async fn submit(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
    ) -> provider_core::Result<SubmissionOutcome> {
        let account = draft.account();
        let r = self.adapter(account).await?.submit(draft, key).await;
        self.settle(account, r)
    }

    async fn outgoing_message_id(
        &self,
        account: &AccountRef,
        operation: OperationId,
        draft_headers: &[u8],
        draft_id: &str,
    ) -> provider_core::Result<String> {
        let r = self
            .adapter(account)
            .await?
            .outgoing_message_id(account, operation, draft_headers, draft_id)
            .await;
        self.settle(account, r)
    }

    async fn remove_draft(
        &self,
        draft: &ProviderDraftRef,
        message_id: &str,
    ) -> provider_core::Result<()> {
        let account = draft.account();
        let r = self
            .adapter(account)
            .await?
            .remove_draft(draft, message_id)
            .await;
        self.settle(account, r)
    }

    async fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> provider_core::Result<Vec<ProviderKey>> {
        let r = self
            .adapter(account)
            .await?
            .find_by_message_id(account, folder, message_id)
            .await;
        self.settle(account, r)
    }

    async fn sender_identities(
        &self,
        account: &AccountRef,
    ) -> provider_core::Result<Vec<provider_core::SenderIdentity>> {
        let r = self
            .adapter(account)
            .await?
            .sender_identities(account)
            .await;
        self.settle(account, r)
    }

    async fn submit_sender_check(
        &self,
        account: &AccountRef,
        message: &DraftMessage,
    ) -> provider_core::Result<()> {
        let r = self
            .adapter(account)
            .await?
            .submit_sender_check(account, message)
            .await;
        self.settle(account, r)
    }
}

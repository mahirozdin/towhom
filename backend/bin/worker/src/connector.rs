// SPDX-License-Identifier: AGPL-3.0-only
//! The provider side of one leased account (P8.14; blueprint §7.1, §8.3; `.claude/rules/sync-send.md`).
//!
//! The worker drives a mailbox only through these ports: a [`Connector`] opens a [`MailboxAdapter`] for a leased
//! account (credential from the vault, decrypted only inside the connection manager, I-10), and the adapter is the
//! canonical [`ProviderAdapter`] plus what the process loop needs around it: the mailbox enumeration for the folder
//! map ([`provider_sync::pg::PgSyncStore::sync_folders`]) and the provider's change notices (IMAP IDLE, JMAP
//! EventSource) or, without them, the poll interval. Notices are hints only: the delta run reads the provider's
//! own changes from the stored cursor.
//!
//! The IMAP and JMAP adapters ([`crate::adapters`]) and the production connector ([`crate::production`]) came with
//! P8.22; tests use a fake.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::future::Future;
use std::time::{Duration, Instant};

use provider_core::{
    AccountRef, ErrorSource, Progress, ProviderAdapter, ProviderError, ProviderErrorKind,
};
use provider_sync::folders::{FolderMap, FolderRole, RemoteFolder};

/// One account's provider connection, as the worker drives it.
pub trait MailboxAdapter: ProviderAdapter + Send + Sync {
    /// The provider's mailboxes (IMAP `LIST` with special use, JMAP `Mailbox/get`).
    fn list_folders(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Vec<RemoteFolder>, ProviderError>> + Send;

    /// The account's folder map after enumeration: provider mailbox id → ToWhom folder id. Message locations
    /// the adapter reports use these ids.
    fn use_folder_map(&self, map: &FolderMap);

    /// The stored folder map and special-use roles (by provider mailbox id), when the enumeration failed (P20.06):
    /// the user's actions and sends still find Drafts, Sent and Trash.
    fn use_stored_folders(&self, map: &FolderMap, roles: &BTreeMap<String, FolderRole>);

    /// Whether the connection the next call uses still answers (P20.31): asked before a call that must not be repeated
    /// blindly. The default answers at once: a JMAP request opens its own connection.
    fn check_connection(&self) -> impl Future<Output = Result<(), ProviderError>> + Send {
        std::future::ready(Ok(()))
    }

    /// Waits at most `max` for a provider change notice (IDLE / EventSource). `true`: a notice came; `false`: the
    /// wait ran out (poll). A dropped notice channel is `false`: the next poll or reconciliation covers it. Never drop
    /// a running wait to do something else: an IMAP connection would be left inside its IDLE. Keep it and run the other
    /// calls beside it (they use another connection). `Err` only when the provider refused the mailbox sign-in
    /// ([`ProviderError::sign_in_refused`]), at once (P20.13).
    fn wait_for_change(
        &self,
        max: Duration,
    ) -> impl Future<Output = Result<bool, ProviderError>> + Send;

    /// Whether somebody has the app open on this account (P21.17): [`Self::wait_for_change`] may then ask the provider
    /// every few seconds. Heard by a running wait too. The default ignores it: JMAP pushes at once.
    fn watch_closely(&self, _on: bool) {}

    /// Ends a running [`Self::wait_for_change`] soon and in order (`Ok(false)`): this process knows that there is
    /// something new, such as the copy of a send that just ended (P22.45). The default ignores it: JMAP pushes at once.
    fn end_wait(&self) {}

    /// Whether the calling task is in the middle of a command on a connection that serves the next call too (P22.45):
    /// given up now, the connection would be lost with it. The default is no: a JMAP request has its own.
    fn commanding(&self) -> bool {
        false
    }

    /// Until when the provider's last throttling answer keeps the account from being asked that often.
    fn throttled_until(&self) -> Option<Instant> {
        None
    }

    /// Ticks whenever the provider answered one of this adapter's commands (P20.07a): the sign of life of a call that
    /// takes minutes, such as the first listing of a large mailbox. An adapter that cannot count gives a counter that
    /// never moves; then only finished calls count as progress.
    fn progress(&self) -> Progress {
        Progress::default()
    }

    /// The account's preset key (`provider_presets::PresetId::key`), the `preset` label of the worker's metrics
    /// (P17.15); `other` when the adapter does not know it.
    fn preset_key(&self) -> &'static str {
        "other"
    }
}

/// The provider's mailboxes for an account whose stored folders are `known` (P20.12). When one of them is missing, the
/// list is asked for a second time at once and both are taken together, the second one first, so only a folder missing
/// from both is missing in the result. A folder whose path the second list does not tell, because the folder or one
/// above it is missing there, takes the path of the first list only when [`unmoved`]; otherwise it has none until the
/// next list (P24.10, P24.12). Two empty lists for an account that has folders are a temporary error.
pub async fn list_confirmed<A: MailboxAdapter>(
    adapter: &A,
    account: &AccountRef,
    known: &FolderMap,
) -> Result<Vec<RemoteFolder>, ProviderError> {
    let first = MailboxAdapter::list_folders(adapter, account).await?;
    let listed: HashSet<&str> = first.iter().map(|f| f.provider_id.as_str()).collect();
    if known.iter().all(|(id, _)| listed.contains(id)) {
        return Ok(first);
    }
    let mut both = MailboxAdapter::list_folders(adapter, account).await?;
    let old = by_id(&first);
    let new = by_id(&both);
    let kept: HashMap<String, Vec<String>> = first
        .iter()
        .filter(|f| unmoved(f, &old, &new))
        .filter_map(|f| Some((f.provider_id.as_str().to_owned(), f.path.clone()?)))
        .collect();
    let missing: Vec<RemoteFolder> = first
        .iter()
        .filter(|f| !new.contains_key(f.provider_id.as_str()))
        .map(|f| RemoteFolder {
            path: None,
            ..f.clone()
        })
        .collect();
    both.extend(missing);
    for f in both.iter_mut().filter(|f| f.path.is_none()) {
        f.path = kept.get(f.provider_id.as_str()).cloned();
    }
    if both.is_empty() {
        return Err(ProviderError::new(ProviderErrorKind::Transient));
    }
    Ok(both)
}

fn by_id(list: &[RemoteFolder]) -> HashMap<&str, &RemoteFolder> {
    list.iter().map(|f| (f.provider_id.as_str(), f)).collect()
}

/// Whether `folder` of the list `old` and every folder above it have the same name and the same parent in the list
/// `new`, as far as `new` has them: then the path from `old` still tells where the folder is.
fn unmoved(
    folder: &RemoteFolder,
    old: &HashMap<&str, &RemoteFolder>,
    new: &HashMap<&str, &RemoteFolder>,
) -> bool {
    // A folder with a path has no more levels than that; the bound ends a cycle.
    let levels = folder.path.as_ref().map_or(0, Vec::len);
    std::iter::successors(Some(folder), |f| old.get(f.parent.as_deref()?).copied())
        .take(levels)
        .all(|f| {
            new.get(f.provider_id.as_str())
                .is_none_or(|n| n.name == f.name && n.parent == f.parent)
        })
}

/// Why an account could not be opened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectError {
    /// The credential is revoked or gone (OAuth grant withdrawn, vault row deleted): the user must reconnect.
    /// The worker cancels the account's scheduled sends (blueprint §8.5).
    Revoked,
    /// Anything else (network, provider, vault timeout): try again later.
    Unavailable(ProviderError),
}

impl fmt::Display for ConnectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Revoked => f.write_str("credential revoked"),
            Self::Unavailable(e) => write!(f, "provider unavailable: {e}"),
        }
    }
}

impl std::error::Error for ConnectError {}

impl From<ConnectError> for ProviderError {
    fn from(e: ConnectError) -> Self {
        match e {
            ConnectError::Revoked => {
                ProviderError::new(ProviderErrorKind::Unauthorized).from_source(ErrorSource::Vault)
            }
            ConnectError::Unavailable(p) => p,
        }
    }
}

/// Opens leased accounts at their provider.
pub trait Connector: Send + Sync + 'static {
    /// The adapter of one open account.
    type Adapter: MailboxAdapter + 'static;

    /// Connects `account` (TLS, SSRF guard and credential handling are the adapter's and the connection
    /// manager's).
    fn connect(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Self::Adapter, ConnectError>> + Send;
}

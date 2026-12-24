// SPDX-License-Identifier: AGPL-3.0-only
//! The worker composition root (P8.14; blueprint §5.6, §8.1–§8.5, ADR-0007; docs/architecture/sync.md
//! "Sync worker wiring").
//!
//! One worker process claims account leases ([`connection_manager::lease::LeaseManager`]) and drives every claimed
//! mailbox with the provider-sync pieces ([`process::Worker`] → [`account::AccountWorker`]):
//!
//! * **Folder map:** the provider's mailboxes → `PgSyncStore::sync_folders`, handed to the adapter.
//! * **Delta:** provider notices (IDLE / EventSource) or the poll interval are hints through `HintGate`;
//!   the engine is stepped until it is caught up; `ReconcilePolicy` takes a controlled snapshot on schedule
//!   and when the account is (re)taken.
//! * **Actions:** `mail.action` jobs of the account run through `run_batch` ([`actions`]).
//! * **User work first (P20.06):** actions and due sends run before, between and beside the background steps, and while
//!   the sync fails ([`account`]).
//! * **Backfill:** `sync.backfill` jobs step the staged backfill, its state kept in the job record ([`jobs`]).
//! * **Send hooks:** `recover` when the account is taken, `submit_one` for each due send, `pause_changed_drafts` with the
//!   draft keys the delta saw vanish, `cancel_scheduled` when the credential is revoked; the user is told through
//!   an `operation.updated` change event.
//!
//! Every write is fenced by the account lease; jobs of an account are claimed only behind that fence. Field keys
//! come from the deployment's root secrets ([`keys::FieldRoots`]).
//!
//! P8.22: [`adapters`] — the worker's port over `provider_imap::ImapAdapter` and `provider_jmap::JmapAdapter`;
//! [`production`] — the production [`connector::Connector`] (account row, preset servers, vault credential or OAuth
//! token); [`config`] — the `towhom-worker` process configuration.
//!
//! P8 review r1: [`routing`] — the same connector as the API process's provider port (one adapter that opens
//! every account on demand) for the streams, search, drafts and remote-content services.
//!
//! P10.12: [`decide`] — the decision engine client: classification of new mail (then push dispatch) and the
//! low-priority `box.rescore` jobs, run by each account worker given a [`decide::Decisions`].
//!
//! P17.15: [`metrics`] — the worker's metric producers (provider connections, sync, queue, errors) and its operator
//! scrape listener.

use std::fmt;

pub mod account;
pub mod actions;
pub mod adapters;
pub mod config;
pub mod connector;
pub mod decide;
pub mod jobs;
pub mod keys;
pub mod metrics;
mod offline;
pub mod process;
pub mod production;
pub mod routing;
pub mod vitals;

/// A worker failure. Carries codes only, never row content or provider text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerError {
    /// The account lease is gone (expired and taken over, or released): stop driving the account.
    LeaseLost,
    /// The provider failed.
    Provider(domain::error::ProviderErrorKind),
    /// The credential or the account row could not be read (vault, database, keys): nothing was tried at the provider.
    Vault,
    /// The credential is gone or its OAuth grant was withdrawn.
    Revoked,
    /// The database failed or returned something unreadable.
    Database,
    /// Field keys could not be derived, or a sealed value did not open.
    Keys,
    /// A bad argument.
    Invalid,
}

impl fmt::Display for WorkerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LeaseLost => f.write_str("account lease lost"),
            Self::Provider(k) => write!(f, "provider error {}", k.as_str()),
            Self::Vault => f.write_str("credential unavailable"),
            Self::Revoked => f.write_str("credential revoked"),
            Self::Database => f.write_str("database error"),
            Self::Keys => f.write_str("field keys unavailable"),
            Self::Invalid => f.write_str("invalid argument"),
        }
    }
}

impl std::error::Error for WorkerError {}

impl WorkerError {
    /// The account cannot sign in until its credential is renewed (P20.13, ADR-0033): nothing may try again.
    pub fn sign_in_refused(self) -> bool {
        matches!(
            self,
            Self::Revoked | Self::Provider(domain::error::ProviderErrorKind::Unauthorized)
        )
    }

    /// The provider, or the way to its credential, is down; it may heal by itself.
    pub fn outage(self) -> bool {
        !self.sign_in_refused() && matches!(self, Self::Provider(_) | Self::Vault)
    }
}

impl From<provider_core::ProviderError> for WorkerError {
    fn from(e: provider_core::ProviderError) -> Self {
        match e.source() {
            provider_core::ErrorSource::Vault if e.sign_in_refused() => Self::Revoked,
            provider_core::ErrorSource::Vault => Self::Vault,
            _ => Self::Provider(e.kind()),
        }
    }
}

impl From<sqlx::Error> for WorkerError {
    fn from(_: sqlx::Error) -> Self {
        Self::Database
    }
}

impl From<provider_sync::StoreError> for WorkerError {
    fn from(e: provider_sync::StoreError) -> Self {
        match e {
            provider_sync::StoreError::Fenced => Self::LeaseLost,
            provider_sync::StoreError::Conflict | provider_sync::StoreError::Unavailable => {
                Self::Database
            }
        }
    }
}

impl From<provider_sync::SyncError> for WorkerError {
    fn from(e: provider_sync::SyncError) -> Self {
        match e {
            provider_sync::SyncError::Provider(p) => p.into(),
            provider_sync::SyncError::Store(s) => s.into(),
            provider_sync::SyncError::Contract => {
                Self::Provider(domain::error::ProviderErrorKind::Permanent)
            }
        }
    }
}

impl From<provider_sync::send::SendError> for WorkerError {
    fn from(e: provider_sync::send::SendError) -> Self {
        match e {
            provider_sync::send::SendError::Provider(p) => p.into(),
            provider_sync::send::SendError::Fenced => Self::LeaseLost,
            _ => Self::Database,
        }
    }
}

impl From<connection_manager::lease::LeaseError> for WorkerError {
    fn from(e: connection_manager::lease::LeaseError) -> Self {
        match e {
            connection_manager::lease::LeaseError::Lost => Self::LeaseLost,
            connection_manager::lease::LeaseError::Invalid => Self::Invalid,
            _ => Self::Database,
        }
    }
}

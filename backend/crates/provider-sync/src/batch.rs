// SPDX-License-Identifier: AGPL-3.0-only
//! Per-mailbox batch actions (P8.07; blueprint §3.4 "batch actions are split per mailbox, respect
//! provider limits and show partial success"; `.claude/rules/sync-send.md`: per-account order).
//!
//! A batch over messages of several accounts is split into per-account chunks of at most the
//! provider's limit ([`split_per_mailbox`]); each account's commands keep their order and never mix
//! with another account's. [`run_batch`] applies the chunks and reports one [`ItemOutcome`] per input:
//!
//! * an account-level failure (`rate_limited`, `transient`, `unauthorized`) defers the rest of that
//!   account's items (with the provider's `Retry-After`) — other accounts go on;
//! * an item-level failure (`not_found`, `conflict`, `unsupported`, …) fails that item only;
//! * commands are desired state, so a deferred item is safe to send again later;
//! * an applied move carries the message's new key, when the provider named it: the caller stores it (P20.10).

use domain::error::ProviderErrorKind;
use provider_core::{AccountRef, ProviderAdapter, ProviderCommand, ProviderError, ProviderKey};

/// One per-account chunk: input indices, in input order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MailboxChunk {
    /// The account.
    pub account: AccountRef,
    /// Indices into the input.
    pub items: Vec<usize>,
}

/// Splits `commands` per account (accounts in first-seen order) into chunks of at most `max_per_chunk`
/// (at least 1) items.
pub fn split_per_mailbox(commands: &[ProviderCommand], max_per_chunk: usize) -> Vec<MailboxChunk> {
    let max = max_per_chunk.max(1);
    let mut accounts: Vec<(AccountRef, Vec<usize>)> = Vec::new();
    for (i, c) in commands.iter().enumerate() {
        let account = *c.target.account();
        match accounts.iter_mut().find(|(a, _)| *a == account) {
            Some((_, items)) => items.push(i),
            None => accounts.push((account, vec![i])),
        }
    }
    accounts
        .into_iter()
        .flat_map(|(account, items)| {
            items
                .chunks(max)
                .map(|c| MailboxChunk {
                    account,
                    items: c.to_vec(),
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// The outcome of one batch item.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ItemOutcome {
    /// Applied at the provider.
    Applied {
        /// The key the message has now, when the action moved it and the provider said where to.
        new_key: Option<ProviderKey>,
    },
    /// The provider was already in the desired state.
    AlreadyInState,
    /// This item failed (no automatic retry).
    Failed(ProviderErrorKind),
    /// Not attempted: the account failed earlier in the batch with this account-level error; send again after its
    /// `Retry-After`, or, when the sign-in was refused ([`ProviderError::sign_in_refused`]), with a new credential.
    Deferred(ProviderError),
}

/// The batch result, one outcome per input item (same order).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BatchReport {
    /// Outcomes by input index.
    pub outcomes: Vec<ItemOutcome>,
}

impl BatchReport {
    /// Items applied or already in state.
    pub fn succeeded(&self) -> usize {
        self.outcomes
            .iter()
            .filter(|o| matches!(o, ItemOutcome::Applied { .. } | ItemOutcome::AlreadyInState))
            .count()
    }

    /// `true` when some but not all items succeeded.
    pub fn partial(&self) -> bool {
        let ok = self.succeeded();
        ok > 0 && ok < self.outcomes.len()
    }
}

fn account_level(kind: ProviderErrorKind) -> bool {
    matches!(
        kind,
        ProviderErrorKind::RateLimited
            | ProviderErrorKind::Transient
            | ProviderErrorKind::Unauthorized
    )
}

/// Applies `commands` per mailbox in chunks of at most `max_per_chunk`.
pub async fn run_batch<P>(
    adapter: &P,
    commands: &[ProviderCommand],
    max_per_chunk: usize,
) -> BatchReport
where
    P: ProviderAdapter + Sync,
{
    let mut outcomes: Vec<Option<ItemOutcome>> = vec![None; commands.len()];
    let mut stopped: Vec<(AccountRef, ProviderError)> = Vec::new();
    for chunk in split_per_mailbox(commands, max_per_chunk) {
        for i in chunk.items {
            if let Some((_, e)) = stopped.iter().find(|(a, _)| *a == chunk.account) {
                outcomes[i] = Some(ItemOutcome::Deferred(*e));
                continue;
            }
            outcomes[i] = Some(match adapter.apply(&commands[i]).await {
                Ok(o) if o.applied => ItemOutcome::Applied { new_key: o.new_key },
                Ok(_) => ItemOutcome::AlreadyInState,
                Err(e) if account_level(e.kind()) => {
                    stopped.push((chunk.account, e));
                    ItemOutcome::Deferred(e)
                }
                Err(e) => ItemOutcome::Failed(e.kind()),
            });
        }
    }
    BatchReport {
        outcomes: outcomes
            .into_iter()
            .map(|o| o.unwrap_or(ItemOutcome::Failed(ProviderErrorKind::Permanent)))
            .collect(),
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
//! Per-account and per-provider connection limits (P8.03; ADR-0007; docs/architecture/providers.md).
//!
//! Every provider connection a worker opens (IMAP session, JMAP request or EventSource) holds a [`Permit`] from the
//! worker's [`ConnectionLimiter`]. A permit is refused when the account already uses its preset's bound
//! ([`account_cap`]) or the provider already uses the worker's per-provider bound; dropping the permit gives the
//! slot back. Per-provider bounds are deployment configuration: no provider publishes one, so none is invented here.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use domain::id::MailboxAccountId;
use provider_presets::{PresetLimits, Protocol};

/// Concurrent provider connections one account may hold: the preset's IMAP bound for IMAP; for JMAP the preset's
/// concurrent-request bound, else the session's `maxConcurrentRequests`, else 1. Never 0.
pub fn account_cap(limits: &PresetLimits, protocol: Protocol, session_max: Option<u16>) -> u16 {
    let cap = match protocol {
        Protocol::Imap => limits.imap_connections.value,
        Protocol::Jmap => limits
            .jmap_concurrent_requests
            .map(|l| l.value)
            .or(session_max)
            .unwrap_or(1),
    };
    cap.max(1)
}

/// Why no connection slot was given.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LimitError {
    /// The account already holds as many connections as its cap allows.
    AccountFull,
    /// The worker already holds as many connections to this provider as configured.
    ProviderFull,
}

impl fmt::Display for LimitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::AccountFull => "account connection limit reached",
            Self::ProviderFull => "provider connection limit reached",
        })
    }
}

impl std::error::Error for LimitError {}

#[derive(Debug, Default)]
struct State {
    accounts: HashMap<MailboxAccountId, u16>,
    providers: HashMap<String, u32>,
}

#[derive(Debug)]
struct Inner {
    provider_caps: HashMap<String, u32>,
    default_provider_cap: u32,
    state: Mutex<State>,
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        // A panic while holding the lock cannot leave counts half-written (each update is one statement).
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// The connection slots of one worker process. Cheap to clone (shared state).
#[derive(Clone, Debug)]
pub struct ConnectionLimiter {
    inner: Arc<Inner>,
}

impl ConnectionLimiter {
    /// A limiter where every provider gets `default_provider_cap` slots unless [`with_provider_cap`] says otherwise.
    ///
    /// [`with_provider_cap`]: Self::with_provider_cap
    pub fn new(default_provider_cap: u32) -> Self {
        Self {
            inner: Arc::new(Inner {
                provider_caps: HashMap::new(),
                default_provider_cap,
                state: Mutex::default(),
            }),
        }
    }

    /// The same limiter with `cap` slots for `provider` (a preset key). Call before handing out permits.
    pub fn with_provider_cap(self, provider: &str, cap: u32) -> Self {
        let mut caps = self.inner.provider_caps.clone();
        caps.insert(provider.to_owned(), cap);
        Self {
            inner: Arc::new(Inner {
                provider_caps: caps,
                default_provider_cap: self.inner.default_provider_cap,
                state: Mutex::default(),
            }),
        }
    }

    fn provider_cap(&self, provider: &str) -> u32 {
        self.inner
            .provider_caps
            .get(provider)
            .copied()
            .unwrap_or(self.inner.default_provider_cap)
    }

    /// Takes one connection slot for `account` at `provider`, or says which bound is full.
    pub fn try_acquire(
        &self,
        provider: &str,
        account: MailboxAccountId,
        account_cap: u16,
    ) -> Result<Permit, LimitError> {
        let provider_cap = self.provider_cap(provider);
        let mut st = self.inner.lock();
        let used_account = st.accounts.get(&account).copied().unwrap_or(0);
        if used_account >= account_cap {
            return Err(LimitError::AccountFull);
        }
        let used_provider = st.providers.get(provider).copied().unwrap_or(0);
        if used_provider >= provider_cap {
            return Err(LimitError::ProviderFull);
        }
        st.accounts.insert(account, used_account + 1);
        st.providers.insert(provider.to_owned(), used_provider + 1);
        Ok(Permit {
            inner: Arc::clone(&self.inner),
            provider: provider.to_owned(),
            account,
        })
    }

    /// Connections `account` holds now.
    pub fn account_in_use(&self, account: MailboxAccountId) -> u16 {
        self.inner
            .lock()
            .accounts
            .get(&account)
            .copied()
            .unwrap_or(0)
    }

    /// Connections to `provider` held now.
    pub fn provider_in_use(&self, provider: &str) -> u32 {
        self.inner
            .lock()
            .providers
            .get(provider)
            .copied()
            .unwrap_or(0)
    }
}

/// One held connection slot; dropping it frees the slot.
pub struct Permit {
    inner: Arc<Inner>,
    provider: String,
    account: MailboxAccountId,
}

impl fmt::Debug for Permit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Permit")
            .field("provider", &self.provider)
            .field("account", &self.account)
            .finish()
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut st = self.inner.lock();
        if let Some(n) = st.accounts.get_mut(&self.account) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                st.accounts.remove(&self.account);
            }
        }
        if let Some(n) = st.providers.get_mut(&self.provider) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                st.providers.remove(&self.provider);
            }
        }
    }
}

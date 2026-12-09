// SPDX-License-Identifier: AGPL-3.0-only
//! The request quota (P5.13; blueprint §13.1–13.2, ADR-0011, I-11).
//!
//! One quota system for every surface: the shared service layer calls [`Quota::check`] once per request with
//! every subject the request touches — its organization, its user (or agent) and, for mailbox work, the mailbox
//! account. A request passes only when **every** subject is inside its limit; a refused request consumes nothing,
//! so a caller held back by one subject does not burn the budget of the others.
//!
//! * **Limits** are per subject kind ([`QuotaConfig`]): `requests` per `window_ms` (fixed window starting at the
//!   subject's first request). `None` = no limit for that kind. Plan-based limits are **[TBD]**
//!   (docs/reference/open-items.md); nothing here invents a number — [`QuotaConfig::unlimited`] is the default
//!   and an operator sets limits explicitly.
//! * **Refusal** is [`Exceeded`] with the seconds until the window resets (`Retry-After`, 429 `rate_limited`).
//! * **Memory** is bounded: expired windows are dropped once the table holds [`MAX_TRACKED`] subjects; if every
//!   window is still live, the oldest window is evicted (its subject starts a fresh window — the limiter errs on
//!   availability, never on blocking an unrelated tenant).
//! * **Scope**: per API process. A shared counter for horizontally scaled processes (PostgreSQL or the optional
//!   Redis cache, blueprint §5.6) replaces the table behind the same interface later; the API is unchanged.
//!
//! Sans-IO: the caller passes the time, so tests are deterministic.

use std::collections::HashMap;
use std::sync::Mutex;

use domain::id::{MailboxAccountId, OrganizationId, UserId, Uuid};

/// Most subjects tracked at once before expired windows are dropped.
pub const MAX_TRACKED: usize = 100_000;

/// Who a request is counted against.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Subject {
    /// The request's organization.
    Organization(OrganizationId),
    /// The acting user.
    User(UserId),
    /// The acting agent grant (REST/MCP agents, P14).
    Agent(Uuid),
    /// A mailbox account the request works on.
    Mailbox(MailboxAccountId),
}

impl Subject {
    /// Stable kind code (logs, error detail).
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Organization(_) => "organization",
            Self::User(_) => "user",
            Self::Agent(_) => "agent",
            Self::Mailbox(_) => "mailbox",
        }
    }
}

/// `requests` per `window_ms`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limit {
    /// Requests allowed per window (`0` refuses everything).
    pub requests: u32,
    /// Window length in milliseconds (`> 0`).
    pub window_ms: u64,
}

/// The limit of each subject kind; `None` = unlimited.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct QuotaConfig {
    /// Per organization.
    pub organization: Option<Limit>,
    /// Per user.
    pub user: Option<Limit>,
    /// Per agent grant.
    pub agent: Option<Limit>,
    /// Per mailbox account.
    pub mailbox: Option<Limit>,
}

impl QuotaConfig {
    /// No limits (the default until plan limits are decided; open item).
    pub fn unlimited() -> Self {
        Self::default()
    }

    fn limit(&self, subject: &Subject) -> Option<Limit> {
        match subject {
            Subject::Organization(_) => self.organization,
            Subject::User(_) => self.user,
            Subject::Agent(_) => self.agent,
            Subject::Mailbox(_) => self.mailbox,
        }
        .map(|l| Limit {
            requests: l.requests,
            window_ms: l.window_ms.max(1),
        })
    }
}

/// A refused request: which subject kind is over its limit and when to retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Exceeded {
    /// Kind of the subject over its limit.
    pub subject: &'static str,
    /// Whole seconds until its window resets (`Retry-After`, at least 1).
    pub retry_after_s: u64,
}

#[derive(Clone, Copy, Debug)]
struct Window {
    start_ms: u64,
    used: u32,
}

/// The process-wide quota table.
#[derive(Debug, Default)]
pub struct Quota {
    config: QuotaConfig,
    windows: Mutex<HashMap<Subject, Window>>,
}

impl Quota {
    /// A quota with `config`.
    pub fn new(config: QuotaConfig) -> Self {
        Quota {
            config,
            windows: Mutex::new(HashMap::new()),
        }
    }

    /// Counts one request against every subject in `subjects`, or refuses it without counting anything.
    pub fn check(&self, subjects: &[Subject], now_ms: u64) -> Result<(), Exceeded> {
        let mut windows = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        let mut worst: Option<Exceeded> = None;
        for s in subjects {
            let Some(limit) = self.config.limit(s) else {
                continue;
            };
            let used = match windows.get(s) {
                Some(w) if now_ms < w.start_ms.saturating_add(limit.window_ms) => w.used,
                _ => 0,
            };
            if used >= limit.requests {
                let start = windows.get(s).map_or(now_ms, |w| w.start_ms);
                let reset = start.saturating_add(limit.window_ms);
                let retry_after_s = reset.saturating_sub(now_ms).div_ceil(1000).max(1);
                if worst.is_none_or(|w| retry_after_s > w.retry_after_s) {
                    worst = Some(Exceeded {
                        subject: s.kind(),
                        retry_after_s,
                    });
                }
            }
        }
        if let Some(e) = worst {
            return Err(e);
        }
        for s in subjects {
            let Some(limit) = self.config.limit(s) else {
                continue;
            };
            if windows.len() >= MAX_TRACKED && !windows.contains_key(s) {
                self.make_room(&mut windows, now_ms);
            }
            let w = windows.entry(*s).or_insert(Window {
                start_ms: now_ms,
                used: 0,
            });
            if now_ms >= w.start_ms.saturating_add(limit.window_ms) {
                *w = Window {
                    start_ms: now_ms,
                    used: 0,
                };
            }
            w.used += 1;
        }
        Ok(())
    }

    /// Subjects currently tracked (tests, metrics).
    pub fn tracked(&self) -> usize {
        self.windows.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    fn make_room(&self, windows: &mut HashMap<Subject, Window>, now_ms: u64) {
        let config = self.config;
        windows.retain(|s, w| {
            config
                .limit(s)
                .is_some_and(|l| now_ms < w.start_ms.saturating_add(l.window_ms))
        });
        if windows.len() >= MAX_TRACKED
            && let Some(oldest) = windows
                .iter()
                .min_by_key(|(_, w)| w.start_ms)
                .map(|(s, _)| *s)
        {
            windows.remove(&oldest);
        }
    }
}

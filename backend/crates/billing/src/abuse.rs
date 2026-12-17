// SPDX-License-Identifier: AGPL-3.0-only
//! Free-tier abuse controls (P15.07; blueprint §14.1 "Free-tier abuse / spam: verified account, connection
//! quotas, risk checks, per-user send limits, burst controls", ADR-0012).
//!
//! * **Config only.** The amounts are **[TBD]** (docs/reference/open-items.md): nothing here ships a number.
//!   [`AbuseConfig::off`] is the default; the operator of the official cloud sets the plans the controls apply to
//!   and each control explicitly ([`AbuseConfig::from_json`]).
//! * **Free tier.** The controls apply only when the organization's resolved plan ([`Entitlements::plan`]) is one
//!   the configuration names; a paid plan is never held back by them.
//! * **Controls.** Before a mailbox connection attempt or a send: the account must be verified (when required) and
//!   not under a risk hold (the caller's risk checks set it); connection attempts per user, sends per user and a
//!   short send burst window are fixed windows counted per user. A refused attempt consumes nothing; the refusal
//!   carries the seconds until the blocking window resets (`Retry-After`).
//! * **Self-hosted.** No feature or usage limits (ADR-0012): [`AbuseGuard::new`] refuses any configuration but
//!   [`AbuseConfig::off`] on a self-hosted instance.
//! * **Memory** is bounded like the request quota: expired windows are dropped once [`MAX_TRACKED`] windows are
//!   held; if all are live the oldest is evicted (errs on availability). Per process, sans-IO (the caller passes
//!   the time).

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;

use domain::id::UserId;
use serde::Deserialize;

use crate::deployment::Deployment;
use crate::entitlements::Entitlements;
use crate::quota::Limit;

/// Most per-user windows tracked at once.
pub const MAX_TRACKED: usize = 100_000;

/// What the actor is about to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AbuseAction {
    /// Connect (or re-connect) a mailbox: one connection attempt.
    ConnectMailbox,
    /// Send one message.
    Send,
}

/// The acting user and what the backend knows about the account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Actor {
    /// The user.
    pub user: UserId,
    /// The product account is verified.
    pub verified: bool,
    /// A risk check holds the account.
    pub risk_hold: bool,
}

/// Why an attempt was refused (nothing was counted).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The account is not verified.
    UnverifiedAccount,
    /// A risk check holds the account.
    RiskHold,
    /// Too many mailbox connection attempts.
    ConnectionQuota {
        /// Seconds until the window resets (at least 1).
        retry_after_s: u64,
    },
    /// The per-user send limit is reached.
    SendLimit {
        /// Seconds until the window resets (at least 1).
        retry_after_s: u64,
    },
    /// Too many sends in the burst window.
    SendBurst {
        /// Seconds until the window resets (at least 1).
        retry_after_s: u64,
    },
}

impl Refusal {
    /// Stable code.
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnverifiedAccount => "unverified_account",
            Self::RiskHold => "risk_hold",
            Self::ConnectionQuota { .. } => "connection_quota",
            Self::SendLimit { .. } => "send_limit",
            Self::SendBurst { .. } => "send_burst",
        }
    }

    /// `Retry-After` seconds for a window refusal; `None` when waiting does not help.
    pub fn retry_after_s(&self) -> Option<u64> {
        match self {
            Self::UnverifiedAccount | Self::RiskHold => None,
            Self::ConnectionQuota { retry_after_s }
            | Self::SendLimit { retry_after_s }
            | Self::SendBurst { retry_after_s } => Some(*retry_after_s),
        }
    }
}

/// An abuse configuration error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AbuseConfigError {
    /// Not JSON, an unknown field, a zero count or window, a bad plan ID, or controls without plans.
    InvalidDocument,
    /// Abuse controls configured on a self-hosted instance.
    SelfHostedLimits,
}

impl fmt::Display for AbuseConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidDocument => "invalid_document",
            Self::SelfHostedLimits => "self_hosted_limits",
        })
    }
}

impl std::error::Error for AbuseConfigError {}

/// The free-tier abuse controls of an instance.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AbuseConfig {
    /// Plan IDs the controls apply to.
    pub plans: Vec<String>,
    /// Refuse an unverified account.
    pub require_verified_account: bool,
    /// Mailbox connection attempts per user.
    pub connection_attempts: Option<Limit>,
    /// Sends per user.
    pub sends: Option<Limit>,
    /// Sends per user in a short burst window.
    pub send_burst: Option<Limit>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WindowDoc {
    count: u32,
    window_s: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConfigDoc {
    #[serde(default)]
    plans: Vec<String>,
    #[serde(default)]
    require_verified_account: bool,
    connection_attempts: Option<WindowDoc>,
    sends: Option<WindowDoc>,
    send_burst: Option<WindowDoc>,
}

fn window(doc: Option<WindowDoc>) -> Result<Option<Limit>, AbuseConfigError> {
    doc.map(|w| {
        if w.count == 0 || w.window_s == 0 {
            return Err(AbuseConfigError::InvalidDocument);
        }
        Ok(Limit {
            requests: w.count,
            window_ms: w
                .window_s
                .checked_mul(1000)
                .ok_or(AbuseConfigError::InvalidDocument)?,
        })
    })
    .transpose()
}

fn plan_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

impl AbuseConfig {
    /// No controls (the default; amounts are [TBD]).
    pub fn off() -> Self {
        Self::default()
    }

    /// Whether no control is enabled.
    pub fn is_off(&self) -> bool {
        !self.require_verified_account
            && self.connection_attempts.is_none()
            && self.sends.is_none()
            && self.send_burst.is_none()
    }

    /// Parses and validates a configuration document: `plans`, `require_verified_account` and the windows
    /// `connection_attempts` / `sends` / `send_burst` as `{"count": n, "window_s": s}` (all optional; zero counts
    /// and windows refused; controls without plans refused, since they would silently do nothing).
    pub fn from_json(document: &str) -> Result<Self, AbuseConfigError> {
        let doc: ConfigDoc =
            serde_json::from_str(document).map_err(|_| AbuseConfigError::InvalidDocument)?;
        if !doc.plans.iter().all(|p| plan_id_ok(p)) {
            return Err(AbuseConfigError::InvalidDocument);
        }
        let config = AbuseConfig {
            plans: doc.plans,
            require_verified_account: doc.require_verified_account,
            connection_attempts: window(doc.connection_attempts)?,
            sends: window(doc.sends)?,
            send_burst: window(doc.send_burst)?,
        };
        if !config.is_off() && config.plans.is_empty() {
            return Err(AbuseConfigError::InvalidDocument);
        }
        Ok(config)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Counter {
    Connections,
    Sends,
    Burst,
}

#[derive(Clone, Copy, Debug)]
struct Window {
    start_ms: u64,
    used: u32,
}

/// The process-wide abuse guard.
#[derive(Debug)]
pub struct AbuseGuard {
    config: AbuseConfig,
    windows: Mutex<HashMap<(UserId, Counter), Window>>,
}

impl AbuseGuard {
    /// A guard for `deployment` with `config`; a self-hosted instance accepts only [`AbuseConfig::off`].
    pub fn new(deployment: Deployment, config: AbuseConfig) -> Result<Self, AbuseConfigError> {
        if deployment == Deployment::SelfHosted && !config.is_off() {
            return Err(AbuseConfigError::SelfHostedLimits);
        }
        Ok(AbuseGuard {
            config,
            windows: Mutex::new(HashMap::new()),
        })
    }

    /// A guard with no control (the default of every instance; valid on any deployment).
    pub fn off() -> Self {
        AbuseGuard {
            config: AbuseConfig::off(),
            windows: Mutex::new(HashMap::new()),
        }
    }

    /// Whether no control is enabled (the guard never refuses; callers may skip reading the signals).
    pub fn is_off(&self) -> bool {
        self.config.is_off()
    }

    /// Whether the controls bind an organization on `plan` (P15.08: the signals are read only then).
    pub fn applies_to(&self, plan: &str) -> bool {
        !self.config.is_off() && self.config.plans.iter().any(|p| p == plan)
    }

    fn limit(&self, counter: Counter) -> Option<Limit> {
        match counter {
            Counter::Connections => self.config.connection_attempts,
            Counter::Sends => self.config.sends,
            Counter::Burst => self.config.send_burst,
        }
    }

    /// Checks one attempt of `actor` (organization plan `entitlements`) at `now_ms` and counts it, or refuses it
    /// without counting anything.
    pub fn check(
        &self,
        entitlements: &Entitlements,
        actor: &Actor,
        action: AbuseAction,
        now_ms: u64,
    ) -> Result<(), Refusal> {
        if !self.applies_to(&entitlements.plan) {
            return Ok(());
        }
        if self.config.require_verified_account && !actor.verified {
            return Err(Refusal::UnverifiedAccount);
        }
        if actor.risk_hold {
            return Err(Refusal::RiskHold);
        }
        let counters: &[Counter] = match action {
            AbuseAction::ConnectMailbox => &[Counter::Connections],
            AbuseAction::Send => &[Counter::Sends, Counter::Burst],
        };
        let mut windows = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        let mut worst: Option<(Counter, u64)> = None;
        for &c in counters {
            let Some(limit) = self.limit(c) else { continue };
            let Some(w) = windows.get(&(actor.user, c)) else {
                continue;
            };
            let reset = w.start_ms.saturating_add(limit.window_ms);
            if now_ms < reset && w.used >= limit.requests {
                let retry = reset.saturating_sub(now_ms).div_ceil(1000).max(1);
                if worst.is_none_or(|(_, r)| retry > r) {
                    worst = Some((c, retry));
                }
            }
        }
        if let Some((c, retry_after_s)) = worst {
            return Err(match c {
                Counter::Connections => Refusal::ConnectionQuota { retry_after_s },
                Counter::Sends => Refusal::SendLimit { retry_after_s },
                Counter::Burst => Refusal::SendBurst { retry_after_s },
            });
        }
        for &c in counters {
            let Some(limit) = self.limit(c) else { continue };
            let key = (actor.user, c);
            if windows.len() >= MAX_TRACKED && !windows.contains_key(&key) {
                self.make_room(&mut windows, now_ms);
            }
            let w = windows.entry(key).or_insert(Window {
                start_ms: now_ms,
                used: 0,
            });
            if now_ms >= w.start_ms.saturating_add(limit.window_ms) {
                *w = Window {
                    start_ms: now_ms,
                    used: 0,
                };
            }
            w.used = w.used.saturating_add(1);
        }
        Ok(())
    }

    fn make_room(&self, windows: &mut HashMap<(UserId, Counter), Window>, now_ms: u64) {
        windows.retain(|(_, c), w| {
            self.limit(*c)
                .is_some_and(|l| now_ms < w.start_ms.saturating_add(l.window_ms))
        });
        if windows.len() >= MAX_TRACKED
            && let Some(oldest) = windows
                .iter()
                .min_by_key(|(_, w)| w.start_ms)
                .map(|(k, _)| *k)
        {
            windows.remove(&oldest);
        }
    }
}

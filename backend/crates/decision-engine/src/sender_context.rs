// SPDX-License-Identifier: AGPL-3.0-only
//! Decayed per-user `sender_context` (P9.01; docs/architecture/decision-engine.md "Personalization without rules").
//!
//! The aggregate holds what the `sender_context` row stores (no body, no subject, no address: the row is keyed by
//! `sender_lookup_hash`): the lifetime reply count, when the user last wrote to the sender, and exponentially decayed
//! counters of the user's replies and of mail received from the sender. It reaches the model only as coarse facts
//! ([`SenderContextFacts`]) in the serialized state; nothing here boosts, penalizes or routes. Opening a message is
//! not an input (blueprint §10.4).

use serde::{Deserialize, Serialize};

/// Half-life of the decayed counters, in days. An engineering default ([DESIGN]): it sets what "recent" means in
/// the state; it is not tuned on user mail and changes only with the model's preprocessing version.
pub const REPLY_HALF_LIFE_DAYS: f64 = 30.0;

const DAY_SECONDS: f64 = 86_400.0;
const COUNTERS_VERSION: u32 = 1;

/// Decay factor for an age in seconds (`2^(-age / half-life)`); a negative age (clock skew) does not grow values.
fn decay(age_seconds: i64) -> f64 {
    if age_seconds <= 0 {
        return 1.0;
    }
    (-(age_seconds as f64) / (REPLY_HALF_LIFE_DAYS * DAY_SECONDS)).exp2()
}

/// Exponentially decayed counters, valued at `as_of` (Unix seconds). Stored as the `decayed_counters` JSON object.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct DecayedCounters {
    /// Format version of the stored object.
    #[serde(rename = "v")]
    version: u32,
    /// Time the values refer to.
    pub as_of: i64,
    /// Decayed count of the user's replies to the sender.
    pub replies: f64,
    /// Decayed count of messages received from the sender.
    pub received: f64,
}

impl DecayedCounters {
    fn advance(&mut self, at: i64) {
        if at > self.as_of {
            let f = decay(at - self.as_of);
            self.replies *= f;
            self.received *= f;
            self.as_of = at;
        }
    }

    fn observe(&mut self, at: i64, reply: bool) {
        self.version = COUNTERS_VERSION;
        if self.replies == 0.0 && self.received == 0.0 {
            self.as_of = at;
        }
        self.advance(at);
        // After `advance`, `at <= as_of`: an older observation enters already decayed to `as_of`.
        let w = decay(self.as_of - at);
        if reply {
            self.replies += w;
        } else {
            self.received += w;
        }
    }

    /// Decayed reply count at `now`.
    pub fn replies_at(&self, now: i64) -> f64 {
        self.replies * decay(now - self.as_of)
    }

    /// Decayed received count at `now`.
    pub fn received_at(&self, now: i64) -> f64 {
        self.received * decay(now - self.as_of)
    }

    /// The stored JSON object.
    pub fn to_json(&self) -> String {
        let mut out = self.clone();
        out.version = COUNTERS_VERSION;
        serde_json::to_string(&out).unwrap_or_else(|_| "{}".to_string())
    }

    /// Parses a stored object; `None` for an unknown version, a missing field, or a negative or non-finite value.
    pub fn from_json(json: &str) -> Option<Self> {
        let c: Self = serde_json::from_str(json).ok()?;
        let valid = |v: f64| v.is_finite() && v >= 0.0;
        (c.version == COUNTERS_VERSION && valid(c.replies) && valid(c.received)).then_some(c)
    }
}

/// Per-user statistics about one sender (one `sender_context` row).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SenderContext {
    /// Lifetime count of the user's replies to the sender.
    pub reply_count: u32,
    /// When the user last wrote to the sender (Unix seconds). Mail received from the sender is not contact.
    pub last_contact_at: Option<i64>,
    /// Decayed counters.
    pub counters: DecayedCounters,
}

impl SenderContext {
    /// The user sent a reply (or a new message) to the sender at `at`.
    pub fn observe_reply(&mut self, at: i64) {
        self.reply_count = self.reply_count.saturating_add(1);
        self.last_contact_at = Some(self.last_contact_at.map_or(at, |t| t.max(at)));
        self.counters.observe(at, true);
    }

    /// A message from the sender arrived at `at`.
    pub fn observe_received(&mut self, at: i64) {
        self.counters.observe(at, false);
    }

    /// Clears every statistic (user reset, blueprint §10.4).
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// The facts the serialized state carries, valued at `now`.
    pub fn facts(&self, now: i64) -> SenderContextFacts {
        SenderContextFacts {
            replied_before: self.reply_count > 0,
            replies_total: RepliesTotal::of(self.reply_count),
            recent_replies: Level::of(self.counters.replies_at(now)),
            recent_received: Level::of(self.counters.received_at(now)),
            last_contact: LastContact::since(self.last_contact_at, now),
        }
    }
}

/// Coarse sender facts for the state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct SenderContextFacts {
    /// The user has replied to this sender before.
    pub replied_before: bool,
    /// Lifetime replies, bucketed.
    pub replies_total: RepliesTotal,
    /// Decayed replies, bucketed.
    pub recent_replies: Level,
    /// Decayed received messages, bucketed.
    pub recent_received: Level,
    /// Age of the user's last message to the sender, bucketed.
    pub last_contact: LastContact,
}

/// Lifetime reply count bucket: `0 | 1 | 2-5 | 6-20 | 21+`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum RepliesTotal {
    /// 0.
    #[default]
    Zero,
    /// 1.
    One,
    /// 2–5.
    Few,
    /// 6–20.
    Many,
    /// 21 or more.
    Lots,
}

impl RepliesTotal {
    /// Bucket of `n`.
    pub fn of(n: u32) -> Self {
        match n {
            0 => Self::Zero,
            1 => Self::One,
            2..=5 => Self::Few,
            6..=20 => Self::Many,
            _ => Self::Lots,
        }
    }

    /// State token.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Zero => "0",
            Self::One => "1",
            Self::Few => "2-5",
            Self::Many => "6-20",
            Self::Lots => "21+",
        }
    }
}

/// Decayed counter bucket: `none < 0.25 ≤ low < 1.5 ≤ medium < 5 ≤ high`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Level {
    /// Below 0.25.
    #[default]
    None,
    /// 0.25 to below 1.5.
    Low,
    /// 1.5 to below 5.
    Medium,
    /// 5 or more.
    High,
}

impl Level {
    /// Bucket of a decayed value.
    pub fn of(v: f64) -> Self {
        if v >= 5.0 {
            Self::High
        } else if v >= 1.5 {
            Self::Medium
        } else if v >= 0.25 {
            Self::Low
        } else {
            Self::None
        }
    }

    /// State token.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

/// Age bucket of the last contact: `day < 1 d ≤ week < 7 d ≤ month < 30 d ≤ quarter < 90 d ≤ year < 365 d ≤ older`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum LastContact {
    /// Never.
    #[default]
    Never,
    /// Less than a day.
    Day,
    /// Less than 7 days.
    Week,
    /// Less than 30 days.
    Month,
    /// Less than 90 days.
    Quarter,
    /// Less than 365 days.
    Year,
    /// 365 days or more.
    Older,
}

impl LastContact {
    /// Bucket of `at` relative to `now`; a future `at` (clock skew) is the most recent bucket.
    pub fn since(at: Option<i64>, now: i64) -> Self {
        let Some(at) = at else { return Self::Never };
        let days = (now - at).max(0) / 86_400;
        match days {
            0 => Self::Day,
            1..=6 => Self::Week,
            7..=29 => Self::Month,
            30..=89 => Self::Quarter,
            90..=364 => Self::Year,
            _ => Self::Older,
        }
    }

    /// State token.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Never => "never",
            Self::Day => "day",
            Self::Week => "week",
            Self::Month => "month",
            Self::Quarter => "quarter",
            Self::Year => "year",
            Self::Older => "older",
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
//! Per-provider circuit breakers (P8.03; ADR-0007 "circuit breakers isolate provider outages").
//!
//! Only outage signals count against a provider: [`ProviderErrorKind::Transient`] (drop, timeout, 5xx) and
//! [`ProviderErrorKind::RateLimited`]. Account-level answers (bad credentials, permission, not found …) prove the
//! provider is reachable and count as healthy. After `failure_threshold` consecutive outage signals the breaker
//! opens: no new connection to that provider until the open period ends; then one probe is let through
//! (half-open). A healthy probe closes it; a failed probe reopens it for twice as long (up to `max_open_ms`).
//! Times are Unix ms passed in by the caller. Thresholds are engineering defaults, not measured targets.

use std::collections::HashMap;

use domain::error::ProviderErrorKind;

/// Breaker tuning.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BreakerConfig {
    /// Consecutive outage signals that open the breaker.
    pub failure_threshold: u32,
    /// First open period (ms).
    pub open_ms: u64,
    /// Longest open period after repeated failed probes (ms).
    pub max_open_ms: u64,
}

impl Default for BreakerConfig {
    fn default() -> Self {
        Self {
            failure_threshold: 5,
            open_ms: 30_000,
            max_open_ms: 10 * 60_000,
        }
    }
}

/// Where a breaker stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BreakerState {
    /// Connections allowed.
    Closed,
    /// No connections until `until_ms`.
    Open {
        /// End of the open period (Unix ms).
        until_ms: i64,
    },
    /// One probe allowed; its outcome decides.
    HalfOpen,
}

/// Whether an outcome is an outage signal for the provider as a whole.
pub fn is_outage(kind: ProviderErrorKind) -> bool {
    matches!(
        kind,
        ProviderErrorKind::Transient | ProviderErrorKind::RateLimited
    )
}

/// The breaker of one provider.
#[derive(Clone, Debug)]
pub struct CircuitBreaker {
    config: BreakerConfig,
    state: BreakerState,
    consecutive: u32,
    trips: u32,
    probe_in_flight: bool,
}

impl CircuitBreaker {
    /// A closed breaker.
    pub fn new(config: BreakerConfig) -> Self {
        Self {
            config,
            state: BreakerState::Closed,
            consecutive: 0,
            trips: 0,
            probe_in_flight: false,
        }
    }

    /// The state at `now_ms` (an elapsed open period reads as half-open).
    pub fn state(&self, now_ms: i64) -> BreakerState {
        match self.state {
            BreakerState::Open { until_ms } if now_ms >= until_ms => BreakerState::HalfOpen,
            s => s,
        }
    }

    /// May a new connection attempt start now? In half-open, only the first caller gets the probe.
    pub fn allow(&mut self, now_ms: i64) -> bool {
        match self.state(now_ms) {
            BreakerState::Closed => true,
            BreakerState::Open { .. } => false,
            BreakerState::HalfOpen => {
                self.state = BreakerState::HalfOpen;
                if self.probe_in_flight {
                    false
                } else {
                    self.probe_in_flight = true;
                    true
                }
            }
        }
    }

    /// Records the outcome of an attempt: `None` = success, `Some(kind)` = the provider error it ended with.
    pub fn record(&mut self, outcome: Option<ProviderErrorKind>, now_ms: i64) {
        let outage = outcome.is_some_and(is_outage);
        let half_open = matches!(self.state(now_ms), BreakerState::HalfOpen);
        self.probe_in_flight = false;
        if !outage {
            self.state = BreakerState::Closed;
            self.consecutive = 0;
            self.trips = 0;
            return;
        }
        self.consecutive = self.consecutive.saturating_add(1);
        if half_open || self.consecutive >= self.config.failure_threshold.max(1) {
            let factor = 1u64 << self.trips.min(20);
            let open = self
                .config
                .open_ms
                .saturating_mul(factor)
                .min(self.config.max_open_ms.max(self.config.open_ms));
            self.trips = self.trips.saturating_add(1);
            self.state = BreakerState::Open {
                until_ms: now_ms.saturating_add(i64::try_from(open).unwrap_or(i64::MAX)),
            };
        }
    }
}

/// One breaker per provider (preset key), created on first use.
#[derive(Clone, Debug, Default)]
pub struct Breakers {
    config: BreakerConfig,
    by_provider: HashMap<String, CircuitBreaker>,
}

impl Breakers {
    /// Breakers with `config`.
    pub fn new(config: BreakerConfig) -> Self {
        Self {
            config,
            by_provider: HashMap::new(),
        }
    }

    fn get(&mut self, provider: &str) -> &mut CircuitBreaker {
        let config = self.config;
        self.by_provider
            .entry(provider.to_owned())
            .or_insert_with(|| CircuitBreaker::new(config))
    }

    /// [`CircuitBreaker::allow`] for `provider`.
    pub fn allow(&mut self, provider: &str, now_ms: i64) -> bool {
        self.get(provider).allow(now_ms)
    }

    /// [`CircuitBreaker::record`] for `provider`.
    pub fn record(&mut self, provider: &str, outcome: Option<ProviderErrorKind>, now_ms: i64) {
        self.get(provider).record(outcome, now_ms);
    }

    /// [`CircuitBreaker::state`] for `provider` (closed when never used).
    pub fn state(&self, provider: &str, now_ms: i64) -> BreakerState {
        self.by_provider
            .get(provider)
            .map_or(BreakerState::Closed, |b| b.state(now_ms))
    }
}

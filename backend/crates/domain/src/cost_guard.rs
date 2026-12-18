// SPDX-License-Identifier: AGPL-3.0-only
//! Cost kill switches for managed-AI spend (P17.06; blueprint §18.3 "alerts on … budget spikes";
//! docs/operations/observability.md#cost-kill-switches).
//!
//! [`CostGuard`] watches captured managed-AI credits per clock hour and trips a **latched** switch when
//!
//! * one organization's spend in the hour exceeds [`CostLimits::organization_per_hour`] → that organization stops;
//! * the deployment's spend in the hour exceeds [`CostLimits::deployment_per_hour`] → every organization stops;
//! * the deployment's spend in the hour exceeds both [`CostLimits::spike_floor`] and
//!   [`CostLimits::spike_factor`] × the average of the previous [`CostLimits::baseline_hours`] hours (a spike;
//!   evaluated only once a non-zero baseline exists) → every organization stops;
//! * an operator calls [`CostGuard::kill`].
//!
//! A tripped switch stays tripped until an operator calls [`CostGuard::reset`] (fail closed: a runaway loop must
//! not resume by itself at the next hour). The caller checks [`CostGuard::check`] before a managed reservation;
//! BYOK spend is the user's own and is never recorded here. The limits are operator configuration: there are no
//! built-in amounts. Organization keys are opaque strings; nothing here is logged.

use crate::metrics::{Label, LabelValue, Metric, MetricViolation, Registry};
use std::collections::BTreeMap;

const HOUR_MS: u64 = 3_600_000;

/// Operator-set limits, in credit units per clock hour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CostLimits {
    /// Whole-deployment cap per hour.
    pub deployment_per_hour: u64,
    /// Per-organization cap per hour.
    pub organization_per_hour: u64,
    /// Spike multiple of the trailing hourly average.
    pub spike_factor: u64,
    /// Spend below this is never a spike.
    pub spike_floor: u64,
    /// Hours in the trailing baseline.
    pub baseline_hours: u32,
}

/// What a switch covers.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Scope {
    /// Every organization.
    Deployment,
    /// One organization (opaque key).
    Organization(String),
}

/// Why a switch tripped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TripReason {
    /// An hourly cap was exceeded.
    Cap,
    /// Spend spiked against the trailing baseline.
    Spike,
    /// An operator turned it off.
    Operator,
}

/// A tripped switch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trip {
    /// What it covers.
    pub scope: Scope,
    /// Why.
    pub reason: TripReason,
}

#[derive(Debug, Default)]
struct Hour {
    total: u64,
    by_org: BTreeMap<String, u64>,
}

/// The kill-switch state machine.
#[derive(Debug)]
pub struct CostGuard {
    limits: CostLimits,
    hours: BTreeMap<u64, Hour>,
    deployment: Option<TripReason>,
    organizations: BTreeMap<String, TripReason>,
}

impl CostGuard {
    /// A guard with nothing tripped.
    pub fn new(limits: CostLimits) -> Self {
        Self {
            limits,
            hours: BTreeMap::new(),
            deployment: None,
            organizations: BTreeMap::new(),
        }
    }

    /// Records `units` captured for `organization` at `now_ms`; returns the switches this record newly tripped.
    pub fn record(&mut self, organization: &str, units: u64, now_ms: u64) -> Vec<Trip> {
        let hour = now_ms / HOUR_MS;
        let keep = u64::from(self.limits.baseline_hours) + 1;
        self.hours.retain(|h, _| h + keep > hour);
        let bucket = self.hours.entry(hour).or_default();
        bucket.total = bucket.total.saturating_add(units);
        let org_total = {
            let o = bucket.by_org.entry(organization.to_owned()).or_insert(0);
            *o = o.saturating_add(units);
            *o
        };
        let total = bucket.total;

        let mut trips = Vec::new();
        if org_total > self.limits.organization_per_hour
            && !self.organizations.contains_key(organization)
        {
            self.organizations
                .insert(organization.to_owned(), TripReason::Cap);
            trips.push(Trip {
                scope: Scope::Organization(organization.to_owned()),
                reason: TripReason::Cap,
            });
        }
        if self.deployment.is_none() {
            let reason = if total > self.limits.deployment_per_hour {
                Some(TripReason::Cap)
            } else if self.spiked(hour, total) {
                Some(TripReason::Spike)
            } else {
                None
            };
            if let Some(reason) = reason {
                self.deployment = Some(reason);
                trips.push(Trip {
                    scope: Scope::Deployment,
                    reason,
                });
            }
        }
        trips
    }

    fn spiked(&self, hour: u64, total: u64) -> bool {
        let n = u64::from(self.limits.baseline_hours);
        if n == 0 || total <= self.limits.spike_floor {
            return false;
        }
        let past: u64 = (hour.saturating_sub(n)..hour)
            .filter_map(|h| self.hours.get(&h))
            .map(|h| h.total)
            .sum();
        // total > factor × (past / n), in integers.
        past > 0
            && u128::from(total) * u128::from(n)
                > u128::from(self.limits.spike_factor) * u128::from(past)
    }

    /// `Ok` when managed spend may proceed for `organization`; the deployment switch wins over an organization's.
    pub fn check(&self, organization: &str) -> Result<(), Trip> {
        if let Some(reason) = self.deployment {
            return Err(Trip {
                scope: Scope::Deployment,
                reason,
            });
        }
        match self.organizations.get(organization) {
            Some(reason) => Err(Trip {
                scope: Scope::Organization(organization.to_owned()),
                reason: *reason,
            }),
            None => Ok(()),
        }
    }

    /// Operator kill switch.
    pub fn kill(&mut self, scope: Scope) {
        match scope {
            Scope::Deployment => self.deployment = Some(TripReason::Operator),
            Scope::Organization(o) => {
                self.organizations.insert(o, TripReason::Operator);
            }
        }
    }

    /// Operator reset; `false` when the switch was not tripped.
    pub fn reset(&mut self, scope: &Scope) -> bool {
        match scope {
            Scope::Deployment => self.deployment.take().is_some(),
            Scope::Organization(o) => self.organizations.remove(o).is_some(),
        }
    }

    /// Every tripped switch, deployment first.
    pub fn tripped(&self) -> Vec<Trip> {
        let mut out: Vec<Trip> = self
            .deployment
            .map(|reason| Trip {
                scope: Scope::Deployment,
                reason,
            })
            .into_iter()
            .collect();
        out.extend(self.organizations.iter().map(|(o, r)| Trip {
            scope: Scope::Organization(o.clone()),
            reason: *r,
        }));
        out
    }

    /// Writes `towhom.ai.kill_switch`: `scope="deployment"` 1/0 and `scope="organization"` = tripped organizations.
    pub fn export_to(&self, registry: &mut Registry) -> Result<(), MetricViolation> {
        registry.set(
            Metric::AiKillSwitch,
            &[(Label::Scope, LabelValue::code("deployment"))],
            u64::from(self.deployment.is_some()),
        )?;
        registry.set(
            Metric::AiKillSwitch,
            &[(Label::Scope, LabelValue::code("organization"))],
            self.organizations.len() as u64,
        )
    }
}

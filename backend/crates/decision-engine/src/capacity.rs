// SPDX-License-Identifier: AGPL-3.0-only
//! Throughput, RSS and cost per million messages (P9.09; docs/benchmarks/capacity-and-cost.md, blueprint §16.2).
//!
//! [`measure_capacity`] starts a [`ModelPool`] (cold start: load + warm-up of every worker), pushes a set of
//! serialized states through it with back-pressure and reports messages, wall time and the process peak RSS
//! (`VmHWM`, Linux). A [`CapacityRecord`] (`towhom.capacity/1`, `models/capacity/records/`) stores one measurement
//! per model and runtime class. Cost per 1M is derived only from a caller-given hourly price with its source and
//! currency — this crate never holds or guesses a price — and validation recomputes every derived value.

use std::collections::VecDeque;
use std::fmt;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::rollout::is_model_version;
use crate::serving::{
    BackendError, ClassifyRequest, DecisionBackend, Lane, ModelPool, PoolConfig, ServingError,
};

/// Schema id of a capacity record.
pub const CAPACITY_SCHEMA: &str = "towhom.capacity/1";

/// Runtime class measured (decision-engine.md "Latency targets").
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeClass {
    /// CPU, INT8 quantized.
    CpuInt8,
    /// CPU, FP32.
    CpuFp32,
    /// GPU.
    Gpu,
}

/// A price per worker-hour given by its owner (hosting quote, M12), never invented here.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CostInput {
    /// Price of one worker-hour.
    pub hourly_price: f64,
    /// ISO 4217 code.
    pub currency: String,
    /// Where the price comes from.
    pub source: String,
}

/// One throughput/RSS/cost measurement.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CapacityRecord {
    /// [`CAPACITY_SCHEMA`].
    pub schema: String,
    /// Measured model.
    pub model_version: String,
    /// Runtime class.
    pub runtime: RuntimeClass,
    /// Machine and thread description.
    pub environment: String,
    /// `YYYY-MM-DD`.
    pub measured_on: String,
    /// Pool workers.
    pub workers: u32,
    /// Threads per worker.
    pub threads_per_worker: u32,
    /// Messages per fixed-set pass.
    pub max_batch: u32,
    /// Messages classified.
    pub messages: u64,
    /// Wall time of the run.
    pub wall_seconds: f64,
    /// `messages / wall_seconds` (whole pool).
    pub throughput_per_s: f64,
    /// Load + warm-up of the pool.
    pub cold_start_ms: f64,
    /// Process peak resident set.
    pub peak_rss_bytes: u64,
    /// Owner-given price, if any.
    pub cost: Option<CostInput>,
    /// Derived from `cost` and the per-worker throughput; `None` without a price.
    pub cost_per_million: Option<f64>,
}

/// Why a record was refused.
#[derive(Clone, Debug, PartialEq)]
pub enum CapacityError {
    /// A field is missing or out of range.
    Invalid(String),
    /// A derived value does not match its inputs.
    Derived(String),
}

impl fmt::Display for CapacityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(r) => write!(f, "invalid capacity record: {r}"),
            Self::Derived(r) => write!(f, "capacity record does not add up: {r}"),
        }
    }
}

impl std::error::Error for CapacityError {}

/// Cost of one million messages on one worker: `hourly_price / (throughput × 3600) × 1e6`; `None` for a
/// non-finite or negative price or a non-positive throughput.
pub fn cost_per_million(hourly_price: f64, throughput_per_s: f64) -> Option<f64> {
    if !hourly_price.is_finite()
        || hourly_price < 0.0
        || !throughput_per_s.is_finite()
        || throughput_per_s <= 0.0
    {
        return None;
    }
    Some(hourly_price / (throughput_per_s * 3600.0) * 1_000_000.0)
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-9 * a.abs().max(b.abs()).max(1.0)
}

impl CapacityRecord {
    /// Builds a record and derives throughput and cost.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        model_version: &str,
        runtime: RuntimeClass,
        environment: String,
        measured_on: String,
        workers: u32,
        threads_per_worker: u32,
        max_batch: u32,
        messages: u64,
        wall_seconds: f64,
        cold_start_ms: f64,
        peak_rss_bytes: u64,
        cost: Option<CostInput>,
    ) -> Result<Self, CapacityError> {
        let throughput_per_s = if wall_seconds > 0.0 {
            messages as f64 / wall_seconds
        } else {
            0.0
        };
        let mut r = Self {
            schema: CAPACITY_SCHEMA.to_owned(),
            model_version: model_version.to_owned(),
            runtime,
            environment,
            measured_on,
            workers,
            threads_per_worker,
            max_batch,
            messages,
            wall_seconds,
            throughput_per_s,
            cold_start_ms,
            peak_rss_bytes,
            cost,
            cost_per_million: None,
        };
        r.cost_per_million = r.derived_cost();
        r.validate()?;
        Ok(r)
    }

    fn derived_cost(&self) -> Option<f64> {
        let c = self.cost.as_ref()?;
        cost_per_million(
            c.hourly_price,
            self.throughput_per_s / f64::from(self.workers.max(1)),
        )
    }

    /// Parses and validates.
    pub fn from_json(json: &str) -> Result<Self, CapacityError> {
        let r: Self =
            serde_json::from_str(json).map_err(|e| CapacityError::Invalid(e.to_string()))?;
        r.validate()?;
        Ok(r)
    }

    /// Pretty JSON.
    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).expect("record serializes")
    }

    /// Checks ranges and recomputes throughput and cost.
    pub fn validate(&self) -> Result<(), CapacityError> {
        let invalid = |r: &str| Err(CapacityError::Invalid(r.to_owned()));
        if self.schema != CAPACITY_SCHEMA {
            return invalid("schema must be towhom.capacity/1");
        }
        if !is_model_version(&self.model_version) {
            return invalid("model_version must be <id>@<revision hex>");
        }
        if self.environment.trim().is_empty() {
            return invalid("environment is required");
        }
        let d = self.measured_on.as_bytes();
        if d.len() != 10
            || d[4] != b'-'
            || d[7] != b'-'
            || !d
                .iter()
                .enumerate()
                .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
        {
            return invalid("measured_on must be YYYY-MM-DD");
        }
        if self.workers == 0 || self.threads_per_worker == 0 || self.max_batch == 0 {
            return invalid("workers, threads_per_worker and max_batch must be positive");
        }
        if self.messages == 0 {
            return invalid("no messages measured");
        }
        if !(self.wall_seconds.is_finite() && self.wall_seconds > 0.0) {
            return invalid("wall_seconds must be positive");
        }
        if !(self.cold_start_ms.is_finite() && self.cold_start_ms >= 0.0) {
            return invalid("cold_start_ms must be non-negative");
        }
        if self.peak_rss_bytes == 0 {
            return invalid("peak RSS not measured");
        }
        if let Some(c) = &self.cost {
            if c.source.trim().is_empty() {
                return invalid("a price needs its source");
            }
            if c.currency.len() != 3 || !c.currency.bytes().all(|b| b.is_ascii_uppercase()) {
                return invalid("currency must be an ISO 4217 code");
            }
            if !(c.hourly_price.is_finite() && c.hourly_price >= 0.0) {
                return invalid("hourly_price must be non-negative");
            }
        }
        if !close(
            self.throughput_per_s,
            self.messages as f64 / self.wall_seconds,
        ) {
            return Err(CapacityError::Derived(
                "throughput_per_s != messages / wall_seconds".into(),
            ));
        }
        match (self.cost_per_million, self.derived_cost()) {
            (None, None) => Ok(()),
            (Some(a), Some(b)) if close(a, b) => Ok(()),
            _ => Err(CapacityError::Derived(
                "cost_per_million != hourly_price / (per-worker throughput × 3600) × 1e6".into(),
            )),
        }
    }
}

/// One run of [`measure_capacity`].
#[derive(Clone, Debug, PartialEq)]
pub struct CapacitySample {
    /// Model the pool loaded.
    pub model_version: String,
    /// Messages classified.
    pub messages: u64,
    /// Time from the first submission to the last answer.
    pub wall: Duration,
    /// Pool load + warm-up.
    pub cold_start: Duration,
    /// Process peak RSS (`None` where `/proc/self/status` is unavailable).
    pub peak_rss_bytes: Option<u64>,
}

impl CapacitySample {
    /// Turns the sample into a record.
    #[allow(clippy::too_many_arguments)]
    pub fn into_record(
        self,
        runtime: RuntimeClass,
        environment: String,
        measured_on: String,
        workers: u32,
        threads_per_worker: u32,
        max_batch: u32,
        cost: Option<CostInput>,
    ) -> Result<CapacityRecord, CapacityError> {
        let rss = self
            .peak_rss_bytes
            .ok_or_else(|| CapacityError::Invalid("peak RSS not measured".into()))?;
        CapacityRecord::new(
            &self.model_version,
            runtime,
            environment,
            measured_on,
            workers,
            threads_per_worker,
            max_batch,
            self.messages,
            self.wall.as_secs_f64(),
            self.cold_start.as_secs_f64() * 1000.0,
            rss,
            cost,
        )
    }
}

/// Peak resident set of this process (`VmHWM`), Linux only.
pub fn peak_rss_bytes() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|l| l.starts_with("VmHWM:"))?;
    let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb * 1024)
}

/// Starts a pool, classifies every state once (back-pressure on a full queue) and measures it. Any serving
/// error aborts the measurement: a capacity number with failed messages would overstate throughput.
pub fn measure_capacity<F>(
    config: PoolConfig,
    factory: F,
    states: &[String],
) -> Result<CapacitySample, ServingError>
where
    F: Fn(usize) -> Result<Box<dyn DecisionBackend>, BackendError> + Send + Sync + 'static,
{
    let t0 = Instant::now();
    let pool = ModelPool::start(config, factory)?;
    let cold_start = t0.elapsed();
    let started = Instant::now();
    let mut in_flight = VecDeque::new();
    let mut messages = 0u64;
    for (i, state) in states.iter().enumerate() {
        loop {
            let request = ClassifyRequest {
                state: state.clone(),
                message_revision: i as u64,
                custom_labels: vec![],
                lane: Lane::NewMail,
            };
            match pool.submit(request) {
                Ok(ticket) => {
                    in_flight.push_back(ticket);
                    break;
                }
                Err(ServingError::Overloaded) => match in_flight.pop_front() {
                    Some(ticket) => {
                        ticket.wait()?;
                        messages += 1;
                    }
                    None => return Err(ServingError::Overloaded),
                },
                Err(e) => return Err(e),
            }
        }
    }
    for ticket in in_flight {
        ticket.wait()?;
        messages += 1;
    }
    let wall = started.elapsed();
    Ok(CapacitySample {
        model_version: pool.model_version().to_owned(),
        messages,
        wall,
        cold_start,
        peak_rss_bytes: peak_rss_bytes(),
    })
}

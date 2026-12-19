// SPDX-License-Identifier: AGPL-3.0-only
//! Redacted, OpenTelemetry-compatible metrics (P17.06; blueprint §18.3; I-06, I-10, I-15;
//! docs/operations/observability.md#metrics).
//!
//! The metric catalogue is closed: every [`Metric`] has a fixed instrument, unit and label set, mirrored in
//! `infra/observability/metrics.json` (which the alert rules are checked against, `ops:check`). Labels come from
//! the closed [`Label`] allowlist and carry typed values only: a short code, or — for [`Label::Tenant`] alone —
//! a [`TenantHash`] (a keyed digest the caller computes; a raw organization ID never becomes a label). There is
//! no label for a body, subject, sender, address, key or prompt, and a code that looks like an identifier (a UUID
//! or a long hex string) is refused. Series per metric are capped so an unbounded value cannot explode the
//! store.
//!
//! [`Registry::export`] writes OpenMetrics text (counters `_total`, histograms with cumulative `le` buckets, `_sum`
//! and `_count`, `# EOF`), which the OpenTelemetry Collector's Prometheus receiver ingests. [`scan_export`] is the
//! matching leak scanner: a line that is not exactly this exposition, an unknown metric or label, an
//! identifier-shaped value, or a planted canary (raw or encoded, as [`crate::log::contains_canary`]) fails.

use crate::log::{contains_canary, is_code};
use std::collections::BTreeMap;
use std::fmt::{self, Write as _};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

/// The kind of instrument a metric is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Instrument {
    /// Monotonic sum.
    Counter,
    /// Last value.
    Gauge,
    /// Distribution in fixed buckets.
    Histogram,
}

impl Instrument {
    /// Wire name (OpenMetrics `# TYPE`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Counter => "counter",
            Self::Gauge => "gauge",
            Self::Histogram => "histogram",
        }
    }
}

/// The closed label allowlist.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Label {
    /// Provider preset code (`gmail`, `fastmail`, …).
    Preset,
    /// Job queue name.
    Queue,
    /// Outcome code (`ok`, `error`, `denied`, …).
    Outcome,
    /// Operation code (`api.request`, `classify`, …).
    Operation,
    /// Client surface (`web`, `ios`, …).
    Surface,
    /// Kill-switch scope (`deployment`, `organization`).
    Scope,
    /// Hashed tenant ([`TenantHash`] only).
    Tenant,
}

impl Label {
    /// Every label.
    pub const ALL: &'static [Label] = &[
        Self::Preset,
        Self::Queue,
        Self::Outcome,
        Self::Operation,
        Self::Surface,
        Self::Scope,
        Self::Tenant,
    ];

    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Preset => "preset",
            Self::Queue => "queue",
            Self::Outcome => "outcome",
            Self::Operation => "operation",
            Self::Surface => "surface",
            Self::Scope => "scope",
            Self::Tenant => "tenant",
        }
    }

    /// The label with wire name `name`, if allowlisted.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|l| l.as_str() == name)
    }
}

/// A keyed digest of an organization ID: the only tenant identity a metric may carry (§18.3 "hashed tenant
/// identifiers only where needed"). The caller computes the digest with a per-deployment secret key (HMAC); this
/// type keeps the first 8 bytes as 16 lower-case hex characters.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct TenantHash(String);

impl TenantHash {
    /// From a digest of at least 8 bytes; `None` for a shorter one.
    pub fn from_digest(digest: &[u8]) -> Option<Self> {
        if digest.len() < 8 {
            return None;
        }
        let mut s = String::with_capacity(16);
        for b in &digest[..8] {
            let _ = write!(s, "{b:02x}");
        }
        Some(Self(s))
    }

    /// The 16 hex characters.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    fn is_shape(s: &str) -> bool {
        s.len() == 16
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }
}

/// A label value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LabelValue {
    /// A short code (`[a-z0-9_.-]{1,64}`, not identifier-shaped).
    Code(String),
    /// A hashed tenant.
    Tenant(TenantHash),
}

impl LabelValue {
    /// A code value (validated when recorded).
    pub fn code(s: &str) -> Self {
        Self::Code(s.to_owned())
    }
}

/// A code that is a raw identifier: a UUID, or 16+ hex characters (an ID or a hash outside the tenant label).
fn identifier_shaped(s: &str) -> bool {
    let hex = s.bytes().filter(|b| b.is_ascii_hexdigit()).count();
    let dashes = s.bytes().filter(|&b| b == b'-').count();
    hex >= 16 && hex + dashes == s.len()
}

fn code_ok(s: &str) -> bool {
    is_code(s) && !identifier_shaped(s)
}

macro_rules! metrics {
    ($($(#[$doc:meta])* $variant:ident = $name:literal : $inst:ident, $unit:literal, [$($label:ident),*];)*) => {
        /// The closed metric catalogue (blueprint §18.3). Mirrored in `infra/observability/metrics.json`.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
        pub enum Metric {
            $($(#[$doc])* $variant,)*
        }

        impl Metric {
            /// Every metric, in catalogue order.
            pub const ALL: &'static [Metric] = &[$(Metric::$variant,)*];

            /// OpenTelemetry name (dotted).
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $name,)* }
            }

            /// Instrument.
            pub fn instrument(self) -> Instrument {
                match self { $(Self::$variant => Instrument::$inst,)* }
            }

            /// UCUM-style unit (`1` = dimensionless count).
            pub fn unit(self) -> &'static str {
                match self { $(Self::$variant => $unit,)* }
            }

            /// The labels every series of this metric carries, in order.
            pub fn labels(self) -> &'static [Label] {
                match self { $(Self::$variant => &[$(Label::$label),*],)* }
            }
        }
    };
}

metrics! {
    /// Open provider connections.
    ProviderConnections = "towhom.provider.connections": Gauge, "1", [Preset];
    /// Provider reconnects (rate = its derivative).
    ProviderReconnects = "towhom.provider.reconnects": Counter, "1", [Preset, Outcome];
    /// Provider change → local state lag.
    SyncLag = "towhom.sync.lag": Histogram, "ms", [Preset];
    /// Sync cursor resets (UIDVALIDITY change, JMAP cannotCalculateChanges).
    SyncCursorResets = "towhom.sync.cursor_resets": Counter, "1", [Preset];
    /// Age of the oldest ready job.
    QueueAge = "towhom.queue.age": Gauge, "s", [Queue];
    /// Ready jobs.
    QueueDepth = "towhom.queue.depth": Gauge, "1", [Queue];
    /// Decision-model latency.
    DecisionLatency = "towhom.decision.latency": Histogram, "ms", [Operation];
    /// Decision-model abstains (rate against decisions).
    DecisionAbstains = "towhom.decision.abstains": Counter, "1", [Operation];
    /// Provider calls answered rate-limited.
    ProviderRateLimited = "towhom.provider.rate_limited": Counter, "1", [Preset];
    /// Webhook delivery retries.
    WebhookRetries = "towhom.webhook.retries": Counter, "1", [Outcome];
    /// Webhook deliveries moved to the dead letter.
    WebhookDeadLetters = "towhom.webhook.dead_letters": Counter, "1", [];
    /// Push sends by gateway answer (acceptance).
    PushDeliveries = "towhom.push.deliveries": Counter, "1", [Surface, Outcome];
    /// Database lock waits and lock timeouts.
    DbLockWaits = "towhom.db.lock_waits": Counter, "1", [Operation];
    /// Managed-AI credits captured (usage/cost).
    AiCredits = "towhom.ai.credits": Counter, "{credit}", [Operation];
    /// AI requests by outcome.
    AiRequests = "towhom.ai.requests": Counter, "1", [Operation, Outcome];
    /// Credit reservations older than their deadline, not settled.
    StuckReservations = "towhom.credits.stuck_reservations": Gauge, "1", [];
    /// Server errors by operation.
    Errors = "towhom.errors": Counter, "1", [Operation, Outcome];
    /// Client crashes reported by opted-in telemetry.
    ClientCrashes = "towhom.client.crashes": Counter, "1", [Surface];
    /// Quota refusals per hashed tenant.
    QuotaExhausted = "towhom.quota.exhausted": Counter, "1", [Operation, Tenant];
    /// Security anomalies (auth failures bursts, scope denials, SSRF blocks, signature failures, log rejects).
    SecurityAnomalies = "towhom.security.anomalies": Counter, "1", [Operation];
    /// Cost kill switch state: 1 tripped (deployment) / number of tripped organizations.
    AiKillSwitch = "towhom.ai.kill_switch": Gauge, "1", [Scope];
    /// Product telemetry events refused by the §1.6 allowlist.
    TelemetryRejected = "towhom.telemetry.rejected": Counter, "1", [Outcome];
    /// Product telemetry events accepted from opted-in users, by event code (aggregate only, P17.15).
    TelemetryEvents = "towhom.telemetry.events": Counter, "1", [Operation];
}

impl Metric {
    /// The metric with OpenTelemetry name `name`.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|m| m.as_str() == name)
    }

    /// OpenMetrics family name: dots → underscores, plus the `_<unit>` suffix OpenMetrics 1.0 requires of a family
    /// that declares a unit (`towhom.queue.age` → `towhom_queue_age_seconds`).
    pub fn exposition_name(self) -> String {
        let base = self.as_str().replace('.', "_");
        match self.openmetrics_unit() {
            Some(unit) => format!("{base}_{unit}"),
            None => base,
        }
    }

    fn openmetrics_unit(self) -> Option<&'static str> {
        match self.unit() {
            "ms" => Some("milliseconds"),
            "s" => Some("seconds"),
            _ => None,
        }
    }
}

/// Histogram bucket upper bounds (milliseconds).
pub const BUCKETS_MS: &[u64] = &[
    5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000,
];

/// Default cap on series per metric.
pub const DEFAULT_SERIES_CAP: usize = 1_000;

/// Why a recording or an exposition line is refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MetricViolation {
    /// The operation does not match the metric's instrument.
    WrongInstrument(Metric),
    /// A label that is not in this metric's label set.
    LabelNotAllowed(Label),
    /// A label of the metric's set missing.
    MissingLabel(Label),
    /// The same label twice.
    DuplicateLabel(Label),
    /// A label value of the wrong type or shape (free text, an identifier, a code where a hash belongs).
    BadLabelValue(Label),
    /// The metric reached its series cap.
    TooManySeries(Metric),
    /// Exposition: a metric name outside the catalogue.
    UnknownMetric(String),
    /// Exposition: a label key outside the allowlist.
    UnknownLabel(String),
    /// Exposition: a line that is not this exposition format (the 1-based line number).
    NotExposition(usize),
    /// A planted canary (by index) appears in the exposition, possibly encoded.
    Canary(usize),
}

impl fmt::Display for MetricViolation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for MetricViolation {}

#[derive(Clone, Debug, Default)]
struct Series {
    value: u64,
    buckets: Vec<u64>,
    sum: u64,
}

type Key = Vec<(Label, String)>;

/// In-process metric store with the allowlist enforced on every write.
#[derive(Debug)]
pub struct Registry {
    cap: usize,
    series: BTreeMap<Metric, BTreeMap<Key, Series>>,
}

impl Default for Registry {
    fn default() -> Self {
        Self::new()
    }
}

impl Registry {
    /// An empty registry with [`DEFAULT_SERIES_CAP`].
    pub fn new() -> Self {
        Self::with_series_cap(DEFAULT_SERIES_CAP)
    }

    /// An empty registry with `cap` series per metric.
    pub fn with_series_cap(cap: usize) -> Self {
        Self {
            cap,
            series: BTreeMap::new(),
        }
    }

    fn key(metric: Metric, labels: &[(Label, LabelValue)]) -> Result<Key, MetricViolation> {
        let allowed = metric.labels();
        let mut key: Key = Vec::with_capacity(labels.len());
        for (label, value) in labels {
            if key.iter().any(|(l, _)| l == label) {
                return Err(MetricViolation::DuplicateLabel(*label));
            }
            if !allowed.contains(label) {
                return Err(MetricViolation::LabelNotAllowed(*label));
            }
            let text = match (label, value) {
                (Label::Tenant, LabelValue::Tenant(h)) => h.as_str().to_owned(),
                (Label::Tenant, LabelValue::Code(_)) | (_, LabelValue::Tenant(_)) => {
                    return Err(MetricViolation::BadLabelValue(*label));
                }
                (_, LabelValue::Code(c)) if code_ok(c) => c.clone(),
                _ => return Err(MetricViolation::BadLabelValue(*label)),
            };
            key.push((*label, text));
        }
        if let Some(missing) = allowed.iter().find(|l| !key.iter().any(|(k, _)| k == *l)) {
            return Err(MetricViolation::MissingLabel(*missing));
        }
        key.sort_by(|a, b| a.0.as_str().cmp(b.0.as_str()));
        Ok(key)
    }

    fn series(
        &mut self,
        metric: Metric,
        want: Instrument,
        labels: &[(Label, LabelValue)],
    ) -> Result<&mut Series, MetricViolation> {
        if metric.instrument() != want {
            return Err(MetricViolation::WrongInstrument(metric));
        }
        let key = Self::key(metric, labels)?;
        let cap = self.cap;
        let family = self.series.entry(metric).or_default();
        if !family.contains_key(&key) && family.len() >= cap {
            return Err(MetricViolation::TooManySeries(metric));
        }
        Ok(family.entry(key).or_default())
    }

    /// Adds `by` to a counter.
    pub fn add(
        &mut self,
        metric: Metric,
        labels: &[(Label, LabelValue)],
        by: u64,
    ) -> Result<(), MetricViolation> {
        let s = self.series(metric, Instrument::Counter, labels)?;
        s.value = s.value.saturating_add(by);
        Ok(())
    }

    /// Sets a gauge.
    pub fn set(
        &mut self,
        metric: Metric,
        labels: &[(Label, LabelValue)],
        value: u64,
    ) -> Result<(), MetricViolation> {
        self.series(metric, Instrument::Gauge, labels)?.value = value;
        Ok(())
    }

    /// Records one histogram observation.
    pub fn observe(
        &mut self,
        metric: Metric,
        labels: &[(Label, LabelValue)],
        value: u64,
    ) -> Result<(), MetricViolation> {
        let s = self.series(metric, Instrument::Histogram, labels)?;
        if s.buckets.is_empty() {
            s.buckets = vec![0; BUCKETS_MS.len()];
        }
        if let Some(i) = BUCKETS_MS.iter().position(|&b| value <= b) {
            s.buckets[i] += 1;
        }
        s.value += 1;
        s.sum = s.sum.saturating_add(value);
        Ok(())
    }

    /// Counter or gauge value, or a histogram's observation count; `None` for no such series.
    pub fn value(&self, metric: Metric, labels: &[(Label, LabelValue)]) -> Option<u64> {
        let key = Self::key(metric, labels).ok()?;
        self.series.get(&metric)?.get(&key).map(|s| s.value)
    }

    /// OpenMetrics text of every series.
    pub fn export(&self) -> String {
        let mut out = String::new();
        for (metric, family) in &self.series {
            let name = metric.exposition_name();
            let _ = writeln!(out, "# TYPE {name} {}", metric.instrument().as_str());
            if let Some(unit) = metric.openmetrics_unit() {
                let _ = writeln!(out, "# UNIT {name} {unit}");
            }
            for (key, s) in family {
                let labels = |extra: Option<&str>| {
                    let mut parts: Vec<String> = key
                        .iter()
                        .map(|(l, v)| format!("{}=\"{v}\"", l.as_str()))
                        .collect();
                    if let Some(le) = extra {
                        parts.push(format!("le=\"{le}\""));
                    }
                    if parts.is_empty() {
                        String::new()
                    } else {
                        format!("{{{}}}", parts.join(","))
                    }
                };
                match metric.instrument() {
                    Instrument::Counter => {
                        let _ = writeln!(out, "{name}_total{} {}", labels(None), s.value);
                    }
                    Instrument::Gauge => {
                        let _ = writeln!(out, "{name}{} {}", labels(None), s.value);
                    }
                    Instrument::Histogram => {
                        let mut cumulative = 0;
                        for (bound, n) in BUCKETS_MS.iter().zip(&s.buckets) {
                            cumulative += n;
                            let le = bound.to_string();
                            let _ =
                                writeln!(out, "{name}_bucket{} {cumulative}", labels(Some(&le)));
                        }
                        let _ = writeln!(out, "{name}_bucket{} {}", labels(Some("+Inf")), s.value);
                        let _ = writeln!(out, "{name}_sum{} {}", labels(None), s.sum);
                        let _ = writeln!(out, "{name}_count{} {}", labels(None), s.value);
                    }
                }
            }
        }
        out.push_str("# EOF\n");
        out
    }
}

/// A [`Registry`] shared by the tasks of one process (P17.15: the API and the worker record into one each).
///
/// A refused write (a label outside the allowlist, a free-text or identifier-shaped value, the series cap) is a bug
/// at the recording site: it never reaches the export and is counted in [`Recorder::refused`], which the wiring
/// tests hold at zero. Recording never fails the caller's work.
#[derive(Debug, Default)]
pub struct Recorder {
    registry: Mutex<Registry>,
    refused: AtomicU64,
}

impl Recorder {
    /// An empty recorder with [`DEFAULT_SERIES_CAP`].
    pub fn new() -> Self {
        Self::default()
    }

    fn with(&self, f: impl FnOnce(&mut Registry) -> Result<(), MetricViolation>) {
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if f(&mut registry).is_err() {
            self.refused.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Adds `by` to a counter ([`Registry::add`]).
    pub fn add(&self, metric: Metric, labels: &[(Label, LabelValue)], by: u64) {
        self.with(|r| r.add(metric, labels, by));
    }

    /// Sets a gauge ([`Registry::set`]).
    pub fn set(&self, metric: Metric, labels: &[(Label, LabelValue)], value: u64) {
        self.with(|r| r.set(metric, labels, value));
    }

    /// Records one histogram observation ([`Registry::observe`]).
    pub fn observe(&self, metric: Metric, labels: &[(Label, LabelValue)], value: u64) {
        self.with(|r| r.observe(metric, labels, value));
    }

    /// Runs `f` on the registry (e.g. [`crate::cost_guard::CostGuard::export_to`]); a violation counts as refused.
    pub fn update(&self, f: impl FnOnce(&mut Registry) -> Result<(), MetricViolation>) {
        self.with(f);
    }

    /// [`Registry::value`].
    pub fn value(&self, metric: Metric, labels: &[(Label, LabelValue)]) -> Option<u64> {
        self.registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .value(metric, labels)
    }

    /// [`Registry::export`].
    pub fn export(&self) -> String {
        self.registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .export()
    }

    /// Writes refused so far.
    pub fn refused(&self) -> u64 {
        self.refused.load(Ordering::Relaxed)
    }
}

fn family_of(sample: &str) -> Option<(Metric, bool)> {
    // (metric, is_bucket)
    for m in Metric::ALL {
        let base = m.exposition_name();
        let Some(rest) = sample.strip_prefix(base.as_str()) else {
            continue;
        };
        let ok = match m.instrument() {
            Instrument::Counter => rest == "_total",
            Instrument::Gauge => rest.is_empty(),
            Instrument::Histogram => matches!(rest, "_bucket" | "_sum" | "_count"),
        };
        if ok {
            return Some((*m, rest == "_bucket"));
        }
    }
    None
}

fn scan_sample(n: usize, line: &str, found: &mut Vec<MetricViolation>) {
    let (head, value) = match line.rsplit_once(' ') {
        Some(p) => p,
        None => return found.push(MetricViolation::NotExposition(n)),
    };
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return found.push(MetricViolation::NotExposition(n));
    }
    let (name, labels) = match head.split_once('{') {
        Some((name, rest)) => match rest.strip_suffix('}') {
            Some(l) => (name, Some(l)),
            None => return found.push(MetricViolation::NotExposition(n)),
        },
        None => (head, None),
    };
    let Some((metric, bucket)) = family_of(name) else {
        return found.push(MetricViolation::UnknownMetric(name.to_owned()));
    };
    let mut seen: Vec<&str> = Vec::new();
    for pair in labels
        .map(|l| l.split(',').collect::<Vec<_>>())
        .unwrap_or_default()
    {
        let Some((k, v)) = pair.split_once('=') else {
            found.push(MetricViolation::NotExposition(n));
            continue;
        };
        let Some(v) = v.strip_prefix('"').and_then(|v| v.strip_suffix('"')) else {
            found.push(MetricViolation::NotExposition(n));
            continue;
        };
        if seen.contains(&k) {
            found.push(MetricViolation::NotExposition(n));
            continue;
        }
        seen.push(k);
        if k == "le" && bucket {
            if v != "+Inf" && !BUCKETS_MS.iter().any(|b| b.to_string() == v) {
                found.push(MetricViolation::NotExposition(n));
            }
            continue;
        }
        match Label::parse(k) {
            None => found.push(MetricViolation::UnknownLabel(k.to_owned())),
            Some(l) if !metric.labels().contains(&l) => {
                found.push(MetricViolation::LabelNotAllowed(l));
            }
            Some(Label::Tenant) if !TenantHash::is_shape(v) => {
                found.push(MetricViolation::BadLabelValue(Label::Tenant));
            }
            Some(Label::Tenant) => {}
            Some(l) if !code_ok(v) => found.push(MetricViolation::BadLabelValue(l)),
            Some(_) => {}
        }
    }
}

/// Scans an exposition: every line must be `# TYPE <catalogued> <its instrument>`, `# UNIT <catalogued> <its
/// unit>`, a sample of a catalogued metric with allowlisted labels and typed values, or the final `# EOF`; no line
/// may contain a planted canary. Returns every violation; empty = clean.
pub fn scan_export(text: &str, canaries: &[&str]) -> Vec<MetricViolation> {
    let mut found = Vec::new();
    for (i, c) in canaries.iter().enumerate() {
        if contains_canary(text, c) {
            found.push(MetricViolation::Canary(i));
        }
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let last = lines.len().saturating_sub(1);
    if lines.get(last) != Some(&"") || lines.get(last.saturating_sub(1)) != Some(&"# EOF") {
        found.push(MetricViolation::NotExposition(lines.len()));
    }
    for (i, line) in lines.iter().enumerate() {
        let n = i + 1;
        if line.is_empty() && i == last || *line == "# EOF" && i + 1 == last {
            continue;
        }
        if let Some(rest) = line.strip_prefix("# TYPE ") {
            let ok = rest.split_once(' ').is_some_and(|(name, kind)| {
                Metric::ALL
                    .iter()
                    .any(|m| m.exposition_name() == name && m.instrument().as_str() == kind)
            });
            if !ok {
                found.push(MetricViolation::NotExposition(n));
            }
        } else if let Some(rest) = line.strip_prefix("# UNIT ") {
            let ok = rest.split_once(' ').is_some_and(|(name, unit)| {
                Metric::ALL
                    .iter()
                    .any(|m| m.exposition_name() == name && m.openmetrics_unit() == Some(unit))
                    && name.ends_with(&format!("_{unit}"))
            });
            if !ok {
                found.push(MetricViolation::NotExposition(n));
            }
        } else if line.starts_with('#') || line.is_empty() {
            // `# HELP` free text, comments and blank lines are not part of this exposition.
            found.push(MetricViolation::NotExposition(n));
        } else {
            scan_sample(n, line, &mut found);
        }
    }
    found
}

// SPDX-License-Identifier: AGPL-3.0-only
//! Opt-in product telemetry allowlist (P17.06; blueprint §1.6; I-15; docs/operations/observability.md#product-telemetry).
//!
//! §1.6: "Telemetry is opt-in and minimal; no mail content, subject or sender is collected." [`accept`] is the one
//! gate an event passes before it is counted:
//!
//! 1. **Consent** — only [`Consent::OptedIn`]; the default is [`Consent::NotAsked`], which collects nothing.
//! 2. **Closed event set** — [`ProductEvent`], one per §1.6 success metric that can be observed without content.
//! 3. **Closed field set per event** — every field the event takes, each required, typed and from a closed value
//!    set where one exists (surface, plan) or a narrow shape (version `1.2.3`, bounded integers). There is no
//!    field for an identity (user, organization, device, IP) or for content (subject, sender, body).
//!
//! Any violation rejects the **whole** event ("violation fails"): an unknown field is never stripped and the rest
//! kept, because a client that sends `subject` is a bug that must surface, not a value to sanitise.

use std::fmt;

/// The user's telemetry choice.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Consent {
    /// Never asked: nothing is collected.
    #[default]
    NotAsked,
    /// Declined: nothing is collected.
    Declined,
    /// Opted in.
    OptedIn,
}

/// Value type and value set of a telemetry field.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shape {
    /// One of a closed set of codes.
    OneOf(&'static [&'static str]),
    /// `major.minor.patch`, digits only, at most 20 characters.
    Version,
    /// An integer `0..=max`.
    UpTo(u64),
}

/// The closed telemetry field allowlist.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TelemetryField {
    /// Client surface.
    Surface,
    /// App version `major.minor.patch`.
    AppVersion,
    /// Whole days since install (D7/D30 retention), at most 3 650.
    DaysSinceInstall,
    /// Duration in milliseconds, at most 1 hour.
    DurationMs,
    /// Small count, at most 10 000.
    Count,
    /// Plan code.
    Plan,
}

/// Client surfaces (I-01 six surfaces).
pub const SURFACES: &[&str] = &["web", "ios", "android", "macos", "windows", "linux"];
/// Plan codes (blueprint §2.1).
pub const PLANS: &[&str] = &["free", "pro", "ai", "team", "self_hosted"];

impl TelemetryField {
    /// Every field.
    pub const ALL: &'static [TelemetryField] = &[
        Self::Surface,
        Self::AppVersion,
        Self::DaysSinceInstall,
        Self::DurationMs,
        Self::Count,
        Self::Plan,
    ];

    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Surface => "surface",
            Self::AppVersion => "app_version",
            Self::DaysSinceInstall => "days_since_install",
            Self::DurationMs => "duration_ms",
            Self::Count => "count",
            Self::Plan => "plan",
        }
    }

    /// The field with wire name `name`.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|f| f.as_str() == name)
    }

    fn shape(self) -> Shape {
        match self {
            Self::Surface => Shape::OneOf(SURFACES),
            Self::AppVersion => Shape::Version,
            Self::DaysSinceInstall => Shape::UpTo(3_650),
            Self::DurationMs => Shape::UpTo(3_600_000),
            Self::Count => Shape::UpTo(10_000),
            Self::Plan => Shape::OneOf(PLANS),
        }
    }
}

macro_rules! events {
    ($($(#[$doc:meta])* $variant:ident = $name:literal : [$($field:ident),*];)*) => {
        /// The closed product telemetry event set (blueprint §1.6 success metrics).
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum ProductEvent {
            $($(#[$doc])* $variant,)*
        }

        impl ProductEvent {
            /// Every event.
            pub const ALL: &'static [ProductEvent] = &[$(ProductEvent::$variant,)*];

            /// Wire name.
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $name,)* }
            }

            /// The fields the event takes; every one is required.
            pub fn fields(self) -> &'static [TelemetryField] {
                match self { $(Self::$variant => &[$(TelemetryField::$field),*],)* }
            }
        }
    };
}

events! {
    /// Activation: an account connected and the first readable inbox shown.
    ActivationCompleted = "activation.completed": [Surface, AppVersion];
    /// A session started (D7/D30 retention from days since install).
    SessionStarted = "session.started": [Surface, AppVersion, DaysSinceInstall];
    /// A session ended in a crash (crash-free sessions).
    SessionCrashed = "session.crashed": [Surface, AppVersion];
    /// Time spent scanning the inbox in one visit.
    InboxScan = "inbox.scan": [Surface, DurationMs];
    /// Search latency (search p95).
    SearchLatency = "search.latency": [Surface, DurationMs];
    /// Message open latency (open p95).
    MessageOpenLatency = "message.open_latency": [Surface, DurationMs];
    /// Observed sync lag.
    SyncLag = "sync.lag": [Surface, DurationMs];
    /// The user marked a message as wrongly not Important (false-negative rate).
    ImportantMissedReported = "important.missed_reported": [Surface];
    /// Overrides applied in one visit (override burden).
    OverrideApplied = "override.applied": [Surface, Count];
    /// Paid conversion.
    PlanConverted = "plan.converted": [Plan];
    /// Churn.
    PlanChurned = "plan.churned": [Plan];
}

impl ProductEvent {
    /// The event with wire name `name`.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|e| e.as_str() == name)
    }
}

/// A decoded wire value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TelemetryValue {
    /// A string.
    Text(String),
    /// A non-negative integer.
    Int(u64),
    /// A boolean.
    Bool(bool),
}

/// Why an event is refused. Content-free: names only allowlisted things or the offending key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TelemetryError {
    /// The user has not opted in.
    NotOptedIn,
    /// The event is not in the allowlist.
    UnknownEvent,
    /// A key outside the field allowlist.
    UnknownField(String),
    /// An allowlisted field this event does not take.
    FieldNotAllowed(String),
    /// The same field twice.
    DuplicateField(String),
    /// A required field missing.
    MissingField(&'static str),
    /// A value of the wrong type or outside its value set.
    BadValue(&'static str),
}

impl TelemetryError {
    /// Machine code for the `towhom.telemetry.rejected` outcome label.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotOptedIn => "not_opted_in",
            Self::UnknownEvent => "unknown_event",
            Self::UnknownField(_) => "unknown_field",
            Self::FieldNotAllowed(_) => "field_not_allowed",
            Self::DuplicateField(_) => "duplicate_field",
            Self::MissingField(_) => "missing_field",
            Self::BadValue(_) => "bad_value",
        }
    }
}

impl fmt::Display for TelemetryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for TelemetryError {}

/// An event that passed [`accept`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcceptedEvent {
    event: ProductEvent,
    values: Vec<(TelemetryField, TelemetryValue)>,
}

impl AcceptedEvent {
    /// The event.
    pub fn event(&self) -> ProductEvent {
        self.event
    }

    /// One flat JSON object, fields in catalogue order. Every value is a closed-set code, a version or an integer,
    /// so nothing needs escaping.
    pub fn to_line(&self) -> String {
        let mut out = format!("{{\"event\":\"{}\"", self.event.as_str());
        for (f, v) in &self.values {
            match v {
                TelemetryValue::Text(s) => out.push_str(&format!(",\"{}\":\"{s}\"", f.as_str())),
                TelemetryValue::Int(n) => out.push_str(&format!(",\"{}\":{n}", f.as_str())),
                TelemetryValue::Bool(b) => out.push_str(&format!(",\"{}\":{b}", f.as_str())),
            }
        }
        out.push('}');
        out
    }
}

fn version_ok(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    s.len() <= 20
        && parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Accepts one product telemetry event, or refuses it whole.
pub fn accept(
    consent: Consent,
    event: &str,
    fields: &[(&str, TelemetryValue)],
) -> Result<AcceptedEvent, TelemetryError> {
    if consent != Consent::OptedIn {
        return Err(TelemetryError::NotOptedIn);
    }
    let ev = ProductEvent::parse(event).ok_or(TelemetryError::UnknownEvent)?;
    let mut got: Vec<(TelemetryField, TelemetryValue)> = Vec::new();
    for (key, value) in fields {
        let field = TelemetryField::parse(key)
            .ok_or_else(|| TelemetryError::UnknownField((*key).to_owned()))?;
        if !ev.fields().contains(&field) {
            return Err(TelemetryError::FieldNotAllowed((*key).to_owned()));
        }
        if got.iter().any(|(f, _)| *f == field) {
            return Err(TelemetryError::DuplicateField((*key).to_owned()));
        }
        let ok = match (field.shape(), value) {
            (Shape::OneOf(set), TelemetryValue::Text(s)) => set.contains(&s.as_str()),
            (Shape::Version, TelemetryValue::Text(s)) => version_ok(s),
            (Shape::UpTo(max), TelemetryValue::Int(n)) => *n <= max,
            _ => false,
        };
        if !ok {
            return Err(TelemetryError::BadValue(field.as_str()));
        }
        got.push((field, value.clone()));
    }
    let mut values = Vec::with_capacity(ev.fields().len());
    for f in ev.fields() {
        let Some(pos) = got.iter().position(|(g, _)| g == f) else {
            return Err(TelemetryError::MissingField(f.as_str()));
        };
        values.push(got.swap_remove(pos));
    }
    Ok(AcceptedEvent { event: ev, values })
}

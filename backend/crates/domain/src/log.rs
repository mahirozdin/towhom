// SPDX-License-Identifier: AGPL-3.0-only
//! Allowlisted log and telemetry schema (P5.09; I-10, I-15; docs/operations/observability.md#log-and-telemetry-schema).
//!
//! The backend writes logs and telemetry only as [`Event`]s: one JSON object per line with the keys `level`,
//! `event` and fields from the closed [`Field`] allowlist. A field value is typed by the field ([`Value`]): a
//! UUID, an integer, a boolean or a short lower-case code. There is no free-text value, so a body, subject,
//! sender, password, token or key has no place to go; error messages are logged as codes, never as text.
//!
//! [`scan`] is the matching leak scanner: it rejects any line that is not exactly this schema, and any line that
//! contains one of the caller's planted canary values (secrets, subjects, senders, body text) raw, lower-cased,
//! hex, base64 or percent-encoded. A secret written straight to the log (`eprintln!`, a formatted error) fails
//! the scan. Tests capture the lines of the current thread with [`capture`].

use crate::id::Uuid;
use std::cell::RefCell;
use std::fmt::{self, Write as _};
use std::time::{Duration, Instant};

/// Severity of an event.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    /// Diagnostic detail.
    Debug,
    /// Normal operation.
    Info,
    /// Recoverable problem.
    Warn,
    /// Failed operation.
    Error,
}

impl Level {
    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

/// The type a field's value must have.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A canonical UUID (lower-case, hyphenated).
    Id,
    /// A non-negative integer.
    Count,
    /// `true` / `false`.
    Flag,
    /// A short code: `[a-z0-9_.-]`, 1–64 characters.
    Code,
}

macro_rules! fields {
    ($($(#[$doc:meta])* $variant:ident = $name:literal : $kind:ident,)*) => {
        /// The closed allowlist of log and telemetry fields. Adding a field is a reviewed schema change; there is
        /// deliberately no field for a body, subject, snippet, sender, recipient, address, prompt, credential or key.
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Field {
            $($(#[$doc])* $variant,)*
        }

        impl Field {
            /// Every allowlisted field.
            pub const ALL: &'static [Field] = &[$(Field::$variant,)*];

            /// Wire name.
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $name,)* }
            }

            /// The value type this field accepts.
            pub fn kind(self) -> Kind {
                match self { $(Self::$variant => Kind::$kind,)* }
            }

            /// The field with wire name `name`, if it is allowlisted.
            pub fn parse(name: &str) -> Option<Self> {
                match name { $($name => Some(Self::$variant),)* _ => None }
            }
        }
    };
}

fields! {
    /// Tenant organization.
    OrganizationId = "organization_id": Id,
    /// Product user.
    UserId = "user_id": Id,
    /// Mailbox account.
    MailboxAccountId = "mailbox_account_id": Id,
    /// Vault secret row (`provider_secrets.id`).
    SecretId = "secret_id": Id,
    /// Product session.
    SessionId = "session_id": Id,
    /// Request correlation ID.
    RequestId = "request_id": Id,
    /// Job ID.
    JobId = "job_id": Id,
    /// KEK version of a vault row.
    KeyVersion = "key_version": Count,
    /// Generic count (rows, items, retries).
    Count = "count": Count,
    /// Duration in milliseconds.
    DurationMs = "duration_ms": Count,
    /// HTTP status code.
    Status = "status": Count,
    /// Operation outcome (`ok`, `error`, `denied`, …).
    Outcome = "outcome": Code,
    /// Which provider command or call (`imap_fetch`, …), never its arguments.
    Operation = "operation": Code,
    /// Machine error code (never an error message).
    ErrorCode = "error_code": Code,
    /// Mailbox authentication method code.
    AuthMethod = "auth_method": Code,
    /// Provider preset code.
    ProviderPreset = "provider_preset": Code,
    /// Whether an existing row was replaced or deleted.
    Changed = "changed": Flag,
}

/// Keys that every line carries besides its fields.
const ENVELOPE: &[&str] = &["level", "event"];

/// A typed field value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Value {
    /// A UUID.
    Id(Uuid),
    /// An integer.
    Count(u64),
    /// A boolean.
    Flag(bool),
    /// A static code (validated when the event is emitted).
    Code(&'static str),
}

impl Value {
    fn kind(&self) -> Kind {
        match self {
            Self::Id(_) => Kind::Id,
            Self::Count(_) => Kind::Count,
            Self::Flag(_) => Kind::Flag,
            Self::Code(_) => Kind::Code,
        }
    }
}

impl From<Uuid> for Value {
    fn from(v: Uuid) -> Self {
        Self::Id(v)
    }
}

impl From<u64> for Value {
    fn from(v: u64) -> Self {
        Self::Count(v)
    }
}

impl From<u32> for Value {
    fn from(v: u32) -> Self {
        Self::Count(u64::from(v))
    }
}

impl From<bool> for Value {
    fn from(v: bool) -> Self {
        Self::Flag(v)
    }
}

impl From<&'static str> for Value {
    fn from(v: &'static str) -> Self {
        Self::Code(v)
    }
}

/// Why an event or a log line is not allowed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Violation {
    /// The line is not one flat JSON object of strings, integers and booleans.
    NotSchema,
    /// A key outside the envelope and the [`Field`] allowlist (e.g. `subject`, `password`).
    UnknownKey(String),
    /// The same key twice.
    DuplicateKey(String),
    /// `level` or `event` missing or invalid.
    BadEnvelope,
    /// A value of the wrong type or shape for its field.
    BadValue(&'static str),
    /// A planted canary value (by its index in the caller's list) appears in the line, possibly encoded.
    Canary(usize),
}

impl fmt::Display for Violation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotSchema => f.write_str("line is not an allowlisted log object"),
            Self::UnknownKey(k) => write!(f, "key {k:?} is not in the log allowlist"),
            Self::DuplicateKey(k) => write!(f, "key {k:?} appears twice"),
            Self::BadEnvelope => f.write_str("level or event missing or invalid"),
            Self::BadValue(k) => write!(f, "value of {k:?} has the wrong type or shape"),
            Self::Canary(i) => write!(f, "planted sensitive value #{i} leaked into the log"),
        }
    }
}

impl std::error::Error for Violation {}

/// `[a-z0-9_.-]{1,64}`: the only string shape a log line can carry.
pub fn is_code(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')
        })
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

/// One structured log or telemetry event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Event {
    level: Level,
    name: &'static str,
    fields: Vec<(Field, Value)>,
}

impl Event {
    /// An event named `name` (a code such as `vault.store`).
    pub fn new(level: Level, name: &'static str) -> Self {
        Self {
            level,
            name,
            fields: Vec::new(),
        }
    }

    /// Adds a field.
    pub fn with(mut self, field: Field, value: impl Into<Value>) -> Self {
        self.fields.push((field, value.into()));
        self
    }

    /// Checks the event against the schema: name and codes well-formed, values of the field's type, no
    /// duplicate field.
    pub fn validate(&self) -> Result<(), Violation> {
        if !is_code(self.name) {
            return Err(Violation::BadEnvelope);
        }
        for (i, (field, value)) in self.fields.iter().enumerate() {
            if self.fields[..i].iter().any(|(f, _)| f == field) {
                return Err(Violation::DuplicateKey(field.as_str().to_owned()));
            }
            if value.kind() != field.kind() {
                return Err(Violation::BadValue(field.as_str()));
            }
            if let Value::Code(c) = value
                && !is_code(c)
            {
                return Err(Violation::BadValue(field.as_str()));
            }
        }
        Ok(())
    }

    /// The JSON line (without newline). Assumes [`Event::validate`] passed: every string is a code or a UUID,
    /// so nothing needs escaping.
    pub fn to_line(&self) -> String {
        let mut s = format!(
            "{{\"level\":\"{}\",\"event\":\"{}\"",
            self.level.as_str(),
            self.name
        );
        for (field, value) in &self.fields {
            let _ = write!(s, ",\"{}\":", field.as_str());
            let _ = match value {
                Value::Id(u) => write!(s, "\"{u}\""),
                Value::Count(n) => write!(s, "{n}"),
                Value::Flag(b) => write!(s, "{b}"),
                Value::Code(c) => write!(s, "\"{c}\""),
            };
        }
        s.push('}');
        s
    }
}

thread_local! {
    static CAPTURE: RefCell<Option<Vec<String>>> = const { RefCell::new(None) };
}

/// Emits `event`: one line on standard error, or into the current thread's [`capture`]. An event that fails
/// [`Event::validate`] is replaced by a `log.rejected` event carrying only the error code: an invalid event is
/// never written as-is.
pub fn emit(event: &Event) {
    let line = match event.validate() {
        Ok(()) => event.to_line(),
        Err(_) => Event::new(Level::Error, "log.rejected")
            .with(Field::ErrorCode, "schema_violation")
            .to_line(),
    };
    write_raw(&line);
}

/// Writes one already-formatted line to the log sink, bypassing the schema. Only the scanner's own red proof
/// uses it directly; production code goes through [`emit`].
pub fn write_raw(line: &str) {
    let captured = CAPTURE.with(|c| {
        let mut c = c.borrow_mut();
        match c.as_mut() {
            Some(lines) => {
                lines.push(line.to_owned());
                true
            }
            None => false,
        }
    });
    if !captured {
        // `eprintln!` (not a raw stderr handle) so the test harness captures it per test.
        eprintln!("{line}");
    }
}

/// How long one provider operation may take before it is worth a log line (P23.17). [TARGET]
pub const SLOW: Duration = Duration::from_secs(5);

/// Writes `provider.slow` with the name and the duration of an operation that took longer than its limit when it ends,
/// however it ends: done, failed or given up.
#[derive(Debug)]
pub struct Slow {
    operation: &'static str,
    began: Instant,
    limit: Duration,
}

impl Slow {
    /// Begins `operation` (a code, never an argument), which is slow after `limit`.
    pub fn after(limit: Duration, operation: &'static str) -> Self {
        Self {
            operation,
            began: Instant::now(),
            limit,
        }
    }
}

impl Drop for Slow {
    fn drop(&mut self) {
        let took = self.began.elapsed();
        if took > self.limit {
            let ms = u64::try_from(took.as_millis()).unwrap_or(u64::MAX);
            emit(
                &Event::new(Level::Warn, "provider.slow")
                    .with(Field::Operation, self.operation)
                    .with(Field::DurationMs, ms),
            );
        }
    }
}

/// Runs `f` with this thread's log lines captured instead of written; returns its result and the lines.
/// Nested captures are not supported (the inner one takes the lines).
pub fn capture<R>(f: impl FnOnce() -> R) -> (R, Vec<String>) {
    let previous = CAPTURE.with(|c| c.borrow_mut().replace(Vec::new()));
    let result = f();
    let lines = CAPTURE
        .with(|c| std::mem::replace(&mut *c.borrow_mut(), previous))
        .unwrap_or_default();
    (result, lines)
}

/// Starts capturing this thread's log lines (for async tests on a current-thread runtime, where a closure
/// cannot span `.await`s). Pair with [`finish_capture`].
pub fn start_capture() {
    CAPTURE.with(|c| *c.borrow_mut() = Some(Vec::new()));
}

/// Stops capturing and returns the captured lines.
pub fn finish_capture() -> Vec<String> {
    CAPTURE.with(|c| c.borrow_mut().take()).unwrap_or_default()
}

// --- scanner -------------------------------------------------------------------------------------------------

#[derive(Debug)]
enum Json {
    Str(String),
    Int,
    Bool,
}

/// Parses one flat JSON object of strings (no escapes beyond `\"` and `\\`), non-negative integers and booleans.
fn parse_flat(line: &str) -> Option<Vec<(String, Json)>> {
    let b = line.trim_end_matches(['\r', '\n']).as_bytes();
    let mut i = 0;
    let ws = |i: &mut usize| {
        while *i < b.len() && b[*i].is_ascii_whitespace() {
            *i += 1;
        }
    };
    let string = |i: &mut usize| -> Option<String> {
        if b.get(*i) != Some(&b'"') {
            return None;
        }
        *i += 1;
        let mut out = Vec::new();
        loop {
            match *b.get(*i)? {
                b'"' => {
                    *i += 1;
                    return String::from_utf8(out).ok();
                }
                b'\\' => {
                    out.push(*b.get(*i + 1)?);
                    *i += 2;
                }
                c => {
                    out.push(c);
                    *i += 1;
                }
            }
        }
    };
    ws(&mut i);
    if b.get(i) != Some(&b'{') {
        return None;
    }
    i += 1;
    let mut out = Vec::new();
    ws(&mut i);
    if b.get(i) == Some(&b'}') {
        i += 1;
    } else {
        loop {
            ws(&mut i);
            let key = string(&mut i)?;
            ws(&mut i);
            if b.get(i) != Some(&b':') {
                return None;
            }
            i += 1;
            ws(&mut i);
            let value = match *b.get(i)? {
                b'"' => Json::Str(string(&mut i)?),
                b't' if b[i..].starts_with(b"true") => {
                    i += 4;
                    Json::Bool
                }
                b'f' if b[i..].starts_with(b"false") => {
                    i += 5;
                    Json::Bool
                }
                c if c.is_ascii_digit() => {
                    while i < b.len() && b[i].is_ascii_digit() {
                        i += 1;
                    }
                    Json::Int
                }
                _ => return None,
            };
            out.push((key, value));
            ws(&mut i);
            match *b.get(i)? {
                b',' => i += 1,
                b'}' => {
                    i += 1;
                    break;
                }
                _ => return None,
            }
        }
    }
    ws(&mut i);
    (i == b.len()).then_some(out)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|x| format!("{x:02x}")).collect()
}

fn base64(bytes: &[u8], url: bool) -> String {
    let table: &[u8; 64] = if url {
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    } else {
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    };
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (k, &c)| n | (u32::from(c) << (16 - 8 * k)));
        for k in 0..=chunk.len() {
            out.push(table[((n >> (18 - 6 * k)) & 63) as usize] as char);
        }
    }
    out
}

fn percent(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|&c| {
            if c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'~') {
                (c as char).to_string()
            } else {
                format!("%{c:02X}")
            }
        })
        .collect()
}

/// The encodings of `canary` the scanner looks for. Base64 is checked at all three alignments, so a canary
/// embedded in a longer encoded value is found too.
fn encodings(canary: &str) -> Vec<String> {
    let raw = canary.as_bytes();
    let mut out = vec![
        canary.to_owned(),
        canary.to_lowercase(),
        hex(raw),
        percent(raw),
    ];
    for url in [false, true] {
        for pad in 0..3usize {
            let mut prefixed = vec![0u8; pad];
            prefixed.extend_from_slice(raw);
            let enc = base64(&prefixed, url);
            // Drop the characters touched by the padding prefix and the trailing partial group.
            let skip = if pad == 0 { 0 } else { (pad * 8).div_ceil(6) };
            let keep = (prefixed.len() / 3) * 4;
            if keep > skip + 4 {
                out.push(enc[skip..keep].to_owned());
            }
        }
    }
    out.retain(|e| e.len() >= 6);
    out.sort();
    out.dedup();
    out
}

/// Whether `text` holds `canary` raw, lower-cased, hex, base64 (standard or URL-safe, any alignment) or
/// percent-encoded. The same encodings as [`scan`]; used by the database and trace leak scans (E08, I-06).
/// Canaries shorter than 6 bytes never match (too likely to match by chance).
pub fn contains_canary(text: &str, canary: &str) -> bool {
    if canary.len() < 6 {
        return false;
    }
    let lower = text.to_lowercase();
    encodings(canary)
        .iter()
        .any(|e| text.contains(e.as_str()) || lower.contains(&e.to_lowercase()))
}

/// Scans one log line: it must be exactly the allowlisted schema, and must not contain any of `canaries` (the
/// sensitive values a test planted: credentials, keys, subjects, senders, body text) raw, lower-cased, hex,
/// base64 or percent-encoded. Canaries shorter than 6 bytes are ignored (too likely to match by chance).
/// Returns every violation found.
pub fn scan(line: &str, canaries: &[&str]) -> Vec<Violation> {
    let mut found = Vec::new();
    for (idx, canary) in canaries.iter().enumerate() {
        if contains_canary(line, canary) {
            found.push(Violation::Canary(idx));
        }
    }
    let Some(pairs) = parse_flat(line) else {
        found.push(Violation::NotSchema);
        return found;
    };
    let mut seen: Vec<&str> = Vec::new();
    let mut level = false;
    let mut event = false;
    for (key, value) in &pairs {
        if seen.contains(&key.as_str()) {
            found.push(Violation::DuplicateKey(key.clone()));
            continue;
        }
        seen.push(key);
        match (key.as_str(), value) {
            ("level", Json::Str(v)) => {
                level = ["debug", "info", "warn", "error"].contains(&v.as_str());
            }
            ("event", Json::Str(v)) => event = is_code(v),
            (k, _) if ENVELOPE.contains(&k) => {}
            (k, v) => match Field::parse(k) {
                None => found.push(Violation::UnknownKey(k.to_owned())),
                Some(field) => {
                    let ok = match (field.kind(), v) {
                        (Kind::Id, Json::Str(s)) => is_uuid(s),
                        (Kind::Code, Json::Str(s)) => is_code(s),
                        (Kind::Count, Json::Int) | (Kind::Flag, Json::Bool) => true,
                        _ => false,
                    };
                    if !ok {
                        found.push(Violation::BadValue(field.as_str()));
                    }
                }
            },
        }
    }
    if !level || !event {
        found.push(Violation::BadEnvelope);
    }
    found
}

/// Scans every line; returns `(line index, violation)` for each finding. An empty result is a clean log.
pub fn scan_all(lines: &[String], canaries: &[&str]) -> Vec<(usize, Violation)> {
    lines
        .iter()
        .enumerate()
        .flat_map(|(i, l)| scan(l, canaries).into_iter().map(move |v| (i, v)))
        .collect()
}

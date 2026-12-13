// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-api`: the stateless API process (blueprint §5.6).
//!
//! P4.05 stage: the only route is `GET /health`, served over plain HTTP/1.1 with the standard library so
//! `verify:smoke` can start a real process and drive the web client against it. The only provider is the
//! fake-provider stub (`--fake-provider`); the real fake provider arrives in P5, the REST surface with
//! `contracts/openapi.yaml` (P4.06) and the HTTP framework with the server API crate. Every connection is
//! answered once and closed; no request body, header value or path is logged (I-06).
//!
//! P4.15: the stub follows the P4.06 transport contract (`contracts/openapi.yaml`, docs/api/rest.md): every
//! response carries `X-Request-Id` (a valid one echoed, otherwise generated) and `Cache-Control: no-store`, and
//! every error is the typed envelope `{"error": {code, message, retryable, request_id}}`. A wrong method on
//! `/health` keeps the HTTP `405` with `Allow: GET`; the contract's `ErrorCode` has no method code, so its body
//! carries the closest typed code, `bad_request`.
//!
//! P5.16: with a database configured (`DATABASE_URL` / `DATABASE_URL_FILE`), the process is the composition root
//! ([`root`]): it serves the `server-api` router over the shared service layer instead of this stub. Without one,
//! `--fake-provider` still starts the health-only stub above (used by `verify:smoke`, which runs without PostgreSQL).

pub mod mail;
pub mod migrate;
pub mod root;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Listen address when `--listen` is not given (loopback only).
pub const DEFAULT_LISTEN: &str = "127.0.0.1:8080";

/// Longest request line or header line accepted; longer input is a 400.
const MAX_LINE: usize = 8 * 1024;

/// Which mail provider backs the process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderMode {
    /// Fake-provider stub for development and the run test; never talks to a real mail server.
    Fake,
    /// The real IMAP + SMTP and JMAP providers through the mailbox services ([`mail`]; needs a database).
    Real,
}

impl ProviderMode {
    fn name(self) -> &'static str {
        match self {
            ProviderMode::Fake => "fake",
            ProviderMode::Real => "real",
        }
    }
}

/// Process configuration parsed from the command line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// Socket address to bind, e.g. `127.0.0.1:8080`.
    pub listen: String,
    /// Provider backing the process.
    pub provider: ProviderMode,
}

impl Config {
    /// Parses `--fake-provider` or `--real-providers` (one is required) and `--listen <addr>`.
    pub fn from_args<I, S>(args: I) -> Result<Config, String>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut listen = DEFAULT_LISTEN.to_string();
        let mut provider = None;
        let mut it = args.into_iter().map(Into::into);
        while let Some(arg) = it.next() {
            match arg.as_str() {
                "--fake-provider" | "--real-providers" => {
                    let mode = if arg == "--fake-provider" {
                        ProviderMode::Fake
                    } else {
                        ProviderMode::Real
                    };
                    if provider.is_some_and(|p| p != mode) {
                        return Err(
                            "--fake-provider and --real-providers exclude each other".into()
                        );
                    }
                    provider = Some(mode);
                }
                "--listen" => listen = it.next().ok_or("--listen needs an address")?,
                other => return Err(format!("unknown argument: {other}")),
            }
        }
        let provider =
            provider.ok_or("no provider configured: --fake-provider (stub) or --real-providers")?;
        Ok(Config { listen, provider })
    }
}

/// A contract `RequestId`: `^[A-Za-z0-9._-]+$`, 1..=128 characters.
fn valid_request_id(v: &str) -> bool {
    (1..=128).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// A fresh request ID, unique within the process (time plus a counter), e.g. `req_1890f3a2c4d5e6f7_0`.
fn generated_request_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let c = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("req_{n:x}_{c:x}")
}

/// The typed error body `{"error": {code, message, retryable, request_id}}`. Every argument is a fixed
/// literal or a validated request ID, so nothing needs JSON escaping.
fn error_body(code: &str, message: &str, request_id: &str) -> String {
    format!(
        r#"{{"error":{{"code":"{code}","message":"{message}","retryable":false,"request_id":"{request_id}"}}}}"#
    )
}

/// Status line, extra headers and JSON body for one request.
fn route(
    method: &str,
    path: &str,
    provider: ProviderMode,
    request_id: &str,
) -> (&'static str, &'static str, String) {
    let path = path.split('?').next().unwrap_or(path);
    match (method, path) {
        ("GET", "/health") => (
            "200 OK",
            "",
            format!(r#"{{"status":"ok","provider":"{}"}}"#, provider.name()),
        ),
        (_, "/health") => (
            "405 Method Not Allowed",
            "Allow: GET\r\n",
            error_body("bad_request", "Method not allowed", request_id),
        ),
        _ => (
            "404 Not Found",
            "",
            error_body("not_found", "Not found", request_id),
        ),
    }
}

/// One line as raw bytes: header values may carry non-UTF-8 bytes (e.g. Latin-1), which must not end header
/// reading before `X-Request-Id` is seen.
fn read_line<R: BufRead>(reader: &mut R) -> Option<Vec<u8>> {
    let mut line = Vec::new();
    let n = Read::take(&mut *reader, MAX_LINE as u64 + 1)
        .read_until(b'\n', &mut line)
        .ok()?;
    (n > 0 && n <= MAX_LINE && line.ends_with(b"\n")).then_some(line)
}

fn handle(stream: TcpStream, provider: ProviderMode) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let parsed = read_line(&mut reader).and_then(|line| {
        let line = String::from_utf8(line).ok()?;
        let mut parts = line.split_whitespace();
        let (method, path, version) = (parts.next()?, parts.next()?, parts.next()?);
        (version.starts_with("HTTP/1.") && parts.next().is_none())
            .then(|| (method.to_string(), path.to_string()))
    });
    let (request_id, (status, extra, body)) = match parsed {
        Some((method, path)) => {
            // Read the headers; only a valid `X-Request-Id` is used (echoed), nothing is logged.
            let mut echoed = None;
            while let Some(h) = read_line(&mut reader) {
                if h == b"\r\n" || h == b"\n" {
                    break;
                }
                let Some(colon) = h.iter().position(|&b| b == b':') else {
                    continue;
                };
                let (name, value) = (&h[..colon], &h[colon + 1..]);
                if name.trim_ascii().eq_ignore_ascii_case(b"x-request-id") {
                    // A non-UTF-8 value is not a valid ID: a generated one replaces it.
                    echoed = std::str::from_utf8(value)
                        .ok()
                        .map(str::trim)
                        .filter(|v| valid_request_id(v))
                        .map(str::to_string);
                }
            }
            let id = echoed.unwrap_or_else(generated_request_id);
            let reply = route(&method, &path, provider, &id);
            (id, reply)
        }
        None => {
            let id = generated_request_id();
            let body = error_body("bad_request", "Malformed request line", &id);
            (id, ("400 Bad Request", "", body))
        }
    };
    let mut out = stream;
    write!(
        out,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Request-Id: {request_id}\r\n{extra}Connection: close\r\n\r\n{body}",
        body.len()
    )?;
    out.flush()
}

/// Serves requests on `listener` until the process ends; one short-lived thread per connection.
pub fn serve(listener: TcpListener, provider: ProviderMode) {
    for stream in listener.incoming().flatten() {
        std::thread::spawn(move || {
            let _ = handle(stream, provider);
        });
    }
}

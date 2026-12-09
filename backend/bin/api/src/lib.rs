// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-api`: the stateless API process (blueprint §5.6).
//!
//! P4.05 stage: the only route is `GET /health`, served over plain HTTP/1.1 with the standard library so
//! `verify:smoke` can start a real process and drive the web client against it. The only provider is the
//! fake-provider stub (`--fake-provider`); the real fake provider arrives in P5, the REST surface with
//! `contracts/openapi.yaml` (P4.06) and the HTTP framework with the server API crate. Every connection is
//! answered once and closed; no request body, header value or path is logged (I-06).

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

/// Listen address when `--listen` is not given (loopback only).
pub const DEFAULT_LISTEN: &str = "127.0.0.1:8080";

/// Longest request line or header line accepted; longer input is a 400.
const MAX_LINE: usize = 8 * 1024;

/// Which mail provider backs the process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderMode {
    /// Fake-provider stub for development and the run test; never talks to a real mail server.
    Fake,
}

impl ProviderMode {
    fn name(self) -> &'static str {
        match self {
            ProviderMode::Fake => "fake",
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
    /// Parses `--fake-provider` (required: no real provider exists yet) and `--listen <addr>`.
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
                "--fake-provider" => provider = Some(ProviderMode::Fake),
                "--listen" => listen = it.next().ok_or("--listen needs an address")?,
                other => return Err(format!("unknown argument: {other}")),
            }
        }
        let provider = provider.ok_or(
            "no provider configured: only the fake-provider stub exists (--fake-provider)",
        )?;
        Ok(Config { listen, provider })
    }
}

/// Status line, extra headers and JSON body for one request.
fn route(method: &str, path: &str, provider: ProviderMode) -> (&'static str, &'static str, String) {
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
            r#"{"error":"method_not_allowed"}"#.to_string(),
        ),
        _ => ("404 Not Found", "", r#"{"error":"not_found"}"#.to_string()),
    }
}

fn read_line<R: BufRead>(reader: &mut R) -> Option<String> {
    let mut line = String::new();
    let n = Read::take(&mut *reader, MAX_LINE as u64 + 1)
        .read_line(&mut line)
        .ok()?;
    (n > 0 && n <= MAX_LINE && line.ends_with('\n')).then_some(line)
}

fn handle(stream: TcpStream, provider: ProviderMode) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let parsed = read_line(&mut reader).and_then(|line| {
        let mut parts = line.split_whitespace();
        let (method, path, version) = (parts.next()?, parts.next()?, parts.next()?);
        (version.starts_with("HTTP/1.") && parts.next().is_none())
            .then(|| (method.to_string(), path.to_string()))
    });
    let (status, extra, body) = match parsed {
        Some((method, path)) => {
            // Drain the headers; nothing in them is used yet.
            while let Some(h) = read_line(&mut reader) {
                if h == "\r\n" || h == "\n" {
                    break;
                }
            }
            route(&method, &path, provider)
        }
        None => (
            "400 Bad Request",
            "",
            r#"{"error":"bad_request"}"#.to_string(),
        ),
    };
    let mut out = stream;
    write!(
        out,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{extra}Connection: close\r\n\r\n{body}",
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

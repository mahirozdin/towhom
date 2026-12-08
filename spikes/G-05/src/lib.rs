// SPDX-License-Identifier: AGPL-3.0-only
//! G-05 spike helpers: just enough IMAP (RFC 9051/3501 + CONDSTORE/QRESYNC, IDLE, MOVE, UIDPLUS), SMTP
//! submission (RFC 6409/5321) and JMAP (RFC 8620/8621) to probe the Stalwart reference server. Spike code,
//! not the backend provider engine: the crate audit for the real engine is in docs/benchmarks/g05-provider-engine.md.

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

/// Where the spike server listens and which synthetic account to use (defaults match compose.yaml).
#[derive(Debug, Clone)]
pub struct Config {
    pub imap_addr: String,
    pub smtp_addr: String,
    pub jmap_url: String,
    /// Implicit-TLS IMAP (993, Stalwart's self-signed certificate) and HTTPS (443) for the connection-scale probe.
    pub imaps_addr: String,
    pub https_addr: String,
    pub user: String,
    pub password: String,
}

impl Config {
    pub fn from_env() -> Self {
        let var = |k: &str, d: &str| std::env::var(k).unwrap_or_else(|_| d.to_string());
        let imap_port = var("G05_IMAP_PORT", "31143");
        let http_port = var("G05_HTTP_PORT", "38080");
        let smtp_port = var("G05_SMTP_PORT", "31587");
        let imaps_port = var("G05_IMAPS_PORT", "31993");
        let https_port = var("G05_HTTPS_PORT", "38443");
        Self {
            imap_addr: format!("127.0.0.1:{imap_port}"),
            smtp_addr: format!("127.0.0.1:{smtp_port}"),
            jmap_url: format!("http://127.0.0.1:{http_port}"),
            imaps_addr: format!("127.0.0.1:{imaps_port}"),
            https_addr: format!("127.0.0.1:{https_port}"),
            user: var("G05_USER", "alice@towhom.test"),
            password: var("G05_PASSWORD", "towhom-g05-spike-alice"),
        }
    }
}

// ───────────────────────────── IMAP ─────────────────────────────

/// Mailbox state from a SELECT response.
#[derive(Debug, Clone, Default)]
pub struct Selected {
    pub exists: u32,
    pub uid_validity: u32,
    pub uid_next: u32,
    /// `HIGHESTMODSEQ` (CONDSTORE/QRESYNC); 0 when the server did not send it.
    pub highest_modseq: u64,
    /// Every untagged line of the SELECT response (VANISHED / FETCH lines of a QRESYNC select).
    pub untagged: Vec<String>,
}

/// A completed command: the untagged lines and the tagged completion line (its response codes, e.g.
/// `APPENDUID`, ride on the tagged line).
#[derive(Debug, Clone)]
pub struct Response {
    pub untagged: Vec<String>,
    pub tagged: String,
}

/// A minimal synchronous IMAP session over plain TCP (the spike server is loopback-only).
pub struct ImapSession {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
    greeting: String,
    tag: u32,
}

/// Encodes an IMAP quoted string (RFC 9051 §4.3): backslash and double quote are escaped.
/// Non-ASCII is sent as UTF-8, which IMAP4rev2 allows in quoted strings.
pub fn quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        if c == '"' || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

impl ImapSession {
    pub fn connect(addr: &str) -> Result<Self, String> {
        let stream = TcpStream::connect(addr).map_err(|e| format!("connect {addr}: {e}"))?;
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| e.to_string())?;
        let writer = stream.try_clone().map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(stream);
        let mut greeting = String::new();
        reader
            .read_line(&mut greeting)
            .map_err(|e| format!("greeting: {e}"))?;
        Ok(Self {
            reader,
            writer,
            greeting: greeting.trim_end().to_string(),
            tag: 0,
        })
    }

    pub fn greeting(&self) -> &str {
        &self.greeting
    }

    fn next_tag(&mut self) -> String {
        self.tag += 1;
        format!("s{}", self.tag)
    }

    fn send(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.writer.write_all(bytes).map_err(|e| e.to_string())
    }

    /// Reads one logical response line. A line ending in a literal announcement `{n}` (or `{n+}`) is followed
    /// by exactly n raw bytes and then the rest of the line (RFC 9051 §4.3), so a literal holding CRLF never
    /// splits the response. Bytes are decoded lossily: the spike only inspects ASCII structure.
    fn read_line(&mut self) -> Result<String, String> {
        let mut out: Vec<u8> = Vec::new();
        loop {
            let mut chunk = Vec::new();
            let n = self
                .reader
                .read_until(b'\n', &mut chunk)
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("connection closed".into());
            }
            while matches!(chunk.last(), Some(b'\n' | b'\r')) {
                chunk.pop();
            }
            let literal = literal_len(&chunk);
            out.extend_from_slice(&chunk);
            match literal {
                Some(len) => {
                    let mut lit = vec![0u8; len];
                    self.reader
                        .read_exact(&mut lit)
                        .map_err(|e| format!("literal: {e}"))?;
                    out.extend_from_slice(b"\r\n");
                    out.extend_from_slice(&lit);
                }
                None => return Ok(String::from_utf8_lossy(&out).into_owned()),
            }
        }
    }

    /// Reads until the tagged completion of `tag`; a tagged OK is `Ok`, NO/BAD is `Err(tagged line)`.
    fn finish(&mut self, tag: &str) -> Result<Response, String> {
        let prefix = format!("{tag} ");
        let mut untagged = Vec::new();
        loop {
            let line = self.read_line()?;
            if let Some(rest) = line.strip_prefix(&prefix) {
                return if rest.starts_with("OK") {
                    Ok(Response {
                        untagged,
                        tagged: line,
                    })
                } else {
                    Err(line)
                };
            }
            untagged.push(line);
        }
    }

    /// Sends one command line and waits for its tagged completion.
    pub fn run(&mut self, cmd: &str) -> Result<Response, String> {
        let tag = self.next_tag();
        self.send(format!("{tag} {cmd}\r\n").as_bytes())?;
        self.finish(&tag)
    }

    /// Sends one command; returns the untagged lines on a tagged OK, or the tagged line as the error.
    fn command(&mut self, cmd: &str) -> Result<Vec<String>, String> {
        self.run(cmd).map(|r| r.untagged)
    }

    pub fn capability(&mut self) -> Result<Vec<String>, String> {
        let lines = self.command("CAPABILITY")?;
        Ok(lines
            .iter()
            .filter_map(|l| l.strip_prefix("* CAPABILITY "))
            .flat_map(|l| l.split_whitespace().map(str::to_string))
            .collect())
    }

    pub fn login(&mut self, user: &str, password: &str) -> Result<(), String> {
        self.command(&format!("LOGIN {} {}", quote(user), quote(password)))
            .map(|_| ())
    }

    pub fn select(&mut self, mailbox: &str) -> Result<Selected, String> {
        self.select_with(mailbox, "")
    }

    /// `SELECT mailbox (QRESYNC (uidvalidity modseq))` (RFC 7162 §3.2.5); needs `ENABLE QRESYNC` first.
    pub fn select_qresync(
        &mut self,
        mailbox: &str,
        uid_validity: u32,
        modseq: u64,
    ) -> Result<Selected, String> {
        self.select_with(mailbox, &format!(" (QRESYNC ({uid_validity} {modseq}))"))
    }

    fn select_with(&mut self, mailbox: &str, params: &str) -> Result<Selected, String> {
        let lines = self.command(&format!("SELECT {}{params}", quote(mailbox)))?;
        let mut sel = Selected::default();
        for l in &lines {
            if let Some(n) = l.strip_prefix("* ").and_then(|r| r.strip_suffix(" EXISTS")) {
                sel.exists = n.parse().unwrap_or(0);
            }
            if let Some(v) = code_value(l, "UIDVALIDITY") {
                sel.uid_validity = v;
            }
            if let Some(v) = code_value(l, "UIDNEXT") {
                sel.uid_next = v;
            }
            if let Some(v) = code_value(l, "HIGHESTMODSEQ") {
                sel.highest_modseq = v;
            }
        }
        sel.untagged = lines;
        Ok(sel)
    }

    /// `ENABLE <cap>` (RFC 5161); returns the capabilities the server reports as enabled.
    pub fn enable(&mut self, cap: &str) -> Result<Vec<String>, String> {
        let lines = self.command(&format!("ENABLE {cap}"))?;
        Ok(lines
            .iter()
            .filter_map(|l| l.strip_prefix("* ENABLED"))
            .flat_map(|l| l.split_whitespace().map(str::to_string))
            .collect())
    }

    pub fn create(&mut self, mailbox: &str) -> Result<(), String> {
        self.command(&format!("CREATE {}", quote(mailbox)))
            .map(|_| ())
    }

    pub fn delete(&mut self, mailbox: &str) -> Result<(), String> {
        self.command(&format!("DELETE {}", quote(mailbox)))
            .map(|_| ())
    }

    /// `APPEND mailbox (flags) {n}` with a synchronizing literal; returns `(uidvalidity, uid)` from the
    /// UIDPLUS `APPENDUID` response code (RFC 4315), or an error if the server does not send it.
    pub fn append(
        &mut self,
        mailbox: &str,
        flags: &str,
        message: &[u8],
    ) -> Result<(u32, u32), String> {
        let tag = self.next_tag();
        self.send(
            format!(
                "{tag} APPEND {} ({flags}) {{{}}}\r\n",
                quote(mailbox),
                message.len()
            )
            .as_bytes(),
        )?;
        let cont = self.read_line()?;
        if !cont.starts_with('+') {
            return Err(cont);
        }
        self.send(message)?;
        self.send(b"\r\n")?;
        let resp = self.finish(&tag)?;
        let v = code_tokens(&resp.tagged, "APPENDUID")
            .ok_or_else(|| format!("no APPENDUID: {}", resp.tagged))?;
        match v.as_slice() {
            [uv, uid] => Ok((
                uv.parse().map_err(|_| resp.tagged.clone())?,
                uid.parse().map_err(|_| resp.tagged.clone())?,
            )),
            _ => Err(format!("bad APPENDUID: {}", resp.tagged)),
        }
    }

    /// `UID SEARCH <criteria>`; returns the UIDs of the `* SEARCH` response.
    pub fn uid_search(&mut self, criteria: &str) -> Result<Vec<u32>, String> {
        let lines = self.command(&format!("UID SEARCH {criteria}"))?;
        Ok(lines
            .iter()
            .filter_map(|l| l.strip_prefix("* SEARCH"))
            .flat_map(|l| l.split_whitespace().filter_map(|n| n.parse().ok()))
            .collect())
    }

    /// UIDs in the selected mailbox whose `Message-ID` header equals `message_id` (with angle brackets),
    /// found by fetching the header field of every message. Used for send reconciliation instead of
    /// `UID SEARCH HEADER Message-ID`, which Stalwart v1.2.4 answers with no matches (see the G-05 report).
    pub fn uids_with_message_id(&mut self, message_id: &str) -> Result<Vec<u32>, String> {
        let all = self.uid_search("ALL")?;
        if all.is_empty() {
            return Ok(Vec::new());
        }
        let set = all.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        let resp = self.run(&format!(
            "UID FETCH {set} (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])"
        ))?;
        Ok(resp
            .untagged
            .iter()
            .filter(|l| l.contains(" FETCH ("))
            .filter_map(|l| {
                let uid: u32 = l[l.find("UID ")? + 4..]
                    .split(|c: char| !c.is_ascii_digit())
                    .next()?
                    .parse()
                    .ok()?;
                (header_value(l, "Message-ID")? == message_id).then_some(uid)
            })
            .collect())
    }

    /// `IDLE` (RFC 2177): sends the command and waits for the continuation; returns the tag for [`Self::idle_done`].
    pub fn idle_start(&mut self) -> Result<String, String> {
        let tag = self.next_tag();
        self.send(format!("{tag} IDLE\r\n").as_bytes())?;
        let cont = self.read_line()?;
        if cont.starts_with('+') {
            Ok(tag)
        } else {
            Err(cont)
        }
    }

    /// While idling, reads untagged lines until one satisfies `pred` or `timeout` passes.
    pub fn idle_wait(
        &mut self,
        timeout: Duration,
        pred: impl Fn(&str) -> bool,
    ) -> Result<Vec<String>, String> {
        let deadline = std::time::Instant::now() + timeout;
        let mut seen = Vec::new();
        let result = loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                break Err(format!(
                    "no matching IDLE update within {timeout:?}: {seen:?}"
                ));
            }
            self.reader
                .get_ref()
                .set_read_timeout(Some(left))
                .map_err(|e| e.to_string())?;
            match self.read_line() {
                Ok(line) => {
                    let hit = pred(&line);
                    seen.push(line);
                    if hit {
                        break Ok(seen);
                    }
                }
                Err(e) => break Err(format!("{e} after {seen:?}")),
            }
        };
        self.reader
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| e.to_string())?;
        result
    }

    /// Ends IDLE with `DONE` and waits for the tagged completion.
    pub fn idle_done(&mut self, tag: &str) -> Result<Response, String> {
        self.send(b"DONE\r\n")?;
        self.finish(tag)
    }

    pub fn logout(&mut self) -> Result<(), String> {
        self.command("LOGOUT").map(|_| ())
    }
}

/// Reads `[NAME <number>]` from a response line, e.g. `* OK [UIDVALIDITY 42] …`.
fn code_value<T: std::str::FromStr>(line: &str, name: &str) -> Option<T> {
    match code_tokens(line, name)?.as_slice() {
        [v] => v.parse().ok(),
        _ => None,
    }
}

/// Reads the arguments of a response code `[NAME a b c]` as tokens, e.g. `[COPYUID 7 3 9]` → `["7","3","9"]`.
pub fn code_tokens(line: &str, name: &str) -> Option<Vec<String>> {
    let start = line.find(&format!("[{name} "))? + name.len() + 2;
    let end = start + line[start..].find(']')?;
    Some(
        line[start..end]
            .split_whitespace()
            .map(str::to_string)
            .collect(),
    )
}

/// The unfolded value of the first `name:` header field in `raw` (case-insensitive name), trimmed.
pub fn header_value(raw: &str, name: &str) -> Option<String> {
    let lines: Vec<&str> = raw.split("\r\n").collect();
    let prefix = format!("{}:", name.to_ascii_lowercase());
    let start = lines
        .iter()
        .position(|l| l.to_ascii_lowercase().starts_with(&prefix))?;
    let mut value = lines[start][prefix.len()..].to_string();
    for cont in &lines[start + 1..] {
        if cont.starts_with(' ') || cont.starts_with('\t') {
            value.push(' ');
            value.push_str(cont.trim_start());
        } else {
            break;
        }
    }
    Some(value.trim().to_string())
}

/// `Some(n)` when a response line ends in a literal announcement `{n}` / `{n+}` (RFC 9051 §4.3, RFC 7888).
fn literal_len(line: &[u8]) -> Option<usize> {
    let s = std::str::from_utf8(line).ok()?;
    let body = s.strip_suffix('}')?;
    let open = body.rfind('{')?;
    let digits = body[open + 1..]
        .strip_suffix('+')
        .unwrap_or(&body[open + 1..]);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

/// Expands an IMAP sequence set (`3`, `2:4`, `1,5:6`) into numbers; `*` is not supported (spike inputs only).
pub fn sequence_set(set: &str) -> Vec<u32> {
    let mut out = Vec::new();
    for part in set.split(',') {
        match part.split_once(':') {
            Some((a, b)) => {
                if let (Ok(a), Ok(b)) = (a.parse::<u32>(), b.parse::<u32>()) {
                    out.extend(a.min(b)..=a.max(b));
                }
            }
            None => out.extend(part.parse::<u32>().ok()),
        }
    }
    out
}

// ───────────────────────────── SMTP ─────────────────────────────

/// Why a submission did not end with a final positive reply. The split is what the send state machine needs
/// (ADR-0006): `Rejected` and `NotSent` are definite (the message was not taken), `Ambiguous` is not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubmitError {
    /// The server answered with a negative reply (4xx/5xx): it did not take the message.
    Rejected { code: u16, text: String },
    /// The connection failed before the end-of-data marker was written: the server cannot have the message
    /// (it never saw `<CRLF>.<CRLF>`), so a retry is safe.
    NotSent(String),
    /// The end-of-data marker was written but no final reply arrived. The server may or may not have queued
    /// the message: reconcile by Message-ID, never blind-retry (`ambiguous_submission`).
    Ambiguous(String),
}

/// Dot-stuffs a message for the SMTP DATA phase (RFC 5321 §4.5.2) and normalises the end to CRLF.
/// Returns the bytes to send *before* the end-of-data marker `.\r\n`.
pub fn dot_stuff(message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(message.len() + 8);
    let mut at_line_start = true;
    for &b in message {
        if at_line_start && b == b'.' {
            out.push(b'.');
        }
        out.push(b);
        at_line_start = b == b'\n';
    }
    if !out.ends_with(b"\r\n") {
        out.extend_from_slice(b"\r\n");
    }
    out
}

struct Smtp {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
}

impl Smtp {
    /// Reads one (possibly multi-line) reply; `Err` is a transport failure (closed, timeout, garbage).
    fn reply(&mut self) -> Result<(u16, String), String> {
        let mut text = String::new();
        loop {
            let mut line = String::new();
            let n = self
                .reader
                .read_line(&mut line)
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("connection closed without a reply".into());
            }
            let line = line.trim_end();
            let code: u16 = line
                .get(..3)
                .and_then(|c| c.parse().ok())
                .ok_or_else(|| format!("malformed reply: {line}"))?;
            text.push_str(line.get(4..).unwrap_or(""));
            if line.as_bytes().get(3) != Some(&b'-') {
                return Ok((code, text));
            }
            text.push('\n');
        }
    }

    fn send(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.writer.write_all(bytes).map_err(|e| e.to_string())
    }

    /// Sends a command and requires a reply in `ok` (e.g. 2xx); before end-of-data every failure is definite.
    fn step(
        &mut self,
        cmd: &str,
        ok: std::ops::RangeInclusive<u16>,
    ) -> Result<String, SubmitError> {
        self.send(format!("{cmd}\r\n").as_bytes())
            .map_err(SubmitError::NotSent)?;
        let (code, text) = self.reply().map_err(SubmitError::NotSent)?;
        if ok.contains(&code) {
            Ok(text)
        } else {
            Err(SubmitError::Rejected { code, text })
        }
    }
}

/// Submits one message over plain SMTP with AUTH PLAIN (spike: loopback only, no TLS — the product is
/// TLS-only, ADR-0009). Returns the final `250` reply text. Failure classification follows [`SubmitError`]:
/// everything up to and including writing the message body is definite; once the end-of-data marker is
/// written, a missing reply is `Ambiguous`.
pub fn smtp_submit(
    addr: &str,
    user: &str,
    password: &str,
    from: &str,
    rcpts: &[&str],
    message: &[u8],
) -> Result<String, SubmitError> {
    let stream = TcpStream::connect(addr)
        .map_err(|e| SubmitError::NotSent(format!("connect {addr}: {e}")))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| SubmitError::NotSent(e.to_string()))?;
    let writer = stream
        .try_clone()
        .map_err(|e| SubmitError::NotSent(e.to_string()))?;
    let mut s = Smtp {
        reader: BufReader::new(stream),
        writer,
    };
    let (code, text) = s.reply().map_err(SubmitError::NotSent)?;
    if code != 220 {
        return Err(SubmitError::Rejected { code, text });
    }
    s.step("EHLO spike.towhom.test", 250..=250)?;
    let token = STANDARD.encode(format!("\0{user}\0{password}"));
    s.step(&format!("AUTH PLAIN {token}"), 235..=235)?;
    s.step(&format!("MAIL FROM:<{from}>"), 250..=250)?;
    for r in rcpts {
        s.step(&format!("RCPT TO:<{r}>"), 250..=251)?;
    }
    s.step("DATA", 354..=354)?;
    s.send(&dot_stuff(message)).map_err(SubmitError::NotSent)?;
    // From here on the server may have the complete message: no reply means "unknown", not "failed".
    s.send(b".\r\n").map_err(SubmitError::Ambiguous)?;
    let (code, text) = s.reply().map_err(SubmitError::Ambiguous)?;
    if code != 250 {
        return Err(SubmitError::Rejected { code, text });
    }
    let _ = s.send(b"QUIT\r\n");
    Ok(text)
}

/// Fault injected by [`FaultProxy`] into one SMTP connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// Forward the whole message including `<CRLF>.<CRLF>`, then swallow the server's final reply and close
    /// the client side: the server has queued the message, the client never hears about it.
    DropFinalReply,
    /// Forward the body but not the end-of-data marker, then close both sides: the server never completes
    /// the transaction, the client (which did write the marker) cannot tell this apart from `DropFinalReply`.
    CutBeforeEndOfData,
}

/// A one-connection TCP proxy in front of the SMTP server that injects a [`Fault`] at the end of DATA.
pub struct FaultProxy {
    pub addr: String,
    handle: std::thread::JoinHandle<Vec<u8>>,
}

impl FaultProxy {
    pub fn start(upstream: &str, fault: Fault) -> Result<Self, String> {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        let addr = listener
            .local_addr()
            .map_err(|e| e.to_string())?
            .to_string();
        let upstream = upstream.to_string();
        let handle = std::thread::spawn(move || {
            let Ok((mut client, _)) = listener.accept() else {
                return Vec::new();
            };
            let Ok(mut server) = TcpStream::connect(&upstream) else {
                return Vec::new();
            };
            let cut = Arc::new(AtomicBool::new(false));
            // server → client: forward until the fault fires, then keep what the server said and close.
            let s2c = {
                let mut from = server.try_clone().expect("clone server");
                let mut to = client.try_clone().expect("clone client");
                let cut = cut.clone();
                std::thread::spawn(move || {
                    let mut swallowed = Vec::new();
                    let mut buf = [0u8; 4096];
                    loop {
                        let n = match from.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => n,
                        };
                        if cut.load(Ordering::SeqCst) {
                            swallowed.extend_from_slice(&buf[..n]);
                            if swallowed.ends_with(b"\r\n") {
                                break;
                            }
                            continue;
                        }
                        if to.write_all(&buf[..n]).is_err() {
                            break;
                        }
                    }
                    let _ = to.shutdown(std::net::Shutdown::Both);
                    let _ = from.shutdown(std::net::Shutdown::Both);
                    swallowed
                })
            };
            // client → server: watch for `DATA` and then `<CRLF>.<CRLF>`.
            let mut seen: Vec<u8> = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = match client.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                let before = seen.len();
                seen.extend_from_slice(&buf[..n]);
                let end = find(&seen, b"\r\nDATA\r\n")
                    .and_then(|d| find(&seen[d + 8..], b"\r\n.\r\n").map(|e| d + 8 + e));
                match (end, fault) {
                    (Some(_), Fault::DropFinalReply) => {
                        cut.store(true, Ordering::SeqCst);
                        let _ = server.write_all(&buf[..n]);
                        break;
                    }
                    (Some(e), Fault::CutBeforeEndOfData) => {
                        // Forward up to and including the CRLF that ends the body, never the "." line.
                        let keep = (e + 2).saturating_sub(before).min(n);
                        let _ = server.write_all(&buf[..keep]);
                        cut.store(true, Ordering::SeqCst);
                        let _ = server.shutdown(std::net::Shutdown::Both);
                        let _ = client.shutdown(std::net::Shutdown::Both);
                        break;
                    }
                    (None, _) => {
                        if server.write_all(&buf[..n]).is_err() {
                            break;
                        }
                    }
                }
            }
            if !cut.load(Ordering::SeqCst) {
                // The client went away before the fault fired (e.g. a rejected command): end the relay too.
                let _ = server.shutdown(std::net::Shutdown::Both);
            }
            s2c.join().unwrap_or_default()
        });
        Ok(Self { addr, handle })
    }

    /// Waits for the proxied connection to end; returns what the server said after the fault fired
    /// (for `DropFinalReply`: the final reply the client never saw).
    pub fn finish(self) -> Vec<u8> {
        self.handle.join().unwrap_or_default()
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

// ───────────────────────────── JMAP ─────────────────────────────

#[derive(Debug)]
pub enum JmapError {
    /// Non-2xx HTTP status.
    Status(u16),
    Transport(String),
    Protocol(String),
    /// The EventSource stream ended (server closed it, e.g. after `closeafter=state`).
    Closed,
    /// RFC 8620 request-level `limit` error (HTTP 400) naming the limit, e.g. `maxConcurrentRequests`.
    Limit(String),
}

#[derive(Debug, Clone)]
pub struct JmapSession {
    pub capabilities: Vec<String>,
    pub mail_account_id: String,
    /// Absolute API URL (Stalwart may advertise a relative one; it is resolved against the base).
    pub api_url: String,
    /// RFC 8620 §7.3 URL template with `{types}`, `{closeafter}` and `{ping}` (absolute).
    pub event_source_url: String,
    /// Session `state` (changes when the session object itself changes).
    pub state: String,
    /// The whole session object, for probes that inspect capability limits.
    pub raw: Value,
}

#[derive(Debug, Clone)]
pub struct Mailbox {
    pub id: String,
    pub name: String,
    pub role: Option<String>,
}

pub struct JmapClient {
    base: String,
    auth: String,
    agent: ureq::Agent,
}

impl JmapClient {
    pub fn new(base_url: &str, user: &str, password: &str) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(15)))
            // Redirects are followed by hand (same origin only) so the credentials go with them.
            .max_redirects(0)
            // Non-2xx bodies are read: JMAP request-level errors carry the limit that was hit.
            .http_status_as_error(false)
            .build()
            .new_agent();
        Self {
            base: base_url.trim_end_matches('/').to_string(),
            auth: format!("Basic {}", STANDARD.encode(format!("{user}:{password}"))),
            agent,
        }
    }

    fn absolute(&self, url: &str) -> String {
        if url.starts_with("http://") || url.starts_with("https://") {
            url.to_string()
        } else {
            format!("{}/{}", self.base, url.trim_start_matches('/'))
        }
    }

    fn read(
        resp: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<Value, JmapError> {
        let mut resp = resp.map_err(|e| JmapError::Transport(e.to_string()))?;
        let status = resp.status().as_u16();
        let text = resp
            .body_mut()
            .read_to_string()
            .map_err(|e| JmapError::Transport(e.to_string()))?;
        if !(200..300).contains(&status) {
            // RFC 8620 §3.6.1 request-level error (problem details JSON), e.g. `limit` / `maxConcurrentRequests`.
            let problem: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if problem["type"] == "urn:ietf:params:jmap:error:limit" {
                return Err(JmapError::Limit(
                    problem["limit"].as_str().unwrap_or_default().to_string(),
                ));
            }
            return Err(JmapError::Status(status));
        }
        serde_json::from_str(&text).map_err(|e| JmapError::Protocol(format!("{e}: {text}")))
    }

    /// GET the session resource via the well-known URL (RFC 8620 §2.2). Stalwart answers it with a
    /// redirect to `/jmap/session` before checking credentials, and serves an anonymous session (200,
    /// no accounts) to unauthenticated requests; so the redirect is followed here with the
    /// Authorization header re-sent, and only within the same origin.
    pub fn session(&self) -> Result<JmapSession, JmapError> {
        let mut attempt = 0u64;
        loop {
            match self.session_once() {
                Err(JmapError::Limit(ref l)) if l == "maxConcurrentRequests" && attempt < 50 => {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(10 * attempt.min(10)));
                }
                other => return other,
            }
        }
    }

    fn session_once(&self) -> Result<JmapSession, JmapError> {
        let mut url = format!("{}/.well-known/jmap", self.base);
        let mut hops = 0;
        let v = loop {
            let resp = self
                .agent
                .get(&url)
                .header("Authorization", &self.auth)
                .call();
            if let Ok(r) = &resp
                && r.status().is_redirection()
            {
                let location = r
                    .headers()
                    .get("location")
                    .and_then(|h| h.to_str().ok())
                    .ok_or_else(|| JmapError::Protocol("redirect without Location".into()))?;
                let next = self.absolute(location);
                if !next.starts_with(&format!("{}/", self.base)) || hops >= 3 {
                    return Err(JmapError::Protocol(format!("refusing redirect to {next}")));
                }
                url = next;
                hops += 1;
                continue;
            }
            break Self::read(resp)?;
        };
        let capabilities = v["capabilities"]
            .as_object()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        let mail_account_id = v["primaryAccounts"]["urn:ietf:params:jmap:mail"]
            .as_str()
            .ok_or_else(|| JmapError::Protocol("no primary mail account".into()))?
            .to_string();
        let api_url = self.absolute(
            v["apiUrl"]
                .as_str()
                .ok_or_else(|| JmapError::Protocol("no apiUrl".into()))?,
        );
        let event_source_url = self.absolute(
            v["eventSourceUrl"]
                .as_str()
                .ok_or_else(|| JmapError::Protocol("no eventSourceUrl".into()))?,
        );
        Ok(JmapSession {
            capabilities,
            mail_account_id,
            api_url,
            event_source_url,
            state: v["state"].as_str().unwrap_or_default().to_string(),
            raw: v,
        })
    }

    /// One JMAP API request (RFC 8620 §3.3) with the core + mail capabilities; returns `methodResponses`
    /// (a method-level error is a normal `["error", {...}, id]` entry, not an `Err`).
    pub fn call(
        &self,
        session: &JmapSession,
        method_calls: Value,
    ) -> Result<Vec<Value>, JmapError> {
        let req = json!({
            "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
            "methodCalls": method_calls,
        });
        // Stalwart allows 4 concurrent API requests per account (session `maxConcurrentRequests`) and
        // answers the fifth with a 400 `limit` error; like the engine, back off and retry that one.
        let mut attempt = 0u64;
        let v = loop {
            let r = Self::read(
                self.agent
                    .post(&session.api_url)
                    .header("Authorization", &self.auth)
                    .header("Content-Type", "application/json")
                    .send(req.to_string()),
            );
            match r {
                Err(JmapError::Limit(ref l)) if l == "maxConcurrentRequests" && attempt < 50 => {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(10 * attempt.min(10)));
                }
                other => break other?,
            }
        };
        v["methodResponses"]
            .as_array()
            .cloned()
            .ok_or_else(|| JmapError::Protocol(format!("no methodResponses: {v}")))
    }

    /// Opens the session's EventSource push stream (RFC 8620 §7.3) over a raw HTTP/1.1 connection, so the
    /// probe controls read timeouts and sees every byte (no client-side buffering or reconnects).
    pub fn event_source(
        &self,
        session: &JmapSession,
        types: &str,
        closeafter: &str,
        ping: u32,
    ) -> Result<EventStream, JmapError> {
        // Opening a stream counts against `maxConcurrentRequests` (an open stream no longer does): a 400
        // while other requests are in flight is that limit, so it is retried like `call` does.
        let mut attempt = 0u64;
        loop {
            match self.event_source_once(session, types, closeafter, ping) {
                Err(JmapError::Status(400)) if attempt < 50 => {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(10 * attempt.min(10)));
                }
                other => return other,
            }
        }
    }

    fn event_source_once(
        &self,
        session: &JmapSession,
        types: &str,
        closeafter: &str,
        ping: u32,
    ) -> Result<EventStream, JmapError> {
        let url = session
            .event_source_url
            .replace("{types}", types)
            .replace("{closeafter}", closeafter)
            .replace("{ping}", &ping.to_string());
        let rest = url
            .strip_prefix("http://")
            .ok_or_else(|| JmapError::Protocol(format!("spike speaks plain http only: {url}")))?;
        let (host, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
        let path = if path.is_empty() { "/" } else { path };
        let mut stream =
            TcpStream::connect(host).map_err(|e| JmapError::Transport(e.to_string()))?;
        stream.set_read_timeout(Some(Duration::from_secs(10))).ok();
        write!(
            stream,
            "GET {path} HTTP/1.1\r\nHost: {host}\r\nAuthorization: {}\r\nAccept: text/event-stream\r\n\r\n",
            self.auth
        )
        .map_err(|e| JmapError::Transport(e.to_string()))?;
        let mut reader = BufReader::new(stream);
        let mut status = String::new();
        reader
            .read_line(&mut status)
            .map_err(|e| JmapError::Transport(e.to_string()))?;
        let code: u16 = status
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse().ok())
            .ok_or_else(|| JmapError::Protocol(format!("bad status line: {status:?}")))?;
        let mut chunked = false;
        let mut content_type = String::new();
        loop {
            let mut line = String::new();
            reader
                .read_line(&mut line)
                .map_err(|e| JmapError::Transport(e.to_string()))?;
            let line = line.trim_end();
            if line.is_empty() {
                break;
            }
            let lower = line.to_ascii_lowercase();
            if lower.starts_with("transfer-encoding:") && lower.contains("chunked") {
                chunked = true;
            }
            if let Some(v) = lower.strip_prefix("content-type:") {
                content_type = v.trim().to_string();
            }
        }
        if code != 200 {
            return Err(JmapError::Status(code));
        }
        if !content_type.starts_with("text/event-stream") {
            return Err(JmapError::Protocol(format!("content-type {content_type}")));
        }
        Ok(EventStream {
            reader,
            chunked,
            raw: Vec::new(),
            text: String::new(),
            closed: false,
        })
    }

    /// Mailbox/get for every mailbox of the primary mail account.
    pub fn mailboxes(&self, session: &JmapSession) -> Result<Vec<Mailbox>, JmapError> {
        let responses = self.call(
            session,
            json!([["Mailbox/get", {"accountId": session.mail_account_id, "ids": null,
                    "properties": ["name", "role"]}, "0"]]),
        )?;
        let call = &responses[0];
        if call[0] != "Mailbox/get" {
            return Err(JmapError::Protocol(format!("unexpected response: {call}")));
        }
        Ok(call[1]["list"]
            .as_array()
            .map(|list| {
                list.iter()
                    .map(|m| Mailbox {
                        id: m["id"].as_str().unwrap_or_default().to_string(),
                        name: m["name"].as_str().unwrap_or_default().to_string(),
                        role: m["role"].as_str().map(str::to_string),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }
}

/// One server-sent event (`event:` name and the JSON of its `data:` lines).
#[derive(Debug, Clone)]
pub struct SseEvent {
    pub event: String,
    pub data: Value,
}

/// A JMAP EventSource stream: de-chunks the HTTP body and splits it into server-sent events. Read timeouts
/// never lose data — raw bytes are buffered until a whole chunk and a whole event are present.
pub struct EventStream {
    reader: BufReader<TcpStream>,
    chunked: bool,
    raw: Vec<u8>,
    text: String,
    closed: bool,
}

impl EventStream {
    /// The next event, `Ok(None)` when none arrived within `timeout`, `Err(Closed)` when the stream ended.
    pub fn next_event(&mut self, timeout: Duration) -> Result<Option<SseEvent>, JmapError> {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if let Some(ev) = take_event(&mut self.text) {
                return Ok(Some(ev));
            }
            if self.closed {
                return Err(JmapError::Closed);
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            self.reader.get_ref().set_read_timeout(Some(left)).ok();
            let mut buf = [0u8; 4096];
            match self.reader.read(&mut buf) {
                Ok(0) => self.closed = true,
                Ok(n) => self.raw.extend_from_slice(&buf[..n]),
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    return Ok(None);
                }
                Err(e) => return Err(JmapError::Transport(e.to_string())),
            }
            if self.chunked {
                let (data, end) = dechunk(&mut self.raw);
                self.text.push_str(&String::from_utf8_lossy(&data));
                if end {
                    self.closed = true;
                }
            } else {
                self.text.push_str(&String::from_utf8_lossy(&self.raw));
                self.raw.clear();
            }
        }
    }
}

/// Removes every complete HTTP/1.1 chunk from `raw` and returns their payload; `true` once the
/// terminating zero-size chunk was seen. An incomplete chunk stays in `raw` for the next read.
pub fn dechunk(raw: &mut Vec<u8>) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    loop {
        let Some(eol) = raw.windows(2).position(|w| w == b"\r\n") else {
            return (out, false);
        };
        let size_line = String::from_utf8_lossy(&raw[..eol]).to_string();
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(hex, 16) else {
            // Not a chunk header: treat as a protocol break and stop decoding.
            raw.clear();
            return (out, true);
        };
        if size == 0 {
            raw.clear();
            return (out, true);
        }
        let start = eol + 2;
        if raw.len() < start + size + 2 {
            return (out, false);
        }
        out.extend_from_slice(&raw[start..start + size]);
        raw.drain(..start + size + 2);
    }
}

/// Takes the first complete server-sent event (terminated by a blank line) off the front of `text`.
/// Comment lines (`:`) and events without `data:` are skipped; `\r\n` and `\n` line ends are both accepted.
pub fn take_event(text: &mut String) -> Option<SseEvent> {
    loop {
        let norm = text.replace("\r\n", "\n");
        let end = norm.find("\n\n")?;
        let block = norm[..end].to_string();
        *text = norm[end + 2..].to_string();
        let mut event = String::from("message");
        let mut data = Vec::new();
        for line in block.lines() {
            if let Some(v) = line.strip_prefix("event:") {
                event = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("data:") {
                data.push(v.strip_prefix(' ').unwrap_or(v).to_string());
            }
        }
        if data.is_empty() {
            continue;
        }
        let data = serde_json::from_str(&data.join("\n")).unwrap_or(Value::String(data.join("\n")));
        return Some(SseEvent { event, data });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dechunk_keeps_partial_chunks_for_the_next_read() {
        let mut raw = b"5\r\nhello\r\n6;ext=1\r\n world\r\n3\r\nab".to_vec();
        let (out, end) = dechunk(&mut raw);
        assert_eq!(out, b"hello world");
        assert!(!end);
        assert_eq!(raw, b"3\r\nab");
        raw.extend_from_slice(b"c\r\n0\r\n\r\n");
        let (out, end) = dechunk(&mut raw);
        assert_eq!(out, b"abc");
        assert!(end);
    }

    #[test]
    fn take_event_splits_server_sent_events() {
        let mut text = String::from(
            ": comment\r\n\r\nevent: state\r\ndata: {\"@type\":\"StateChange\"}\r\n\r\nevent: ping\ndata: {\"interval\": 30}\n\nevent: pa",
        );
        let a = take_event(&mut text).expect("first event");
        assert_eq!(a.event, "state");
        assert_eq!(a.data["@type"], "StateChange");
        let b = take_event(&mut text).expect("second event");
        assert_eq!(b.event, "ping");
        assert_eq!(b.data["interval"], 30);
        assert!(
            take_event(&mut text).is_none(),
            "an unterminated event waits for more bytes"
        );
        assert_eq!(text, "event: pa");
    }

    #[test]
    fn quote_escapes_quote_and_backslash() {
        assert_eq!(quote(r#"a"b\c"#), r#""a\"b\\c""#);
        assert_eq!(quote(""), r#""""#);
        assert_eq!(quote("ğüş"), "\"ğüş\"");
    }

    #[test]
    fn code_value_reads_response_codes() {
        assert_eq!(
            code_value::<u32>("* OK [UIDVALIDITY 2618861561] UIDs valid", "UIDVALIDITY"),
            Some(2618861561)
        );
        assert_eq!(
            code_value::<u32>("* OK [UIDNEXT 1] Next", "UIDNEXT"),
            Some(1)
        );
        assert_eq!(code_value::<u32>("* OK [UIDNEXT x] Next", "UIDNEXT"), None);
        assert_eq!(code_value::<u32>("* OK no code", "UIDNEXT"), None);
        assert_eq!(code_value::<u32>("* OK [UIDNEXT 7", "UIDNEXT"), None);
        // A 64-bit mod-sequence does not fit a u32.
        assert_eq!(
            code_value::<u64>(
                "* OK [HIGHESTMODSEQ 90071992547409] Highest",
                "HIGHESTMODSEQ"
            ),
            Some(90071992547409)
        );
        assert_eq!(
            code_value::<u32>(
                "* OK [HIGHESTMODSEQ 90071992547409] Highest",
                "HIGHESTMODSEQ"
            ),
            None
        );
        // A multi-token code is not a single value.
        assert_eq!(
            code_value::<u32>("s1 OK [APPENDUID 7 3] done", "APPENDUID"),
            None
        );
    }

    #[test]
    fn code_tokens_reads_multi_value_codes() {
        assert_eq!(
            code_tokens("* OK [COPYUID 1765 4:5 1,3] Moved", "COPYUID"),
            Some(vec!["1765".into(), "4:5".into(), "1,3".into()])
        );
        assert_eq!(code_tokens("s9 OK [APPENDUID 7 3] done", "COPYUID"), None);
    }

    #[test]
    fn literal_len_detects_announcements_only() {
        assert_eq!(literal_len(b"* 1 FETCH (BODY[] {42}"), Some(42));
        assert_eq!(literal_len(b"* 1 FETCH (BODY[] {7+}"), Some(7));
        assert_eq!(literal_len(b"* 1 FETCH (BODY[] {0}"), Some(0));
        assert_eq!(literal_len(b"* OK text {x}"), None);
        assert_eq!(literal_len(b"* OK text {}"), None);
        assert_eq!(literal_len(b"* OK no literal"), None);
    }

    #[test]
    fn header_value_is_case_insensitive_and_unfolds() {
        let raw = "* 1 FETCH (UID 4 BODY[HEADER.FIELDS (MESSAGE-ID)] {40}\r\nmessage-id:\r\n <a.b@towhom.test>\r\n\r\n)";
        assert_eq!(
            header_value(raw, "Message-ID").as_deref(),
            Some("<a.b@towhom.test>")
        );
        assert_eq!(header_value("X-Message-ID: <x>\r\n", "Message-ID"), None);
        assert_eq!(
            header_value("Subject: a\r\n\tb\r\nTo: c", "subject").as_deref(),
            Some("a b")
        );
    }

    #[test]
    fn sequence_set_expands_ranges() {
        assert_eq!(sequence_set("3"), vec![3]);
        assert_eq!(sequence_set("2:4"), vec![2, 3, 4]);
        assert_eq!(sequence_set("5:4,9"), vec![4, 5, 9]);
        assert_eq!(sequence_set(""), Vec::<u32>::new());
    }

    #[test]
    fn dot_stuff_escapes_leading_dots_and_terminates() {
        assert_eq!(
            dot_stuff(b".a\r\nb\r\n.\r\n"),
            b"..a\r\nb\r\n..\r\n".to_vec()
        );
        // A body ending without CRLF gets one, so the marker is always on its own line.
        assert_eq!(dot_stuff(b"x"), b"x\r\n".to_vec());
        assert_eq!(dot_stuff(b"a.b\r\n"), b"a.b\r\n".to_vec());
        assert_eq!(dot_stuff(b""), b"\r\n".to_vec());
    }
}

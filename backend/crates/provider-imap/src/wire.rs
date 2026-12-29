// SPDX-License-Identifier: AGPL-3.0-only
//! Response framing and command encoding over any byte stream (plain only until STARTTLS, then TLS).
//!
//! The reader frames one response at a time — the line plus every literal it announces — and bounds the
//! response size, so a hostile or broken server cannot make the worker buffer without limit.

use std::time::{Duration, Instant};

use domain::log;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::error::{ImapError, Result};

/// Size and time bounds of one connection (engineering defaults; callers may tighten them).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Largest framed response (line plus literals) in octets.
    pub max_response: usize,
    /// Most untagged responses one command may collect (a `LIST` of a huge account, a `UID FETCH` range).
    pub max_untagged: usize,
    /// Deadline for the TCP connect, the TLS handshake and the greeting together.
    pub connect_timeout: Duration,
    /// Deadline for one command, from sending it to its tagged completion.
    pub command_timeout: Duration,
    /// A command that takes longer is logged (`provider.slow`: its name and duration, P23.17).
    pub slow: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_response: 1 << 20,
            max_untagged: 100_000,
            connect_timeout: Duration::from_secs(30),
            command_timeout: Duration::from_secs(60),
            slow: SLOW_COMMAND,
        }
    }
}

/// How long a command may take before it is worth a log line. [TARGET]
pub const SLOW_COMMAND: Duration = Duration::from_secs(5);

/// Logs an operation that took longer than `limit` when it ends, however it ends: done, failed or given up.
pub(crate) struct Timed {
    operation: &'static str,
    began: Instant,
    limit: Duration,
}

impl Timed {
    pub(crate) fn new(operation: &'static str, limit: Duration) -> Self {
        Self {
            operation,
            began: Instant::now(),
            limit,
        }
    }

    /// For the command that `args` encode.
    pub(crate) fn command(args: &[Arg<'_>], limit: Duration) -> Self {
        let verb = match args.first() {
            Some(Arg::Raw(text)) => *text,
            _ => "",
        };
        Self::new(operation(verb), limit)
    }
}

impl Drop for Timed {
    fn drop(&mut self) {
        let took = self.began.elapsed();
        if took > self.limit {
            let ms = u64::try_from(took.as_millis()).unwrap_or(u64::MAX);
            log::emit(
                &log::Event::new(log::Level::Warn, "provider.slow")
                    .with(log::Field::Operation, self.operation)
                    .with(log::Field::DurationMs, ms),
            );
        }
    }
}

/// The log code of the command that begins with `verb`: a fixed word, never an argument.
fn operation(verb: &str) -> &'static str {
    let mut words = verb.split(' ');
    let first = match words.next() {
        Some("UID") => words.next(),
        first => first,
    };
    match first {
        Some("APPEND") => "imap_append",
        Some("CAPABILITY") => "imap_capability",
        Some("COPY") => "imap_copy",
        Some("ENABLE") => "imap_enable",
        Some("EXAMINE") => "imap_examine",
        Some("EXPUNGE") => "imap_expunge",
        Some("FETCH") => "imap_fetch",
        Some("LIST" | "XLIST") => "imap_list",
        Some("LOGIN") => "imap_login",
        Some("MOVE") => "imap_move",
        Some("NOOP") => "imap_noop",
        Some("SEARCH") => "imap_search",
        Some("SELECT") => "imap_select",
        Some("STATUS") => "imap_status",
        Some("STORE") => "imap_store",
        _ => "imap_other",
    }
}

/// A buffered connection that frames IMAP responses.
pub(crate) struct Wire<S> {
    pub(crate) stream: S,
    buf: Vec<u8>,
    max_response: usize,
}

/// The literal length announced at the end of a line (`{n}`, `{n+}`), if any.
fn announced_literal(line: &[u8]) -> Option<usize> {
    let body = line.strip_suffix(b"\r\n").unwrap_or(line);
    let inner = body.strip_suffix(b"}")?;
    let open = inner.iter().rposition(|b| *b == b'{')?;
    let digits = &inner[open + 1..];
    let digits = digits.strip_suffix(b"+").unwrap_or(digits);
    if digits.is_empty() || digits.len() > 10 || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(digits).ok()?.parse().ok()
}

impl<S: AsyncRead + AsyncWrite + Unpin> Wire<S> {
    pub(crate) fn new(stream: S, max_response: usize) -> Self {
        Self {
            stream,
            buf: Vec::with_capacity(4096),
            max_response,
        }
    }

    /// Bytes received but not yet framed.
    pub(crate) fn buffered(&self) -> usize {
        self.buf.len()
    }

    pub(crate) fn into_stream(self) -> S {
        self.stream
    }

    async fn fill(&mut self) -> Result<()> {
        let mut chunk = [0u8; 8192];
        let n = self
            .stream
            .read(&mut chunk)
            .await
            .map_err(|_| ImapError::Io)?;
        if n == 0 {
            return Err(ImapError::ConnectionClosed);
        }
        self.buf.extend_from_slice(&chunk[..n]);
        Ok(())
    }

    /// Reads one complete response: a CRLF line and, for every literal the line announces, the literal
    /// octets and the continuation line after them.
    pub(crate) async fn read_response(&mut self) -> Result<Vec<u8>> {
        let mut pos = 0; // end of the framed part so far
        loop {
            // Find the end of the current line segment.
            let line_end = loop {
                if let Some(i) = self.buf[pos..].windows(2).position(|w| w == b"\r\n") {
                    break pos + i + 2;
                }
                if self.buf.len() > self.max_response {
                    return Err(ImapError::ResponseTooLarge);
                }
                self.fill().await?;
            };
            // The CRLF can arrive in the same read as an oversized line: bound the framed part itself.
            if line_end > self.max_response {
                return Err(ImapError::ResponseTooLarge);
            }
            match announced_literal(&self.buf[pos..line_end]) {
                None => {
                    let out: Vec<u8> = self.buf.drain(..line_end).collect();
                    return Ok(out);
                }
                Some(n) => {
                    let need = line_end.checked_add(n).ok_or(ImapError::ResponseTooLarge)?;
                    if need > self.max_response {
                        return Err(ImapError::ResponseTooLarge);
                    }
                    while self.buf.len() < need {
                        self.fill().await?;
                    }
                    pos = need;
                }
            }
        }
    }

    pub(crate) async fn write_all(&mut self, bytes: &[u8]) -> Result<()> {
        self.stream
            .write_all(bytes)
            .await
            .map_err(|_| ImapError::Io)?;
        self.stream.flush().await.map_err(|_| ImapError::Io)
    }
}

/// A command argument.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Arg<'a> {
    /// Sent verbatim (command names, `(UID)`, sequence sets, flag lists). Never user data.
    Raw(&'a str),
    /// A string: quoted when that is lossless, otherwise a literal.
    Str(&'a [u8]),
    /// ` (`: opens a parenthesized list; the next argument follows without a space.
    Open,
    /// `)`: closes the list, without a space before it.
    Close,
}

/// One piece of an encoded command: text to write, then (except for the last) a synchronizing literal
/// whose continuation must be awaited.
pub(crate) struct Encoded {
    pub(crate) segments: Vec<Vec<u8>>,
}

fn quotable(s: &[u8]) -> bool {
    s.len() <= 1024
        && s.iter()
            .all(|b| (0x01..=0x7f).contains(b) && *b != b'\r' && *b != b'\n')
}

/// Encodes `tag args…` with CRLF. A string that cannot be quoted becomes a literal: non-synchronizing
/// (`{n+}`) when `literal_plus`, otherwise synchronizing (the caller waits for `+` between segments).
pub(crate) fn encode(tag: &str, args: &[Arg<'_>], literal_plus: bool) -> Encoded {
    let mut segments = Vec::new();
    let mut cur = tag.as_bytes().to_vec();
    let mut glue = false;
    for arg in args {
        match arg {
            Arg::Close => {
                cur.push(b')');
                continue;
            }
            _ if glue => glue = false,
            _ => cur.push(b' '),
        }
        match arg {
            Arg::Open => {
                cur.push(b'(');
                glue = true;
            }
            Arg::Close => {}
            Arg::Raw(r) => cur.extend_from_slice(r.as_bytes()),
            Arg::Str(s) if quotable(s) => {
                cur.push(b'"');
                for &b in *s {
                    if b == b'"' || b == b'\\' {
                        cur.push(b'\\');
                    }
                    cur.push(b);
                }
                cur.push(b'"');
            }
            Arg::Str(s) => {
                if literal_plus {
                    cur.extend_from_slice(format!("{{{}+}}\r\n", s.len()).as_bytes());
                    cur.extend_from_slice(s);
                } else {
                    cur.extend_from_slice(format!("{{{}}}\r\n", s.len()).as_bytes());
                    segments.push(std::mem::take(&mut cur));
                    cur.extend_from_slice(s);
                }
            }
        }
    }
    cur.extend_from_slice(b"\r\n");
    segments.push(cur);
    Encoded { segments }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literal_detection() {
        assert_eq!(announced_literal(b"* LIST () \"/\" {5}\r\n"), Some(5));
        assert_eq!(announced_literal(b"* 1 FETCH (BODY[] {12+}\r\n"), Some(12));
        assert_eq!(announced_literal(b"* OK done {x}\r\n"), None);
        assert_eq!(announced_literal(b"* OK done\r\n"), None);
    }

    #[test]
    fn encoding() {
        let e = encode(
            "A1",
            &[Arg::Raw("LOGIN"), Arg::Str(b"al\"ice"), Arg::Str(b"p\\w")],
            false,
        );
        assert_eq!(
            e.segments,
            vec![b"A1 LOGIN \"al\\\"ice\" \"p\\\\w\"\r\n".to_vec()]
        );
        let e = encode(
            "A2",
            &[
                Arg::Raw("LOGIN"),
                Arg::Str(b"u"),
                Arg::Str("şifre".as_bytes()),
            ],
            false,
        );
        assert_eq!(e.segments.len(), 2);
        assert_eq!(e.segments[0], b"A2 LOGIN \"u\" {6}\r\n".to_vec());
        assert_eq!(e.segments[1], "şifre\r\n".as_bytes().to_vec());
        let e = encode(
            "A4",
            &[
                Arg::Raw("UID SEARCH"),
                Arg::Raw("OR"),
                Arg::Open,
                Arg::Raw("FROM"),
                Arg::Str(b"a"),
                Arg::Raw("SEEN"),
                Arg::Close,
                Arg::Raw("ALL"),
            ],
            false,
        );
        assert_eq!(
            e.segments,
            vec![b"A4 UID SEARCH OR (FROM \"a\" SEEN) ALL\r\n".to_vec()]
        );
        let e = encode("A3", &[Arg::Raw("SELECT"), Arg::Str(b"a\r\nb")], true);
        assert_eq!(e.segments, vec![b"A3 SELECT {4+}\r\na\r\nb\r\n".to_vec()]);
    }

    #[tokio::test]
    async fn framing_and_bounds() {
        let (mut a, b) = tokio::io::duplex(1 << 16);
        let mut w = Wire::new(b, 64);
        a.write_all(b"* LIST () \"/\" {3}\r\nabc\r\n* OK x\r\n")
            .await
            .unwrap();
        assert_eq!(
            w.read_response().await.unwrap(),
            b"* LIST () \"/\" {3}\r\nabc\r\n"
        );
        assert_eq!(w.read_response().await.unwrap(), b"* OK x\r\n");
        a.write_all(b"* 1 FETCH (BODY[] {1000}\r\n").await.unwrap();
        assert_eq!(w.read_response().await, Err(ImapError::ResponseTooLarge));
        let (mut a, b) = tokio::io::duplex(1 << 16);
        let mut w = Wire::new(b, 64);
        a.write_all(&[b'x'; 200]).await.unwrap();
        assert_eq!(w.read_response().await, Err(ImapError::ResponseTooLarge));
        drop(a);
    }

    #[tokio::test]
    async fn long_line_in_one_read_is_bounded() {
        // Found by the fuzz smoke: the CRLF arrives in the same read as the oversized line.
        let (mut a, b) = tokio::io::duplex(1 << 16);
        let mut w = Wire::new(b, 64);
        let mut line = vec![b'x'; 200];
        line.extend_from_slice(b"\r\n");
        a.write_all(&line).await.unwrap();
        assert_eq!(w.read_response().await, Err(ImapError::ResponseTooLarge));
        // A line after a literal is bounded with the literal.
        let (mut a, b) = tokio::io::duplex(1 << 16);
        let mut w = Wire::new(b, 64);
        let mut resp = b"* LIST () \"/\" {3}\r\nabc".to_vec();
        resp.extend_from_slice(&[b' '; 100]);
        resp.extend_from_slice(b"\r\n");
        a.write_all(&resp).await.unwrap();
        assert_eq!(w.read_response().await, Err(ImapError::ResponseTooLarge));
    }
}

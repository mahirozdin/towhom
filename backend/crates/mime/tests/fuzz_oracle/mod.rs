// SPDX-License-Identifier: AGPL-3.0-only
//! P7.03 fuzz oracle, shared by the cargo-fuzz targets (`backend/crates/mime/fuzz/fuzz_targets/*.rs`, libFuzzer) and
//! the deterministic short run in `cargo test` (`tests/fuzz_smoke.rs`, part of K2).
//!
//! The properties come from the rule file (.claude/rules/mime-reader.md: bounded parsers; fuzz malformed
//! MIME/HTML/UTF-8, nested multipart, header injection and decompression bombs, with time and memory bounds) and
//! ADR-0003 (sanitized output policy). Every case must: not panic; finish within [`CASE_BOUND`]; keep every output
//! dimension inside its [`Limits`] / [`HtmlLimits`]; keep headers on one line (no injected header survives as a
//! field); give HTML that re-parses to policy-conforming markup ([`crate::support::assert_safe`]); give segments
//! that tile the extracted text. The process memory bound is enforced by the caller (`-rss_limit_mb` under
//! libFuzzer, peak RSS in the smoke run).
//!
//! Panic messages carry sizes and part ids only, never message content (I-06 also holds for test output).

#![allow(dead_code)] // each including binary uses a subset

use std::time::{Duration, Instant};

use mime::{
    CanonicalMessage, HtmlLimits, Limits, PartText, TextKind, TextPart, canonical_text,
    extract_part, parse, sanitize_html,
};

/// Wall-clock bound of one case (parse + every part's HTML pass, or one HTML pass). The G-03 / P7.02 bound.
pub const CASE_BOUND: Duration = Duration::from_secs(2);

/// Largest input a fuzz case uses (libFuzzer `-max_len`, smoke-run cap).
pub const MAX_INPUT: usize = 1024 * 1024;

/// Bounds of the parse under fuzzing: the production defaults, with the message size cut to [`MAX_INPUT`] so a
/// case can also hit [`mime::MimeError::TooLarge`].
pub fn limits() -> Limits {
    Limits {
        max_message_bytes: MAX_INPUT - 1,
        ..Limits::default()
    }
}

/// HTML-pass bounds under fuzzing: production defaults with a smaller size cap, so the simplified-size path is
/// reached by inputs libFuzzer can produce.
pub fn html_limits() -> HtmlLimits {
    HtmlLimits {
        max_html_bytes: 256 * 1024,
        ..HtmlLimits::default()
    }
}

/// Fuzz target `parse`: raw bytes → [`parse`] → [`extract_part`] on every body part.
pub fn check_message(data: &[u8]) {
    let limits = limits();
    let html = html_limits();
    let started = Instant::now();
    let Ok(msg) = parse(data, &limits) else {
        return;
    };
    assert_message_bounded(&msg, &limits);
    for part in &msg.body {
        let out = extract_part(part, &html);
        assert_part_text(part, &out, &html);
    }
    let took = started.elapsed();
    assert!(
        took < CASE_BOUND,
        "parse case of {} bytes took {took:?}",
        data.len()
    );
}

/// Fuzz target `sanitize`: bytes → UTF-8 (lossy, as the parse output is) → [`sanitize_html`] and [`extract_part`].
pub fn check_html(data: &[u8]) {
    let html_limits = html_limits();
    let html = String::from_utf8_lossy(data);
    let started = Instant::now();
    let out = sanitize_html(&html, &html_limits);
    let took = started.elapsed();
    assert!(
        took < CASE_BOUND,
        "HTML case of {} bytes took {took:?}",
        data.len()
    );
    if html.len() > html_limits.max_html_bytes {
        assert_eq!(out.simplified, Some(mime::SimplifyReason::Size));
    }
    match &out.html {
        Some(h) => crate::support::assert_safe(h),
        None => assert!(
            out.simplified.is_some(),
            "no HTML without a simplify reason"
        ),
    }
    assert!(!out.text.contains('\r'), "CR in extracted text");
    assert!(
        out.remote_images.len() == out.report.remote_images,
        "remote image list and count differ"
    );
    let part = TextPart {
        part_id: "1".into(),
        kind: TextKind::Html,
        charset: None,
        text: html.into_owned(),
        nested_depth: 0,
        truncated: false,
        problems: vec![],
    };
    let extracted = extract_part(&part, &html_limits);
    assert_part_text(&part, &extracted, &html_limits);
}

fn assert_message_bounded(msg: &CanonicalMessage, limits: &Limits) {
    assert!(
        msg.part_count <= limits.max_parts.max(1),
        "part_count {} over the limit",
        msg.part_count
    );
    assert!(
        msg.body.len() + msg.attachments.len() <= msg.part_count.max(1),
        "{} body + {} attachments for {} parts",
        msg.body.len(),
        msg.attachments.len(),
        msg.part_count
    );
    let mut total = 0;
    for p in &msg.body {
        assert!(
            p.text.len() <= limits.max_text_bytes_per_part,
            "part {} over the per-part cap",
            p.part_id
        );
        assert!(
            canonical_text(&p.text) == p.text,
            "part {} text is not canonical",
            p.part_id
        );
        assert!(is_section(&p.part_id), "bad part id");
        assert!(
            p.nested_depth <= limits.max_depth,
            "nested depth over the limit"
        );
        total += p.text.len();
    }
    assert!(
        total <= limits.max_text_bytes_total,
        "message text {total} over the budget"
    );
    for a in &msg.attachments {
        assert!(is_section(&a.part_id), "bad part id");
        assert!(
            a.nested_depth <= limits.max_depth,
            "nested depth over the limit"
        );
        if let Some(name) = &a.filename {
            assert!(!name.is_empty() && name.len() <= mime::MAX_FILENAME_BYTES);
            assert!(
                !name.contains(['/', '\\', '\0']) && !name.chars().any(char::is_control),
                "unsafe filename in part {}",
                a.part_id
            );
        }
        assert!(
            a.mime_type.contains('/') && a.mime_type == a.mime_type.to_ascii_lowercase(),
            "bad MIME type in part {}",
            a.part_id
        );
        assert!(a.content_id.as_deref().is_none_or(one_token), "content id");
    }
    // Header injection: every header value is one line, so no CR/LF-smuggled field survives.
    let h = &msg.headers;
    if let Some(s) = &h.subject {
        assert!(
            s.chars().count() <= limits.max_header_chars && one_line(s),
            "subject not one bounded line"
        );
    }
    for list in [&h.from, &h.sender, &h.reply_to, &h.to, &h.cc, &h.bcc] {
        assert!(
            list.len() <= limits.max_addresses,
            "address list over the limit"
        );
        for m in list {
            if let Some(n) = &m.name {
                assert!(
                    n.chars().count() <= limits.max_header_chars && one_line(n),
                    "display name not one bounded line"
                );
            }
            if let Some(a) = &m.address {
                assert!(
                    !a.chars().any(|c| c == '\r' || c == '\n'),
                    "address spans lines"
                );
            }
        }
    }
    assert!(
        h.references.len() <= limits.max_references,
        "references over the limit"
    );
    assert!(
        h.in_reply_to.len() <= limits.max_references,
        "in-reply-to over the limit"
    );
    for id in h
        .message_id
        .iter()
        .chain(&h.list_id)
        .chain(&h.references)
        .chain(&h.in_reply_to)
    {
        assert!(one_token(id), "message id with whitespace or controls");
    }
}

fn assert_part_text(part: &TextPart, out: &PartText, html: &HtmlLimits) {
    assert_eq!(out.part_id, part.part_id);
    assert!(!out.text.contains('\r'), "CR in extracted text");
    let mut at = 0;
    for s in &out.segments {
        assert!(
            s.start == at && s.end > s.start,
            "segments do not tile the text"
        );
        at = s.end;
    }
    assert_eq!(at, out.text.len(), "segments do not cover the text");
    if part.kind == TextKind::Plain {
        assert!(
            out.text == part.text && out.html.is_none(),
            "plain text altered"
        );
    }
    if let Some(pass) = &out.html {
        if let Some(h) = &pass.html {
            crate::support::assert_safe(h);
        }
        if part.text.len() > html.max_html_bytes {
            assert_eq!(pass.simplified, Some(mime::SimplifyReason::Size));
        }
    }
}

fn one_line(s: &str) -> bool {
    !s.chars().any(char::is_control) && !s.contains(['\u{2028}', '\u{2029}'])
}

fn one_token(s: &str) -> bool {
    !s.is_empty() && !s.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn is_section(id: &str) -> bool {
    !id.is_empty()
        && id
            .split('.')
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) && n != "0")
}

// ── Seeds and dictionary ─────────────────────────────────────────────────────────────────────────

/// Tokens that steer mutation into MIME/HTML structure (also `fuzz/mime.dict` for libFuzzer).
pub const DICT: &[&[u8]] = &[
    b"\r\n",
    b"\r\n\r\n",
    b"\n",
    b"Content-Type: multipart/mixed; boundary=b\r\n",
    b"Content-Type: multipart/alternative; boundary=\"a\"\r\n",
    b"Content-Type: message/rfc822\r\n",
    b"Content-Type: text/html; charset=utf-8\r\n",
    b"Content-Type: text/plain; charset=iso-2022-jp\r\n",
    b"Content-Type: text/plain; charset=utf-16le\r\n",
    b"Content-Type: text/plain; charset=windows-1254\r\n",
    b"Content-Type: text/plain; charset=x-unknown\r\n",
    b"Content-Transfer-Encoding: base64\r\n",
    b"Content-Transfer-Encoding: quoted-printable\r\n",
    b"Content-Transfer-Encoding: x-uuencode\r\n",
    b"Content-Disposition: attachment; filename*0*=utf-8''%E2%80%AE; filename*1=\"../x.exe\"\r\n",
    b"Subject: =?utf-8?Q?a=0D=0ABcc:_x@evil.example?=\r\n",
    b"Subject: =?utf-8?B?eA0KQmNjOiB4QGV2aWwuZXhhbXBsZQ==?=\r\n",
    b"From: \"a\r\nBcc: x@evil.example\" <a@b.example>\r\n",
    b"References: <a@b> <c@d> <a@b>\r\n",
    b"Message-ID: <x\r\n y@z>\r\n",
    b"--b\r\n",
    b"--b--\r\n",
    b"--a\r\n",
    b"=\r\n",
    b"=E2=80=AE",
    b"=0D=0A",
    b"SGVsbG8gd29ybGQ=",
    b"\xff\xfe\x00",
    b"\xc3(",
    b"\xed\xa0\x80",
    b"\x1b$B",
    b"<script>",
    b"</script>",
    b"<style>@import 'https://e.example/s.css';</style>",
    b"<img src=\"https://e.example/i.png\">",
    b"<img src=\"https://e.example/p\" width=1>",
    b"<a href=\"javascript:x\">",
    b"<div style=\"background:u\\72l(//e.example/a)\">",
    b"<svg onload=alert(1)>",
    b"<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
    b"<template>",
    b"<!--",
    b"-->",
    b"<![CDATA[",
    b"<blockquote class=gmail_quote>",
    b"<div>",
    b"</div>",
    b"&#x3c;",
    b"-- \n",
    b"> ",
    b"On Mon wrote:",
];

/// Hand-written seeds per attack family named in the rule file.
pub fn mime_seeds() -> Vec<Vec<u8>> {
    let mut seeds: Vec<Vec<u8>> = Vec::new();
    // Header injection: CR/LF smuggled through encoded words, quoted names, folding and ids.
    seeds.push(
        b"From: \"a\r\nBcc: x@evil.example\" <a@b.example>\r\n\
          Subject: =?utf-8?Q?hi=0D=0ABcc:_x@evil.example?= =?utf-8?B?eA0KVG86IHlAZXZpbC5leGFtcGxl?=\r\n\
          Message-ID: <x\r\n y@z>\r\nReferences: <a@b>\r\n\t<c\r\n@d>\r\n\r\nbody\r\n"
            .to_vec(),
    );
    // Malformed UTF-8 and charset lies in headers and bodies.
    seeds.push(
        b"Subject: \xff\xfe\xc3( \xed\xa0\x80 =?iso-8859-9?Q?=DD=FE?=\r\n\
          Content-Type: text/plain; charset=utf-8\r\n\r\n\xc3(\xa0\xa1\xf0\x28\x8c\xbc\r\n"
            .to_vec(),
    );
    seeds.push(
        b"Content-Type: text/plain; charset=iso-2022-jp\r\n\r\n\x1b$B$3$s\x1b(B\x1b$B\xff\r\n"
            .to_vec(),
    );
    // Deeply nested multipart (past max_depth).
    let mut deep = Vec::new();
    for i in 0..64 {
        deep.extend_from_slice(
            format!("Content-Type: multipart/mixed; boundary=b{i}\r\n\r\n--b{i}\r\n").as_bytes(),
        );
    }
    deep.extend_from_slice(b"Content-Type: text/plain\r\n\r\nleaf\r\n");
    seeds.push(deep);
    // Many parts (past max_parts).
    let mut many = b"Content-Type: multipart/mixed; boundary=m\r\n\r\n".to_vec();
    for _ in 0..1500 {
        many.extend_from_slice(b"--m\r\nContent-Type: text/plain\r\n\r\nx\r\n");
    }
    many.extend_from_slice(b"--m--\r\n");
    seeds.push(many);
    // Decompression-style amplification: base64-encoded message/rfc822 nested past max_encoded_nesting.
    let mut inner =
        b"Content-Type: text/html\r\n\r\n<p>innermost</p><img src=https://e.example/t.gif width=1>\r\n"
            .to_vec();
    for _ in 0..8 {
        let mut outer =
            b"Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\n".to_vec();
        outer.extend_from_slice(base64(&inner).as_bytes());
        outer.extend_from_slice(b"\r\n");
        inner = outer;
    }
    seeds.push(inner);
    // A large base64 attachment whose bytes must never be materialized as text.
    let mut big = b"Content-Type: multipart/mixed; boundary=z\r\n\r\n--z\r\n\
                   Content-Type: application/zip\r\nContent-Transfer-Encoding: base64\r\n\
                   Content-Disposition: attachment; filename=\"..\\\\bomb\xe2\x80\xaepiz.exe\"\r\n\r\n"
        .to_vec();
    big.extend_from_slice(base64(&vec![0u8; 600 * 1024]).as_bytes());
    big.extend_from_slice(b"\r\n--z--\r\n");
    seeds.push(big);
    // Quoted-printable soft breaks and huge single header line.
    seeds.push(
        format!(
            "Subject: {}\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n{}\r\n",
            "x".repeat(200_000),
            "=\r\n".repeat(50_000)
        )
        .into_bytes(),
    );
    // Thousands of addresses and references.
    seeds.push(
        format!(
            "To: {}\r\nReferences: {}\r\n\r\nx\r\n",
            "a@b.example, ".repeat(5000),
            (0..5000)
                .map(|i| format!("<{i}@r>"))
                .collect::<Vec<_>>()
                .join(" ")
        )
        .into_bytes(),
    );
    // Unterminated multipart, missing blank line, empty and junk input.
    seeds.push(b"Content-Type: multipart/alternative; boundary=\"a\"\r\n\r\n--a\r\nContent-Type: text/html\r\n\r\n<p>x".to_vec());
    seeds.push(b"Subject: no blank line".to_vec());
    seeds.push(Vec::new());
    seeds.push(vec![0u8; 4096]);
    seeds
}

/// Hand-written HTML seeds: nesting bombs, huge attributes, parser differentials, malformed markup.
pub fn html_seeds() -> Vec<Vec<u8>> {
    vec![
        "<div>".repeat(20_000).into_bytes(),
        "<table><tr><td>".repeat(3_000).into_bytes(),
        format!("<p title=\"{}\">x</p>", "a".repeat(300_000)).into_bytes(),
        format!("<style>{}</style>", "a{b:c}".repeat(60_000)).into_bytes(),
        "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>".as_bytes().to_vec(),
        "<svg><foreignObject><iframe srcdoc=\"<script>alert(1)</script>\">".as_bytes().to_vec(),
        "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\">".as_bytes().to_vec(),
        "<a href=\"jav&#x09;ascript:alert(1)\">x</a><a href=\" https://ok.example/\">ok</a>"
            .as_bytes()
            .to_vec(),
        "<div style=\"background:u\\72l(//e.example/a);width:expression(alert(1))\">x</div>"
            .as_bytes()
            .to_vec(),
        b"<p>\xff\xfe\xc3(\xed\xa0\x80 \x00 Ay\xc5\x9fe</p>".to_vec(),
        "<!--".repeat(10_000).into_bytes(),
        "<blockquote class=gmail_quote>".repeat(500).into_bytes(),
        "<plaintext><script>alert(1)</script>".as_bytes().to_vec(),
        // Regressions found by this fuzzing (P7.03): nesting behind a scripting-off `<noscript>` / SVG `<style>`
        // skipped the depth pre-scan; a control character dropped on output joined `ur` + `l(` into `url(`.
        format!("<noscript><p title=\"</noscript>\">{}", "<div>".repeat(12_000)).into_bytes(),
        format!("<svg><style>{}", "<g>".repeat(12_000)).into_bytes(),
        "<div style=\"background:ur\nl(https://e.example/a);width:expressi\u{1a}on(alert(1))\">x</div>"
            .as_bytes()
            .to_vec(),
        Vec::new(),
    ]
}

fn base64(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len() / 3 * 4 + bytes.len() / 57 * 2 + 8);
    for (i, chunk) in bytes.chunks(3).enumerate() {
        if i > 0 && i % 19 == 0 {
            out.push_str("\r\n");
        }
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (j, b)| n | (u32::from(*b) << (16 - 8 * j)));
        for k in 0..4 {
            if k <= chunk.len() {
                out.push(A[(n >> (18 - 6 * k)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

// ── Deterministic mutator for the short run ──────────────────────────────────────────────────────

/// A small xorshift mutator (byte flips, inserts, deletes, duplication, dictionary tokens, splices). The short run
/// in `cargo test` is reproducible from its seed; libFuzzer does the coverage-guided long runs.
pub struct Mutator {
    state: u64,
}

impl Mutator {
    /// A mutator with a fixed seed.
    pub fn new(seed: u64) -> Self {
        Self { state: seed.max(1) }
    }

    fn next(&mut self) -> u64 {
        let mut x = self.state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.state = x;
        x
    }

    fn below(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next() % n as u64) as usize
        }
    }

    /// One mutated copy of `base` (1–8 edits, `other` for splices), at most [`MAX_INPUT`] bytes.
    pub fn mutate(&mut self, base: &[u8], other: &[u8]) -> Vec<u8> {
        let mut out = base.to_vec();
        for _ in 0..1 + self.below(8) {
            let at = self.below(out.len() + 1);
            match self.below(7) {
                0 if !out.is_empty() => {
                    let i = self.below(out.len());
                    out[i] ^= 1 << self.below(8);
                }
                1 => {
                    let b = (self.next() & 0xff) as u8;
                    out.insert(at, b);
                }
                2 if !out.is_empty() => {
                    let end = (at + 1 + self.below(64)).min(out.len());
                    out.drain(at.min(end)..end);
                }
                3 if !out.is_empty() => {
                    // Duplicate a slice several times: amplification and repetition bombs.
                    let start = self.below(out.len());
                    let end = (start + 1 + self.below(256)).min(out.len());
                    let slice = out[start..end].to_vec();
                    for _ in 0..1 + self.below(32) {
                        out.splice(at..at, slice.iter().copied());
                    }
                }
                4 | 5 => {
                    let token = DICT[self.below(DICT.len())];
                    out.splice(at..at, token.iter().copied());
                }
                _ if !other.is_empty() => {
                    let start = self.below(other.len());
                    let end = (start + 1 + self.below(4096)).min(other.len());
                    out.splice(at..at, other[start..end].iter().copied());
                }
                _ => {}
            }
        }
        out.truncate(MAX_INPUT);
        out
    }
}

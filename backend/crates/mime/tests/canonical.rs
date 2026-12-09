// SPDX-License-Identifier: AGPL-3.0-only
//! P7.01 acceptance: MIME parse and canonicalize (blueprint §5.5 `mime`, docs/architecture/providers.md "MIME
//! canonicalization", rule file .claude/rules/mime-reader.md).
//!
//! Expected values come from the RFCs, not from the parser's output: RFC 2045/2046 (transfer encodings, nested
//! multipart), RFC 2047 (encoded words), RFC 2231 (parameter continuations and charsets), RFC 3501 §6.4.5 (IMAP
//! section numbers, which `part_id` follows), the charset tables (ISO-8859-9 / windows-1254 for Turkish, Shift_JIS
//! and ISO-2022-JP for Japanese, UTF-16LE) and the rule file's bounds (size, nesting, part count, text budget).

use mime::{
    AnomalyKind, DecodeIssue, Disposition, Limits, MimeError, TextKind, canonical_text, parse,
    sanitize_filename,
};

/// (part id, filename, MIME type, size, is a nested message, depth).
type AttRow<'a> = (&'a str, Option<&'a str>, &'a str, u64, bool, usize);

fn crlf(lines: &[&str]) -> Vec<u8> {
    let mut out = lines.join("\r\n");
    out.push_str("\r\n");
    out.into_bytes()
}

#[test]
fn turkish_iso_8859_9_quoted_printable_decodes_to_utf8() {
    let raw = crlf(&[
        "From: a@example.com",
        "Subject: t",
        "Content-Type: text/plain; charset=ISO-8859-9",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "=F0=FC=FE=FD=F6=E7 =DDstanbul",
    ]);
    let msg = parse(&raw, &Limits::default()).expect("parses");
    assert_eq!(msg.body.len(), 1);
    let part = &msg.body[0];
    assert_eq!(
        part.part_id, "1",
        "a single-part message body is IMAP section 1"
    );
    assert_eq!(part.kind, TextKind::Plain);
    assert_eq!(part.charset.as_deref(), Some("iso-8859-9"));
    assert_eq!(part.text, "ğüşıöç İstanbul\n");
    assert!(part.problems.is_empty());
    assert!(!part.truncated);
    assert!(msg.attachments.is_empty());
}

#[test]
fn encoded_word_subjects_and_turkish_windows_1254() {
    let raw = crlf(&[
        "From: \"Ay=?windows-1254?Q?=FEe?= Y\u{131}lmaz\" <Ayse.Y@Example.COM.TR>",
        "To: =?utf-8?B?w5Z6Z8O8cg==?= <ozgur@ornek.com.tr>, b@EXAMPLE.org",
        "Subject: =?windows-1254?Q?=DDstanbul_toplant=FDs=FD?=",
        "",
        "x",
    ]);
    let msg = parse(&raw, &Limits::default()).expect("parses");
    assert_eq!(msg.headers.subject.as_deref(), Some("İstanbul toplantısı"));
    assert_eq!(msg.headers.to.len(), 2);
    assert_eq!(msg.headers.to[0].name.as_deref(), Some("Özgür"));
    assert_eq!(
        msg.headers.to[0].address.as_deref(),
        Some("ozgur@ornek.com.tr")
    );
    // The domain is case-insensitive (RFC 5321 §2.4) and canonicalized to lower case; the local part is not.
    assert_eq!(msg.headers.to[1].address.as_deref(), Some("b@example.org"));
    assert_eq!(
        msg.headers.from[0].address.as_deref(),
        Some("Ayse.Y@example.com.tr")
    );
}

#[test]
fn japanese_multibyte_charsets_decode() {
    let raw = crlf(&[
        "Content-Type: multipart/mixed; boundary=\"jp\"",
        "",
        "--jp",
        "Content-Type: text/plain; charset=Shift_JIS",
        "Content-Transfer-Encoding: base64",
        "",
        "k/qWe4zq",
        "--jp",
        "Content-Type: text/plain; charset=ISO-2022-JP",
        "Content-Transfer-Encoding: 7bit",
        "",
        "\u{1b}$BF|K\\8l\u{1b}(B",
        "--jp",
        "Content-Type: text/plain; charset=UTF-16LE",
        "Content-Transfer-Encoding: base64",
        "",
        "9gBkAGUAbQBlACAAcABsAGEAbgAxAQ==",
        "--jp--",
    ]);
    let msg = parse(&raw, &Limits::default()).expect("parses");
    let texts: Vec<&str> = msg.body.iter().map(|p| p.text.as_str()).collect();
    assert_eq!(texts, ["日本語", "日本語", "ödeme planı"]);
    let ids: Vec<&str> = msg.body.iter().map(|p| p.part_id.as_str()).collect();
    assert_eq!(ids, ["1", "2", "3"]);
    assert!(
        msg.body.iter().all(|p| p.problems.is_empty()),
        "{:?}",
        msg.body
    );
}

#[test]
fn line_endings_bom_and_control_characters_are_canonicalized() {
    let raw = b"Content-Type: text/plain; charset=utf-8\r\n\r\n\xEF\xBB\xBFa\r\nb\rc\x00d\x07e\tf\x1b[31mg\nh";
    let msg = parse(raw, &Limits::default()).expect("parses");
    assert_eq!(msg.body[0].text, "a\nb\ncde\tf[31mg\nh");
    assert_eq!(canonical_text("x\r\n\r\ny\u{85}z\u{feff}"), "x\n\nyz");
}

#[test]
fn nested_multipart_and_forwarded_message_get_imap_section_numbers() {
    let raw = crlf(&[
        "From: a@example.com",
        "Content-Type: multipart/mixed; boundary=\"outer\"",
        "",
        "--outer",
        "Content-Type: multipart/alternative; boundary=\"alt\"",
        "",
        "--alt",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "plain body",
        "--alt",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<p>html body</p>",
        "--alt--",
        "--outer",
        "Content-Type: application/pdf",
        "Content-Disposition: attachment; filename*=utf-8''%C3%B6deme%20plan%C4%B1.pdf",
        "Content-Transfer-Encoding: base64",
        "",
        "JVBERi0xLjQK",
        "--outer",
        "Content-Type: message/rfc822",
        "",
        "From: b@example.com",
        "Subject: forwarded",
        "Content-Type: multipart/mixed; boundary=\"inner\"",
        "",
        "--inner",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "inner text",
        "--inner",
        "Content-Type: image/png",
        "Content-Disposition: attachment; filename=\"chart.png\"",
        "Content-Transfer-Encoding: base64",
        "",
        "iVBORw0KGgo=",
        "--inner--",
        "--outer",
        "Content-Type: message/rfc822",
        "",
        "Subject: single",
        "",
        "single-part forwarded",
        "--outer--",
    ]);
    let msg = parse(&raw, &Limits::default()).expect("parses");

    let body: Vec<(&str, TextKind, &str, usize)> = msg
        .body
        .iter()
        .map(|p| (p.part_id.as_str(), p.kind, p.text.as_str(), p.nested_depth))
        .collect();
    assert_eq!(
        body,
        [
            ("1.1", TextKind::Plain, "plain body", 0),
            ("1.2", TextKind::Html, "<p>html body</p>", 0),
            ("3.1", TextKind::Plain, "inner text", 1),
            ("4.1", TextKind::Plain, "single-part forwarded", 1),
        ]
    );

    let atts: Vec<AttRow<'_>> = msg
        .attachments
        .iter()
        .map(|a| {
            (
                a.part_id.as_str(),
                a.filename.as_deref(),
                a.mime_type.as_str(),
                a.size,
                a.is_message,
                a.nested_depth,
            )
        })
        .collect();
    assert_eq!(
        atts,
        [
            ("2", Some("ödeme planı.pdf"), "application/pdf", 9, false, 0),
            (
                "3",
                None,
                "message/rfc822",
                msg.attachments[1].size,
                true,
                0
            ),
            ("3.2", Some("chart.png"), "image/png", 8, false, 1),
            (
                "4",
                None,
                "message/rfc822",
                msg.attachments[3].size,
                true,
                0
            ),
        ]
    );
    assert!(
        msg.attachments
            .iter()
            .all(|a| a.disposition == Disposition::Attachment)
    );
    assert!(msg.anomalies.is_empty(), "{:?}", msg.anomalies);
}

#[test]
fn inline_related_image_keeps_its_content_id() {
    let raw = crlf(&[
        "Content-Type: multipart/related; boundary=\"rel\"",
        "",
        "--rel",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<img src=\"cid:logo@x\">",
        "--rel",
        "Content-Type: image/gif",
        "Content-ID: <logo@x>",
        "Content-Transfer-Encoding: base64",
        "",
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        "--rel--",
    ]);
    let msg = parse(&raw, &Limits::default()).expect("parses");
    assert_eq!(msg.body.len(), 1);
    assert_eq!(msg.attachments.len(), 1);
    let img = &msg.attachments[0];
    assert_eq!(img.part_id, "2");
    assert_eq!(img.disposition, Disposition::Inline);
    assert_eq!(img.content_id.as_deref(), Some("logo@x"));
    assert_eq!(img.mime_type, "image/gif");
    assert_eq!(img.size, 42);
}

#[test]
fn headers_are_single_line_and_bounded() {
    let raw = crlf(&[
        "Message-ID: <Root.1@Example.com>",
        "In-Reply-To: <parent@example.com>",
        "References: <root@example.com> <mid@example.com>\r\n <parent@example.com> <mid@example.com>",
        "Date: Sat, 20 Nov 2021 14:22:01 -0800",
        "Subject: =?utf-8?Q?Hello=0D=0ABcc:_evil@example.com?=",
        "List-Id: Team list <team.example.com>",
        "",
        "x",
    ]);
    let msg = parse(&raw, &Limits::default()).expect("parses");
    let h = &msg.headers;
    // Header injection through an encoded CR LF cannot produce a second header line (rule file: header injection).
    assert_eq!(h.subject.as_deref(), Some("Hello Bcc: evil@example.com"));
    assert_eq!(h.message_id.as_deref(), Some("Root.1@Example.com"));
    assert_eq!(h.in_reply_to, ["parent@example.com"]);
    // Duplicates are dropped, document order is kept (threading reads the chain, ADR-0006).
    assert_eq!(
        h.references,
        ["root@example.com", "mid@example.com", "parent@example.com"]
    );
    assert_eq!(h.date, Some(1_637_446_921));
    assert_eq!(h.list_id.as_deref(), Some("team.example.com"));

    let limits = Limits {
        max_header_chars: 10,
        max_references: 3,
        ..Limits::default()
    };
    let many: Vec<String> = (0..8).map(|i| format!("<r{i}@x>")).collect();
    let raw = crlf(&[
        &format!("References: {}", many.join(" ")),
        "Subject: abcdefghijklmnopqrstuvwxyz",
        "",
        "x",
    ]);
    let msg = parse(&raw, &limits).expect("parses");
    assert_eq!(msg.headers.subject.as_deref(), Some("abcdefghij"));
    // RFC 5322 §3.6.4: keep the first (thread root) and the most recent ids.
    assert_eq!(msg.headers.references, ["r0@x", "r6@x", "r7@x"]);
}

#[test]
fn size_limit_rejects_before_parsing_and_empty_input_is_not_a_message() {
    let limits = Limits {
        max_message_bytes: 100,
        ..Limits::default()
    };
    let raw = vec![b'a'; 101];
    assert_eq!(
        parse(&raw, &limits),
        Err(MimeError::TooLarge {
            size: 101,
            limit: 100
        })
    );
    assert_eq!(parse(b"", &Limits::default()), Err(MimeError::NotAMessage));
}

fn nested_multiparts(depth: usize) -> Vec<u8> {
    let mut lines = vec!["Subject: deep".to_string()];
    for d in 0..depth {
        lines.push(format!("Content-Type: multipart/mixed; boundary=\"d{d}\""));
        lines.push(String::new());
        lines.push(format!("--d{d}"));
    }
    lines.push("Content-Type: text/plain".into());
    lines.push(String::new());
    lines.push("leaf".into());
    for d in (0..depth).rev() {
        lines.push(format!("--d{d}--"));
    }
    let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
    crlf(&refs)
}

#[test]
fn nesting_depth_is_bounded_and_reported() {
    let raw = nested_multiparts(12);
    let ok = parse(&raw, &Limits::default()).expect("parses");
    assert_eq!(ok.body.len(), 1);
    assert_eq!(ok.body[0].part_id, "1.1.1.1.1.1.1.1.1.1.1.1");

    let limits = Limits {
        max_depth: 4,
        ..Limits::default()
    };
    let msg = parse(&raw, &limits).expect("parses");
    assert!(
        msg.anomalies
            .iter()
            .any(|a| a.kind == AnomalyKind::NestingLimit),
        "{:?}",
        msg.anomalies
    );
    assert!(msg.body.iter().all(|p| p.part_id.split('.').count() <= 4));
}

#[test]
fn part_count_is_bounded_and_reported() {
    let mut lines = vec![
        "Content-Type: multipart/mixed; boundary=\"p\"".to_string(),
        String::new(),
    ];
    for i in 0..50 {
        lines.push("--p".into());
        lines.push("Content-Type: application/octet-stream".into());
        lines.push(format!(
            "Content-Disposition: attachment; filename=\"f{i}.bin\""
        ));
        lines.push(String::new());
        lines.push("data".into());
    }
    lines.push("--p--".into());
    let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
    let raw = crlf(&refs);

    assert_eq!(
        parse(&raw, &Limits::default())
            .expect("parses")
            .attachments
            .len(),
        50
    );
    let limits = Limits {
        max_parts: 10,
        ..Limits::default()
    };
    let msg = parse(&raw, &limits).expect("parses");
    assert!(msg.part_count <= 10);
    assert!(msg.body.len() + msg.attachments.len() <= 10);
    assert!(
        msg.anomalies
            .iter()
            .any(|a| a.kind == AnomalyKind::PartLimit),
        "{:?}",
        msg.anomalies
    );
}

#[test]
fn text_is_bounded_per_part_and_per_message() {
    let long = "ş".repeat(5000); // 10 000 bytes of UTF-8
    let raw = crlf(&["Content-Type: text/plain; charset=utf-8", "", &long]);
    let limits = Limits {
        max_text_bytes_per_part: 1001,
        ..Limits::default()
    };
    let msg = parse(&raw, &limits).expect("parses");
    assert!(msg.body[0].truncated);
    assert_eq!(
        msg.body[0].text,
        "ş".repeat(500),
        "cut on a character boundary"
    );

    let a = "a".repeat(800);
    let raw = crlf(&[
        "Content-Type: multipart/mixed; boundary=\"t\"",
        "",
        "--t",
        "Content-Type: text/plain",
        "",
        &a,
        "--t",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        "YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFh",
        "--t",
        "Content-Type: text/plain",
        "",
        "third",
        "--t--",
    ]);
    let limits = Limits {
        max_text_bytes_total: 830,
        ..Limits::default()
    };
    let msg = parse(&raw, &limits).expect("parses");
    assert_eq!(
        msg.body.len(),
        3,
        "a part over the budget is still listed, empty and truncated"
    );
    assert_eq!(msg.body[0].text, a);
    assert!(!msg.body[0].truncated);
    assert_eq!(msg.body[1].text, "a".repeat(30));
    assert!(msg.body[1].truncated);
    assert_eq!(msg.body[2].text, "");
    assert!(msg.body[2].truncated);
    assert!(
        msg.anomalies
            .iter()
            .any(|x| x.kind == AnomalyKind::TextBudgetExhausted)
    );
}

#[test]
fn decoding_problems_are_reported_not_hidden() {
    let raw = crlf(&[
        "Content-Type: multipart/mixed; boundary=\"e\"",
        "",
        "--e",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        "aGVs*bG8=",
        "--e",
        "Content-Type: text/plain; charset=x-no-such-charset",
        "",
        "plain",
        "--e",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: 8bit",
        "",
        "bad \u{fffd}",
        "--e--",
    ]);
    let mut raw = raw;
    // Replace the U+FFFD placeholder with a lone continuation byte: invalid UTF-8 on the wire.
    let pos = raw
        .windows(3)
        .position(|w| w == "\u{fffd}".as_bytes())
        .expect("placeholder");
    raw.splice(pos..pos + 3, [0x80u8]);
    let msg = parse(&raw, &Limits::default()).expect("parses");
    assert_eq!(msg.body[0].text, "hello");
    assert_eq!(
        msg.body[0].problems,
        [DecodeIssue::MalformedTransferEncoding]
    );
    assert_eq!(msg.body[1].problems, [DecodeIssue::UnknownCharset]);
    assert_eq!(msg.body[1].charset.as_deref(), Some("x-no-such-charset"));
    assert_eq!(msg.body[2].text, "bad \u{fffd}");
    assert_eq!(msg.body[2].problems, [DecodeIssue::MalformedCharset]);
}

#[test]
fn unterminated_multipart_is_an_anomaly_not_an_error() {
    let raw = crlf(&[
        "Content-Type: multipart/mixed; boundary=\"u\"",
        "",
        "--u",
        "Content-Type: text/plain",
        "",
        "cut off",
    ]);
    let msg = parse(&raw, &Limits::default()).expect("parses");
    assert_eq!(msg.body[0].text, "cut off\n");
    assert!(!msg.anomalies.is_empty());
}

#[test]
fn filenames_are_sanitized() {
    assert_eq!(
        sanitize_filename("../../etc/passwd").as_deref(),
        Some("passwd")
    );
    assert_eq!(
        sanitize_filename("C:\\Users\\x\\evil.exe").as_deref(),
        Some("evil.exe")
    );
    // Bidi override (U+202E) would display "invoiceexe.pdf"; the controls are removed.
    assert_eq!(
        sanitize_filename("invoice\u{202e}fdp.exe").as_deref(),
        Some("invoicefdp.exe")
    );
    assert_eq!(
        sanitize_filename("a<b>c:d\"e|f?g*h.txt").as_deref(),
        Some("a_b_c_d_e_f_g_h.txt")
    );
    assert_eq!(sanitize_filename("CON.txt").as_deref(), Some("_CON.txt"));
    assert_eq!(sanitize_filename("lpt9").as_deref(), Some("_lpt9"));
    assert_eq!(sanitize_filename(" .hidden. ").as_deref(), Some("hidden"));
    assert_eq!(
        sanitize_filename("line\r\nbreak.txt").as_deref(),
        Some("linebreak.txt")
    );
    assert_eq!(sanitize_filename("   "), None);
    assert_eq!(sanitize_filename("../"), None);
    assert_eq!(
        sanitize_filename("Ödeme Planı 日本.pdf").as_deref(),
        Some("Ödeme Planı 日本.pdf")
    );

    let long = format!("{}.pdf", "ğ".repeat(200)); // 404 bytes
    let cut = sanitize_filename(&long).expect("kept");
    assert!(cut.len() <= 255, "{} bytes", cut.len());
    assert!(
        cut.ends_with(".pdf"),
        "the extension survives the cut: {cut}"
    );
    assert_eq!(cut, format!("{}.pdf", "ğ".repeat(125)));
}

#[test]
fn debug_output_never_shows_content() {
    let raw = crlf(&[
        "From: Canary Sender <canary-sender@example.com>",
        "Subject: canary-subject",
        "Content-Type: multipart/mixed; boundary=\"c\"",
        "",
        "--c",
        "Content-Type: text/plain",
        "",
        "canary-body",
        "--c",
        "Content-Type: application/octet-stream",
        "Content-Disposition: attachment; filename=\"canary-file.bin\"",
        "",
        "x",
        "--c--",
    ]);
    let msg = parse(&raw, &Limits::default()).expect("parses");
    let dump = format!("{msg:?} {msg:#?}");
    for canary in [
        "canary-sender",
        "Canary Sender",
        "canary-subject",
        "canary-body",
        "canary-file",
    ] {
        assert!(!dump.contains(canary), "Debug leaks {canary}: {dump}");
    }
    assert!(
        dump.contains("part_id"),
        "Debug still shows structure: {dump}"
    );
}

// SPDX-License-Identifier: AGPL-3.0-only
//! P7.01 property tests for MIME parse and canonicalize.
//!
//! Properties come from the rule file (.claude/rules/mime-reader.md: bounded parsers, malformed MIME/UTF-8, nested
//! multipart) and RFC 2045/2046/3501: any input either parses within its bounds or is rejected, never panics;
//! generated MIME trees round-trip their text, attachment sizes and IMAP section numbers; transfer encodings are
//! transparent; the canonicalizers are idempotent. Deeper fuzzing (cargo-fuzz, time/memory bounds) is P7.03.

use mime::{CanonicalMessage, Limits, TextKind, canonical_text, parse, sanitize_filename};
use proptest::prelude::*;

const SMALL: Limits = Limits {
    max_message_bytes: 64 * 1024,
    max_depth: 6,
    max_parts: 40,
    max_encoded_nesting: 2,
    max_text_bytes_per_part: 300,
    max_text_bytes_total: 900,
    max_header_chars: 80,
    max_addresses: 5,
    max_references: 4,
};

fn assert_bounded(msg: &CanonicalMessage, limits: &Limits) {
    assert!(
        msg.part_count <= limits.max_parts.max(1),
        "part_count {}",
        msg.part_count
    );
    let mut total = 0;
    for p in &msg.body {
        assert!(
            p.text.len() <= limits.max_text_bytes_per_part,
            "part over the per-part cap"
        );
        assert!(!p.text.contains('\r'), "CR survives canonicalization");
        assert!(
            !p.text
                .chars()
                .any(|c| c.is_control() && c != '\n' && c != '\t'),
            "control character survives canonicalization"
        );
        assert_eq!(
            canonical_text(&p.text),
            p.text,
            "body text is already canonical"
        );
        assert!(is_section(&p.part_id), "bad part id {:?}", p.part_id);
        total += p.text.len();
    }
    assert!(
        total <= limits.max_text_bytes_total,
        "message over the text budget"
    );
    for a in &msg.attachments {
        assert!(is_section(&a.part_id), "bad part id {:?}", a.part_id);
        if let Some(name) = &a.filename {
            assert!(name.len() <= 255 && !name.is_empty());
            assert!(!name.contains(['/', '\\', '\0']) && !name.chars().any(char::is_control));
        }
        assert!(a.mime_type.contains('/') && a.mime_type == a.mime_type.to_ascii_lowercase());
    }
    let h = &msg.headers;
    if let Some(s) = &h.subject {
        assert!(s.chars().count() <= limits.max_header_chars && !s.chars().any(char::is_control));
    }
    for list in [&h.from, &h.sender, &h.reply_to, &h.to, &h.cc, &h.bcc] {
        assert!(list.len() <= limits.max_addresses);
    }
    assert!(h.references.len() <= limits.max_references);
}

fn is_section(id: &str) -> bool {
    !id.is_empty()
        && id
            .split('.')
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) && n != "0")
}

/// Fragments that steer random input into MIME structure: boundaries, encodings, charsets, encoded words.
const FRAGMENTS: &[&[u8]] = &[
    b"Content-Type: multipart/mixed; boundary=b\r\n",
    b"Content-Type: multipart/alternative; boundary=\"a\"\r\n",
    b"Content-Type: message/rfc822\r\n",
    b"Content-Type: text/plain; charset=iso-2022-jp\r\n",
    b"Content-Type: text/html; charset=utf-16\r\n",
    b"Content-Type: text/plain; charset=utf-7\r\n",
    b"Content-Transfer-Encoding: base64\r\n",
    b"Content-Transfer-Encoding: quoted-printable\r\n",
    b"Content-Disposition: attachment; filename*0*=utf-8''%E2%80%AE; filename*1=\"../x.exe\"\r\n",
    b"Subject: =?utf-8?B?w7bDp8Sx?= =?iso-8859-9?Q?=DD=0D=0A?=\r\n",
    b"From: \"x\" <A@B.C>, g: y@z;\r\n",
    b"References: <a@b> <c@d> <a@b>\r\n",
    b"\r\n",
    b"--b\r\n",
    b"--b--\r\n",
    b"--a\r\n",
    b"=E2=80=AE=\r\n",
    b"SGVsbG8gd29ybGQ=\r\n",
    b"\xff\xfe\x00\xc3(\x1b$B",
    b"<p>x</p>",
];

fn mailish() -> impl Strategy<Value = Vec<u8>> {
    let piece = prop_oneof![
        3 => prop::sample::select(FRAGMENTS).prop_map(<[u8]>::to_vec),
        1 => prop::collection::vec(any::<u8>(), 0..24),
    ];
    prop::collection::vec(piece, 0..60).prop_map(|v| v.concat())
}

// ── Generated MIME trees ─────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
enum Enc {
    EightBit,
    Base64,
    Qp,
}

#[derive(Clone, Debug)]
enum Node {
    Text(String, Enc),
    Html(String, Enc),
    Attach(Vec<u8>),
    Alternative(String, String),
    Mixed(Vec<Node>),
    Message(Box<Node>),
}

fn text() -> impl Strategy<Value = String> {
    "[a-zA-Z0-9 .,ğüşıöçİĞÜŞÖÇ日本語\n]{0,40}"
}

fn enc() -> impl Strategy<Value = Enc> {
    prop_oneof![Just(Enc::EightBit), Just(Enc::Base64), Just(Enc::Qp)]
}

fn node() -> impl Strategy<Value = Node> {
    let leaf = prop_oneof![
        (text(), enc()).prop_map(|(t, e)| Node::Text(t, e)),
        (text(), enc()).prop_map(|(t, e)| Node::Html(t, e)),
        prop::collection::vec(any::<u8>(), 0..64).prop_map(Node::Attach),
        (text(), text()).prop_map(|(t, h)| Node::Alternative(t, h)),
    ];
    leaf.prop_recursive(3, 24, 4, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 1..4).prop_map(Node::Mixed),
            inner.prop_map(|n| Node::Message(Box::new(n))),
        ]
    })
}

fn base64(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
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

fn quoted_printable(text: &str) -> String {
    let mut out = String::new();
    let mut line = 0;
    for b in text.bytes() {
        if b == b'\n' {
            out.push_str("\r\n");
            line = 0;
            continue;
        }
        let piece = if b.is_ascii_alphanumeric() {
            (b as char).to_string()
        } else {
            format!("={b:02X}")
        };
        if line + piece.len() > 70 {
            out.push_str("=\r\n");
            line = 0;
        }
        line += piece.len();
        out.push_str(&piece);
    }
    out
}

fn encode_text(text: &str, enc: &Enc) -> (&'static str, String) {
    match enc {
        Enc::EightBit => ("8bit", text.replace('\n', "\r\n")),
        Enc::Base64 => ("base64", base64(text.as_bytes())),
        Enc::Qp => ("quoted-printable", quoted_printable(text)),
    }
}

/// What the canonical output must contain for a generated tree: (part id, kind, text, depth) and
/// (part id, decoded size or None for a nested message, depth).
#[derive(Default)]
struct Expected {
    body: Vec<(String, TextKind, String, usize)>,
    attachments: Vec<(String, Option<u64>, usize)>,
}

struct Gen {
    counter: usize,
}

fn child(prefix: &str, i: usize) -> String {
    if prefix.is_empty() {
        (i + 1).to_string()
    } else {
        format!("{prefix}.{}", i + 1)
    }
}

impl Gen {
    /// Writes `node` as one MIME entity (headers + body). `section` is the entity's IMAP section; for a
    /// multipart the children are numbered under it (the root multipart has the empty prefix).
    fn entity(&mut self, node: &Node, section: &str, depth: usize, exp: &mut Expected) -> String {
        let leaf_id = if section.is_empty() {
            "1".to_string()
        } else {
            section.to_string()
        };
        match node {
            Node::Text(t, e) | Node::Html(t, e) => {
                let (kind, ct) = match node {
                    Node::Text(..) => (TextKind::Plain, "text/plain"),
                    _ => (TextKind::Html, "text/html"),
                };
                let (cte, body) = encode_text(t, e);
                exp.body.push((leaf_id, kind, canonical_text(t), depth));
                format!(
                    "Content-Type: {ct}; charset=utf-8\r\nContent-Transfer-Encoding: {cte}\r\n\r\n{body}"
                )
            }
            Node::Attach(bytes) => {
                exp.attachments
                    .push((leaf_id, Some(bytes.len() as u64), depth));
                format!(
                    "Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"f.bin\"\r\n\
                     Content-Transfer-Encoding: base64\r\n\r\n{}",
                    base64(bytes)
                )
            }
            Node::Alternative(t, h) => {
                self.counter += 1;
                let b = format!("alt{}x", self.counter);
                let mut out =
                    format!("Content-Type: multipart/alternative; boundary=\"{b}\"\r\n\r\n");
                let parts = [
                    Node::Text(t.clone(), Enc::Qp),
                    Node::Html(h.clone(), Enc::Base64),
                ];
                for (i, p) in parts.iter().enumerate() {
                    out.push_str(&format!("--{b}\r\n"));
                    out.push_str(&self.entity(p, &child(section, i), depth, exp));
                    out.push_str("\r\n");
                }
                out.push_str(&format!("--{b}--"));
                out
            }
            Node::Mixed(children) => {
                self.counter += 1;
                let b = format!("mix{}x", self.counter);
                let mut out = format!("Content-Type: multipart/mixed; boundary=\"{b}\"\r\n\r\n");
                for (i, c) in children.iter().enumerate() {
                    out.push_str(&format!("--{b}\r\n"));
                    out.push_str(&self.entity(c, &child(section, i), depth, exp));
                    out.push_str("\r\n");
                }
                out.push_str(&format!("--{b}--"));
                out
            }
            Node::Message(inner) => {
                exp.attachments.push((leaf_id.clone(), None, depth));
                // RFC 3501 §6.4.5: a multipart body of a nested message numbers its children under the message
                // part; a single-part body is `<section>.1`.
                let inner_section = match **inner {
                    Node::Mixed(_) | Node::Alternative(..) => leaf_id.clone(),
                    _ => format!("{leaf_id}.1"),
                };
                let body = self.entity(inner, &inner_section, depth + 1, exp);
                format!("Content-Type: message/rfc822\r\n\r\nSubject: nested\r\n{body}")
            }
        }
    }
}

fn message(root: &Node) -> (Vec<u8>, Expected) {
    let mut exp = Expected::default();
    let mut g = Gen { counter: 0 };
    let section = match root {
        Node::Mixed(_) | Node::Alternative(..) => "",
        _ => "1",
    };
    let body = g.entity(root, section, 0, &mut exp);
    (
        format!("From: a@example.com\r\nSubject: s\r\nMIME-Version: 1.0\r\n{body}").into_bytes(),
        exp,
    )
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 384, ..ProptestConfig::default() })]

    #[test]
    fn arbitrary_bytes_never_panic_and_stay_bounded(raw in prop::collection::vec(any::<u8>(), 0..2048)) {
        if let Ok(msg) = parse(&raw, &SMALL) {
            assert_bounded(&msg, &SMALL);
        }
    }

    #[test]
    fn mime_shaped_noise_never_panics_and_stays_bounded(raw in mailish()) {
        if let Ok(msg) = parse(&raw, &SMALL) {
            assert_bounded(&msg, &SMALL);
        }
    }

    #[test]
    fn generated_trees_round_trip(root in node().prop_filter("root is a mixed multipart", |n| matches!(n, Node::Mixed(_)))) {
        let (raw, exp) = message(&root);
        let msg = parse(&raw, &Limits::default()).expect("parses");
        assert_bounded(&msg, &Limits::default());
        let body: Vec<(String, TextKind, String, usize)> = msg
            .body
            .iter()
            .map(|p| (p.part_id.clone(), p.kind, p.text.clone(), p.nested_depth))
            .collect();
        prop_assert_eq!(body, exp.body, "raw:\n{}", String::from_utf8_lossy(&raw));
        let atts: Vec<(String, Option<u64>, usize)> = msg
            .attachments
            .iter()
            .map(|a| (a.part_id.clone(), (!a.is_message).then_some(a.size), a.nested_depth))
            .collect();
        prop_assert_eq!(atts, exp.attachments);
        prop_assert!(msg.anomalies.is_empty(), "{:?}", msg.anomalies);
    }

    #[test]
    fn transfer_encodings_are_transparent(t in "\\PC{0,200}", e in enc()) {
        let t = t.replace('\r', "");
        let (cte, body) = encode_text(&t, &e);
        let raw = format!("Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: {cte}\r\n\r\n{body}");
        let msg = parse(raw.as_bytes(), &Limits::default()).expect("parses");
        prop_assert_eq!(&msg.body[0].text, &canonical_text(&t));
        prop_assert!(msg.body[0].problems.is_empty());
    }

    #[test]
    fn canonical_text_is_idempotent(t in "\\PC*|[\\x00-\\x1f\\u{80}-\\u{9f}\\u{feff}a\r\n]{0,64}") {
        let once = canonical_text(&t);
        prop_assert_eq!(canonical_text(&once), once.clone());
        prop_assert!(!once.contains('\r'));
    }

    #[test]
    fn sanitized_filenames_are_safe_and_idempotent(name in "\\PC{0,300}|[./\\\\: <>|?*\u{202e}\u{200f}CONaux1-9]{0,40}") {
        if let Some(s) = sanitize_filename(&name) {
            prop_assert!(!s.is_empty() && s.len() <= 255);
            prop_assert!(!s.contains(['/', '\\', '<', '>', ':', '"', '|', '?', '*']));
            prop_assert!(!s.chars().any(char::is_control));
            prop_assert!(!s.starts_with('.') && !s.ends_with('.') && !s.ends_with(' ') && !s.starts_with(' '));
            prop_assert_eq!(sanitize_filename(&s), Some(s.clone()));
        }
    }
}

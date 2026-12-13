// SPDX-License-Identifier: AGPL-3.0-only
//! P7.02 property tests: for HTML-shaped noise built from hostile fragments, the sanitizer never panics, stays
//! within a time bound, and its output re-parses to markup that satisfies the output policy; segmentation always
//! tiles the extracted text without altering it. (Long-running fuzzing with memory bounds is P7.03.)

mod support;

use std::time::{Duration, Instant};

use mime::{HtmlLimits, TextKind, TextPart, extract_part, sanitize_html, segment_text};
use proptest::prelude::*;

const FRAGMENTS: &[&str] = &[
    "<script>",
    "</script>",
    "<style>",
    "</style>",
    "<img src=x onerror=alert(1)>",
    "<svg onload=alert(1)>",
    "<math>",
    "<mglyph>",
    "<mtext>",
    "<table>",
    "<tr>",
    "<td background=//e.example/b>",
    "</td>",
    "<p>",
    "</p>",
    "<div style=\"background:url(https://e.example/a)\">",
    "</div>",
    "<a href=\"javascript:x\">",
    "<a href=\"https://ok.example/\">",
    "</a>",
    "<noscript>",
    "</noscript>",
    "<template>",
    "</template>",
    "<iframe srcdoc=\"<script>\">",
    "<!--",
    "-->",
    "<![CDATA[",
    "]]>",
    "<blockquote class=gmail_quote>",
    "</blockquote>",
    "&lt;",
    "&#x3c;",
    "&amp;",
    "\"",
    "'",
    "`",
    "=",
    " ",
    "\n",
    "u\\72l(",
    "@u\\72l(",
    "\\\\75rl(",
    "\\5c 75rl(",
    "u/**/\\000072 l(",
    "@import 'https://e.example/s.css';",
    "expression(",
    "<img src=\"https://e.example/p\" width=1>",
    "<img src=\"https://e.example/i.png\">",
    "<img src=\"cid:x\">",
    "<object data=x>",
    "<form action=x>",
    "<input>",
    "<base href=//e.example/>",
    "<meta http-equiv=refresh content=0;url=//e.example>",
    "<source srcset=//e.example/s>",
    "Ayşe ığüşöç İ",
    "東京",
    "-- ",
    "> quoted",
    "On Mon wrote:",
    "<br>",
    "<plaintext>",
    "<xmp>",
    "</xmp>",
    "<textarea>",
    "<select><option>",
    "<font>",
    "<b>",
    "</b>",
    "<a href=\"https:\\\\e.example\">",
    "<div hidden>",
    "<span style=display:none>",
];

fn html_noise() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            4 => prop::sample::select(FRAGMENTS).prop_map(str::to_string),
            1 => "\\PC{0,8}",
        ],
        0..60,
    )
    .prop_map(|parts| parts.concat())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(400))]

    #[test]
    fn sanitized_output_satisfies_the_policy(html in html_noise()) {
        let started = Instant::now();
        let out = sanitize_html(&html, &HtmlLimits::default());
        prop_assert!(started.elapsed() < Duration::from_secs(2));
        if let Some(h) = &out.html {
            // Structure, URL attributes and CSS (text content may name URLs: it is inert text).
            support::assert_safe(h);
        }
        prop_assert!(!out.text.contains('\r'));
    }

    #[test]
    fn segments_tile_any_text(text in "(\\PC{0,20}|> |-- |\n|On x wrote:|From: a|Sent: b|Subject: c|---------- Forwarded message ---------){0,40}") {
        let segs = segment_text(&text);
        let mut at = 0;
        for s in &segs {
            prop_assert_eq!(s.start, at);
            prop_assert!(s.end > s.start);
            at = s.end;
        }
        prop_assert_eq!(at, text.len());
    }

    #[test]
    fn extraction_tiles_the_extracted_html_text(html in html_noise()) {
        let part = TextPart {
            part_id: "1".into(),
            kind: TextKind::Html,
            charset: None,
            text: html,
            nested_depth: 0,
            truncated: false,
            problems: vec![],
        };
        let out = extract_part(&part, &HtmlLimits::default());
        let joined: String = out.segments.iter().map(|s| &out.text[s.start..s.end]).collect();
        prop_assert_eq!(joined, out.text);
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
//! P7.02 acceptance: quote / forward / signature segmentation, language tag and the per-part extraction
//! (docs/architecture/ai-gateway.md "Token-optimized representations": spans refer to canonical extracted text,
//! sentences are never altered, omissions are always reported).
//!
//! Expected segments come from the mail conventions themselves: RFC 3676 §4.3 (`-- ` signature delimiter),
//! `>` quoting, Gmail/Outlook/Apple Mail attribution and header blocks, forward banners in English and Turkish.

use SegmentKind::{Body, Forwarded, QuotedHistory, Signature};
use mime::{
    HtmlLimits, LanguageSource, Limits, Segment, SegmentKind, TextKind, detect_language,
    extract_part, parse, segment_text,
};

/// The segments as (kind, text) pairs, after checking they tile the text exactly.
fn labelled<'a>(text: &'a str, segments: &[Segment]) -> Vec<(SegmentKind, &'a str)> {
    let mut at = 0;
    for s in segments {
        assert_eq!(s.start, at, "segments are contiguous: {segments:?}");
        assert!(s.end > s.start);
        at = s.end;
    }
    assert_eq!(at, text.len(), "segments cover the whole text");
    let joined: String = segments.iter().map(|s| &text[s.start..s.end]).collect();
    assert_eq!(joined, text, "segmentation never alters the text");
    segments
        .iter()
        .map(|s| (s.kind, &text[s.start..s.end]))
        .collect()
}

#[test]
fn gmail_plain_reply_with_signature() {
    let text = "Thanks, see you Friday.\n\n-- \nMahir\nBUBIAPPS\n\nOn Mon, 7 Dec 2026 at 10:00, Ayşe Yılmaz <ayse@example.com> wrote:\n> Can we meet?\n>\n> Ayşe\n";
    assert_eq!(
        labelled(text, &segment_text(text)),
        [
            (Body, "Thanks, see you Friday.\n\n"),
            (Signature, "-- \nMahir\nBUBIAPPS\n\n"),
            (
                QuotedHistory,
                "On Mon, 7 Dec 2026 at 10:00, Ayşe Yılmaz <ayse@example.com> wrote:\n> Can we meet?\n>\n> Ayşe\n"
            ),
        ]
    );
}

#[test]
fn turkish_attribution_and_wrapped_english_attribution() {
    let tr = "Tamam, yarın gönderiyorum.\n\n9 Ara 2026 Çar, 14:05 tarihinde Ayşe <ayse@example.com> şunu yazdı:\n> Dosyayı bekliyorum.\n";
    assert_eq!(
        labelled(tr, &segment_text(tr)),
        [
            (Body, "Tamam, yarın gönderiyorum.\n\n"),
            (
                QuotedHistory,
                "9 Ara 2026 Çar, 14:05 tarihinde Ayşe <ayse@example.com> şunu yazdı:\n> Dosyayı bekliyorum.\n"
            ),
        ]
    );
    let wrapped =
        "Yes.\n\nOn Tue, Dec 8, 2026 at 9:12 AM Bob Example\n<bob@example.com> wrote:\n> ok?\n";
    assert_eq!(
        labelled(wrapped, &segment_text(wrapped)),
        [
            (Body, "Yes.\n\n"),
            (
                QuotedHistory,
                "On Tue, Dec 8, 2026 at 9:12 AM Bob Example\n<bob@example.com> wrote:\n> ok?\n"
            ),
        ]
    );
}

#[test]
fn outlook_header_block_and_original_message_quote_the_rest() {
    let text = "Approved.\n\nFrom: Finance <finance@example.com>\nSent: Wednesday, December 9, 2026 9:00 AM\nTo: Mahir\nSubject: Invoice 42\n\nPlease approve invoice 42.\n";
    assert_eq!(
        labelled(text, &segment_text(text)),
        [
            (Body, "Approved.\n\n"),
            (
                QuotedHistory,
                "From: Finance <finance@example.com>\nSent: Wednesday, December 9, 2026 9:00 AM\nTo: Mahir\nSubject: Invoice 42\n\nPlease approve invoice 42.\n"
            ),
        ]
    );
    let tr = "Onaylandı.\n\nKimden: Muhasebe <muhasebe@example.com>\nGönderildi: 9 Aralık 2026 Çarşamba 09:00\nKime: Mahir\nKonu: Fatura\n\nOnay?";
    assert_eq!(
        labelled(tr, &segment_text(tr))
            .iter()
            .map(|(k, _)| *k)
            .collect::<Vec<_>>(),
        [Body, QuotedHistory]
    );
    let original = "Fine\n-----Original Message-----\nold text";
    assert_eq!(
        labelled(original, &segment_text(original)),
        [
            (Body, "Fine\n"),
            (QuotedHistory, "-----Original Message-----\nold text")
        ]
    );
}

#[test]
fn forwarded_messages_and_mobile_signatures() {
    let text = "FYI, the contract below.\nSent from my iPhone\n\n---------- Forwarded message ---------\nFrom: Legal <legal@example.com>\nSubject: Contract\n\nPayment is due on 1 January.\n";
    assert_eq!(
        labelled(text, &segment_text(text)),
        [
            (Body, "FYI, the contract below.\n"),
            (Signature, "Sent from my iPhone\n\n"),
            (
                Forwarded,
                "---------- Forwarded message ---------\nFrom: Legal <legal@example.com>\nSubject: Contract\n\nPayment is due on 1 January.\n"
            ),
        ]
    );
    let tr = "Bilgine.\n\n---------- Yönlendirilen ileti ---------\nKimden: X\n";
    assert_eq!(
        labelled(tr, &segment_text(tr))
            .iter()
            .map(|(k, _)| *k)
            .collect::<Vec<_>>(),
        [Body, Forwarded]
    );
    let tr_mobile = "Geliyorum.\niPhone'umdan gönderildi";
    assert_eq!(
        labelled(tr_mobile, &segment_text(tr_mobile)),
        [
            (Body, "Geliyorum.\n"),
            (Signature, "iPhone'umdan gönderildi")
        ]
    );
}

#[test]
fn ordinary_text_is_all_body() {
    for text in [
        "",
        "Hello",
        "Prices -- as discussed -- are final.\nThe --flag option.\n",
        "From: the start of the trip we wrote: notes\n",
        "a > b and c > d\n",
    ] {
        let segs = segment_text(text);
        assert!(
            labelled(text, &segs).iter().all(|(k, _)| *k == Body),
            "{text:?} → {segs:?}"
        );
    }
}

#[test]
fn omissions_count_characters_per_kind() {
    let text = "Kısa.\n-- \nİmza\n> alıntı ğüş\n";
    let part = mime::TextPart {
        part_id: "1".into(),
        kind: TextKind::Plain,
        charset: None,
        text: text.into(),
        nested_depth: 0,
        truncated: false,
        problems: vec![],
    };
    let out = extract_part(&part, &HtmlLimits::default());
    let om: Vec<(&str, usize)> = out
        .omissions()
        .iter()
        .map(|o| (o.kind.as_str(), o.chars))
        .collect();
    assert_eq!(
        om,
        [
            ("signature", "-- \nİmza\n".chars().count()),
            ("quoted_history", "> alıntı ğüş\n".chars().count())
        ]
    );
}

#[test]
fn html_quote_and_signature_containers_segment_the_extracted_text() {
    let html = "<div dir=\"ltr\">Sounds good, thanks!<br><div><br></div>\
        <div class=\"gmail_signature\">Mahir<br>BUBIAPPS</div></div><br>\
        <div class=\"gmail_quote\"><div class=\"gmail_attr\">On Mon, Dec 7, 2026 at 10:00 Ayşe wrote:<br></div>\
        <blockquote class=\"gmail_quote\">Are we still on for Friday?</blockquote></div>";
    let raw =
        format!("From: a@example.com\r\nContent-Type: text/html; charset=utf-8\r\n\r\n{html}\r\n");
    let msg = parse(raw.as_bytes(), &Limits::default()).unwrap();
    let out = extract_part(&msg.body[0], &HtmlLimits::default());
    assert_eq!(out.part_id, "1");
    assert_eq!(
        labelled(&out.text, &out.segments),
        [
            (Body, "Sounds good, thanks!\n\n"),
            (Signature, "Mahir\nBUBIAPPS\n\n"),
            (
                QuotedHistory,
                "On Mon, Dec 7, 2026 at 10:00 Ayşe wrote:\nAre we still on for Friday?"
            ),
        ]
    );
    assert!(out.html.as_ref().unwrap().html.is_some());

    let fwd = "<p>See below.</p><div class=\"gmail_quote\">---------- Forwarded message ---------<br>From: X<br><br>Body</div>";
    let out = mime::sanitize_html(fwd, &HtmlLimits::default());
    let part = mime::TextPart {
        part_id: "2".into(),
        kind: TextKind::Html,
        charset: None,
        text: fwd.into(),
        nested_depth: 0,
        truncated: false,
        problems: vec![],
    };
    let ex = extract_part(&part, &HtmlLimits::default());
    assert_eq!(ex.text, out.text);
    assert_eq!(
        labelled(&ex.text, &ex.segments)
            .iter()
            .map(|(k, _)| *k)
            .collect::<Vec<_>>(),
        [Body, Forwarded]
    );

    let outlook = "<div>Approved</div><div id=\"divRplyFwdMsg\"><b>From:</b> Finance</div><div>Old thread</div>";
    let part = mime::TextPart {
        text: outlook.into(),
        ..part
    };
    let ex = extract_part(&part, &HtmlLimits::default());
    assert_eq!(
        labelled(&ex.text, &ex.segments),
        [
            (Body, "Approved\n"),
            (QuotedHistory, "From: Finance\nOld thread")
        ]
    );
}

#[test]
fn language_tag_comes_from_the_body_not_the_quote() {
    let text = "Merhaba, toplantıyı yarın öğleden sonra saat üçe alabilir miyiz? Sunumu da bu akşam göndereceğim.\n\nOn Mon, Dec 7, 2026 at 10:00 Bob wrote:\n> Hi team, could we please move the meeting to another day next week because I am travelling and will not be able to join.\n> Thanks a lot and have a great weekend everybody.\n";
    let part = mime::TextPart {
        part_id: "1".into(),
        kind: TextKind::Plain,
        charset: None,
        text: text.into(),
        nested_depth: 0,
        truncated: false,
        problems: vec![],
    };
    let lang = extract_part(&part, &HtmlLimits::default())
        .language
        .unwrap();
    assert_eq!(
        (lang.tag.as_str(), lang.source),
        ("tr", LanguageSource::Detected)
    );

    let en = detect_language(
        "Please confirm the renewal of the contract before Friday so we can send the invoice.",
        None,
    )
    .unwrap();
    assert_eq!(en.tag, "en");
    let ja = detect_language(
        "来週の会議の日程を確認していただけますか。資料は金曜日までにお送りします。",
        None,
    )
    .unwrap();
    assert_eq!(ja.tag, "ja");
    assert_eq!(
        detect_language("ok", None),
        None,
        "too short to be reliable"
    );
    let declared = detect_language("ok", Some("tr_tr")).unwrap();
    assert_eq!(
        (declared.tag.as_str(), declared.source),
        ("tr-TR", LanguageSource::Declared)
    );
    assert_eq!(
        detect_language("ok", Some("<script>")),
        None,
        "malformed declarations are ignored"
    );
}

#[test]
fn debug_output_redacts_content() {
    let html =
        "<p>secret body text</p><img src=\"https://track.example/pixel-id-123.png\" width=\"50\">";
    let part = mime::TextPart {
        part_id: "1".into(),
        kind: TextKind::Html,
        charset: None,
        text: html.into(),
        nested_depth: 0,
        truncated: false,
        problems: vec![],
    };
    let out = extract_part(&part, &HtmlLimits::default());
    let debug = format!("{out:?}");
    assert!(
        !debug.contains("secret") && !debug.contains("track.example"),
        "{debug}"
    );
    assert_eq!(out.html.as_ref().unwrap().remote_images.len(), 1);
}

/// P7 review r1: thousands of sibling quote/signature containers give one hint each, and labelling them must not
/// scan every text line once per hint (~80k hints x 80k lines took seconds in release and minutes in debug).
#[test]
fn many_sibling_hints_segment_in_linear_time() {
    use std::time::{Duration, Instant};
    let mib = 2 * 1024 * 1024;
    let cases = [
        ("<blockquote>x</blockquote>".repeat(mib / 26), QuotedHistory),
        (
            "<div id=appendonsend></div>x<br>".repeat(mib / 32),
            QuotedHistory,
        ),
        (
            "<div class=gmail_signature>x</div>".repeat(mib / 35),
            Signature,
        ),
    ];
    for (html, kind) in &cases {
        let part = mime::TextPart {
            part_id: "1".into(),
            kind: TextKind::Html,
            charset: None,
            text: html.clone(),
            nested_depth: 0,
            truncated: false,
            problems: vec![],
        };
        let started = Instant::now();
        let out = extract_part(&part, &HtmlLimits::default());
        let took = started.elapsed();
        // Linear is well under a second in release; a quadratic pass takes minutes in the ~20x slower debug build.
        assert!(
            took < Duration::from_secs(30),
            "{} bytes took {took:?}",
            html.len()
        );
        let kinds: Vec<SegmentKind> = labelled(&out.text, &out.segments)
            .iter()
            .map(|(k, _)| *k)
            .collect();
        assert_eq!(kinds, [*kind], "{}", &html[..40]);
    }
}

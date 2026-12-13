// SPDX-License-Identifier: AGPL-3.0-only
//! P13.01 acceptance: the canonical context builder (blueprint §11.3, docs/architecture/ai-gateway.md
//! "Token-optimized representations").
//!
//! Expected behaviour comes from the spec, not from the implementation:
//! * `relevant_text` keeps the author's text and leaves out quoted history, forwards and signatures, reporting each
//!   left-out kind with its character count (omission is never silent);
//! * every content piece names its source: message, part and a span of the canonical extracted text — the span's
//!   text is exactly the piece (sentences are never altered);
//! * the token budget cuts at a sentence end, sets `truncated` and reports what it left out;
//! * `raw` is only ever served on request and cut at a byte limit; `metadata` carries no body text;
//! * the other representations are listed in `available_representations`; token counts are estimates;
//! * the ≥ 50 % reduction target of `relevant_text` vs `clean_text` is measured on a benchmark corpus with
//!   information loss measured (every planted author fact kept, every omitted character reported).

use ai_gateway::context::{
    ContextError, ContextLimits, ContextRequest, Flags, MessageContext, MessageFacts,
    Representation, TOKENIZER, build, estimate_tokens,
};

fn facts() -> MessageFacts {
    MessageFacts {
        message_id: "msg_01".into(),
        thread_id: "thr_01".into(),
        account_id: "acc_01".into(),
        received_at: "2026-12-12T08:00:00.000Z".into(),
        flags: Flags {
            seen: true,
            ..Flags::default()
        },
        classification: Some("important".into()),
    }
}

fn request(r: Representation) -> ContextRequest {
    ContextRequest {
        representation: r,
        max_tokens: None,
        max_raw_bytes: None,
    }
}

fn ctx(raw: &[u8], r: Representation) -> MessageContext {
    build(raw, &facts(), &request(r), &ContextLimits::default()).expect("context")
}

/// Every source span, read from the extracted text, is exactly a content piece, in order.
fn assert_sources_verbatim(c: &MessageContext, part_text: impl Fn(&str) -> String) {
    let mut rebuilt = Vec::new();
    for s in &c.sources {
        assert_eq!(s.message_id, "msg_01");
        let text = part_text(&s.part_id);
        rebuilt.push(text[s.span.0..s.span.1].to_owned());
    }
    assert_eq!(rebuilt.join("\n\n"), c.content);
}

const REPLY: &str = "From: =?UTF-8?Q?Ay=C5=9Fe_Y=C4=B1lmaz?= <ayse@example.test>\r\n\
To: Bora <bora@example.test>\r\nCc: finance@example.test\r\nSubject: Re: Renewal\r\n\
Date: Fri, 11 Dec 2026 09:00:00 +0000\r\nMIME-Version: 1.0\r\n\
Content-Type: text/plain; charset=utf-8\r\n\r\n\
Please confirm the renewal before Friday.\r\nThe invoice total is 1.250 TL.\r\n\r\n\
-- \r\nAy\u{15f}e Y\u{131}lmaz\r\nFinance Lead\r\n\r\n\
On Thu, Dec 10, 2026 at 10:00 AM Bora <bora@example.test> wrote:\r\n\
> Hi Ay\u{15f}e, here is the renewal offer for next year.\r\n\
> It includes the same seats and the support plan.\r\n\
> Let me know if anything should change.\r\n";

#[test]
fn relevant_text_keeps_the_authors_text_and_reports_every_omission() {
    let c = ctx(REPLY.as_bytes(), Representation::RelevantText);
    assert_eq!(c.representation, Representation::RelevantText);
    assert_eq!(
        c.content,
        "Please confirm the renewal before Friday.\nThe invoice total is 1.250 TL."
    );
    let kinds: Vec<&str> = c.omissions.iter().map(|o| o.kind).collect();
    assert!(kinds.contains(&"quoted_history"), "{kinds:?}");
    assert!(kinds.contains(&"signature"), "{kinds:?}");
    assert!(c.omissions.iter().all(|o| o.chars > 0));
    assert!(!c.truncated);
    assert_eq!(c.language.as_deref(), Some("en"));
    assert_eq!(
        c.available_representations,
        vec![
            Representation::Metadata,
            Representation::CleanText,
            Representation::Raw
        ]
    );
    assert_eq!(c.token_estimate.tokenizer, TOKENIZER);
    assert!(c.token_estimate.estimated);
    assert_eq!(c.token_estimate.value, estimate_tokens(&c.content));

    // Spans point into the canonical extracted text (the clean_text of the single part), not raw MIME.
    let clean = ctx(REPLY.as_bytes(), Representation::CleanText);
    assert_eq!(clean.sources.len(), 1);
    assert!(clean.omissions.is_empty());
    assert!(clean.content.contains("renewal offer for next year"));
    let part_id = clean.sources[0].part_id.clone();
    let (s, e) = clean.sources[0].span;
    let part_text_len = e; // the canonical text starts with the author's line
    assert_eq!(s, 0);
    assert!(part_text_len >= clean.content.len());
    let canonical = mime::extract_part(
        &mime::parse(REPLY.as_bytes(), &mime::Limits::default())
            .expect("parse")
            .body[0],
        &mime::HtmlLimits::default(),
    )
    .text;
    assert_sources_verbatim(&c, |p| {
        assert_eq!(p, part_id);
        canonical.clone()
    });
    assert_sources_verbatim(&clean, |_| canonical.clone());
}

#[test]
fn html_alternative_is_not_duplicated_and_forwards_are_reported() {
    let raw = "From: a@example.test\r\nTo: b@example.test\r\nSubject: Fwd: Contract\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n\
--m\r\nContent-Type: multipart/alternative; boundary=\"a\"\r\n\r\n\
--a\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSee the signed contract below.\r\n\
--a\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>See the signed contract below.</p>\r\n\
--a--\r\n\
--m\r\nContent-Type: message/rfc822\r\n\r\n\
From: legal@example.test\r\nSubject: Contract\r\nContent-Type: text/plain\r\n\r\n\
Clause 7: payment is due within 30 days.\r\n\
--m--\r\n";
    let clean = ctx(raw.as_bytes(), Representation::CleanText);
    assert_eq!(
        clean
            .content
            .matches("See the signed contract below.")
            .count(),
        1,
        "{}",
        clean.content
    );
    assert!(
        clean
            .content
            .contains("Clause 7: payment is due within 30 days.")
    );

    let rel = ctx(raw.as_bytes(), Representation::RelevantText);
    assert_eq!(rel.content, "See the signed contract below.");
    let fwd = rel
        .omissions
        .iter()
        .find(|o| o.kind == "forwarded")
        .expect("forwarded omission reported");
    assert_eq!(
        fwd.chars,
        "Clause 7: payment is due within 30 days.".chars().count()
    );
}

#[test]
fn html_only_mail_is_extracted_and_segmented() {
    let raw = "From: a@example.test\r\nSubject: Hi\r\nMIME-Version: 1.0\r\n\
Content-Type: text/html; charset=utf-8\r\n\r\n\
<div>Yar\u{131}n saat 10'da g\u{f6}r\u{fc}\u{15f}elim mi?</div><script>steal()</script>\
<div class=\"gmail_quote\">Ali wrote:<blockquote>Eski mesaj metni burada.</blockquote></div>\r\n";
    let c = ctx(raw.as_bytes(), Representation::RelevantText);
    assert_eq!(
        c.content,
        "Yar\u{131}n saat 10'da g\u{f6}r\u{fc}\u{15f}elim mi?"
    );
    assert!(!c.content.contains("steal"));
    assert!(c.omissions.iter().any(|o| o.kind == "quoted_history"));
}

#[test]
fn the_budget_cuts_at_a_sentence_end_and_reports_it() {
    let raw = "From: a@example.test\r\nSubject: Long\r\nContent-Type: text/plain\r\n\r\n\
One short sentence here. Another sentence follows it. And a third one closes.\r\n";
    let req = ContextRequest {
        representation: Representation::CleanText,
        max_tokens: Some(14),
        max_raw_bytes: None,
    };
    let c = build(raw.as_bytes(), &facts(), &req, &ContextLimits::default()).expect("context");
    assert_eq!(
        c.content,
        "One short sentence here. Another sentence follows it."
    );
    assert!(c.truncated);
    let over = c
        .omissions
        .iter()
        .find(|o| o.kind == "over_budget")
        .expect("over_budget reported");
    assert_eq!(over.chars, " And a third one closes.".chars().count());
    assert!(c.token_estimate.value <= 14);
    assert_eq!(c.sources.len(), 1);
    assert_eq!(c.sources[0].span.1 - c.sources[0].span.0, c.content.len());

    // Not even the first sentence fits: nothing is served half-cut.
    let tiny = ContextRequest {
        max_tokens: Some(2),
        ..req
    };
    let c = build(raw.as_bytes(), &facts(), &tiny, &ContextLimits::default()).expect("context");
    assert_eq!(c.content, "");
    assert!(c.truncated && c.sources.is_empty());

    // Out-of-range budgets are refused.
    for bad in [0, ContextLimits::default().max_tokens_cap + 1] {
        let r = ContextRequest {
            max_tokens: Some(bad),
            ..req
        };
        assert_eq!(
            build(raw.as_bytes(), &facts(), &r, &ContextLimits::default()),
            Err(ContextError::TokenBudget)
        );
    }
}

#[test]
fn metadata_carries_no_body_text() {
    let c = ctx(REPLY.as_bytes(), Representation::Metadata);
    let m = c.metadata.as_ref().expect("metadata");
    assert_eq!(m.subject.as_deref(), Some("Re: Renewal"));
    assert_eq!(m.from[0].name.as_deref(), Some("Ay\u{15f}e Y\u{131}lmaz"));
    assert_eq!(m.from[0].address.as_deref(), Some("ayse@example.test"));
    assert_eq!(m.to.len(), 1);
    assert_eq!(m.cc.len(), 1);
    assert!(!m.has_attachment);
    assert_eq!(m.facts.classification.as_deref(), Some("important"));
    assert!(c.content.contains("Subject: Re: Renewal"));
    assert!(c.content.contains("Flags: seen"));
    assert!(c.content.contains("Classification: important"));
    assert!(!c.content.contains("renewal before Friday"));
    assert!(!c.content.contains("renewal offer"));
    assert!(c.sources.is_empty());
}

#[test]
fn raw_is_explicit_and_byte_limited() {
    let full = ctx(REPLY.as_bytes(), Representation::Raw);
    assert_eq!(full.content, REPLY);
    assert!(!full.truncated);
    let req = ContextRequest {
        representation: Representation::Raw,
        max_tokens: None,
        max_raw_bytes: Some(100),
    };
    let c = build(REPLY.as_bytes(), &facts(), &req, &ContextLimits::default()).expect("raw");
    assert!(c.content.len() <= 100);
    assert!(c.content.ends_with('\n'));
    assert!(REPLY.starts_with(&c.content));
    assert!(c.truncated);
    assert!(c.omissions.iter().any(|o| o.kind == "over_budget"));
    let bad = ContextRequest {
        max_raw_bytes: Some(0),
        ..req
    };
    assert_eq!(
        build(REPLY.as_bytes(), &facts(), &bad, &ContextLimits::default()),
        Err(ContextError::RawLimit)
    );
}

#[test]
fn an_unparseable_message_is_an_error_not_an_empty_context() {
    assert!(matches!(
        build(
            b"",
            &facts(),
            &request(Representation::CleanText),
            &ContextLimits::default()
        ),
        Err(ContextError::Mime(_))
    ));
}

#[test]
fn debug_output_never_shows_content() {
    let c = ctx(REPLY.as_bytes(), Representation::Metadata);
    let shown = format!("{c:?} {:?}", c.metadata);
    for secret in ["renewal", "ayse@", "Renewal", "Ay\u{15f}e", "msg_01"] {
        assert!(!shown.contains(secret), "{secret} in {shown}");
    }
}

// --- Benchmark: relevant_text vs clean_text ([TARGET] ≥ 50 % fewer tokens, with measured information loss) ---

/// A corpus of reply chains of growing depth (English and Turkish, Gmail-style `>` quoting, Outlook header blocks,
/// RFC 3676 and mobile signatures, a forward) plus single messages without history. Each entry carries the author
/// facts that must survive in `relevant_text`.
fn corpus() -> Vec<(String, Vec<String>)> {
    let mut out = Vec::new();
    let topics = [
        ("the renewal", "Friday", "1.250 TL"),
        ("the shipment", "Monday", "42 boxes"),
        ("the audit report", "the 15th", "3 findings"),
        ("the venue booking", "next week", "120 guests"),
    ];
    for (n, (topic, when, amount)) in topics.iter().enumerate() {
        for depth in 1..=5usize {
            let fact1 = format!("Please confirm {topic} before {when}.");
            let fact2 = format!("The agreed figure is {amount}.");
            let mut history = String::new();
            for d in 0..depth {
                let mut level = format!(
                    "On Mon, Dec {} 2026 at 09:{d:02} Person{d} <p{d}@example.test> wrote:\r\n",
                    d + 1
                );
                for line in [
                    format!(
                        "Thanks for the update about {topic}, we reviewed it with the team today."
                    ),
                    format!(
                        "There are still a few open questions about the timeline and {amount}."
                    ),
                    "Could you send the latest version so we can share it with management?"
                        .to_owned(),
                    "Best regards and have a nice day.".to_owned(),
                ] {
                    level.push_str(&format!("{} {line}\r\n", ">".repeat(d + 1)));
                }
                history.push_str(&level);
            }
            let (signature, outlook) = if n % 2 == 0 {
                (
                    "-- \r\nSenior Account Manager\r\nExample Ltd.\r\n+90 212 000 00 00\r\n",
                    false,
                )
            } else {
                ("\r\nSent from my iPhone\r\n", true)
            };
            let body = if outlook {
                format!(
                    "{fact1}\r\n{fact2}\r\n{signature}\r\n\
From: Person0 <p0@example.test>\r\nSent: Monday, December 1, 2026 09:00\r\nTo: Team\r\n\
Subject: RE: {topic}\r\n\r\n{}",
                    history.replace('>', "")
                )
            } else {
                format!("{fact1}\r\n{fact2}\r\n\r\n{history}\r\n{signature}")
            };
            let raw = format!(
                "From: author@example.test\r\nTo: team@example.test\r\nSubject: Re: {topic}\r\n\
Content-Type: text/plain; charset=utf-8\r\n\r\n{body}"
            );
            out.push((raw, vec![fact1, fact2]));
        }
    }
    // Turkish replies.
    for depth in 1..=3usize {
        let fact = "Toplant\u{131}y\u{131} per\u{15f}embe saat 14:00'e al\u{131}yorum.".to_owned();
        let mut history = String::new();
        for d in 0..depth {
            history.push_str(&format!(
                "{} Ara 2026 Pzt 10:{d:02} tarihinde Ali <ali@example.test> \u{15f}unu yazd\u{131}:\r\n\
> Merhaba, toplant\u{131} saatini tekrar konu\u{15f}abilir miyiz?\r\n\
> Sal\u{131} g\u{fc}n\u{fc} ekibin \u{e7}o\u{11f}u izinli olacak, ba\u{15f}ka bir g\u{fc}n daha uygun olur.\r\n\
> Te\u{15f}ekk\u{fc}rler, iyi \u{e7}al\u{131}\u{15f}malar.\r\n",
                d + 1
            ));
        }
        let raw = format!(
            "From: ayse@example.test\r\nSubject: Ynt: Toplant\u{131}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n\
{fact}\r\n\r\n{history}"
        );
        out.push((raw, vec![fact]));
    }
    // A forward of a long message.
    let fact = "FYI, see the payment terms below.".to_owned();
    out.push((
        format!(
            "From: a@example.test\r\nSubject: Fwd: Terms\r\nContent-Type: text/plain\r\n\r\n{fact}\r\n\r\n\
---------- Forwarded message ---------\r\nFrom: legal@example.test\r\nSubject: Terms\r\n\r\n{}",
            "Clause: payment is due within 30 days of the invoice date and late fees apply.\r\n".repeat(6)
        ),
        vec![fact],
    ));
    // Messages without history: nothing to save, and nothing may be lost.
    for i in 0..4 {
        let fact = format!("Short standalone note number {i} with no quoted history at all.");
        out.push((
            format!("From: a@example.test\r\nSubject: Note\r\nContent-Type: text/plain\r\n\r\n{fact}\r\n"),
            vec![fact],
        ));
    }
    out
}

#[test]
fn relevant_text_benchmark_meets_the_reduction_target_with_measured_loss() {
    let corpus = corpus();
    let (mut clean_tokens, mut relevant_tokens) = (0u64, 0u64);
    let (mut facts_total, mut facts_kept) = (0usize, 0usize);
    for (raw, author_facts) in &corpus {
        let clean = ctx(raw.as_bytes(), Representation::CleanText);
        let rel = ctx(raw.as_bytes(), Representation::RelevantText);
        assert!(!clean.truncated && !rel.truncated);
        clean_tokens += clean.token_estimate.value;
        relevant_tokens += rel.token_estimate.value;
        for f in author_facts {
            facts_total += 1;
            facts_kept += usize::from(rel.content.contains(f.as_str()));
        }
        // Loss is reported, not hidden: every character clean_text had beyond relevant_text is accounted for by an
        // omission (whitespace between segments aside).
        let omitted: usize = rel.omissions.iter().map(|o| o.chars).sum();
        let visible = |s: &str| s.chars().filter(|c| !c.is_whitespace()).count();
        let missing = visible(&clean.content) - visible(&rel.content);
        assert!(
            omitted >= missing,
            "unreported loss: {missing} visible chars missing, {omitted} reported"
        );
    }
    let reduction = 1.0 - relevant_tokens as f64 / clean_tokens as f64;
    println!(
        "context bench: {} messages, clean_text {clean_tokens} tokens, relevant_text {relevant_tokens} tokens, \
         reduction {:.1} %, author facts kept {facts_kept}/{facts_total}",
        corpus.len(),
        reduction * 100.0
    );
    assert_eq!(facts_kept, facts_total, "author facts lost");
    assert!(
        reduction >= 0.5,
        "reduction {:.1} % below the 50 % target",
        reduction * 100.0
    );
}

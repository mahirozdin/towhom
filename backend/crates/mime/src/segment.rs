// SPDX-License-Identifier: AGPL-3.0-only
//! Quote / forward / signature segmentation of canonical extracted text (P7.02; docs/architecture/ai-gateway.md
//! "relevant_text").
//!
//! Segmentation labels byte ranges of the text and never changes it: the segments are contiguous, in order, and
//! their concatenation is the text itself. Omissions are reported per kind ([`omissions`]); whether a consumer
//! leaves a segment out is its own decision. HTML structure (Gmail, Apple Mail/Thunderbird, Outlook, Yahoo quote
//! and signature containers) gives hints; plain-text markers (`>` quoting, attribution lines, Outlook header
//! blocks, forward banners, the RFC 3676 `-- ` delimiter, mobile signatures) in English and Turkish do the rest.

/// What a segment holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SegmentKind {
    /// The author's own text.
    Body,
    /// Quoted earlier messages (with their attribution line).
    QuotedHistory,
    /// A forwarded message (from its banner to the end).
    Forwarded,
    /// The author's signature (including mobile "Sent from" lines).
    Signature,
}

impl SegmentKind {
    /// Stable name used in context `omissions` (`quoted_history`, `forwarded`, `signature`, `body`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Body => "body",
            Self::QuotedHistory => "quoted_history",
            Self::Forwarded => "forwarded",
            Self::Signature => "signature",
        }
    }
}

/// One labelled byte range `[start, end)` of the extracted text (on `char` boundaries).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Segment {
    /// What it holds.
    pub kind: SegmentKind,
    /// Start byte offset.
    pub start: usize,
    /// End byte offset (exclusive).
    pub end: usize,
}

/// A non-body kind and how many characters of it a body-only view would leave out.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Omission {
    /// Kind left out.
    pub kind: SegmentKind,
    /// Characters (Unicode scalar values) of that kind.
    pub chars: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum HintKind {
    Quote,
    Signature,
    /// Outlook reply header container: everything after its start is quoted history.
    QuoteFromHere,
}

/// A structural hint from the HTML pass: byte range of the extracted text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Hint {
    pub start: usize,
    pub end: usize,
    pub kind: HintKind,
}

/// Segments plain text (no HTML hints).
pub fn segment_text(text: &str) -> Vec<Segment> {
    segment_with_hints(text, &[])
}

/// Characters per non-body kind, in first-seen order; empty when everything is body.
pub fn omissions(text: &str, segments: &[Segment]) -> Vec<Omission> {
    let mut out: Vec<Omission> = Vec::new();
    for s in segments.iter().filter(|s| s.kind != SegmentKind::Body) {
        let chars = text.get(s.start..s.end).map_or(0, |t| t.chars().count());
        match out.iter_mut().find(|o| o.kind == s.kind) {
            Some(o) => o.chars += chars,
            None => out.push(Omission {
                kind: s.kind,
                chars,
            }),
        }
    }
    out
}

struct Line<'a> {
    start: usize,
    end: usize,
    text: &'a str,
}

fn lines(text: &str) -> Vec<Line<'_>> {
    let mut out = Vec::new();
    let mut start = 0;
    for piece in text.split_inclusive('\n') {
        let end = start + piece.len();
        out.push(Line {
            start,
            end,
            text: piece.trim_end_matches('\n'),
        });
        start = end;
    }
    out
}

fn lower(s: &str) -> String {
    s.trim().to_lowercase()
}

fn is_forward_banner(line: &str) -> bool {
    let l = lower(line);
    let l = l.trim_matches(|c: char| c == '-' || c.is_whitespace());
    matches!(
        l,
        "forwarded message"
            | "begin forwarded message:"
            | "iletilen mesaj"
            | "iletilen ileti"
            | "yönlendirilen ileti"
            | "yönlendirilmiş ileti"
            | "yönlendirilen mesaj"
            | "yönlendirilmiş mesaj"
            | "message transféré"
            | "weitergeleitete nachricht"
    )
}

fn is_original_banner(line: &str) -> bool {
    let l = lower(line);
    let l = l.trim_matches(|c: char| c == '-' || c.is_whitespace());
    let dashed = line.trim_start().starts_with("--");
    dashed
        && matches!(
            l,
            "original message"
                | "orijinal ileti"
                | "özgün ileti"
                | "orijinal mesaj"
                | "message d'origine"
        )
}

fn is_quote_line(line: &str) -> bool {
    line.trim_start().starts_with('>')
}

/// An attribution line ("On … wrote:", "… tarihinde … şunu yazdı:").
fn is_attribution(line: &str) -> bool {
    let l = lower(line);
    l.len() < 400
        && (l.ends_with("wrote:")
            || l.ends_with("yazdı:")
            || l.ends_with("a écrit :")
            || l.ends_with("a écrit:")
            || l.ends_with("schrieb:"))
}

fn header_key(line: &str) -> Option<&'static str> {
    let l = lower(line);
    let key = l.split_once(':')?.0.trim().to_string();
    Some(match key.as_str() {
        "from" | "kimden" | "von" | "de" => "from",
        "sent" | "date" | "gönderildi" | "gönderilme" | "tarih" | "gesendet" | "envoyé" => {
            "date"
        }
        "to" | "kime" | "an" | "à" => "to",
        "subject" | "konu" | "betreff" | "objet" => "subject",
        "cc" | "bilgi" => "cc",
        _ => return None,
    })
}

/// Outlook-style reply header: `From:` followed within five lines by a date and a subject line.
fn is_header_block(lines: &[Line<'_>], i: usize) -> bool {
    if header_key(lines[i].text) != Some("from") {
        return false;
    }
    let following: Vec<&str> = lines[i + 1..]
        .iter()
        .take(5)
        .filter_map(|l| header_key(l.text))
        .collect();
    following.contains(&"date") && following.contains(&"subject")
}

fn is_mobile_signature(line: &str) -> bool {
    let l = lower(line);
    l.chars().count() <= 80
        && (l.starts_with("sent from my ")
            || l.starts_with("sent from mail for ")
            || l.starts_with("sent from yahoo mail")
            || l.starts_with("get outlook for ")
            || l.ends_with("cihazımdan gönderildi")
            || l.ends_with("umdan gönderildi")
            || l.ends_with("'dan gönderildi")
            || l.ends_with("’dan gönderildi"))
}

fn is_signature_delimiter(line: &str) -> bool {
    line == "-- " || line.trim_end() == "--"
}

/// Longest run of lines accepted as a signature after a `-- ` delimiter.
const MAX_SIGNATURE_LINES: usize = 20;

/// Labels the lines each HTML hint covers. A later hint overrides an earlier one where both cover a line, so the
/// hints are walked last-first and each line takes the first (i.e. latest) hint that reaches it. Line starts are
/// sorted, so a hint's lines come from a binary search, and a skip pointer jumps over lines a later hint already
/// took: O((hints + lines) · log lines) however many sibling containers a message has (P7 review r1; scanning all
/// lines per hint let one ~2 MiB message of 80k sibling `<blockquote>`s burn minutes of CPU).
fn label_hints(lines: &[Line<'_>], hints: &[Hint], labels: &mut [SegmentKind]) {
    let n = lines.len();
    if hints.is_empty() || n == 0 {
        return;
    }
    // next_text[i]: the first non-blank line at or after i (n when none).
    let mut next_text = vec![n; n + 1];
    for i in (0..n).rev() {
        next_text[i] = if lines[i].text.trim().is_empty() {
            next_text[i + 1]
        } else {
            i
        };
    }
    // skip[i]: the first line at or after i that no hint has labelled yet (path-compressed).
    let mut skip: Vec<usize> = (0..=n).collect();
    let free = |skip: &mut Vec<usize>, i: usize| -> usize {
        let mut root = i;
        while skip[root] != root {
            root = skip[root];
        }
        let mut j = i;
        while skip[j] != root {
            let next = skip[j];
            skip[j] = root;
            j = next;
        }
        root
    };
    for h in hints.iter().rev() {
        let lo = lines.partition_point(|l| l.start < h.start);
        let hi = if h.kind == HintKind::QuoteFromHere {
            n
        } else {
            lines.partition_point(|l| l.start < h.end)
        };
        if lo >= hi {
            continue;
        }
        let first = Some(next_text[lo]).filter(|&i| i < hi);
        let kind = match h.kind {
            HintKind::Signature => SegmentKind::Signature,
            _ if first.is_some_and(|i| is_forward_banner(lines[i].text)) => SegmentKind::Forwarded,
            _ => SegmentKind::QuotedHistory,
        };
        let mut i = free(&mut skip, lo);
        while i < hi {
            labels[i] = kind;
            skip[i] = i + 1;
            i = free(&mut skip, i + 1);
        }
    }
}

pub(crate) fn segment_with_hints(text: &str, hints: &[Hint]) -> Vec<Segment> {
    let lines = lines(text);
    let n = lines.len();
    let mut labels = vec![SegmentKind::Body; n];

    // 1. HTML hints.
    label_hints(&lines, hints, &mut labels);

    // 2. Plain-text markers on body lines, top-down.
    let mut i = 0;
    while i < n {
        if labels[i] != SegmentKind::Body {
            i += 1;
            continue;
        }
        let line = lines[i].text;
        let rest = if is_forward_banner(line) {
            Some(SegmentKind::Forwarded)
        } else if is_original_banner(line) || is_header_block(&lines, i) {
            Some(SegmentKind::QuotedHistory)
        } else {
            None
        };
        if let Some(kind) = rest {
            for label in &mut labels[i..] {
                *label = kind;
            }
            break;
        }
        if is_attribution(line) {
            let next = (i + 1..n).find(|&j| !lines[j].text.trim().is_empty());
            // A two-line attribution ("On …,\n… wrote:").
            if i > 0
                && labels[i - 1] == SegmentKind::Body
                && !lower(line).starts_with("on ")
                && lower(lines[i - 1].text).starts_with("on ")
            {
                labels[i - 1] = SegmentKind::QuotedHistory;
            }
            match next {
                Some(j) if is_quote_line(lines[j].text) => {
                    for label in &mut labels[i..j] {
                        *label = SegmentKind::QuotedHistory;
                    }
                    i = j;
                    continue;
                }
                _ => {
                    for label in &mut labels[i..] {
                        *label = SegmentKind::QuotedHistory;
                    }
                    break;
                }
            }
        }
        if is_quote_line(line) {
            labels[i] = SegmentKind::QuotedHistory;
        } else if is_mobile_signature(line) {
            labels[i] = SegmentKind::Signature;
        }
        i += 1;
    }

    // 3. RFC 3676 signature: the last delimiter of the leading body run.
    let body_run_end = (0..n)
        .find(|&i| labels[i] != SegmentKind::Body && !lines[i].text.trim().is_empty())
        .unwrap_or(n);
    if let Some(d) = (0..body_run_end)
        .rev()
        .find(|&i| is_signature_delimiter(lines[i].text))
        && body_run_end - d <= MAX_SIGNATURE_LINES + 1
    {
        for label in &mut labels[d..body_run_end] {
            *label = SegmentKind::Signature;
        }
    }

    // 4. Blank lines belong to the segment they follow (leading blank lines are body).
    let mut j = 0;
    while j < n {
        if lines[j].text.trim().is_empty() {
            let run_end = (j..n)
                .find(|&k| !lines[k].text.trim().is_empty())
                .unwrap_or(n);
            let before = j.checked_sub(1).map(|k| labels[k]);
            let kind = before
                .filter(|b| *b != SegmentKind::Body)
                .unwrap_or(SegmentKind::Body);
            for label in &mut labels[j..run_end] {
                *label = kind;
            }
            j = run_end;
        } else {
            j += 1;
        }
    }

    // 5. Merge runs into contiguous segments.
    let mut out: Vec<Segment> = Vec::new();
    for (line, kind) in lines.iter().zip(labels) {
        match out.last_mut() {
            Some(last) if last.kind == kind => last.end = line.end,
            _ => out.push(Segment {
                kind,
                start: line.start,
                end: line.end,
            }),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// The pre-r1 labelling (every line scanned per hint, later hints overwrite): the reference for label_hints.
    fn label_hints_reference(lines: &[Line<'_>], hints: &[Hint], labels: &mut [SegmentKind]) {
        let n = lines.len();
        for h in hints {
            let mut region: Vec<usize> = (0..n)
                .filter(|&i| lines[i].start >= h.start && lines[i].start < h.end)
                .collect();
            if h.kind == HintKind::QuoteFromHere {
                region = (0..n).filter(|&i| lines[i].start >= h.start).collect();
            }
            let first = region
                .iter()
                .find(|&&i| !lines[i].text.trim().is_empty())
                .copied();
            let kind = match h.kind {
                HintKind::Signature => SegmentKind::Signature,
                _ if first.is_some_and(|i| is_forward_banner(lines[i].text)) => {
                    SegmentKind::Forwarded
                }
                _ => SegmentKind::QuotedHistory,
            };
            for i in region {
                labels[i] = kind;
            }
        }
    }

    proptest! {
        /// Overlapping, nested, empty and out-of-order hints label exactly as the per-hint scan did.
        #[test]
        fn label_hints_matches_the_per_hint_scan(
            pieces in prop::collection::vec(
                prop::sample::select(vec!["x", "", " ", "Forwarded message", "-- ", "> q", "ş"]), 0..30),
            raw in prop::collection::vec((0usize..200, 0usize..200, 0u8..3), 0..12),
        ) {
            let text = pieces.join("\n");
            let len = text.len();
            let hints: Vec<Hint> = raw
                .iter()
                .map(|&(a, b, k)| Hint {
                    start: a.min(len),
                    end: b.min(len),
                    kind: [HintKind::Quote, HintKind::Signature, HintKind::QuoteFromHere][usize::from(k)],
                })
                .collect();
            let lines = lines(&text);
            let mut fast = vec![SegmentKind::Body; lines.len()];
            let mut slow = fast.clone();
            label_hints(&lines, &hints, &mut fast);
            label_hints_reference(&lines, &hints, &mut slow);
            prop_assert_eq!(fast, slow);
        }
    }
}

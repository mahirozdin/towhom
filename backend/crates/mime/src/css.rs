// SPDX-License-Identifier: AGPL-3.0-only
//! CSS scrubber and URL policy of the server HTML pass (ADR-0003; same policy as the client's
//! `apps/client/src/reader/policy.ts`): nothing left in a stylesheet or `style` attribute can fetch or execute.
//!
//! The scanner works on the *decoded* CSS (comments removed, escapes resolved per CSS Syntax Level 3) and emits
//! exactly what it scanned, so obfuscation such as `u\72l(`, `\000072 `, `U\52L(` or `@\69mport` cannot hide a
//! token from it. A decoded backslash is re-escaped on output (`\5c `), so the browser's own single decoding pass
//! can never turn emitted text into a new escape (`\\75rl(` → `\75rl(` → `url(`). At-rule names go through the
//! same function checks. Quoted strings get no special treatment: a fetching token is removed in every context, so
//! none is left anywhere in the output.

/// Link classes (`a[href]`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinkClass {
    Http,
    Mailto,
    Fragment,
    Blocked,
}

/// Resource classes (`img[src]`, CSS `url()`, `background`, `srcset` …).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResourceClass {
    /// `http(s)://host…` or `//host…`: blocked by default, loadable only through the backend image proxy.
    Remote,
    /// Any other `http:`/`https:` spelling browsers still resolve remotely (`https:/host`): blocked, not offered.
    RemoteMalformed,
    /// `cid:` reference to an inline part.
    Cid,
    /// Small raster `data:` image.
    DataImage,
    /// Everything else (relative, `javascript:`, other `data:` types, oversized `data:`).
    Blocked,
}

/// Browsers drop ASCII tab/newline anywhere in a URL and C0 controls/spaces at both ends; a backslash counts as a
/// slash in special-scheme URLs.
pub(crate) fn norm_url(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .map(|c| if c == '\\' { '/' } else { c })
        .collect();
    cleaned.trim_matches(|c: char| c <= ' ').to_string()
}

fn starts_with_ci(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len()
        && s.is_char_boundary(prefix.len())
        && s[..prefix.len()].eq_ignore_ascii_case(prefix)
}

fn has_host_after(s: &str, prefix_len: usize) -> bool {
    s[prefix_len..].chars().next().is_some_and(|c| c != '/')
}

pub(crate) fn classify_link(url: &str) -> LinkClass {
    for p in ["http://", "https://"] {
        if starts_with_ci(url, p) && has_host_after(url, p.len()) {
            return LinkClass::Http;
        }
    }
    if starts_with_ci(url, "mailto:") {
        LinkClass::Mailto
    } else if url.starts_with('#') {
        LinkClass::Fragment
    } else {
        LinkClass::Blocked
    }
}

pub(crate) fn classify_resource(url: &str, max_data_uri_bytes: usize) -> ResourceClass {
    for p in ["http://", "https://", "//"] {
        if starts_with_ci(url, p) && has_host_after(url, p.len()) {
            return ResourceClass::Remote;
        }
    }
    if starts_with_ci(url, "http:") || starts_with_ci(url, "https:") || url.starts_with("//") {
        return ResourceClass::RemoteMalformed;
    }
    if starts_with_ci(url, "cid:") && url.len() > 4 {
        return ResourceClass::Cid;
    }
    for t in ["png", "gif", "jpeg", "jpg", "webp"] {
        let prefix = format!("data:image/{t}");
        if starts_with_ci(url, &prefix)
            && matches!(url.as_bytes().get(prefix.len()), Some(b';' | b','))
        {
            return if url.len() <= max_data_uri_bytes {
                ResourceClass::DataImage
            } else {
                ResourceClass::Blocked
            };
        }
    }
    ResourceClass::Blocked
}

/// Result of [`scrub_css`].
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct CssScrub {
    pub css: String,
    /// Remote references removed.
    pub remote: usize,
    /// Other fetching or executing constructs removed.
    pub removed: usize,
}

/// Functions that fetch or execute; the rest of their declaration goes with them.
const FETCHING: [&str; 12] = [
    "image-set",
    "-webkit-image-set",
    "cross-fade",
    "-webkit-cross-fade",
    "image",
    "-webkit-image",
    "element",
    "-moz-element",
    "src",
    "expression",
    "paint",
    "-webkit-canvas",
];
/// Properties that bind behavior (legacy IE / Gecko).
const BINDING: [&str; 2] = ["behavior", "-moz-binding"];

fn decode_css(input: &str) -> Vec<char> {
    let s: Vec<char> = input.chars().collect();
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c == '/' && s.get(i + 1) == Some(&'*') {
            i += 2;
            while i < s.len() && !(s[i] == '*' && s.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i = (i + 2).min(s.len());
        } else if c == '\\' {
            i += 1;
            let start = i;
            while i < s.len() && i - start < 6 && s[i].is_ascii_hexdigit() {
                i += 1;
            }
            if i > start {
                let hex: String = s[start..i].iter().collect();
                let cp = u32::from_str_radix(&hex, 16).unwrap_or(0);
                let ch = if cp == 0 {
                    '\u{fffd}'
                } else {
                    char::from_u32(cp).unwrap_or('\u{fffd}')
                };
                out.push(ch);
                // One whitespace ends the escape; CRLF counts as one (preprocessing, CSS Syntax §3.3).
                if s.get(i) == Some(&'\r') && s.get(i + 1) == Some(&'\n') {
                    i += 2;
                } else if matches!(s.get(i), Some(' ' | '\t' | '\n' | '\r' | '\x0c')) {
                    i += 1;
                }
            } else if let Some(&next) = s.get(i) {
                // A backslash before a newline (LF, CR, CRLF, FF) escapes nothing; dropping both joins the
                // neighbours, which is stricter than the browser (`u\⏎rl(` is removed as `url(`).
                if !matches!(next, '\n' | '\r' | '\x0c') {
                    out.push(next);
                }
                i += if next == '\r' && s.get(i + 1) == Some(&'\n') {
                    2
                } else {
                    1
                };
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

fn is_ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '-' || c == '_' || !c.is_ascii()
}

/// Index of the end of the current declaration (`;` or `}` not consumed), from `i`.
fn declaration_end(s: &[char], mut i: usize) -> usize {
    while i < s.len() && s[i] != ';' && s[i] != '}' {
        i += 1;
    }
    i
}

/// Removes everything in `input` that could fetch or execute; keeps small raster `data:` images and counts what
/// it removed. `<` is escaped so a stylesheet can never close its `<style>` element.
pub(crate) fn scrub_css(input: &str, max_data_uri_bytes: usize) -> CssScrub {
    let s = decode_css(input);
    let mut r = CssScrub::default();
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c == '@' {
            let start = i + 1;
            let mut j = start;
            while j < s.len() && is_ident_char(s[j]) {
                j += 1;
            }
            let ident: String = s[start..j].iter().collect();
            if ident.eq_ignore_ascii_case("import") {
                let mut end = j;
                while end < s.len() && !matches!(s[end], ';' | '{' | '}') {
                    end += 1;
                }
                let arg: String = s[j..end].iter().collect();
                if import_is_remote(&arg, max_data_uri_bytes) {
                    r.remote += 1;
                } else {
                    r.removed += 1;
                }
                i = if s.get(end) == Some(&';') {
                    end + 1
                } else {
                    end
                };
            } else {
                // Any other at-rule name is scanned like an identifier, so `@u\72l(` is not emitted as `@url(`.
                r.css.push('@');
                i = start;
            }
        } else if is_ident_char(c) && (i == 0 || !is_ident_char(s[i - 1])) {
            let start = i;
            let mut j = i;
            while j < s.len() && is_ident_char(s[j]) {
                j += 1;
            }
            let ident: String = s[start..j].iter().collect();
            let lower = ident.to_lowercase();
            let mut k = j;
            while k < s.len() && s[k].is_ascii_whitespace() {
                k += 1;
            }
            // Suffix matches are deliberately conservative: `x\u{fffd}url(` is a different function to a browser,
            // but no substring that looks like a fetching function is ever emitted.
            if s.get(k) == Some(&'(') && lower.ends_with("url") {
                let (url, end) = url_argument(&s, k + 1);
                let url = norm_url(&url);
                match classify_resource(&url, max_data_uri_bytes) {
                    ResourceClass::DataImage if !url.contains(['"', '\'', ')', '(', '<']) => {
                        r.css.push_str("url(\"");
                        r.css.push_str(&url);
                        r.css.push_str("\")");
                    }
                    ResourceClass::Remote | ResourceClass::RemoteMalformed => {
                        r.remote += 1;
                        r.css.push_str("none");
                    }
                    _ => {
                        r.removed += 1;
                        r.css.push_str("none");
                    }
                }
                i = end;
            } else if s.get(k) == Some(&'(') && FETCHING.iter().any(|f| lower.ends_with(f)) {
                r.removed += 1;
                r.css.push_str("none");
                i = declaration_end(&s, k);
            } else if BINDING.iter().any(|b| lower.ends_with(b)) && s.get(k) == Some(&':') {
                r.removed += 1;
                i = declaration_end(&s, k);
            } else {
                r.css.push_str(&ident);
                i = j;
            }
        } else {
            push_css_char(&mut r.css, c);
            i += 1;
        }
    }
    r
}

fn push_css_char(out: &mut String, c: char) {
    match c {
        '<' => out.push_str("\\3c "),
        // A decoded backslash stays a literal backslash: emitted bare, the browser would decode what follows.
        '\\' => out.push_str("\\5c "),
        _ => out.push(c),
    }
}

/// Reads a `url(` argument starting after the parenthesis; returns the raw URL and the index after `)`.
fn url_argument(s: &[char], mut i: usize) -> (String, usize) {
    while i < s.len() && s[i].is_ascii_whitespace() {
        i += 1;
    }
    let mut url = String::new();
    if let Some(&q) = s.get(i).filter(|c| **c == '"' || **c == '\'') {
        i += 1;
        while i < s.len() && s[i] != q {
            url.push(s[i]);
            i += 1;
        }
        i += 1;
        while i < s.len() && s[i] != ')' {
            i += 1;
        }
    } else {
        while i < s.len() && s[i] != ')' {
            url.push(s[i]);
            i += 1;
        }
    }
    (url, (i + 1).min(s.len()))
}

fn import_is_remote(arg: &str, max_data_uri_bytes: usize) -> bool {
    let arg = arg.trim();
    let inner = arg
        .strip_prefix("url(")
        .or_else(|| arg.strip_prefix("URL("))
        .unwrap_or(arg)
        .trim_start();
    let inner = inner.trim_start_matches(['"', '\'']);
    let end = inner.find(['"', '\'', ')', ' ']).unwrap_or(inner.len());
    matches!(
        classify_resource(&norm_url(&inner[..end]), max_data_uri_bytes),
        ResourceClass::Remote | ResourceClass::RemoteMalformed
    )
}

/// Whether scrubbed inline CSS hides the element (preheaders, hidden prompt text, tracking pixels).
pub(crate) fn hides(css: &str) -> bool {
    let lower: String = css.chars().flat_map(char::to_lowercase).collect();
    let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("display:none")
        || compact.contains("visibility:hidden")
        || zero_value(&lower, "font-size")
        || zero_value(&lower, "max-height")
        || zero_value(&lower, "opacity")
}

/// Whether the declaration of `prop` that the browser applies is zero: the last valid one, unless an earlier valid
/// one is `!important` and the later ones are not (`opacity:0;opacity:1` is shown). A declaration the browser
/// drops at parse time (`opacity:x`, `opacity:1px`, `opacity:calc(1px)`, an empty value) or whose result cannot be
/// checked here (`var(--x)`) never overrides an earlier zero.
fn zero_value(lower: &str, prop: &str) -> bool {
    let mut last = None;
    let mut last_important = None;
    for decl in declarations(lower) {
        let Some((name, value)) = decl.split_once(':') else {
            continue;
        };
        if name.trim() != prop {
            continue;
        }
        let (value, important) = split_important(value.trim());
        let zero = match classify_value(prop, value) {
            Applied::Ignored => continue,
            Applied::Zero => true,
            Applied::NonZero => false,
        };
        if important {
            last_important = Some(zero);
        }
        last = Some(zero);
    }
    last_important.or(last).unwrap_or(false)
}

/// Splits an inline declaration list on top-level `;` only, as the browser tokenises it (CSS Syntax §5.4.5): a
/// quoted string (to its closing quote, a newline, which makes it a bad string, or the end), a backslash escape and
/// a `()`/`[]`/`{}` block are each consumed whole, so a `;` inside them (`font-family:'x;opacity:1'`) never starts a
/// new declaration. A block ends only at its own closer (`x(];…)` stays one block); other closers are ordinary
/// tokens.
fn declarations(css: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut open: Vec<char> = Vec::new();
    let mut quote = None;
    let mut chars = css.char_indices();
    while let Some((i, c)) = chars.next() {
        if c == '\\' {
            // An escape consumes the next code point (a hex escape's digits are never `;`, quotes or brackets).
            chars.next();
            continue;
        }
        if let Some(q) = quote {
            if c == q || matches!(c, '\n' | '\r' | '\x0c') {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            '(' => open.push(')'),
            '[' => open.push(']'),
            '{' => open.push('}'),
            ')' | ']' | '}' if open.last() == Some(&c) => {
                open.pop();
            }
            ';' if open.is_empty() => {
                out.push(&css[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    out.push(&css[start..]);
    out
}

/// What a single declaration value of `prop` does to the hiding check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Applied {
    /// Dropped by the browser at parse time, or not verifiable here: never overrides an earlier value.
    Ignored,
    Zero,
    NonZero,
}

/// Classifies a lower-cased, trimmed, `!important`-free value of `prop`.
fn classify_value(prop: &str, value: &str) -> Applied {
    if value.is_empty() {
        return Applied::Ignored;
    }
    if CSS_WIDE_KEYWORDS.contains(&value) {
        return Applied::NonZero;
    }
    // A `var()`/`env()` result is only known at computed-value time (and an empty one is dropped at parse time):
    // it can hide as well as show, so it never overrides an earlier zero.
    if value.contains("var(") || value.contains("env(") {
        return Applied::Ignored;
    }
    if value.contains('(') {
        return function_value(prop, value);
    }
    if !is_valid_value(prop, value) {
        return Applied::Ignored;
    }
    if is_zero_number(value) {
        Applied::Zero
    } else {
        Applied::NonZero
    }
}

/// Splits a trailing `!important` (`! important` too) off a trimmed declaration value.
fn split_important(value: &str) -> (&str, bool) {
    if let Some(rest) = value
        .strip_suffix("important")
        .and_then(|rest| rest.trim_end().strip_suffix('!'))
    {
        return (rest.trim_end(), true);
    }
    (value, false)
}

const CSS_WIDE_KEYWORDS: [&str; 5] = ["inherit", "initial", "unset", "revert", "revert-layer"];

const LENGTH_UNITS: &[&str] = &[
    "px", "em", "rem", "ex", "rex", "ch", "rch", "cap", "rcap", "ic", "ric", "lh", "rlh", "vw",
    "vh", "vi", "vb", "vmin", "vmax", "svw", "svh", "svi", "svb", "svmin", "svmax", "lvw", "lvh",
    "lvi", "lvb", "lvmin", "lvmax", "dvw", "dvh", "dvi", "dvb", "dvmin", "dvmax", "cqw", "cqh",
    "cqi", "cqb", "cqmin", "cqmax", "cm", "mm", "q", "in", "pt", "pc",
];

/// Whether the browser keeps a (lower-cased, trimmed, `!important`-free) keyword or literal value of `prop` at parse
/// time. Strict on purpose: a value judged invalid only keeps an earlier zero in force, which hides rather than leaks text.
fn is_valid_value(prop: &str, value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    match prop {
        "opacity" => number_end(value).is_some_and(|end| matches!(&value[end..], "" | "%")),
        "font-size" => {
            matches!(
                value,
                "xx-small"
                    | "x-small"
                    | "small"
                    | "medium"
                    | "large"
                    | "x-large"
                    | "xx-large"
                    | "xxx-large"
                    | "larger"
                    | "smaller"
                    | "math"
            ) || is_length_percentage(value)
        }
        "max-height" => {
            matches!(
                value,
                "none"
                    | "min-content"
                    | "max-content"
                    | "fit-content"
                    | "stretch"
                    | "-webkit-fill-available"
                    | "-moz-available"
            ) || is_length_percentage(value)
        }
        _ => false,
    }
}

/// A non-negative `<length-percentage>`: a number with a length unit or `%`, or a unitless zero.
fn is_length_percentage(value: &str) -> bool {
    let Some(end) = number_end(value) else {
        return false;
    };
    let zero = is_zero_number(value);
    if value.starts_with('-') && !zero {
        return false;
    }
    let unit = &value[end..];
    unit == "%" || LENGTH_UNITS.contains(&unit) || (unit.is_empty() && zero)
}

/// A `calc()`/`min()`/`max()`/`clamp()` value (and `fit-content()` for `max-height`). The browser drops a
/// math function whose result type the property does not accept (`opacity:calc(1px)`: a length is not a number),
/// so the expression is type-checked here; a result that cannot be checked (`calc(1px * 2px)`, `sign(1)`, a
/// division by zero) is ignored too, so neither ever overrides an earlier zero. A result known to be zero or
/// negative (`calc(1 - 1)`; the browser clamps negatives to zero) hides. Mixed units are tracked per unit: every
/// length unit and `%` is a non-negative scale, so `calc(0px + 0em)` or `min(0px, 1em)` hides, while a result that
/// can be positive (`calc(1em - 16px)`) is taken as non-zero.
fn function_value(prop: &str, value: &str) -> Applied {
    let mut parser = MathParser {
        s: value.as_bytes(),
        pos: 0,
        depth: 0,
    };
    let fit_content = prop == "max-height" && value.starts_with("fit-content(");
    let term = if fit_content {
        parser.pos = "fit-content(".len();
        parser.args().and_then(|mut args| {
            let arg = args.pop().filter(|_| args.is_empty())?;
            matches!(
                arg.kind,
                MathKind::Length | MathKind::Percent | MathKind::LengthPercent
            )
            .then_some(
                // `fit-content(<length-percentage>)` clamps to the min-content size, never to zero.
                MathTerm {
                    kind: arg.kind,
                    amount: Amount::Bounded {
                        nonpos: false,
                        nonneg: true,
                    },
                },
            )
        })
    } else {
        parser.unit()
    };
    let Some(term) = term.filter(|_| parser.pos == parser.s.len()) else {
        return Applied::Ignored;
    };
    let accepted = match prop {
        "opacity" => matches!(term.kind, MathKind::Number | MathKind::Percent),
        _ => matches!(
            term.kind,
            MathKind::Length | MathKind::Percent | MathKind::LengthPercent
        ),
    };
    match (accepted, term.amount.nonpos()) {
        (false, _) => Applied::Ignored,
        (true, true) => Applied::Zero,
        (true, false) => Applied::NonZero,
    }
}

/// Result type of a CSS math expression, as far as the hiding check needs it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MathKind {
    Number,
    Percent,
    Length,
    LengthPercent,
}

/// The value of a math expression: exact per unit while it stays linear, otherwise only its sign bounds.
///
/// Every length unit and `%` is a non-negative scale (a font size, a viewport or containing-block size), so a
/// linear sum whose per-unit coefficients are all `<= 0` is never positive, whatever the units resolve to. A NaN
/// coefficient counts as zero, as the browser renders a NaN length or opacity at zero.
#[derive(Clone, Debug)]
enum Amount<'a> {
    /// `Σ coefficient × unit`, one entry per unit (`""` for a plain number), sorted by unit.
    Linear(Vec<(&'a str, f64)>),
    /// A `min()`/`max()` of incomparable mixed-unit operands: only whether it is surely `<= 0` / `>= 0`.
    Bounded { nonpos: bool, nonneg: bool },
}

impl<'a> Amount<'a> {
    /// Whether the value is never positive (the browser then renders it at zero).
    fn nonpos(&self) -> bool {
        match self {
            Amount::Linear(terms) => terms.iter().all(|(_, c)| c.is_nan() || *c <= 0.0),
            Amount::Bounded { nonpos, .. } => *nonpos,
        }
    }

    /// Whether the value is never negative.
    fn nonneg(&self) -> bool {
        match self {
            Amount::Linear(terms) => terms.iter().all(|(_, c)| c.is_nan() || *c >= 0.0),
            Amount::Bounded { nonneg, .. } => *nonneg,
        }
    }

    fn bounds(&self) -> (bool, bool) {
        (self.nonpos(), self.nonneg())
    }

    fn scale(self, factor: f64) -> Self {
        match self {
            Amount::Linear(terms) => {
                Amount::Linear(terms.into_iter().map(|(u, c)| (u, c * factor)).collect())
            }
            // A zero (or NaN) factor makes the value exactly zero; a negative one swaps the bounds.
            Amount::Bounded { .. } if factor == 0.0 || factor.is_nan() => {
                Amount::Linear(Vec::new())
            }
            Amount::Bounded { nonpos, nonneg } if factor < 0.0 => Amount::Bounded {
                nonpos: nonneg,
                nonneg: nonpos,
            },
            bounded => bounded,
        }
    }

    fn add(self, other: Self) -> Self {
        match (self, other) {
            (Amount::Linear(a), Amount::Linear(b)) => {
                // At most one entry per unit (a few dozen), so a sorted insert stays cheap.
                let mut out = a;
                for (unit, c) in b {
                    match out.binary_search_by(|(u, _)| u.cmp(&unit)) {
                        Ok(i) => out[i].1 += c,
                        Err(i) => out.insert(i, (unit, c)),
                    }
                }
                Amount::Linear(out)
            }
            (a, b) => Amount::Bounded {
                nonpos: a.nonpos() && b.nonpos(),
                nonneg: a.nonneg() && b.nonneg(),
            },
        }
    }

    /// `min()` (`want_min`) or `max()` of two values: exact when one side is always the smaller, else bounds.
    fn extremum(self, other: Self, want_min: bool) -> Self {
        if let (Amount::Linear(_), Amount::Linear(_)) = (&self, &other) {
            let diff = self.clone().add(other.clone().scale(-1.0));
            let (self_le, self_ge) = diff.bounds();
            if self_le {
                return if want_min { self } else { other };
            }
            if self_ge {
                return if want_min { other } else { self };
            }
        }
        let (ap, an) = self.bounds();
        let (bp, bn) = other.bounds();
        if want_min {
            Amount::Bounded {
                nonpos: ap || bp,
                nonneg: an && bn,
            }
        } else {
            Amount::Bounded {
                nonpos: ap && bp,
                nonneg: an || bn,
            }
        }
    }

    /// The value of a plain number (only the `""` unit), if it is known exactly.
    fn number(&self) -> Option<f64> {
        match self {
            Amount::Linear(terms) => terms
                .iter()
                .try_fold(0.0, |acc, (u, c)| u.is_empty().then_some(acc + c)),
            Amount::Bounded { .. } => None,
        }
    }
}

/// A typed math value.
#[derive(Clone, Debug)]
struct MathTerm<'a> {
    kind: MathKind,
    amount: Amount<'a>,
}

impl<'a> MathTerm<'a> {
    fn number(value: f64) -> Self {
        MathTerm {
            kind: MathKind::Number,
            amount: Amount::Linear(vec![("", value)]),
        }
    }

    /// `+`/`-` and the arguments of `min()`/`max()`/`clamp()`: the types must match (lengths and percentages mix).
    fn add_kind(&self, other: &Self) -> Option<MathKind> {
        use MathKind::{Length, LengthPercent, Percent};
        if self.kind == other.kind {
            return Some(self.kind);
        }
        let lp = |k| matches!(k, Length | Percent | LengthPercent);
        (lp(self.kind) && lp(other.kind)).then_some(LengthPercent)
    }

    fn plus(self, other: Self) -> Option<Self> {
        let kind = self.add_kind(&other)?;
        Some(MathTerm {
            kind,
            amount: self.amount.add(other.amount),
        })
    }

    fn minus(self, other: Self) -> Option<Self> {
        let kind = self.add_kind(&other)?;
        Some(MathTerm {
            kind,
            amount: self.amount.add(other.amount.scale(-1.0)),
        })
    }

    fn extremum(self, other: Self, want_min: bool) -> Option<Self> {
        let kind = self.add_kind(&other)?;
        Some(MathTerm {
            kind,
            amount: self.amount.extremum(other.amount, want_min),
        })
    }
}

/// Maximum nesting of parentheses and functions the hiding check evaluates; deeper is ignored (never overrides).
const MATH_MAX_DEPTH: usize = 32;

/// Recursive-descent parser for CSS math functions over a lower-cased value. Every method returns `None` for a
/// syntax or type error and for anything it cannot verify.
struct MathParser<'a> {
    s: &'a [u8],
    pos: usize,
    depth: usize,
}

impl<'a> MathParser<'a> {
    fn skip_ws(&mut self) -> usize {
        let start = self.pos;
        while self.s.get(self.pos).is_some_and(u8::is_ascii_whitespace) {
            self.pos += 1;
        }
        self.pos - start
    }

    fn text(&self, from: usize, to: usize) -> &'a str {
        std::str::from_utf8(&self.s[from..to]).unwrap_or("")
    }

    /// Comma-separated sums up to and including the closing `)` of a function whose `(` was consumed.
    fn args(&mut self) -> Option<Vec<MathTerm<'a>>> {
        self.depth += 1;
        if self.depth > MATH_MAX_DEPTH {
            return None;
        }
        let mut args = Vec::new();
        loop {
            self.skip_ws();
            args.push(self.sum()?);
            self.skip_ws();
            match self.s.get(self.pos) {
                Some(b',') => self.pos += 1,
                Some(b')') => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Some(args);
                }
                _ => return None,
            }
        }
    }

    /// `product (WS ('+'|'-') WS product)*`: CSS requires whitespace on both sides of `+` and `-`.
    fn sum(&mut self) -> Option<MathTerm<'a>> {
        let mut acc = self.product()?;
        loop {
            let save = self.pos;
            let before = self.skip_ws();
            let op = self.s.get(self.pos).copied();
            let after_ws = self
                .s
                .get(self.pos + 1)
                .is_some_and(u8::is_ascii_whitespace);
            if before == 0 || !matches!(op, Some(b'+' | b'-')) || !after_ws {
                self.pos = save;
                return Some(acc);
            }
            self.pos += 1;
            self.skip_ws();
            let rhs = self.product()?;
            acc = if op == Some(b'+') {
                acc.plus(rhs)?
            } else {
                acc.minus(rhs)?
            };
        }
    }

    /// `unit (('*'|'/') unit)*`: one side of `*` and the right side of `/` must be a plain number.
    fn product(&mut self) -> Option<MathTerm<'a>> {
        let mut acc = self.unit()?;
        loop {
            let save = self.pos;
            self.skip_ws();
            let op = self.s.get(self.pos).copied();
            if !matches!(op, Some(b'*' | b'/')) {
                self.pos = save;
                return Some(acc);
            }
            self.pos += 1;
            self.skip_ws();
            let rhs = self.unit()?;
            let number = |t: &MathTerm<'a>| match t.kind {
                MathKind::Number => t.amount.number(),
                _ => None,
            };
            acc = if op == Some(b'*') {
                let (factor, other) = match (number(&acc), number(&rhs)) {
                    (Some(n), _) => (n, rhs),
                    (None, Some(n)) => (n, acc),
                    (None, None) => return None,
                };
                MathTerm {
                    kind: other.kind,
                    amount: other.amount.scale(factor),
                }
            } else {
                let divisor = number(&rhs).filter(|n| *n != 0.0)?;
                MathTerm {
                    kind: acc.kind,
                    amount: acc.amount.scale(1.0 / divisor),
                }
            };
        }
    }

    /// A number/dimension/percentage, a parenthesised sum, a nested math function or the constants `pi` and `e`.
    fn unit(&mut self) -> Option<MathTerm<'a>> {
        let rest = &self.s[self.pos..];
        if rest.first() == Some(&b'(') {
            self.pos += 1;
            let mut inner = self.args()?;
            return inner.pop().filter(|_| inner.is_empty());
        }
        // Scan the bytes in place: converting the whole remaining value to `&str` here would re-validate it for
        // every term and make a long `calc(0 + 0 + …)` quadratic.
        if let Some(end) = number_end_bytes(rest) {
            let value: f64 = self.text(self.pos, self.pos + end).parse().ok()?;
            let unit_start = self.pos + end;
            let mut unit_end = unit_start;
            if self.s.get(unit_end) == Some(&b'%') {
                unit_end += 1;
            } else {
                while self.s.get(unit_end).is_some_and(u8::is_ascii_lowercase) {
                    unit_end += 1;
                }
            }
            let unit = self.text(unit_start, unit_end);
            self.pos = unit_end;
            let kind = match unit {
                "" => MathKind::Number,
                "%" => MathKind::Percent,
                u if LENGTH_UNITS.contains(&u) => MathKind::Length,
                _ => return None,
            };
            return Some(MathTerm {
                kind,
                amount: Amount::Linear(vec![(unit, value)]),
            });
        }
        let start = self.pos;
        while self
            .s
            .get(self.pos)
            .is_some_and(|b| b.is_ascii_lowercase() || *b == b'-')
        {
            self.pos += 1;
        }
        let name = self.text(start, self.pos);
        if self.s.get(self.pos) != Some(&b'(') {
            return match name {
                "pi" => Some(MathTerm::number(std::f64::consts::PI)),
                "e" => Some(MathTerm::number(std::f64::consts::E)),
                _ => None,
            };
        }
        self.pos += 1;
        let args = self.args()?;
        let mut args = args.into_iter();
        match (name, args.len()) {
            ("calc" | "-webkit-calc", 1) => args.next(),
            ("min" | "max", 1..) => {
                let first = args.next()?;
                args.try_fold(first, |acc, t| acc.extremum(t, name == "min"))
            }
            // `clamp(MIN, VAL, MAX)` = `max(MIN, min(VAL, MAX))`.
            ("clamp", 3) => {
                let (lo, val, hi) = (args.next()?, args.next()?, args.next()?);
                lo.extremum(val.extremum(hi, true)?, false)
            }
            _ => None,
        }
    }
}

/// End of the CSS `<number>` at the start of `value` (sign, digits, fraction, exponent), if there is one.
fn number_end(value: &str) -> Option<usize> {
    number_end_bytes(value.as_bytes())
}

/// [`number_end`] over bytes; the number is ASCII, so the returned end is always a char boundary.
fn number_end_bytes(b: &[u8]) -> Option<usize> {
    let mut i = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    let mut digits = 0;
    while b.get(i).is_some_and(u8::is_ascii_digit) {
        digits += 1;
        i += 1;
    }
    if b.get(i) == Some(&b'.') && b.get(i + 1).is_some_and(u8::is_ascii_digit) {
        i += 1;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            digits += 1;
            i += 1;
        }
    }
    if digits == 0 {
        return None;
    }
    if b.get(i) == Some(&b'e') {
        let j = i + 1 + usize::from(matches!(b.get(i + 1), Some(b'+' | b'-')));
        if b.get(j).is_some_and(u8::is_ascii_digit) {
            i = j;
            while b.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
        }
    }
    Some(i)
}

/// Whether a CSS value starts with a number that equals zero (`0`, `-0`, `0.0`, `.00`, `000`, `0e3`), followed by
/// a unit, `%`, `!important` or the end of the declaration. The number is read as a whole, not by prefix
/// stripping, so `0.0px` hides while `0.01` or `00.10px` does not.
fn is_zero_number(value: &str) -> bool {
    let b = value.as_bytes();
    let mut i = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    let mut digits = 0;
    let mut all_zero = true;
    let mut seen_dot = false;
    while let Some(&c) = b.get(i) {
        match c {
            b'0'..=b'9' => {
                digits += 1;
                all_zero &= c == b'0';
            }
            b'.' if !seen_dot => seen_dot = true,
            _ => break,
        }
        i += 1;
    }
    if digits == 0 || !all_zero {
        return false;
    }
    // A zero mantissa stays zero whatever the exponent (`0e3`); skip it so the end check sees the unit.
    if matches!(b.get(i), Some(b'e')) {
        let mut j = i + 1 + usize::from(matches!(b.get(i + 1), Some(b'+' | b'-')));
        if b.get(j).is_some_and(u8::is_ascii_digit) {
            while b.get(j).is_some_and(u8::is_ascii_digit) {
                j += 1;
            }
            i = j;
        }
    }
    // `0.0.5` is not a number; anything else (unit, `%`, `;`, `!`, end) ends the zero value.
    b.get(i).is_none_or(|c| *c != b'.')
}

/// Smallest declared pixel dimension of `width`/`height` in scrubbed inline CSS.
pub(crate) fn css_dimension(css: &str, prop: &str) -> Option<u32> {
    let compact: String = css
        .chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect();
    let key = format!("{prop}:");
    compact
        .match_indices(&key)
        .filter(|(at, _)| {
            compact[..*at]
                .chars()
                .next_back()
                .is_none_or(|c| !is_ident_char(c))
        })
        .filter_map(|(at, _)| leading_number(&compact[at + key.len()..]))
        .min()
}

/// Leading decimal integer of an attribute or CSS value (`1`, `1px`, `0.5` → 0).
pub(crate) fn leading_number(value: &str) -> Option<u32> {
    let digits: String = value
        .trim()
        .chars()
        .take_while(char::is_ascii_digit)
        .take(9)
        .collect();
    digits.parse().ok()
}

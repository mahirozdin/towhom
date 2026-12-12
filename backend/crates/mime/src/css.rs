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
/// drops at parse time (`opacity:x`, `opacity:1px`, an empty value) never overrides an earlier zero.
fn zero_value(lower: &str, prop: &str) -> bool {
    let mut last = None;
    let mut last_important = None;
    for decl in lower.split(';') {
        let Some((name, value)) = decl.split_once(':') else {
            continue;
        };
        if name.trim() != prop {
            continue;
        }
        let (value, important) = split_important(value.trim());
        if !is_valid_value(prop, value) {
            continue;
        }
        if important {
            last_important = Some(value);
        }
        last = Some(value);
    }
    last_important.or(last).is_some_and(is_zero_number)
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

/// Whether the browser keeps a (lower-cased, trimmed, `!important`-free) value of `prop` at parse time. Strict on
/// purpose: a value judged invalid only keeps an earlier zero in force, which hides rather than leaks text.
fn is_valid_value(prop: &str, value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    if CSS_WIDE_KEYWORDS.contains(&value) || is_value_function(prop, value) {
        return true;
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

/// A `calc()`/`min()`/`max()`/`clamp()`/`var()`/`env()` value (and `fit-content()` for `max-height`) with balanced
/// parentheses and nothing after the closing one. Its result cannot be evaluated here, so it counts as non-zero.
fn is_value_function(prop: &str, value: &str) -> bool {
    let Some(open) = value.find('(') else {
        return false;
    };
    let name = &value[..open];
    let math = matches!(name, "calc" | "min" | "max" | "clamp" | "-webkit-calc");
    let allowed =
        math || matches!(name, "var" | "env") || (prop == "max-height" && name == "fit-content");
    if !allowed || !value.ends_with(')') {
        return false;
    }
    let mut depth = 0usize;
    for (i, c) in value.char_indices().skip(open) {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 && i + 1 != value.len() {
                    return false;
                }
            }
            _ => {}
        }
    }
    let inner = &value[open + 1..value.len() - 1];
    depth == 0 && (!math || inner.bytes().any(|b| b.is_ascii_digit()))
}

/// End of the CSS `<number>` at the start of `value` (sign, digits, fraction, exponent), if there is one.
fn number_end(value: &str) -> Option<usize> {
    let b = value.as_bytes();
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

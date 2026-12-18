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
        || zero_value(css, "font-size")
        || zero_value(css, "max-height")
        || zero_value(css, "opacity")
}

/// Whether the declaration of `prop` that the browser applies is zero: the last valid one, unless an earlier valid
/// one is `!important` and the later ones are not (`opacity:0;opacity:1` is shown). A declaration the browser
/// drops at parse time (`opacity:x`, `opacity:1px`, `opacity:calc(1px)`, an empty value) or whose result cannot be
/// checked here (a `var(--x)` not declared on the element, which may be inherited) never overrides an earlier zero.
/// A `var()` of a custom property declared on the same element is substituted first; a substitution the browser
/// finds invalid at computed-value time makes the property `unset`, which is visible for all three properties.
fn zero_value(css: &str, prop: &str) -> bool {
    let decls = declarations(css);
    let mut vars = VarResolver::new(&decls);
    let mut last = None;
    let mut last_important = None;
    for decl in &decls {
        let Some((name, value)) = decl.split_once(':') else {
            continue;
        };
        if !name.trim().eq_ignore_ascii_case(prop) {
            continue;
        }
        let (value, important) = split_important(value.trim());
        let applied = if value.to_ascii_lowercase().contains("var(") {
            match vars.substitute_value(value) {
                Subst::Unknown => Applied::Ignored,
                Subst::Invalid => Applied::NonZero,
                Subst::Value(v) => match classify_value(prop, &v.trim().to_lowercase()) {
                    Applied::Invalid => Applied::NonZero,
                    applied => applied,
                },
            }
        } else {
            classify_value(prop, &value.to_lowercase())
        };
        let zero = match applied {
            Applied::Ignored | Applied::Invalid => continue,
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

/// Result of substituting the `var()` references of a declaration value.
#[derive(Debug)]
enum Subst {
    /// The substituted value (each reference padded with spaces so tokens never merge).
    Value(String),
    /// Invalid at computed-value time (a cycle, `initial`, a missing reference without fallback): `unset`.
    Invalid,
    /// Not known here (a property not declared on the element may be inherited; budget exceeded).
    Unknown,
}

/// Maximum `var()` references resolved for one style attribute, and the longest custom property value or
/// substituted value; beyond either the result is [`Subst::Unknown`] (never overrides an earlier zero), so
/// `--a:var(--b) var(--b)`-style doubling or many `var()` declarations stay bounded in time and memory.
const VAR_MAX_REFERENCES: usize = 256;
const VAR_MAX_LEN: usize = 16 * 1024;

/// Resolves `var()` against the custom properties declared in the same inline style (case-sensitive names; the
/// cascade winner is the last declaration, unless an earlier one is `!important` and the later are not).
struct VarResolver<'a> {
    props: std::collections::HashMap<&'a str, (&'a str, bool)>,
    stack: Vec<&'a str>,
    cyclic: std::collections::HashSet<&'a str>,
    budget: usize,
}

impl<'a> VarResolver<'a> {
    fn new(decls: &[&'a str]) -> Self {
        let mut props = std::collections::HashMap::new();
        for decl in decls {
            let Some((name, value)) = decl.split_once(':') else {
                continue;
            };
            let name = name.trim();
            if !name.starts_with("--") {
                continue;
            }
            let (value, important) = split_important(value.trim());
            let keep_old = props
                .get(name)
                .is_some_and(|(_, old_important)| *old_important && !important);
            if !keep_old {
                props.insert(name, (value, important));
            }
        }
        VarResolver {
            props,
            stack: Vec::new(),
            cyclic: std::collections::HashSet::new(),
            budget: VAR_MAX_REFERENCES,
        }
    }

    fn substitute_value(&mut self, value: &'a str) -> Subst {
        self.cyclic.clear();
        self.substitute(value)
    }

    fn substitute(&mut self, value: &'a str) -> Subst {
        let lower = value.to_ascii_lowercase();
        let mut out = String::new();
        let mut i = 0;
        while let Some(off) = lower[i..].find("var(") {
            let at = i + off;
            if value[..at].chars().next_back().is_some_and(is_ident_char) {
                out.push_str(&value[i..at + 4]);
                i = at + 4;
                continue;
            }
            out.push_str(&value[i..at]);
            let close = matching_paren(value, at + 4);
            let inner = &value[at + 4..close];
            let (name, fallback) = match inner.split_once(',') {
                Some((name, fallback)) => (name.trim(), Some(fallback.trim())),
                None => (inner.trim(), None),
            };
            // `var()` without a custom property name is dropped at parse time.
            if name.len() < 3 || !name.starts_with("--") || !name.chars().all(is_ident_char) {
                return Subst::Unknown;
            }
            if self.budget == 0 {
                return Subst::Unknown;
            }
            self.budget -= 1;
            let piece = match self.resolve(name) {
                Subst::Value(v) => v,
                Subst::Unknown => return Subst::Unknown,
                Subst::Invalid => match fallback {
                    None => return Subst::Invalid,
                    Some(fallback) => match self.substitute(fallback) {
                        Subst::Value(v) => v,
                        other => return other,
                    },
                },
            };
            out.push(' ');
            out.push_str(&piece);
            out.push(' ');
            if out.len() > VAR_MAX_LEN {
                return Subst::Unknown;
            }
            i = (close + 1).min(value.len());
        }
        out.push_str(&value[i..]);
        Subst::Value(out)
    }

    fn resolve(&mut self, name: &'a str) -> Subst {
        let Some(&(value, _)) = self.props.get(name) else {
            return Subst::Unknown;
        };
        if value.len() > VAR_MAX_LEN {
            return Subst::Unknown;
        }
        let keyword = value.to_ascii_lowercase();
        if keyword == "initial" {
            return Subst::Invalid;
        }
        if CSS_WIDE_KEYWORDS.contains(&keyword.as_str()) {
            return Subst::Unknown;
        }
        if let Some(k) = self.stack.iter().position(|n| *n == name) {
            // Every property in a cycle is invalid at computed-value time, whatever its fallbacks.
            self.cyclic.extend(self.stack[k..].iter().copied());
            return Subst::Invalid;
        }
        self.stack.push(name);
        let result = self.substitute(value);
        self.stack.pop();
        if self.cyclic.contains(name) {
            return Subst::Invalid;
        }
        result
    }
}

/// Index of the `)` closing a function whose `(` ends just before `from` (quotes and nested blocks skipped); the
/// end of the value when it is unclosed (the browser closes it at the end of the declaration).
fn matching_paren(value: &str, from: usize) -> usize {
    let mut depth = 0usize;
    let mut quote = None;
    let mut chars = value[from..].char_indices();
    while let Some((off, c)) = chars.next() {
        if c == '\\' {
            chars.next();
            continue;
        }
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            '(' => depth += 1,
            ')' if depth == 0 => return from + off,
            ')' => depth -= 1,
            _ => {}
        }
    }
    value.len()
}

/// What a single declaration value of `prop` does to the hiding check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Applied {
    /// Not verifiable here: never overrides an earlier value.
    Ignored,
    /// Dropped by the browser at parse time (never overrides an earlier value); after a `var()` substitution it is
    /// invalid at computed-value time instead, which makes the property `unset`.
    Invalid,
    Zero,
    NonZero,
}

/// Classifies a lower-cased, trimmed, `!important`-free value of `prop`.
fn classify_value(prop: &str, value: &str) -> Applied {
    if value.is_empty() {
        return Applied::Invalid;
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
        return Applied::Invalid;
    }
    // A negative opacity is valid and clamped to zero at computed-value time (`opacity:-1` hides like `calc(-1)`);
    // a negative length was already rejected as invalid above.
    if is_zero_number(value) || (prop == "opacity" && value.starts_with('-')) {
        Applied::Zero
    } else {
        Applied::NonZero
    }
}

/// Splits a trailing `!important` (`! important` too) off a trimmed declaration value.
fn split_important(value: &str) -> (&str, bool) {
    const IMPORTANT: &str = "important";
    let cut = value.len().saturating_sub(IMPORTANT.len());
    if value.len() >= IMPORTANT.len()
        && value.is_char_boundary(cut)
        && value[cut..].eq_ignore_ascii_case(IMPORTANT)
        && let Some(rest) = value[..cut].trim_end().strip_suffix('!')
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
/// so the expression is type-checked here; a result that cannot be checked (`calc(1px * 2px)`, a trigonometric
/// function) is ignored too, so neither ever overrides an earlier zero. A division by zero is infinity or NaN as in
/// the browser (`calc(1/0)` clamps to the maximum, NaN renders at zero); `abs()`, `sign()`, `round()`, `mod()`,
/// `rem()`, `pow()`, `sqrt()`, `hypot()`, `exp()`, `log()` and the constants `infinity`/`nan` are evaluated. A result known to be zero or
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
        // A NaN argument makes the whole `min()`/`max()` NaN.
        if self.has_nan() {
            return self;
        }
        if other.has_nan() {
            return other;
        }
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

    /// The single unit and coefficient of a linear value with at most one unit (`None` unit for exactly zero).
    fn single(&self) -> Option<(Option<&'a str>, f64)> {
        match self {
            Amount::Linear(terms) => match terms.as_slice() {
                [] => Some((None, 0.0)),
                [(u, c)] => Some((Some(*u), *c)),
                _ => None,
            },
            Amount::Bounded { .. } => None,
        }
    }

    /// Both values in one common unit, when each has at most one unit.
    fn pair(&self, other: &Self) -> Option<(&'a str, f64, f64)> {
        let (ua, a) = self.single()?;
        let (ub, b) = other.single()?;
        let unit = match (ua, ub) {
            (Some(x), Some(y)) if x != y => return None,
            (Some(x), _) | (None, Some(x)) => x,
            (None, None) => "",
        };
        Some((unit, a, b))
    }

    fn has_nan(&self) -> bool {
        matches!(self, Amount::Linear(terms) if terms.iter().any(|(_, c)| c.is_nan()))
    }

    fn sign_bounds(&self) -> Self {
        Amount::Bounded {
            nonpos: self.nonpos(),
            nonneg: self.nonneg(),
        }
    }

    fn abs(self) -> Self {
        if let Some((unit, c)) = self.single() {
            return Amount::Linear(vec![(unit.unwrap_or(""), c.abs())]);
        }
        let (nonpos, nonneg) = self.bounds();
        if nonneg {
            self
        } else if nonpos {
            self.scale(-1.0)
        } else {
            Amount::Bounded {
                nonpos: false,
                nonneg: true,
            }
        }
    }

    /// `sign()`: exact for a plain number or a zero, otherwise the sign bounds (a unit may resolve to zero).
    fn sign(&self) -> Self {
        let sgn = |c: f64| {
            if c > 0.0 {
                1.0
            } else if c < 0.0 {
                -1.0
            } else {
                c
            }
        };
        if let Some(n) = self.number() {
            return Amount::Linear(vec![("", sgn(n))]);
        }
        if let Some((_, c)) = self.single().filter(|(_, c)| *c == 0.0 || c.is_nan()) {
            return Amount::Linear(vec![("", c)]);
        }
        self.sign_bounds()
    }

    /// `round(<strategy>, A, B)`: exact in one unit; otherwise rounding to a multiple keeps A's sign bounds.
    fn round(self, step: &Self, strategy: &str) -> Self {
        let Some((unit, a, b)) = self.pair(step) else {
            return self.sign_bounds();
        };
        let b = b.abs();
        let v = if b == 0.0 || a.is_nan() || b.is_nan() || (a.is_infinite() && b.is_infinite()) {
            f64::NAN
        } else if a.is_infinite() {
            a
        } else if b.is_infinite() {
            match strategy {
                "up" if a > 0.0 => f64::INFINITY,
                "down" if a < 0.0 => f64::NEG_INFINITY,
                _ => 0.0,
            }
        } else {
            let q = a / b;
            let r = match strategy {
                "up" => q.ceil(),
                "down" => q.floor(),
                "to-zero" => q.trunc(),
                _ => (q + 0.5).floor(),
            };
            r * b
        };
        Amount::Linear(vec![(unit, v)])
    }

    /// `mod()` (sign of the divisor) or `rem()` (sign of the dividend).
    fn modulo(self, divisor: Self, is_mod: bool) -> Self {
        let Some((unit, a, b)) = self.pair(&divisor) else {
            return if is_mod { divisor } else { self }.sign_bounds();
        };
        let v = if b == 0.0 || a.is_infinite() {
            f64::NAN
        } else {
            let r = a % b;
            if is_mod && r != 0.0 && (r < 0.0) != (b < 0.0) {
                r + b
            } else {
                r
            }
        };
        Amount::Linear(vec![(unit, v)])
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

/// Common type of two operands of `+`/`-`/`min()`…: equal types, or lengths and percentages mixed.
fn add_kinds(a: MathKind, b: MathKind) -> Option<MathKind> {
    use MathKind::{Length, LengthPercent, Percent};
    if a == b {
        return Some(a);
    }
    let lp = |k| matches!(k, Length | Percent | LengthPercent);
    (lp(a) && lp(b)).then_some(LengthPercent)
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

    /// The exact value of a plain number term.
    fn value(&self) -> Option<f64> {
        match self.kind {
            MathKind::Number => self.amount.number(),
            _ => None,
        }
    }

    /// `+`/`-` and the arguments of `min()`/`max()`/`clamp()`: the types must match (lengths and percentages mix).
    fn add_kind(&self, other: &Self) -> Option<MathKind> {
        add_kinds(self.kind, other.kind)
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
            acc = if op == Some(b'*') {
                let (factor, other) = match (acc.value(), rhs.value()) {
                    (Some(n), _) => (n, rhs),
                    (None, Some(n)) => (n, acc),
                    (None, None) => return None,
                };
                MathTerm {
                    kind: other.kind,
                    amount: other.amount.scale(factor),
                }
            } else {
                // IEEE division as in the browser: `1/0` is infinity, `0/0` is NaN.
                let divisor = rhs.value()?;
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
                "infinity" => Some(MathTerm::number(f64::INFINITY)),
                "-infinity" => Some(MathTerm::number(f64::NEG_INFINITY)),
                "nan" => Some(MathTerm::number(f64::NAN)),
                _ => None,
            };
        }
        self.pos += 1;
        let strategy = if name == "round" {
            self.rounding_strategy()
        } else {
            None
        };
        let args = self.args()?;
        call(name, strategy, args)
    }

    /// An optional leading `nearest|up|down|to-zero ,` of `round()`.
    fn rounding_strategy(&mut self) -> Option<&'static str> {
        let save = self.pos;
        self.skip_ws();
        let start = self.pos;
        while self
            .s
            .get(self.pos)
            .is_some_and(|b| b.is_ascii_lowercase() || *b == b'-')
        {
            self.pos += 1;
        }
        let strategy = ["nearest", "up", "down", "to-zero"]
            .into_iter()
            .find(|s| *s == self.text(start, self.pos));
        self.skip_ws();
        if strategy.is_some() && self.s.get(self.pos) == Some(&b',') {
            self.pos += 1;
            return strategy;
        }
        self.pos = save;
        None
    }
}

/// Evaluates a math function over its parsed arguments; `None` for a wrong arity or type, or an unsupported one.
fn call<'a>(name: &str, strategy: Option<&str>, args: Vec<MathTerm<'a>>) -> Option<MathTerm<'a>> {
    let n = args.len();
    let mut args = args.into_iter();
    let number = |v: f64| Some(MathTerm::number(v));
    match (name, n) {
        ("calc" | "-webkit-calc" | "-moz-calc", 1) => args.next(),
        ("min" | "max", 1..) => {
            let first = args.next()?;
            args.try_fold(first, |acc, t| acc.extremum(t, name == "min"))
        }
        // `clamp(MIN, VAL, MAX)` = `max(MIN, min(VAL, MAX))`.
        ("clamp", 3) => {
            let (lo, val, hi) = (args.next()?, args.next()?, args.next()?);
            lo.extremum(val.extremum(hi, true)?, false)
        }
        ("abs", 1) => args.next().map(|t| MathTerm {
            kind: t.kind,
            amount: t.amount.abs(),
        }),
        ("sign", 1) => args.next().map(|t| MathTerm {
            kind: MathKind::Number,
            amount: t.amount.sign(),
        }),
        ("round", 1 | 2) => {
            let a = args.next()?;
            let b = match args.next() {
                Some(b) => b,
                None if a.kind == MathKind::Number => MathTerm::number(1.0),
                None => return None,
            };
            let kind = a.add_kind(&b)?;
            Some(MathTerm {
                kind,
                amount: a.amount.round(&b.amount, strategy.unwrap_or("nearest")),
            })
        }
        ("mod" | "rem", 2) => {
            let (a, b) = (args.next()?, args.next()?);
            let kind = a.add_kind(&b)?;
            Some(MathTerm {
                kind,
                amount: a.amount.modulo(b.amount, name == "mod"),
            })
        }
        ("pow", 2) => {
            let (a, b) = (args.next()?.value()?, args.next()?.value()?);
            number(a.powf(b))
        }
        ("sqrt", 1) => number(args.next()?.value()?.sqrt()),
        ("exp", 1) => number(args.next()?.value()?.exp()),
        ("log", 1) => number(args.next()?.value()?.ln()),
        ("log", 2) => {
            let (a, b) = (args.next()?.value()?, args.next()?.value()?);
            number(a.ln() / b.ln())
        }
        ("hypot", 1..) => {
            let first = args.next()?;
            let mut kind = first.kind;
            let mut unit = None;
            let mut sum = Some(0.0);
            let mut all_zero = true;
            for t in std::iter::once(first).chain(args) {
                kind = add_kinds(kind, t.kind)?;
                all_zero &= t.amount.nonpos() && t.amount.nonneg();
                sum = match (sum, t.amount.single()) {
                    (Some(acc), Some((u, c))) if u.is_none() || unit.is_none() || u == unit => {
                        unit = unit.or(u);
                        Some(acc + c * c)
                    }
                    _ => None,
                };
            }
            let amount = match sum {
                Some(sum) => Amount::Linear(vec![(unit.unwrap_or(""), sum.sqrt())]),
                None => Amount::Bounded {
                    nonpos: all_zero,
                    nonneg: true,
                },
            };
            Some(MathTerm { kind, amount })
        }
        _ => None,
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

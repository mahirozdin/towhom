// SPDX-License-Identifier: AGPL-3.0-only
//! Canonicalizers for decoded text, header values, message ids, addresses and attachment filenames.
//!
//! Each one is idempotent (`f(f(x)) == f(x)`, property-tested) and removes only what cannot be shown or stored
//! safely: control characters, line-ending variants, path components. Sentences are never rewritten: context
//! spans refer to [`canonical_text`] output (docs/architecture/ai-gateway.md).

/// Longest filename kept, in UTF-8 bytes (the common file-system limit).
pub const MAX_FILENAME_BYTES: usize = 255;
/// Longest extension preserved when a filename is cut.
const MAX_EXTENSION_BYTES: usize = 16;
/// RFC 5322 §2.1.1 line limit; also the cap for a single message id.
pub(crate) const MAX_ID_BYTES: usize = 998;

/// Canonical body text: line endings become `\n` (CRLF and lone CR), and control characters other than `\n` and
/// `\t` are removed (C0, DEL, C1 including NEL), as is every U+FEFF byte-order mark / zero-width no-break space.
pub fn canonical_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\n' | '\t' => out.push(c),
            '\u{feff}' => {}
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Characters that change the visual order of text (bidi embeddings, overrides, isolates and marks); used to
/// disguise file extensions (`invoice\u{202e}fdp.exe`).
fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{200e}' | '\u{200f}' | '\u{061c}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// A decoded unstructured header value on one line: every whitespace run (CR, LF, tab, NEL, line/paragraph
/// separators included) becomes one space, other control characters are removed, the ends are trimmed and the
/// result is cut to `max_chars` characters. `None` when nothing is left.
pub(crate) fn header_text(value: &str, max_chars: usize) -> Option<String> {
    let mut out = String::with_capacity(value.len().min(max_chars.saturating_mul(4)));
    let mut count = 0;
    let mut pending_space = false;
    for c in value.chars() {
        if c.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if c.is_control() || c == '\u{feff}' {
            continue;
        }
        let needed = usize::from(pending_space) + 1;
        if count + needed > max_chars {
            break;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(c);
        count += needed;
    }
    (!out.is_empty()).then_some(out)
}

/// A message id (`Message-ID`, `In-Reply-To`, `References`, `Content-ID`) without angle brackets, whitespace or
/// control characters, cut to 998 bytes. Case is kept: the local part of an id is case-sensitive.
pub(crate) fn message_id(value: &str) -> Option<String> {
    let mut out: String = value
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_control() && *c != '<' && *c != '>')
        .collect();
    out.truncate(out.floor_char_boundary(MAX_ID_BYTES));
    (!out.is_empty()).then_some(out)
}

/// An address with the domain lower-cased (RFC 5321 §2.4: domains are case-insensitive, local parts are not).
pub(crate) fn address(value: &str) -> Option<String> {
    let cleaned: String = value
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_control())
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let mut out = match cleaned.rfind('@') {
        Some(at) => format!("{}@{}", &cleaned[..at], cleaned[at + 1..].to_lowercase()),
        None => cleaned,
    };
    out.truncate(out.floor_char_boundary(MAX_ID_BYTES));
    Some(out)
}

/// A MIME type as `type/subtype` in lower case; `None` when either half is not an RFC 2045 token.
pub(crate) fn mime_type(ctype: &str, subtype: Option<&str>) -> Option<String> {
    fn token(s: &str) -> bool {
        !s.is_empty()
            && s.len() <= 127
            && s.bytes()
                .all(|b| b.is_ascii_graphic() && !b"()<>@,;:\\\"/[]?=".contains(&b))
    }
    let subtype = subtype?;
    (token(ctype) && token(subtype)).then(|| {
        format!(
            "{}/{}",
            ctype.to_ascii_lowercase(),
            subtype.to_ascii_lowercase()
        )
    })
}

/// A charset label: trimmed, lower-case ASCII token, at most 64 bytes.
pub(crate) fn charset_label(label: &str) -> Option<String> {
    let label = label.trim();
    (!label.is_empty() && label.len() <= 64 && label.bytes().all(|b| b.is_ascii_graphic()))
        .then(|| label.to_ascii_lowercase())
}

const WINDOWS_RESERVED: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// A filename that is safe to offer for download on every surface:
/// - only the last path component is kept (`/` and `\` separators, so `../../etc/passwd` → `passwd`);
/// - control characters and bidi controls are removed (no hidden extension, no header/line injection);
/// - `< > : " | ? *` become `_`; leading/trailing dots and spaces are trimmed;
/// - a Windows device name (`CON`, `NUL`, `COM1`, …) gets a `_` prefix;
/// - the name is cut to 255 UTF-8 bytes on a character boundary, keeping a short extension.
///
/// `None` when nothing usable is left.
pub fn sanitize_filename(name: &str) -> Option<String> {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let mut cleaned: String = last
        .chars()
        .filter(|c| !c.is_control() && !is_bidi_control(*c) && *c != '\u{feff}')
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    cleaned = trim_name(&cleaned).to_string();
    if cleaned.is_empty() {
        return None;
    }
    let stem = cleaned.split('.').next().unwrap_or_default().trim_end();
    if WINDOWS_RESERVED
        .iter()
        .any(|r| stem.eq_ignore_ascii_case(r))
    {
        cleaned.insert(0, '_');
    }
    if cleaned.len() > MAX_FILENAME_BYTES {
        cleaned = cut_keeping_extension(&cleaned);
    }
    let out = trim_name(&cleaned).to_string();
    (!out.is_empty()).then_some(out)
}

fn trim_name(s: &str) -> &str {
    s.trim_matches(|c: char| c == '.' || c.is_whitespace())
}

fn cut_keeping_extension(name: &str) -> String {
    let ext = name
        .rfind('.')
        .map(|dot| &name[dot..])
        .filter(|ext| ext.len() > 1 && ext.len() <= MAX_EXTENSION_BYTES);
    match ext {
        Some(ext) => {
            let stem = &name[..name.len() - ext.len()];
            let stem = &stem[..stem.floor_char_boundary(MAX_FILENAME_BYTES - ext.len())];
            format!(
                "{}{ext}",
                stem.trim_end_matches(|c: char| c == '.' || c.is_whitespace())
            )
        }
        None => name[..name.floor_char_boundary(MAX_FILENAME_BYTES)].to_string(),
    }
}

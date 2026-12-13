// SPDX-License-Identifier: AGPL-3.0-only
//! Shared checks for the sanitizer tests: re-parses sanitized HTML as a browser would and asserts the output
//! policy (ADR-0003) independently of the sanitizer's own tables.

use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::{ParseOpts, QualName, local_name, ns, parse_fragment};
use markup5ever_rcdom::{NodeData, RcDom};

/// Elements a sanitized fragment may contain.
const OK_ELEMENTS: &[&str] = &[
    "html",
    "a",
    "abbr",
    "address",
    "article",
    "aside",
    "b",
    "bdi",
    "bdo",
    "big",
    "blockquote",
    "br",
    "caption",
    "center",
    "cite",
    "code",
    "col",
    "colgroup",
    "dd",
    "del",
    "details",
    "dfn",
    "div",
    "dl",
    "dt",
    "em",
    "figcaption",
    "figure",
    "font",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "i",
    "img",
    "ins",
    "kbd",
    "li",
    "main",
    "mark",
    "nav",
    "ol",
    "p",
    "pre",
    "q",
    "rp",
    "rt",
    "ruby",
    "s",
    "samp",
    "section",
    "small",
    "span",
    "strike",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "time",
    "tr",
    "tt",
    "u",
    "ul",
    "var",
    "wbr",
    "style",
];

/// Decodes CSS once, as a browser's tokenizer does (CSS Syntax Level 3 §3.3 preprocessing and §4.3.7 escapes):
/// `\72` / `\000072 ` / `\R` resolve to their code point, `\\` to a literal backslash that escapes nothing
/// further, comments separate tokens, and a backslash before a newline is not an escape. The policy is checked on
/// this decoded text, so an escape the browser resolves can never hide a fetching construct from the oracle.
pub fn decode_css(css: &str) -> String {
    let pre = css
        .replace("\r\n", "\n")
        .replace(['\r', '\x0c'], "\n")
        .replace('\0', "\u{fffd}");
    let s: Vec<char> = pre.chars().collect();
    let mut out = String::with_capacity(pre.len());
    let mut i = 0;
    while i < s.len() {
        if s[i] == '/' && s.get(i + 1) == Some(&'*') {
            i += 2;
            while i < s.len() && !(s[i] == '*' && s.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i = (i + 2).min(s.len());
            out.push(' ');
        } else if s[i] == '\\' {
            match s.get(i + 1) {
                None => {
                    out.push('\u{fffd}');
                    i += 1;
                }
                Some('\n') => {
                    out.push(' ');
                    i += 2;
                }
                Some(c) if c.is_ascii_hexdigit() => {
                    let start = i + 1;
                    let mut j = start;
                    while j < s.len() && j - start < 6 && s[j].is_ascii_hexdigit() {
                        j += 1;
                    }
                    let hex: String = s[start..j].iter().collect();
                    let cp = u32::from_str_radix(&hex, 16).unwrap_or(0);
                    out.push(match cp {
                        0 => '\u{fffd}',
                        _ => char::from_u32(cp).unwrap_or('\u{fffd}'),
                    });
                    if matches!(s.get(j), Some(' ' | '\t' | '\n')) {
                        j += 1;
                    }
                    i = j;
                }
                Some(&c) => {
                    out.push(c);
                    i += 2;
                }
            }
        } else {
            out.push(s[i]);
            i += 1;
        }
    }
    out
}

fn css_ok(css: &str) -> bool {
    let lower = decode_css(css).to_lowercase();
    !has_at_rule(&lower, "@import")
        && !lower.contains("expression(")
        && !has_property(&lower, "behavior")
        && !has_property(&lower, "-moz-binding")
        && !lower.contains("image-set(")
        && lower
            .match_indices("url(")
            .all(|(i, _)| lower[i..].starts_with("url(\"data:image/"))
}

fn ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '-' || c == '_' || !c.is_ascii()
}

/// `@import` as an at-rule keyword (not the prefix of a longer, unknown at-rule such as `@imports`).
fn has_at_rule(css: &str, rule: &str) -> bool {
    css.match_indices(rule)
        .any(|(i, _)| !css[i + rule.len()..].starts_with(ident_char))
}

/// An identifier ending in `name` (`-ms-behavior` included) used as a property: followed by optional whitespace and
/// `:`. The same letters inside a longer identifier (a selector such as `-moz-bindinga{…}`) bind nothing (P7.03: the
/// plain substring check was stricter than the policy and failed on a selector).
fn has_property(css: &str, name: &str) -> bool {
    css.match_indices(name)
        .any(|(i, _)| css[i + name.len()..].trim_start().starts_with(':'))
}

fn resource_ok(url: &str) -> bool {
    let l = url.to_lowercase();
    l.starts_with("cid:")
        || ["png", "gif", "jpeg", "jpg", "webp"]
            .iter()
            .any(|t| l.starts_with(&format!("data:image/{t}")))
}

fn link_ok(url: &str) -> bool {
    let l = url.to_lowercase();
    l.starts_with("http://")
        || l.starts_with("https://")
        || l.starts_with("mailto:")
        || l.starts_with('#')
}

/// Panics when `html` (a sanitized fragment) breaks the output policy.
pub fn assert_safe(html: &str) {
    let ctx = QualName::new(None, ns!(html), local_name!("body"));
    let dom = parse_fragment(RcDom::default(), ParseOpts::default(), ctx, vec![], false)
        .one(StrTendril::from(html));
    let mut stack = vec![dom.document.clone()];
    while let Some(node) = stack.pop() {
        if let NodeData::Element { name, attrs, .. } = &node.data {
            let tag: &str = &name.local;
            assert!(
                &*name.ns == "http://www.w3.org/1999/xhtml" && OK_ELEMENTS.contains(&tag),
                "element {tag} ({:?}) in {html}",
                name.ns
            );
            if tag == "style" {
                let text: String = node
                    .children
                    .borrow()
                    .iter()
                    .filter_map(|c| match &c.data {
                        NodeData::Text { contents } => Some(contents.borrow().to_string()),
                        _ => None,
                    })
                    .collect();
                assert!(css_ok(&text), "stylesheet {text:?} in {html}");
            }
            for a in attrs.borrow().iter() {
                let n: &str = &a.name.local;
                let v: &str = &a.value;
                assert!(a.name.ns.is_empty(), "namespaced attribute {n} in {html}");
                assert!(!n.starts_with("on"), "handler {n} in {html}");
                match n {
                    "href" => assert!(tag == "a" && link_ok(v), "href {v:?} on {tag} in {html}"),
                    "src" => assert!(
                        tag == "img" && resource_ok(v),
                        "src {v:?} on {tag} in {html}"
                    ),
                    "style" => assert!(css_ok(v), "style {v:?} in {html}"),
                    "data-towhom-remote" => assert!(tag == "img" && v.parse::<usize>().is_ok()),
                    "srcset" | "background" | "poster" | "action" | "formaction" | "ping"
                    | "lowsrc" | "dynsrc" | "xlink:href" | "cite" | "data" | "codebase"
                    | "longdesc" => {
                        panic!("URL attribute {n} in {html}")
                    }
                    _ => assert!(
                        !v.to_lowercase().contains("javascript:"),
                        "{n}={v:?} in {html}"
                    ),
                }
            }
        }
        stack.extend(node.children.borrow().iter().cloned());
    }
}

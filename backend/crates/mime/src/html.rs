// SPDX-License-Identifier: AGPL-3.0-only
//! Server HTML pass (P7.02, ADR-0003 first pass): bounds, sanitize + canonicalize, inert remote resources, blocked
//! tracking pixels, and HTML→text from the same tree.
//!
//! Bounds run before the tree parser (as on the client): over [`HtmlLimits::max_html_bytes`] or deeper than
//! [`HtmlLimits::max_depth`] on a linear tokenizer pre-scan, the part opens in the simplified text mode (no HTML,
//! text only). Otherwise html5ever builds the tree and one iterative walk emits the sanitized fragment and the
//! visible text. Nothing here is persisted or logged (I-06).

use std::cell::{Cell, RefCell};
use std::fmt;

use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tokenizer::states::RawKind;
use html5ever::tokenizer::{
    BufferQueue, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use html5ever::tree_builder::TreeBuilderOpts;
use html5ever::{Attribute, LocalName, ParseOpts, parse_document};
use markup5ever_rcdom::{Handle, NodeData, RcDom};

use crate::css::{
    self, LinkClass, ResourceClass, classify_link, classify_resource, norm_url, scrub_css,
};
use crate::segment::{Hint, HintKind};

const HTML_NS: &str = "http://www.w3.org/1999/xhtml";

/// Bounds of the HTML pass. Defaults are the G-03 design values the client uses (`policy.ts`), not measured limits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HtmlLimits {
    /// HTML larger than this (UTF-8 bytes) opens in the simplified text mode.
    pub max_html_bytes: usize,
    /// Element nesting deeper than this (tokenizer pre-scan) opens in the simplified text mode.
    pub max_depth: usize,
    /// Largest `data:` raster image kept inline.
    pub max_data_uri_bytes: usize,
}

impl Default for HtmlLimits {
    fn default() -> Self {
        Self {
            max_html_bytes: 2 * 1024 * 1024,
            max_depth: 128,
            max_data_uri_bytes: 256 * 1024,
        }
    }
}

/// Why a part opens in the simplified text mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SimplifyReason {
    /// Larger than [`HtmlLimits::max_html_bytes`].
    Size,
    /// Deeper than [`HtmlLimits::max_depth`].
    Depth,
}

/// Counts of what the pass removed or neutralized.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SanitizeReport {
    /// Remote images turned into inert placeholders (see [`SanitizedHtml::remote_images`]).
    pub remote_images: usize,
    /// Other remote references removed (CSS `url()`, `@import`, `background`, `srcset`, malformed `http:` …).
    pub remote_blocked: usize,
    /// Remote images dropped as tracking pixels (a declared dimension of at most 2 px, or hidden).
    pub tracking_pixels: usize,
    /// Elements removed (with their content, or unwrapped).
    pub removed_elements: usize,
    /// Attributes removed (event handlers, unknown or unsafe attributes, unsafe URLs).
    pub removed_attributes: usize,
    /// Fetching or executing CSS constructs removed.
    pub css_removed: usize,
    /// Links whose `href` was removed (`javascript:`, relative, unknown schemes).
    pub blocked_links: usize,
    /// Hidden elements whose text was left out of the extracted text (`hidden`, `display:none`, zero size …).
    pub hidden_elements: usize,
}

/// Output of [`sanitize_html`].
#[derive(Clone, PartialEq, Eq)]
pub struct SanitizedHtml {
    /// Sanitized, canonical HTML fragment; `None` in the simplified text mode.
    pub html: Option<String>,
    /// Set when the part opens in the simplified text mode.
    pub simplified: Option<SimplifyReason>,
    /// Remote image URLs, indexed by the `data-towhom-remote` placeholder attribute. They load only through the
    /// backend image proxy on user action; tracking pixels are not listed.
    pub remote_images: Vec<String>,
    /// Counts.
    pub report: SanitizeReport,
    /// Visible text (HTML→text); hidden elements, scripts and styles are left out.
    pub text: String,
    /// `lang` declared on `<html>` or `<body>`.
    pub declared_language: Option<String>,
    pub(crate) hints: Vec<Hint>,
}

impl fmt::Debug for SanitizedHtml {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SanitizedHtml")
            .field("html", &self.html.as_ref().map(|h| crate::Len(h.len())))
            .field("simplified", &self.simplified)
            .field("remote_images", &self.remote_images.len())
            .field("report", &self.report)
            .field("text", &crate::Len(self.text.len()))
            .field("declared_language", &self.declared_language)
            .finish()
    }
}

/// Runs the server HTML pass on one canonical HTML part.
///
/// Never panics and stays linear in the input for any input (property-tested with time bounds).
pub fn sanitize_html(html: &str, limits: &HtmlLimits) -> SanitizedHtml {
    let scan = prescan(html, limits.max_depth);
    let simplified = if html.len() > limits.max_html_bytes {
        Some(SimplifyReason::Size)
    } else if scan.too_deep {
        Some(SimplifyReason::Depth)
    } else {
        None
    };
    if let Some(reason) = simplified {
        return SanitizedHtml {
            html: None,
            simplified: Some(reason),
            remote_images: Vec::new(),
            report: SanitizeReport::default(),
            text: scan.text,
            declared_language: None,
            hints: Vec::new(),
        };
    }
    let opts = ParseOpts {
        tokenizer: TokenizerOpts::default(),
        tree_builder: TreeBuilderOpts {
            scripting_enabled: false,
            ..TreeBuilderOpts::default()
        },
    };
    let dom = parse_document(RcDom::default(), opts).one(StrTendril::from(html));
    let mut walk = Walk::new(limits);
    walk.run(&dom.document);
    walk.finish()
}

// ---------------------------------------------------------------------------------------------------------------
// Element tables
// ---------------------------------------------------------------------------------------------------------------

/// Elements kept (with filtered attributes).
const ALLOWED: &[&str] = &[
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
];

/// Elements removed together with their content.
const DROPPED: &[&str] = &[
    "script",
    "noscript",
    "template",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "title",
    "meta",
    "link",
    "base",
    "input",
    "button",
    "select",
    "textarea",
    "option",
    "optgroup",
    "datalist",
    "audio",
    "video",
    "source",
    "track",
    "canvas",
    "xmp",
    "plaintext",
    "noembed",
    "noframes",
    "param",
    "map",
    "area",
    "dialog",
    "portal",
    "slot",
    "keygen",
    "image",
    "isindex",
    "menuitem",
    "frameset",
    "math",
    "svg",
];

/// Void elements of the output.
const VOID: &[&str] = &["br", "hr", "img", "wbr", "col"];

/// Elements that start and end a line of extracted text.
const BLOCK: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "caption",
    "center",
    "dd",
    "details",
    "div",
    "dl",
    "dt",
    "figcaption",
    "figure",
    "footer",
    "header",
    "hr",
    "li",
    "main",
    "nav",
    "ol",
    "pre",
    "section",
    "summary",
    "table",
    "tbody",
    "tfoot",
    "thead",
    "tr",
    "ul",
    "form",
    "fieldset",
    "legend",
    "body",
    "html",
    "listing",
];
/// Blocks followed by an empty line.
const PARAGRAPH: &[&str] = &["p", "h1", "h2", "h3", "h4", "h5", "h6"];

/// Attributes kept on any allowed element (values are escaped; `style` is scrubbed).
const GLOBAL_ATTRS: &[&str] = &[
    "align",
    "alt",
    "abbr",
    "bgcolor",
    "border",
    "cellpadding",
    "cellspacing",
    "char",
    "charoff",
    "class",
    "clear",
    "color",
    "colspan",
    "compact",
    "datetime",
    "dir",
    "face",
    "frame",
    "headers",
    "height",
    "hidden",
    "hspace",
    "id",
    "lang",
    "name",
    "noshade",
    "nowrap",
    "reversed",
    "role",
    "rowspan",
    "rules",
    "scope",
    "size",
    "span",
    "start",
    "style",
    "summary",
    "title",
    "translate",
    "type",
    "valign",
    "value",
    "vspace",
    "width",
];
/// URL-bearing attributes that are always removed; their remote values are counted.
const URL_ATTRS: &[&str] = &[
    "background",
    "srcset",
    "poster",
    "lowsrc",
    "dynsrc",
    "longdesc",
    "cite",
    "action",
    "formaction",
    "codebase",
    "data",
    "ping",
    "usemap",
    "manifest",
    "icon",
    "profile",
    "imagesrcset",
];

fn is(set: &[&str], name: &str) -> bool {
    set.contains(&name)
}

// ---------------------------------------------------------------------------------------------------------------
// Text buffer shared by the tree walk and the simplified-mode tokenizer
// ---------------------------------------------------------------------------------------------------------------

#[derive(Default)]
pub(crate) struct TextBuf {
    s: String,
    pending_space: bool,
}

impl TextBuf {
    fn push(&mut self, text: &str, pre: bool) {
        for c in text.chars() {
            let c = if c == '\r' { '\n' } else { c };
            if pre {
                if c == '\n' {
                    self.newline_raw();
                } else if c == '\t' || !c.is_control() {
                    self.flush_space();
                    self.s.push(c);
                }
            } else if c.is_ascii_whitespace() {
                if !self.s.is_empty() && !self.s.ends_with('\n') {
                    self.pending_space = true;
                }
            } else if !c.is_control() && c != '\u{feff}' {
                self.flush_space();
                self.s.push(c);
            }
        }
    }

    fn flush_space(&mut self) {
        if self.pending_space {
            self.s.push(' ');
            self.pending_space = false;
        }
    }

    fn trim_line_end(&mut self) {
        self.pending_space = false;
        let kept = self.s.trim_end_matches([' ', '\t']).len();
        self.s.truncate(kept);
    }

    fn newline_raw(&mut self) {
        self.trim_line_end();
        self.s.push('\n');
    }

    /// Ensures the text ends with at least `n` (≤ 2) line breaks, unless it is empty.
    fn block(&mut self, n: usize) {
        self.trim_line_end();
        if self.s.is_empty() {
            return;
        }
        let have = self.s.len() - self.s.trim_end_matches('\n').len();
        for _ in have..n {
            self.s.push('\n');
        }
    }

    /// `<br>`: one line break, at most one empty line in a row.
    fn line_break(&mut self) {
        self.trim_line_end();
        if self.s.is_empty() {
            return;
        }
        let have = self.s.len() - self.s.trim_end_matches('\n').len();
        if have < 2 {
            self.s.push('\n');
        }
    }

    fn cell_gap(&mut self) {
        if !self.s.is_empty() && !self.s.ends_with(['\n', ' ', '\t']) {
            self.pending_space = true;
        }
    }

    fn len(&self) -> usize {
        self.s.len()
    }

    fn finish(mut self) -> String {
        let kept = self.s.trim_end().len();
        self.s.truncate(kept);
        self.s
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Tokenizer pre-scan: depth bound and simplified text
// ---------------------------------------------------------------------------------------------------------------

/// Elements the tokenizer reads as raw text in HTML content; their content is never visible text. `noscript` is not
/// one: the tree builder runs with scripting off, so its content is markup and counts toward depth (P7.03 fuzz).
fn raw_kind(name: &str) -> Option<TokenSinkResult<()>> {
    Some(match name {
        "script" => TokenSinkResult::RawData(RawKind::ScriptData),
        "style" | "xmp" | "iframe" | "noembed" | "noframes" => {
            TokenSinkResult::RawData(RawKind::Rawtext)
        }
        "title" | "textarea" => TokenSinkResult::RawData(RawKind::Rcdata),
        "plaintext" => TokenSinkResult::Plaintext,
        _ => return None,
    })
}

/// Not counted toward depth: void elements and elements whose end tag is implied.
const SCAN_FLAT: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr", "keygen", "frame", "basefont", "bgsound", "image", "p", "li", "dt", "dd",
    "option", "optgroup", "tr", "td", "th", "tbody", "thead", "tfoot", "colgroup", "caption", "rb",
    "rt", "rtc", "rp", "html", "head", "body",
];
/// How far down the open-element stack an end tag looks for its start tag (keeps the scan linear).
const SCAN_MATCH_WINDOW: usize = 8;
/// HTML integration points (WHATWG tree construction): inside them HTML rules, raw-text elements included, apply again.
const SCAN_INTEGRATION: &[&str] = &[
    "foreignobject",
    "desc",
    "title",
    "mi",
    "mo",
    "mn",
    "ms",
    "mtext",
    "annotation-xml",
];

struct Prescan {
    max_depth: usize,
    stack: RefCell<Vec<LocalName>>,
    too_deep: Cell<bool>,
    skip_until: RefCell<Option<LocalName>>,
    text: RefCell<TextBuf>,
}

impl Prescan {
    /// The nearest open `svg`/`math` is not below an HTML integration point.
    fn in_foreign_content(&self) -> bool {
        self.stack
            .borrow()
            .iter()
            .rev()
            .find_map(|n| {
                let n: &str = n;
                if n == "svg" || n == "math" {
                    Some(true)
                } else if is(SCAN_INTEGRATION, n) {
                    Some(false)
                } else {
                    None
                }
            })
            .unwrap_or(false)
    }
}

impl TokenSink for Prescan {
    type Handle = ();

    fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
        match token {
            Token::TagToken(tag) => {
                let name: &str = &tag.name;
                let mut skip = self.skip_until.borrow_mut();
                if skip.is_some() {
                    if tag.kind == TagKind::EndTag && skip.as_ref() == Some(&tag.name) {
                        *skip = None;
                    }
                    return TokenSinkResult::Continue;
                }
                let mut text = self.text.borrow_mut();
                match tag.kind {
                    TagKind::StartTag => {
                        // In SVG/MathML content `<style>`, `<script>` and `<title>` hold markup, as in the tree
                        // builder; a stale `svg`/`math` left on the approximate stack only over-counts (safe side).
                        if let Some(result) = raw_kind(name).filter(|_| !self.in_foreign_content())
                        {
                            *skip = Some(tag.name.clone());
                            return result;
                        }
                        if name == "br" {
                            text.line_break();
                        } else if is(BLOCK, name) || is(PARAGRAPH, name) {
                            text.block(1);
                        } else if name == "td" || name == "th" {
                            text.cell_gap();
                        }
                        if !tag.self_closing && !is(SCAN_FLAT, name) {
                            let mut stack = self.stack.borrow_mut();
                            stack.push(tag.name.clone());
                            if stack.len() > self.max_depth {
                                self.too_deep.set(true);
                                stack.clear();
                            }
                        }
                    }
                    TagKind::EndTag => {
                        if is(BLOCK, name) || is(PARAGRAPH, name) {
                            text.block(1);
                        }
                        let mut stack = self.stack.borrow_mut();
                        let len = stack.len();
                        if let Some(pos) = stack
                            .iter()
                            .rev()
                            .take(SCAN_MATCH_WINDOW)
                            .position(|n| *n == tag.name)
                        {
                            stack.truncate(len - pos - 1);
                        }
                    }
                }
            }
            Token::CharacterTokens(t) if self.skip_until.borrow().is_none() => {
                self.text.borrow_mut().push(&t, false);
            }
            _ => {}
        }
        TokenSinkResult::Continue
    }
}

struct Scan {
    too_deep: bool,
    text: String,
}

fn prescan(html: &str, max_depth: usize) -> Scan {
    let sink = Prescan {
        max_depth,
        stack: RefCell::new(Vec::new()),
        too_deep: Cell::new(false),
        skip_until: RefCell::new(None),
        text: RefCell::new(TextBuf::default()),
    };
    let tokenizer = Tokenizer::new(sink, TokenizerOpts::default());
    let queue = BufferQueue::default();
    queue.push_back(StrTendril::from(html));
    let _ = tokenizer.feed(&queue);
    tokenizer.end();
    let sink = tokenizer.sink;
    Scan {
        too_deep: sink.too_deep.get(),
        text: sink.text.into_inner().finish(),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Tree walk
// ---------------------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Default)]
struct Ctx {
    hidden: bool,
    pre: bool,
    in_hint: bool,
    /// Emitted element ancestors.
    depth: usize,
}

enum Step {
    Enter(Handle, Ctx),
    Exit {
        close: Option<&'static str>,
        newlines: usize,
        hint: Option<usize>,
    },
}

struct Walk<'l> {
    limits: &'l HtmlLimits,
    out: String,
    text: TextBuf,
    report: SanitizeReport,
    remote_images: Vec<String>,
    declared_language: Option<String>,
    hints: Vec<Hint>,
    stack: Vec<Step>,
}

fn attr<'a>(attrs: &'a [Attribute], name: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|a| a.name.ns.is_empty() && &*a.name.local == name)
        .map(|a| &*a.value)
}

fn escape_text(out: &mut String, text: &str) {
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            c if c.is_control() && c != '\n' && c != '\t' => {}
            c => out.push(c),
        }
    }
}

fn escape_attr(out: &mut String, value: &str) {
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            // A space, not nothing: the CSS scrubber and URL checks saw a token break here, and dropping the
            // character would join `ur\nl(` / `expressi\u{1a}on(` back into a fetching function (P7.03 fuzz).
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
}

fn hint_kind(name: &str, attrs: &[Attribute]) -> Option<HintKind> {
    let class = attr(attrs, "class").unwrap_or("");
    let has_class = |c: &str| class.split_ascii_whitespace().any(|t| t == c);
    let id = attr(attrs, "id").unwrap_or("");
    if id == "divRplyFwdMsg" || id == "appendonsend" {
        Some(HintKind::QuoteFromHere)
    } else if has_class("gmail_signature")
        || has_class("moz-signature")
        || id.eq_ignore_ascii_case("signature")
    {
        Some(HintKind::Signature)
    } else if name == "blockquote"
        || has_class("gmail_quote")
        || has_class("gmail_quote_container")
        || has_class("yahoo_quoted")
        || has_class("moz-cite-prefix")
    {
        Some(HintKind::Quote)
    } else {
        None
    }
}

impl<'l> Walk<'l> {
    fn new(limits: &'l HtmlLimits) -> Self {
        Self {
            limits,
            out: String::new(),
            text: TextBuf::default(),
            report: SanitizeReport::default(),
            remote_images: Vec::new(),
            declared_language: None,
            hints: Vec::new(),
            stack: Vec::new(),
        }
    }

    fn run(&mut self, document: &Handle) {
        self.push_children(document, Ctx::default());
        while let Some(step) = self.stack.pop() {
            match step {
                Step::Enter(node, ctx) => self.enter(&node, ctx),
                Step::Exit {
                    close,
                    newlines,
                    hint,
                } => {
                    if let Some(i) = hint {
                        self.text.trim_line_end();
                        self.hints[i].end = self.text.len();
                    }
                    if let Some(tag) = close {
                        self.out.push_str("</");
                        self.out.push_str(tag);
                        self.out.push('>');
                    }
                    if newlines > 0 {
                        self.text.block(newlines);
                    }
                }
            }
        }
    }

    fn push_children(&mut self, node: &Handle, ctx: Ctx) {
        let children = node.children.borrow();
        for child in children.iter().rev() {
            self.stack.push(Step::Enter(child.clone(), ctx));
        }
    }

    fn enter(&mut self, node: &Handle, ctx: Ctx) {
        match &node.data {
            NodeData::Text { contents } => {
                let t = contents.borrow();
                escape_text(&mut self.out, &t);
                if !ctx.hidden {
                    self.text.push(&t, ctx.pre);
                }
            }
            NodeData::Element { name, attrs, .. } => {
                let attrs = attrs.borrow();
                if &*name.ns != HTML_NS {
                    self.report.removed_elements += 1;
                    return;
                }
                let tag: &str = &name.local;
                self.element(node, tag, &attrs, ctx);
            }
            NodeData::Document => self.push_children(node, ctx),
            _ => {}
        }
    }

    fn element(&mut self, node: &Handle, tag: &str, attrs: &[Attribute], ctx: Ctx) {
        if tag == "style" {
            let mut css_text = String::new();
            for child in node.children.borrow().iter() {
                if let NodeData::Text { contents } = &child.data {
                    css_text.push_str(&contents.borrow());
                }
            }
            let scrub = scrub_css(&css_text, self.limits.max_data_uri_bytes);
            self.report.remote_blocked += scrub.remote;
            self.report.css_removed += scrub.removed;
            if !scrub.css.trim().is_empty() {
                self.out.push_str("<style>");
                self.out.push_str(&scrub.css);
                self.out.push_str("</style>");
            }
            return;
        }
        if is(DROPPED, tag) {
            self.report.removed_elements += 1;
            return;
        }
        if (tag == "html" || tag == "body")
            && let Some(lang) = attr(attrs, "lang").map(str::trim).filter(|l| !l.is_empty())
        {
            self.declared_language = Some(lang.chars().take(35).collect());
        }

        let hidden_attr = attr(attrs, "hidden").is_some();
        let style = attr(attrs, "style").map(|s| scrub_css(s, self.limits.max_data_uri_bytes));
        let hidden =
            ctx.hidden || hidden_attr || style.as_ref().is_some_and(|s| css::hides(&s.css));
        if hidden && !ctx.hidden && tag != "img" {
            self.report.hidden_elements += 1;
        }

        let newlines = if is(PARAGRAPH, tag) {
            2
        } else if is(BLOCK, tag) {
            1
        } else {
            0
        };
        let keep = is(ALLOWED, tag) && ctx.depth < self.limits.max_depth;
        if !is(ALLOWED, tag) && !matches!(tag, "html" | "body" | "head") {
            self.report.removed_elements += 1;
        }

        // Text structure (also for unwrapped elements such as <form> or unknown tags).
        if !hidden {
            if tag == "br" {
                self.text.line_break();
            } else if newlines > 0 {
                self.text.block(newlines);
            } else if tag == "td" || tag == "th" {
                self.text.cell_gap();
            }
        }
        let mut hint = None;
        let mut child_ctx = Ctx {
            hidden,
            pre: ctx.pre || matches!(tag, "pre" | "listing"),
            in_hint: ctx.in_hint,
            depth: ctx.depth + usize::from(keep),
        };
        if !ctx.in_hint
            && !hidden
            && let Some(kind) = hint_kind(tag, attrs)
        {
            self.text.trim_line_end();
            let start = self.text.len();
            self.hints.push(Hint {
                start,
                end: start,
                kind,
            });
            if kind != HintKind::QuoteFromHere {
                hint = Some(self.hints.len() - 1);
                child_ctx.in_hint = true;
            }
        }

        if tag == "img" {
            if keep {
                self.img(attrs, style, hidden);
            }
            return;
        }

        let mut close = None;
        if keep {
            let canonical = ALLOWED.iter().copied().find(|t| *t == tag);
            self.open_tag(tag, attrs, style);
            if tag == "pre" {
                self.out.push('\n');
            }
            if !is(VOID, tag) {
                close = canonical;
            }
        } else if tag == "body" {
            self.wrap_body(attrs, style, &mut close);
        }
        self.stack.push(Step::Exit {
            close,
            newlines: if hidden { 0 } else { newlines },
            hint,
        });
        self.push_children(node, child_ctx);
    }

    /// Body attributes (background colour, inline style, direction) survive on a wrapping `<div>`.
    fn wrap_body(
        &mut self,
        attrs: &[Attribute],
        style: Option<css::CssScrub>,
        close: &mut Option<&'static str>,
    ) {
        if attrs.iter().any(|a| {
            matches!(
                &*a.name.local,
                "bgcolor" | "style" | "dir" | "lang" | "text"
            )
        }) {
            self.open_tag("div", attrs, style);
            *close = Some("div");
        }
    }

    fn open_tag(&mut self, tag: &str, attrs: &[Attribute], style: Option<css::CssScrub>) {
        self.out.push('<');
        self.out.push_str(tag);
        let mut link = LinkClass::Blocked;
        for a in attrs {
            let name: &str = &a.name.local;
            if !a.name.ns.is_empty() {
                self.report.removed_attributes += 1;
                continue;
            }
            if name == "style" {
                if let Some(s) = style.as_ref() {
                    self.report.remote_blocked += s.remote;
                    self.report.css_removed += s.removed;
                    if !s.css.trim().is_empty() {
                        self.push_attr("style", &s.css);
                    }
                }
                continue;
            }
            if name == "href" && tag == "a" {
                let url = norm_url(&a.value);
                link = classify_link(&url);
                if link == LinkClass::Blocked {
                    self.report.blocked_links += 1;
                    self.report.removed_attributes += 1;
                } else {
                    self.push_attr("href", &url);
                }
                continue;
            }
            if name == "text" && tag == "div" {
                // <body text="…"> is the default text colour.
                self.push_attr("color", &a.value);
                continue;
            }
            if is(GLOBAL_ATTRS, name) || (name.starts_with("aria-") && name.len() > 5) {
                self.push_attr(name, &a.value);
                continue;
            }
            self.report.removed_attributes += 1;
            if is(URL_ATTRS, name) && self.mentions_remote(&a.value) {
                self.report.remote_blocked += 1;
            }
        }
        if matches!(link, LinkClass::Http | LinkClass::Mailto) {
            self.push_attr("rel", "noopener noreferrer");
            self.push_attr("target", "_blank");
        }
        self.out.push('>');
    }

    fn mentions_remote(&self, value: &str) -> bool {
        value.split([',', ' ']).any(|candidate| {
            matches!(
                classify_resource(&norm_url(candidate), self.limits.max_data_uri_bytes),
                ResourceClass::Remote | ResourceClass::RemoteMalformed
            )
        })
    }

    fn push_attr(&mut self, name: &str, value: &str) {
        self.out.push(' ');
        self.out.push_str(name);
        self.out.push_str("=\"");
        escape_attr(&mut self.out, value);
        self.out.push('"');
    }

    fn img(&mut self, attrs: &[Attribute], style: Option<css::CssScrub>, hidden: bool) {
        let src = attr(attrs, "src").map(norm_url);
        let class = src
            .as_deref()
            .map(|s| classify_resource(s, self.limits.max_data_uri_bytes));
        let tiny = |dim: &str| {
            let from_attr = attr(attrs, dim).and_then(css::leading_number);
            let from_css = style.as_ref().and_then(|s| css::css_dimension(&s.css, dim));
            from_attr.into_iter().chain(from_css).any(|v| v <= 2)
        };
        let remote = matches!(
            class,
            Some(ResourceClass::Remote | ResourceClass::RemoteMalformed)
        );
        if remote && (hidden || tiny("width") || tiny("height")) {
            self.report.tracking_pixels += 1;
            self.report.removed_elements += 1;
            return;
        }
        let kept: Vec<Attribute> = attrs
            .iter()
            .filter(|a| &*a.name.local != "src")
            .cloned()
            .collect();
        self.open_tag("img", &kept, style);
        self.out.pop(); // reopen the tag to add the source or placeholder
        match (class, src) {
            (Some(ResourceClass::Remote), Some(url)) => {
                let url = if url.starts_with("//") {
                    format!("https:{url}")
                } else {
                    url
                };
                let index = self.remote_images.len().to_string();
                self.remote_images.push(url);
                self.report.remote_images += 1;
                self.push_attr("data-towhom-remote", &index);
            }
            (Some(ResourceClass::RemoteMalformed), _) => {
                self.report.remote_blocked += 1;
                self.report.removed_attributes += 1;
            }
            (Some(ResourceClass::Cid | ResourceClass::DataImage), Some(url)) => {
                self.push_attr("src", &url);
            }
            (Some(_), _) => self.report.removed_attributes += 1,
            (None, _) => {}
        }
        self.out.push('>');
    }

    fn finish(self) -> SanitizedHtml {
        let text = self.text.finish();
        let len = text.len();
        let hints = self
            .hints
            .into_iter()
            .map(|h| Hint {
                start: h.start.min(len),
                end: if h.kind == HintKind::QuoteFromHere {
                    len
                } else {
                    h.end.min(len)
                },
                kind: h.kind,
            })
            .filter(|h| h.end > h.start)
            .collect();
        SanitizedHtml {
            html: Some(self.out),
            simplified: None,
            remote_images: self.remote_images,
            report: self.report,
            text,
            declared_language: self.declared_language,
            hints,
        }
    }
}

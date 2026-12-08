# SPDX-License-Identifier: AGPL-3.0-only
"""Deterministic serialized state (blueprint §10.3) for a corpus record: header facts + clean text.

Feature extraction only: it decides nothing. HTML-only mail is turned into text with the standard library
parser (scripts and styles dropped). Long bodies keep head + tail so a candidate's token budget sees both ends.
The spike has no user context (no reply history, no VIP flags), so the [USER CONTEXT] line is fixed "unknown".
"""
import html.parser
import re

MAX_BODY_CHARS = 1600
HEAD_CHARS, TAIL_CHARS = 1100, 400
ELLIPSIS = " [...] "


class _Text(html.parser.HTMLParser):
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "table", "section"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self._skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self._skip += 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self._skip:
            self._skip -= 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self._skip:
            self.parts.append(data)


def html_to_text(markup):
    p = _Text()
    p.feed(markup)
    p.close()
    lines = [re.sub(r"[ \t\r\f\v]+", " ", line).strip() for line in "".join(p.parts).split("\n")]
    return "\n".join(line for line in lines if line)


def clean_body(rec):
    text = rec.get("body_text") or ""
    if not text and rec.get("body_html"):
        text = html_to_text(rec["body_html"])
    text = re.sub(r"\n{3,}", "\n\n", text.strip())
    if len(text) > MAX_BODY_CHARS:
        text = text[:HEAD_CHARS].rstrip() + ELLIPSIS + text[-TAIL_CHARS:].lstrip()
    return text


def _yn(v):
    return "yes" if v else "no"


def serialize(rec):
    h = rec["headers"]
    return "\n".join([
        f"[HEADERS] list_unsubscribe: {_yn(h['list_unsubscribe'])} | list_id: {_yn(h['list_id'])} | "
        f"auto_submitted: {_yn(h['auto_submitted'])} | precedence: {h['precedence'] or 'none'} | "
        f"from_domain: {h['from_domain']} | reply_to_differs: {_yn(h['reply_to_differs'])}",
        "[USER CONTEXT] unknown",
        f"[SUBJECT] {rec['subject']}",
        f"[BODY] {clean_body(rec)}",
    ])

// SPDX-License-Identifier: AGPL-3.0-only
// Rich text drafts (P12.20, ADR-0004, docs/product/ux.md "Compose"): the pieces around the Lexical editor that need no
// editor (src/composer/lexicalEditor.ts is the editor, loaded as its own chunk only when the user writes rich text).
//   * The editable document holds only the user's text: the signature and the quoted history are appended when the
//     draft is saved (`composeHtml`), each in a block of its own class, and split off again when a saved draft is
//     reopened (`splitComposed`), so quoted history is never part of the editable document.
//   * The plain-text alternative is derived from the HTML (`htmlToText`): one line per block, list items marked,
//     quotes prefixed with "> ", a link's address after its text, an image as its alt text.
//   * Outgoing HTML gives every block without `dir` a `dir="auto"` (paste.ts `outgoingHtml`); inline images stay
//     `cid:` references and only the referenced parts go with the draft (paste.ts `inlineForSend`).
// All functions parse with DOMParser and run on the main thread (the store Worker never parses HTML).
import { outgoingHtml } from './paste';

/** Class of the signature block in a composed rich draft. */
export const SIGNATURE_CLASS = 'towhom-signature';
/** Class of the quoted history block in a composed rich draft. */
export const QUOTE_CLASS = 'towhom-quote';

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Plain text as editor HTML: one paragraph per line (empty lines kept as empty paragraphs). */
export function textToHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return lines.map((l) => (l ? `<p dir="auto">${escapeHtml(l)}</p>` : '<p dir="auto"><br></p>')).join('');
}

/** Lines of text as one block's HTML (line breaks as <br>). */
function linesHtml(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map(escapeHtml).join('<br>');
}

const BLOCK = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'pre', 'ul', 'ol']);

/** The plain-text alternative of rich HTML. */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const lines: string[] = [];
  let cur = '';
  const flush = (prefix: string, force = false) => {
    if (cur || force) lines.push(prefix + cur);
    cur = '';
  };
  const walk = (node: Node, prefix: string): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? '').replace(/[\u200b\ufeff]/g, '');
      if (!node.parentElement?.closest('pre')) {
        cur += text.replace(/[\r\n]+/g, ' ');
        return;
      }
      const parts = text.replace(/\r\n?/g, '\n').split('\n');
      parts.forEach((t, i) => {
        if (i) flush(prefix, true);
        cur += t;
      });
      return;
    }
    if (!(node instanceof Element)) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') return flush(prefix, true);
    if (tag === 'img') {
      const alt = node.getAttribute('alt')?.trim();
      if (alt) cur += `[${alt}]`;
      return;
    }
    if (tag === 'hr') {
      flush(prefix);
      lines.push(`${prefix}----`);
      return;
    }
    // The composer's own quoted history is already quoted plain text (reply.ts quotedHistory): no second prefix.
    const inner = tag === 'blockquote' && !node.classList.contains(QUOTE_CLASS) ? `${prefix}> ` : prefix;
    if (BLOCK.has(tag)) flush(prefix);
    if (tag === 'li') {
      const list = node.parentElement;
      const n = list?.tagName.toLowerCase() === 'ol' ? Array.from(list.children).indexOf(node) + 1 : 0;
      cur += n ? `${n}. ` : '- ';
    }
    for (const c of Array.from(node.childNodes)) walk(c, inner);
    if (tag === 'a') {
      const href = node.getAttribute('href') ?? '';
      const label = (node.textContent ?? '').trim();
      const shown = href.replace(/^mailto:/i, '');
      if (href && !href.startsWith('#') && label !== shown && label !== href) cur += ` <${shown}>`;
    }
    if (BLOCK.has(tag)) flush(inner);
  };
  for (const c of Array.from(doc.body.childNodes)) walk(c, '');
  flush('');
  // Trailing spaces go, except the signature separator "-- " (RFC 3676 §4.3).
  const out = lines.map((l) => (l === '-- ' ? l : l.replace(/\s+$/, '')));
  while (out.length && out[out.length - 1] === '') out.pop();
  while (out.length && out[0] === '') out.shift();
  return out.join('\n');
}

/**
 * The HTML a rich draft saves: the editable document, then the signature (after the "-- " separator) and the quoted
 * history, each in its own block outside the document; every block without `dir` gets `dir="auto"`.
 */
export function composeHtml(p: { html: string; signature?: string; quote?: string }): string {
  let out = p.html;
  const sig = (p.signature ?? '').trim();
  if (sig) out += `<div class="${SIGNATURE_CLASS}" dir="auto">-- <br>${linesHtml(sig)}</div>`;
  const quote = (p.quote ?? '').replace(/\s+$/, '');
  if (quote) out += `<blockquote class="${QUOTE_CLASS}" dir="auto">${linesHtml(quote)}</blockquote>`;
  return outgoingHtml(out);
}

/**
 * A saved rich draft split again: the editable document (`html`) and what followed it — the signature and the quoted
 * history (`tail`, HTML, kept as saved and appended again on the next save).
 */
export function splitComposed(composed: string): { html: string; tail: string } {
  const doc = new DOMParser().parseFromString(`<body>${composed}</body>`, 'text/html');
  const nodes = Array.from(doc.body.childNodes);
  const at = nodes.findIndex((n) => n instanceof Element && (n.classList.contains(SIGNATURE_CLASS) || n.classList.contains(QUOTE_CLASS)));
  if (at < 0) return { html: doc.body.innerHTML, tail: '' };
  const box = (list: Node[]) => {
    const d = doc.createElement('div');
    for (const n of list) d.appendChild(n);
    return d.innerHTML;
  };
  return { html: box(nodes.slice(0, at)), tail: box(nodes.slice(at)) };
}

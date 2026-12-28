// SPDX-License-Identifier: AGPL-3.0-only
// Quoted history split (P11.03, UX-03, ADR-0003 step 4): the reader shows the new part of a message and keeps the
// quoted history collapsed in its own sandboxed frame. The markers mirror the server segmentation
// (backend/crates/mime: html.rs hint_kind, segment.rs): Outlook `#divRplyFwdMsg` / `#appendonsend`, Gmail
// `.gmail_quote(_container)`, Yahoo `.yahoo_quoted`, Thunderbird `.moz-cite-prefix`, `blockquote[type=cite]`; in text,
// an "Original message" banner, or an attribution line ("On … wrote:", "… tarihinde … yazdı:") followed by a trailing
// block of `>` lines. The split never changes a sentence: the two parts together hold the whole message, and each part
// goes through the full sanitizer (sanitize.ts) on its own. Over-limit HTML is not split (it opens simplified anyway).
import { MAX_HTML_BYTES } from './policy';

export interface SplitBody {
  kind: 'html' | 'text';
  content: string;
  inline?: Readonly<Record<string, string>>;
}

export interface QuoteSplit<B extends SplitBody> {
  main: B;
  /** The collapsed quoted history, or null when the message has none (or no new part to show before it). */
  quoted: B | null;
}

/** Elements that start the quoted history; everything from the first one on is quoted. */
export const HTML_QUOTE_SELECTOR = [
  '#divRplyFwdMsg', '#appendonsend', '.gmail_quote_container', '.gmail_quote', '.yahoo_quoted', '.moz-cite-prefix',
  'blockquote[type="cite" i]',
].join(', ');

const ORIGINAL_BANNERS = new Set(['original message', 'orijinal ileti', 'özgün ileti', 'orijinal mesaj', "message d'origine"]);
const ATTRIBUTION_ENDS = ['wrote:', 'yazdı:', 'a écrit :', 'a écrit:', 'schrieb:'];

// Locale-neutral lower case; the combining dot left by "İ" → "i̇" is dropped so "Orijinal İleti" matches.
const lower = (s: string) => s.toLocaleLowerCase('en-US').replace(/\u0307/g, '').trim();
const isQuoteLine = (l: string) => l.trimStart().startsWith('>');
const isBlank = (l: string) => l.trim() === '';

function isOriginalBanner(line: string): boolean {
  if (!line.trimStart().startsWith('--')) return false;
  return ORIGINAL_BANNERS.has(lower(line).replace(/^[-\s]+|[-\s]+$/g, ''));
}

const FORWARD_BANNERS = new Set([
  'forwarded message', 'begin forwarded message:', 'iletilen mesaj', 'iletilen ileti', 'yönlendirilen ileti', 'yönlendirilmiş ileti',
  'yönlendirilen mesaj', 'yönlendirilmiş mesaj', 'message transféré', 'weitergeleitete nachricht',
]);

/** The line above a forwarded message, as the server segmentation knows it. */
export function isForwardBanner(line: string): boolean {
  return FORWARD_BANNERS.has(lower(line).replace(/^[-\s]+|[-\s]+$/g, ''));
}

/** A line like "On … wrote:". */
export function isAttribution(line: string): boolean {
  const l = lower(line);
  return l.length > 0 && l.length < 400 && ATTRIBUTION_ENDS.some((e) => l.endsWith(e));
}

/** Index of the first quoted line in a text body, or -1. */
export function textQuoteStart(lines: readonly string[]): number {
  const banner = lines.findIndex(isOriginalBanner);
  if (banner >= 0) return banner;
  // A trailing block of `>` lines (blank lines allowed inside), optionally preceded by its attribution line(s).
  let end = lines.length - 1;
  while (end >= 0 && isBlank(lines[end] ?? '')) end--;
  if (end < 0 || !isQuoteLine(lines[end] ?? '')) return -1;
  let start = end;
  while (start > 0 && (isQuoteLine(lines[start - 1] ?? '') || isBlank(lines[start - 1] ?? ''))) start--;
  while (start < end && isBlank(lines[start] ?? '')) start++;
  let prev = start - 1;
  while (prev >= 0 && isBlank(lines[prev] ?? '')) prev--;
  if (prev >= 0 && isAttribution(lines[prev] ?? '')) {
    start = prev;
    // A two-line attribution ("On …,\n… wrote:").
    const before = lines[prev - 1];
    if (before !== undefined && !lower(lines[prev] ?? '').startsWith('on ') && lower(before).startsWith('on ')) start = prev - 1;
  }
  return start;
}

function splitText<B extends SplitBody>(body: B): QuoteSplit<B> {
  const lines = body.content.split(/\r?\n/);
  const at = textQuoteStart(lines);
  if (at <= 0) return { main: body, quoted: null };
  const main = lines.slice(0, at).join('\n');
  const quoted = lines.slice(at).join('\n');
  if (main.trim() === '' || quoted.trim() === '') return { main: body, quoted: null };
  return { main: { ...body, content: main.replace(/\s+$/, '') }, quoted: { ...body, content: quoted } };
}

function splitHtml<B extends SplitBody>(body: B, parser: DOMParser): QuoteSplit<B> {
  if (new TextEncoder().encode(body.content).length > MAX_HTML_BYTES) return { main: body, quoted: null };
  // An inert parse: a DOMParser document runs no script and loads nothing; both parts are sanitized afterwards.
  const doc = parser.parseFromString(body.content, 'text/html');
  const first = doc.body?.querySelector(HTML_QUOTE_SELECTOR);
  if (!first) return { main: body, quoted: null };
  const holder = doc.createElement('div');
  // Move the marker and everything after it (at its level and at every ancestor level up to <body>) into the quote.
  const moved: Node[] = [];
  for (let node: Node | null = first; node && node !== doc.body; node = node.parentNode) {
    const after: Node[] = [];
    for (let s = node.nextSibling; s; s = s.nextSibling) after.push(s);
    if (node === first) moved.push(node);
    moved.push(...after);
  }
  for (const n of moved) holder.append(n);
  const mainText = (doc.body.textContent ?? '').trim();
  const hasMedia = doc.body.querySelector('img') !== null;
  if (mainText === '' && !hasMedia) return { main: body, quoted: null };
  return { main: { ...body, content: doc.body.innerHTML }, quoted: { ...body, content: holder.innerHTML } };
}

/** Splits a body into its new part and its collapsed quoted history. */
export function splitQuoted<B extends SplitBody>(body: B, parser: DOMParser): QuoteSplit<B> {
  return body.kind === 'text' ? splitText(body) : splitHtml(body, parser);
}

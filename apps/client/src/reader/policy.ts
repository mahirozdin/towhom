// SPDX-License-Identifier: AGPL-3.0-only
// Reader policy (P6.07, ADR-0003): the pure, DOM-free parts of the HTML reader pipeline, carried over from the G-03
// spike (spikes/G-01/src/reader/policy.ts, docs/benchmarks/g03-reader.md) with its binding decisions:
//   - URL policy: links keep only http(s)/mailto/#fragment; resources load only from cid: (inline parts) and small
//     raster data: images; remote resources are blocked by default and counted (only the backend image proxy may
//     ever load them, on user action — not wired yet);
//   - CSS scrubber: no stylesheet or style attribute may fetch (url(), @import, image-set(), legacy expression());
//   - bounds: HTML larger than MAX_HTML_BYTES or deeper than MAX_DEPTH opens in the simplified text mode (the
//     blueprint fallback "stricter simplification mode + open original"); bounds run before the sanitizer.
// The client lint keeps raw network APIs out of this module; it only rewrites strings.

/** Bounds (G-03 design values, not measured limits). */
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_DEPTH = 128;
export const MAX_DATA_URI_BYTES = 256 * 1024;
export const SIMPLIFIED_MAX_CHARS = 256 * 1024;

/** CSP of the reader document (meta tag in the srcdoc; the iframe is also sandboxed without allow-scripts). */
export const READER_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";
/** iframe sandbox: no scripts, forms, popups or top navigation; same origin only so the host can size the frame
 *  and intercept link clicks (nothing inside can run script to use it). */
export const READER_SANDBOX = 'allow-same-origin';

// Browsers drop ASCII tab/newline anywhere in a URL and leading/trailing C0 controls and spaces.
// eslint-disable-next-line no-control-regex -- C0 controls are exactly what the URL normalizer strips
const normUrl = (u: string) => u.replace(/[\t\n\r]/g, '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');

export type LinkClass = 'http' | 'mailto' | 'fragment' | 'blocked';
export function classifyLinkUrl(raw: string): LinkClass {
  const u = normUrl(String(raw ?? ''));
  if (/^https?:\/\/[^/]/i.test(u)) return 'http';
  if (/^mailto:/i.test(u)) return 'mailto';
  if (/^#/.test(u)) return 'fragment';
  return 'blocked';
}

export type ResourceClass = 'remote' | 'cid' | 'data-image' | 'blocked';
export function classifyResourceUrl(raw: string): ResourceClass {
  const u = normUrl(String(raw ?? ''));
  if (/^(https?:)?\/\/[^/]/i.test(u)) return 'remote';
  if (/^cid:./i.test(u)) return 'cid';
  if (/^data:image\/(png|gif|jpe?g|webp)[;,]/i.test(u)) return u.length <= MAX_DATA_URI_BYTES ? 'data-image' : 'blocked';
  return 'blocked';
}

/** Decodes CSS once, as the browser's tokenizer does (CSS Syntax Level 3 escapes: `\75`, `\000075 `, `\U`), and drops
 *  comments, so obfuscated url(/@import are seen by the scanner. One pass, left to right: `\\75` is a literal
 *  backslash and `75`, never `u`. A decoded backslash is re-escaped (`\5c `) and a backslash before a newline is
 *  dropped, so the emitted text never holds an escape the browser could decode into a new token. */
function decodeCss(css: string): string {
  return css.replace(/\/\*[\s\S]*?(?:\*\/|$)|\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([\s\S]))?/g,
    (m, hex?: string, nl?: string, ch?: string) => {
      if (m.startsWith('/*') || nl !== undefined) return '';
      let c = ch ?? '\uFFFD';
      if (hex !== undefined) {
        const cp = parseInt(hex, 16);
        c = cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '\uFFFD' : String.fromCodePoint(cp);
      }
      return c === '\\' ? '\\5c ' : c;
    });
}

const FETCHING_FUNC = /(^|[^\w-])(-webkit-image-set|image-set|cross-fade|image|element|src|expression|paint)\s*\(/i;
// A fetching function takes the rest of its declaration with it (the value can hold bare URL strings).
const FETCHING_DECL = /(^|[^\w-])(-webkit-image-set|image-set|cross-fade|image|element|src|expression|paint)\s*\([^;}]*/gi;

export interface CssScrub { css: string; remote: number; removed: number }
/** Removes everything in CSS that could fetch or execute; counts remote references (blocked) and other removals. */
export function scrubCss(input: string): CssScrub {
  let remote = 0, removed = 0;
  let css = /[\\]|\/\*/.test(input) ? decodeCss(input) : input;
  css = css.replace(/@import\s+(url\(\s*)?(["']?)([^"')\s;]*)\2\s*\)?[^;]*;?/gi, (_m, _u, _q, url: string) => {
    if (classifyResourceUrl(url) === 'remote') remote++; else removed++;
    return '';
  });
  css = css.replace(/@import/gi, () => { removed++; return '@x-blocked'; });
  css = css.replace(FETCHING_DECL, (_m, pre: string) => { removed++; return `${pre}none`; });
  // Kept raster data: url() tokens are parked behind a NUL placeholder so the catch-all below never sees them.
  css = css.replace(/\0/g, '');
  const kept: string[] = [];
  css = css.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi, (m, _q, url: string) => {
    const c = classifyResourceUrl(url);
    if (c === 'data-image') { kept.push(m); return `\0${kept.length - 1}\0`; }
    if (c === 'remote') remote++; else removed++;
    return 'none';
  });
  // A url( that did not parse as a whole token (unbalanced quotes, newline) is neutralised too.
  css = css.replace(/url\s*\(/gi, () => { removed++; return 'x-blocked('; });
  css = css.replace(/(-moz-binding|behavior)\s*:/gi, () => { removed++; return 'x-blocked:'; });
  css = css.replace(/\0(\d+)\0/g, (_m, i: string) => kept[Number(i)] ?? '');
  return { css, remote, removed };
}

/** Violations a scrubbed stylesheet must never contain (used by the fuzz audit). */
export function auditCss(input: string): string[] {
  const css = decodeCss(input);
  const out: string[] = [];
  if (/@import/i.test(css)) out.push('css-import');
  for (const m of css.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)) if (classifyResourceUrl(m[2] ?? '') !== 'data-image') out.push('css-url');
  if (FETCHING_FUNC.test(css)) out.push('css-fetching-function');
  if (/-moz-binding|behavior\s*:/i.test(css)) out.push('css-binding');
  return out;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decodeEntities = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e: string) => {
  if (e[0] === '#') {
    const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '�';
  }
  return ENTITIES[e.toLowerCase()] ?? m;
});

/** Simplified mode: bounded, regex-only text extraction (never builds a DOM from oversized input). */
export function simplifyText(html: string, maxChars = SIMPLIFIED_MAX_CHARS): string {
  const text = html
    .replace(/<(style|script|head|title|xmp|template)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ')
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
    .replace(/<\/?(p|div|br|tr|li|h[1-6]|table|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>?/g, '');
  return decodeEntities(text).replace(/[ \t\f\v\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim().slice(0, maxChars);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** More addresses than this in one text stay text: every link costs the sanitizer and the layout time. */
export const MAX_TEXT_LINKS = 1000;
const MAX_URL_CHARS = 8192;
// An address ends at white space, a quote, a pointed bracket (a Turkish ending follows an apostrophe: "…example'ten") and at
// a character nobody sees or that turns the direction of the text around.
const URL_RUN = /[^\s<>"'`\u2018-\u201F\u00AB\u00BB\u3000-\u3002\u300C-\u300F\uFF08\uFF09\uFF0C\p{Cc}\p{Cf}]*/uy;
const DOMAIN_RUN = /[\p{L}\p{M}\p{N}.-]*/uy;
const WORD = /[\p{L}\p{M}\p{N}]/u;
// A straight apostrophe between two characters belongs to the name (o'neil@…, P22.43); one at its start is a quotation mark.
const LOCAL = /[\p{L}\p{M}\p{N}._+-]+(?:'[\p{L}\p{M}\p{N}._+-]+)*$/u;
// The name goes on before what LOCAL took (o’neil@…, o''neil@…): what is left is the address of somebody else.
const CUT_NAME = /[\p{L}\p{M}\p{N}_+]['`\u00B4\u2018\u2019\uFF07]+$/u;
const DOMAIN = /^(?:[\p{L}\p{N}][\p{L}\p{M}\p{N}-]*\.)+(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]+)$/iu;
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

const runAt = (re: RegExp, text: string, at: number) => {
  re.lastIndex = at;
  return re.exec(text)?.[0] ?? '';
};

/** Without the punctuation of the sentence around it; a closing bracket stays when the address opened it. */
function trimUrl(url: string): string {
  const open: Record<string, number> = {};
  for (const c of url) if ('()[]{}'.includes(c)) open[c] = (open[c] ?? 0) + 1;
  let end = url.length;
  for (; end > 0; end--) {
    const c = url[end - 1] as string;
    const opener = CLOSERS[c];
    if (opener !== undefined) {
      if ((open[c] ?? 0) <= (open[opener] ?? 0)) break;
      open[c] = (open[c] ?? 0) - 1;
    } else if (!'.,;:!?*…'.includes(c)) break;
  }
  return url.slice(0, end);
}

interface TextLink { start: number; end: number; href: string }

/** The web and mail addresses of a text, in order. One pass, in time that grows with the length of the text only. */
function textLinks(text: string): TextLink[] {
  const out: TextLink[] = [];
  let from = 0; // nothing before it may be part of the next address
  const next = /https?:\/\/|@/gi;
  for (let m = next.exec(text); m && out.length < MAX_TEXT_LINKS; m = next.exec(text)) {
    if (m[0] === '@') {
      const domain = runAt(DOMAIN_RUN, text, m.index + 1);
      const end = m.index + 1 + domain.length;
      const local = LOCAL.exec(text.slice(Math.max(from, m.index - 65), m.index))?.[0].replace(/^[.'-]+/, '') ?? '';
      const name = domain.replace(/[.-]{1,8}$/, '');
      const start = m.index - local.length;
      from = end;
      if (local === '' || local.length > 64 || local.endsWith('.') || name.length > 253 || text[end] === '@' || !DOMAIN.test(name)) continue;
      if (CUT_NAME.test(text.slice(Math.max(0, start - 65), start))) continue;
      out.push({ start, end: m.index + 1 + name.length, href: `mailto:${local}@${name}` });
    } else {
      const run = runAt(URL_RUN, text, m.index);
      from = next.lastIndex = m.index + run.length;
      if (run.length > MAX_URL_CHARS || (m.index > 0 && WORD.test(text[m.index - 1] as string))) continue;
      const href = trimUrl(run);
      if (!/^https?:\/\/[\p{L}\p{N}[]/iu.test(href) || classifyLinkUrl(href) !== 'http') continue;
      out.push({ start: m.index, end: m.index + href.length, href });
    }
  }
  return out;
}

/**
 * text/plain (and simplified text) → one escaped pre-wrap block; each paragraph has the direction of its own text (P22.31).
 * `links`: web and mail addresses become links. Every part is escaped by itself, and the block goes through the sanitizer
 * like any mail; a simplified copy does not, so it gets none.
 */
export function textToHtml(text: string, links = false): string {
  let html = '';
  let at = 0;
  for (const { start, end, href } of links ? textLinks(text) : []) {
    html += `${esc(text.slice(at, start))}<a href="${esc(href)}">${esc(text.slice(start, end))}</a>`;
    at = end;
  }
  return `<pre style="white-space: pre-wrap; font: inherit; margin: 0; unicode-bidi: plaintext; text-align: start">${html}${esc(text.slice(at))}</pre>`;
}

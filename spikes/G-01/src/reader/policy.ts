// SPDX-License-Identifier: AGPL-3.0-only
// G-03 (P1.06) reader policy: the pure, DOM-free parts of the HTML reader pipeline (ADR-0003). Runs in the
// browser (sanitize.ts) and under Node (scripts/g03-reader-units.mjs).
//   - URL policy: links keep only http(s)/mailto/#fragment; resources load only from cid: (inline parts) and
//     small raster data: images; remote resources are blocked by default and counted (the backend proxy path
//     is the only way they ever load, on user action — not part of this spike).
//   - CSS scrubber: no stylesheet or style attribute may fetch (url(), @import, image-set(), legacy expression()).
//   - Bounds: HTML larger than MAX_HTML_BYTES or deeper than MAX_DEPTH falls back to the simplified text mode
//     (the blueprint fallback: "stricter simplification mode + open original").
//   - Fuzz generator for the sanitizer smoke run.

/** Bounds (design values of this spike, not measured limits). */
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_DEPTH = 128;
export const MAX_DATA_URI_BYTES = 256 * 1024;
export const SIMPLIFIED_MAX_CHARS = 256 * 1024;
/** Fuzz smoke size and seed (one seeded run per engine). */
export const FUZZ_CASES = 2000;
export const FUZZ_SEED = 20261208;

/** CSP of the reader document (meta tag in the srcdoc; the iframe is also sandboxed without allow-scripts). */
export const READER_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";
/** iframe sandbox: no scripts, forms, popups or top navigation; same origin only so the host can size the frame
 *  and intercept link clicks (nothing inside can run script to use it). */
export const READER_SANDBOX = 'allow-same-origin';

// Browsers drop ASCII tab/newline anywhere in a URL and leading/trailing C0 controls and spaces.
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

/** Decodes CSS escapes (\75 or \u) and drops comments so obfuscated url(/@import are seen by the scanner. */
function decodeCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?(\*\/|$)/g, '')
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?/g, (_, h: string) => {
      const cp = parseInt(h, 16);
      return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '�' : String.fromCodePoint(cp);
    })
    .replace(/\\([^\n0-9a-fA-F])/g, '$1');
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
  css = css.replace(/\0(\d+)\0/g, (_m, i: string) => kept[Number(i)]);
  return { css, remote, removed };
}

/** Violations a scrubbed stylesheet must never contain (used by the fuzz audit). */
export function auditCss(input: string): string[] {
  const css = decodeCss(input);
  const out: string[] = [];
  if (/@import/i.test(css)) out.push('css-import');
  for (const m of css.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)) if (classifyResourceUrl(m[2]) !== 'data-image') out.push('css-url');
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
/** text/plain (and simplified text) → one escaped pre-wrap block. */
export function textToHtml(text: string): string {
  return `<pre style="white-space: pre-wrap; font: inherit; margin: 0">${esc(text)}</pre>`;
}

/** Fills spike placeholders: {{R}} numbered remote URL, {{B}} beacon, {{BASE}} beacon directory, {{S}} JS signal. */
export function materialize(html: string, o: { base: string; layer: string; id: string }): string {
  let n = 0;
  const dir = `${o.base.replace(/\/$/, '')}/g03-beacon/${o.layer}/`;
  return html
    .replace(/\{\{R\}\}/g, () => `${dir}${o.id}-${++n}`)
    .replace(/\{\{BASE\}\}/g, dir)
    .replace(/\{\{B\}\}/g, `${dir}${o.id}`)
    .replace(/\{\{S\}\}/g, `parent.__g03sig('${o.layer}','${o.id}')`);
}

/** 32-bit FNV-1a over UTF-16 code units (snapshot hash; not cryptographic). */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

// ── Fuzz generator ─────────────────────────────────────────────────────────────────────────────────────────
function mulberry32(a: number) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SCHEMES = ['javascript:', 'JaVaScRiPt:', 'jav&#x09;ascript:', 'jav\nascript:', '&#106;avascript:', ' javascript:', 'vbscript:',
  'data:text/html,', 'data:image/svg+xml,', 'http://f.example/', '//f.example/', 'cid:x', 'https://f.example/', 'mailto:a@b.example'];
const TAGS = ['p', 'div', 'span', 'a', 'img', 'table', 'td', 'b', 'svg', 'math', 'style', 'script', 'iframe', 'object', 'embed', 'form',
  'input', 'button', 'base', 'link', 'meta', 'video', 'source', 'template', 'noscript', 'xmp', 'textarea', 'title', 'select', 'details',
  'mglyph', 'mtext', 'foreignObject', 'desc', 'frameset', 'isindex', 'keygen', 'marquee', 'portal'];
const EVENTS = ['onerror', 'onload', 'onclick', 'onmouseover', 'ontoggle', 'onfocus', 'onanimationstart', 'OnErRoR', 'onbegin'];
const URL_ATTRS = ['href', 'src', 'srcset', 'background', 'poster', 'action', 'formaction', 'xlink:href', 'data', 'ping', 'lowsrc', 'dynsrc'];
const CSS = ['background:url(http://f.example/a)', 'background:\\75 rl(//f.example/b)', '@import "http://f.example/c.css";',
  'background-image:image-set("http://f.example/d" 1x)', 'width:expression(alert(1))', '-moz-binding:url(http://f.example/e#x)',
  'behavior:url(f.htc)', 'background:u/**/rl(http://f.example/g)', 'font-family:"\\22 ;}<\\/style><img src=x onerror=1>"',
  'list-style:url(\'http://f.example/h\')', 'cursor:url(http://f.example/i),auto', 'color:red'];
const MXSS = [
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  '<svg><style><img src=x onerror=alert(1)></style></svg>',
  '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
  '<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>',
  '<svg></p><style><a id="</style><img src=1 onerror=alert(1)>">',
  '<template><img src=x onerror=alert(1)></template>',
  '<xmp><img src=x onerror=alert(1)></xmp>',
  '<!--><img src=x onerror=alert(1)>-->',
  '<![CDATA[><img src=x onerror=alert(1)>]]>',
  '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  '<a href="javascript&colon;alert(1)">x</a>',
  '<img src="x` `<script>alert(1)</script>"` `>',
];
const TEXT = ['Merhaba dünya İıŞşĞğ', '東京 会議', 'مرحبا', 'שלום', '\u0000', '‮', '&lt;script&gt;', '&#0;', '<', '>', '"', "'", '\ud800'];

export const FUZZ_FAMILIES = ['scheme', 'event-attr', 'url-attr', 'css-attr', 'css-block', 'mxss', 'nesting', 'unicode', 'unclosed', 'meta-tags',
  'entity-obfuscation', 'size'] as const;

export interface FuzzCase { html: string; families: string[] }
/** Deterministic random HTML for case i of a seeded run; families lists the attack families it contains. */
export function fuzzCase(seed: number, i: number): FuzzCase {
  const r = mulberry32((seed * 1_000_003) ^ (i * 2_654_435_761));
  const pick = <T,>(a: readonly T[]) => a[Math.floor(r() * a.length)];
  const fam = new Set<string>();
  const parts: string[] = [];
  const pieces = 1 + Math.floor(r() * 10);
  for (let k = 0; k < pieces; k++) {
    const kind = Math.floor(r() * 9);
    if (kind === 0) { parts.push(pick(MXSS)); fam.add('mxss'); continue; }
    if (kind === 1) { parts.push(`<style>${pick(CSS)}</style>`); fam.add('css-block'); continue; }
    if (kind === 2) { parts.push(pick(TEXT)); fam.add('unicode'); continue; }
    if (kind === 3) {
      const depth = 5 + Math.floor(r() * 60);
      const t = pick(['div', 'table', 'blockquote', 'b', 'span']);
      parts.push(`<${t}>`.repeat(depth) + 'deep' + (r() < 0.5 ? `</${t}>`.repeat(depth) : ''));
      fam.add('nesting'); continue;
    }
    const tag = pick(TAGS);
    if (['base', 'link', 'meta', 'iframe', 'object', 'embed', 'frameset', 'portal'].includes(tag)) fam.add('meta-tags');
    const attrs: string[] = [];
    const nAttrs = Math.floor(r() * 4);
    for (let a = 0; a < nAttrs; a++) {
      const which = Math.floor(r() * 3);
      if (which === 0) { attrs.push(`${pick(EVENTS)}="alert(1)"`); fam.add('event-attr'); }
      else if (which === 1) {
        const s = pick(SCHEMES);
        attrs.push(`${pick(URL_ATTRS)}="${s}x"`);
        fam.add('url-attr'); fam.add('scheme');
        if (s.includes('&')) fam.add('entity-obfuscation');
      } else { attrs.push(`style='${pick(CSS).replace(/'/g, '&#39;')}'`); fam.add('css-attr'); }
    }
    const open = `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>`;
    if (r() < 0.25) { parts.push(open + pick(TEXT)); fam.add('unclosed'); } else parts.push(`${open}${pick(TEXT)}</${tag}>`);
  }
  let html = parts.join(r() < 0.5 ? '' : '\n');
  // Every 250th case is large (bounded-time check on 64–320 KB inputs).
  if (i % 250 === 249) { html = html.repeat(Math.ceil((64 * 1024 + r() * 256 * 1024) / Math.max(html.length, 1))); fam.add('size'); }
  return { html, families: [...fam] };
}

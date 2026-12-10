// SPDX-License-Identifier: AGPL-3.0-only
// Test support for the reader (P6.07): the seeded fuzz generator of the G-03 spike (spikes/G-01/src/reader/policy.ts),
// so the client sanitizer is fuzzed with the same attack families the spike verdict used.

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
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(r() * a.length)] as T;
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

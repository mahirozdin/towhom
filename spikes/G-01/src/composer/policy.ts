// SPDX-License-Identifier: AGPL-3.0-only
// G-04 (P1.07) composer bake-off: the pure (DOM-free) parts shared by the page and the Node checks
// (scripts/g04-composer-units.mjs) — budgets, the composer's outgoing-HTML policy, the deterministic fixtures
// (huge quoted thread, paste payloads, RTL and CID documents) and the latency statistics.
// The rules come from docs/adr/0004-composer-library.md and docs/benchmarks/performance-budget.md:
// typing ≤ 30 ms in a reply to a thread with very large quoted history; sanitized paste; inline images by cid:.

/** Performance budget: typing latency in the composer (docs/benchmarks/performance-budget.md). */
export const TYPING_BUDGET_MS = 30;
/** Hang guard for one paste (handler + commit + paint); a design bound, not a measured target. */
export const PASTE_GUARD_MS = 10000;
export const LIBS = ['tiptap', 'lexical'] as const;
export type Lib = (typeof LIBS)[number];
/** Pinned candidate versions (checked against package.json by scripts/g04-composer-units.mjs). */
export const VERSIONS = { tiptap: '3.34.0', lexical: '0.53.0' } as const;
/** Typing scenarios: an empty reply, the ADR design (quoted history outside the editable area, expanded on the
 *  page) and the stress case (the whole quoted history inside the editable document). */
export const SCENARIOS = ['blank', 'quotedOutside', 'quotedInside'] as const;
export type Scenario = (typeof SCENARIOS)[number];
/** Characters typed per scenario: Latin, Turkish dotted/dotless i, a space. */
export const TYPED = 'Merhaba ıİiI dünya, quick reply ok ';
/** The quoted thread of the typing scenarios: 200 messages × 20 paragraphs (~1 MB of HTML). */
export const THREAD = { messages: 200, paragraphs: 20 } as const;
/** The large-paste payload: a 60-message thread pasted at once (~0.3 MB of HTML). */
export const LARGE_PASTE = { messages: 60, paragraphs: 20 } as const;

/** Elements the composer may send; everything else is unwrapped (content kept) by the paste policy. */
export const COMPOSER_TAGS = ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3',
  'pre', 'code', 'img', 'hr', 'span', 'div'];
/** Attributes the composer may send (dir for RTL, href on links, src/alt on cid: images). */
export const COMPOSER_ATTRS = ['href', 'src', 'alt', 'dir'];
/** Elements that are never content: dropped together with their content. */
export const DROP_WITH_CONTENT = ['script', 'style', 'template', 'noscript', 'iframe', 'frame', 'frameset', 'object', 'embed', 'svg', 'math',
  'form', 'input', 'button', 'textarea', 'select', 'video', 'audio', 'meta', 'link', 'base', 'title', 'head'];
/** Largest data: image the paste policy turns into an inline (cid:) part. */
export const MAX_INLINE_IMAGE_BYTES = 256 * 1024;

/** Link targets a sent message may carry: http(s), mailto, in-document fragments. */
export function classifyHref(href: string | null | undefined): 'ok' | 'blocked' {
  // eslint-disable-next-line no-control-regex
  const v = String(href ?? '').replace(/[\u0000- \u007f-\u009f]/g, '');
  return /^(https?:\/\/[^/]|mailto:[^\s]|#)/i.test(v) ? 'ok' : 'blocked';
}

/** Image sources: cid: (inline part, the only form a sent message carries), raster data: (pasted, converted to a
 *  part), remote (tracking risk: never fetched by the composer), anything else blocked. */
export function classifyImageSrc(src: string | null | undefined): 'cid' | 'data' | 'remote' | 'blocked' {
  const v = String(src ?? '').trim();
  if (/^cid:[^\s]+$/i.test(v)) return 'cid';
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(v)) return v.length <= MAX_INLINE_IMAGE_BYTES ? 'data' : 'blocked';
  if (/^(https?:)?\/\//i.test(v)) return 'remote';
  return 'blocked';
}

/** Deterministic PRNG (mulberry32) so every engine builds the same fixtures. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ['invoice', 'meeting', 'toplantı', 'öğle', 'şirket', 'ılık', 'İstanbul', 'review', 'draft', 'çarşamba', 'güneş', 'thread',
  'quarter', 'deadline', 'proposal', 'gönderi', 'ağaç', 'approve', 'budget', 'release'];

export interface Thread { html: string; bytes: number; messages: number; paragraphs: number; blockquotes: number; marker: string }

/** A Gmail-shaped quoted history: per message an attribution line and a blockquote; every third message nests
 *  the next one level deeper (capped at 3, as clients do when they trim). Plain structure: p, strong, a, br. */
export function makeQuotedThread(messages: number, paragraphs: number, seed = 20261208): Thread {
  const rnd = prng(seed);
  const word = () => WORDS[Math.floor(rnd() * WORDS.length)];
  const sentence = (n: number) => Array.from({ length: n }, word).join(' ');
  const parts: string[] = [];
  let open = 0, bq = 0, paras = 0;
  for (let m = 0; m < messages; m++) {
    parts.push(`<p>On day ${m + 1}, sender${m % 17}@example.org wrote:</p><blockquote>`);
    open++; bq++;
    for (let p = 0; p < paragraphs; p++) {
      const body = p % 5 === 0
        ? `<strong>${sentence(3)}</strong> ${sentence(14)} <a href="https://example.org/t/${m}/${p}">link ${m}.${p}</a>`
        : `${sentence(18)}<br>${sentence(6)}`;
      parts.push(`<p>q${m}p${p} ${body}</p>`);
      paras++;
    }
    if (m % 3 !== 2 || open >= 3) { parts.push('</blockquote>'); open--; }
  }
  while (open-- > 0) parts.push('</blockquote>');
  const html = parts.join('');
  return { html, bytes: new TextEncoder().encode(html).length, messages, paragraphs: paras + messages, blockquotes: bq, marker: `q${messages - 1}p${paragraphs - 1}` };
}

/** 1×1 PNG (transparent) used as the resolved inline part in the editor. */
export const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export interface PastePayload {
  id: string;
  html?: string;
  text: string;
  /** Text that must still be in the document after the paste (content kept). */
  markers: string[];
  /** Images the policy must turn into cid: parts. */
  expectInlineImages?: number;
  /** Formatting that must survive (text inside strong/b, inside em/i) and text that must NOT become bold. */
  bold?: string[];
  italic?: string[];
  notBold?: string[];
}

/** Paste payloads. {{R}} is replaced by the beacon base + /g04-beacon/<lib>/<mode>/<id>: a remote image the editor
 *  renders is seen as a request; {{S}} by a call to the page's signal hook (a handler that runs is seen). */
export const PASTES: PastePayload[] = [
  {
    id: 'word',
    html: '<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><meta name=Generator content="Microsoft Word 15">'
      + '<style>p.MsoNormal{margin:0cm;font-family:Calibri}</style><!--[if gte mso 9]><xml><o:OfficeDocumentSettings/></xml><![endif]--></head>'
      + '<body><p class=MsoNormal style="mso-margin-top-alt:auto;color:#1F497D">Word paragraph <b><span style="font-size:11pt">bold Şükrü</span></b><o:p></o:p></p>'
      + '<p class=MsoListParagraph style="mso-list:l0 level1 lfo1"><![if !supportLists]><span>1.</span><![endif]>Listed item<o:p></o:p></p></body></html>',
    text: 'Word paragraph bold Şükrü\nListed item',
    markers: ['Word paragraph', 'bold Şükrü', 'Listed item'],
    bold: ['bold Şükrü'],
    notBold: ['Word paragraph', 'Listed item'],
  },
  {
    id: 'gdocs',
    html: '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1a2b"><p dir="ltr" style="line-height:1.38">'
      + '<span style="font-size:11pt;font-family:Arial;color:#000000;background-color:transparent;font-weight:700">Docs heading</span></p>'
      + '<p dir="ltr"><span style="font-size:11pt;font-style:italic">italic body</span><span> and </span>'
      + '<a href="https://example.org/doc" style="text-decoration:none"><span style="color:#1155cc">a link</span></a></p></b>',
    text: 'Docs heading\nitalic body and a link',
    markers: ['Docs heading', 'italic body', 'a link'],
    bold: ['Docs heading'],
    italic: ['italic body'],
    notBold: ['italic body', 'a link'],
  },
  {
    id: 'hostile',
    html: '<p>Safe text</p><script>{{S}}</script><img src="x" onerror="{{S}}"><a href="javascript:{{S}}">js link</a>'
      + '<a href=" jav&#x09;ascript:{{S}}">tab link</a><a href="data:text/html,<script>1</script>">data link</a>'
      + '<iframe srcdoc="<script>{{S}}</script>"></iframe><svg onload="{{S}}"><circle r="1"/></svg>'
      + '<form action="https://example.org/steal"><input name="pw" value="hunter2"><button>Send</button></form>'
      + '<p onclick="{{S}}" style="background:url({{R}}/css)">styled para</p><meta http-equiv="refresh" content="0;url={{R}}/meta">'
      + '<details open ontoggle="{{S}}"><summary>sum</summary>details body</details>',
    text: 'Safe text js link',
    markers: ['Safe text', 'js link', 'styled para'],
  },
  {
    id: 'tracking',
    html: '<p>Newsletter copy</p><img src="{{R}}/pixel" width="1" height="1"><p><img src="{{R}}/banner" alt="banner">after image</p>'
      + '<table background="{{R}}/table"><tr><td>cell text</td></tr></table>',
    text: 'Newsletter copy\nafter image\ncell text',
    markers: ['Newsletter copy', 'after image', 'cell text'],
  },
  {
    id: 'dataImage',
    html: `<p>Screenshot below</p><p><img src="${PNG_1X1}" alt="shot"></p><p>after shot</p>`,
    text: 'Screenshot below\nafter shot',
    markers: ['Screenshot below', 'after shot'],
    expectInlineImages: 1,
  },
  {
    id: 'plain',
    text: 'Literal <b>not bold</b> & <script>x</script>\nsecond line ğüşöçı',
    markers: ['Literal <b>not bold</b>', '<script>x</script>', 'second line ğüşöçı'],
  },
];

/** RTL document: an explicit rtl paragraph, an Arabic and a Hebrew paragraph without dir, a mixed LTR line. */
export const RTL_DOC = '<p>English first line</p><p dir="rtl">مرحبا بالعالم، هذا رد</p><p>שלום עולם, זו תשובה</p><p>Mixed: abc مرحبا def</p>';
export const RTL_TYPED = 'سلام';

/** CID document: an inline image referenced by Content-ID, resolved from the message's inline parts. */
export const CID = 'logo-1@towhom.example';
export const CID_DOC = `<p>Logo: <img src="cid:${CID}" alt="logo"> end</p><p>second paragraph</p>`;

/** IME cases driven over CDP (Chromium): each step is a composition update or a commit; `expect` is the full text
 *  of the document afterwards (paragraphs joined with \n). */
export interface ImeCase { id: string; html: string; at: 'start' | 'end'; steps: Array<{ compose: string } | { commit: string }>; expect: string }
export const IME_CASES: ImeCase[] = [
  { id: 'ja-kana-kanji', html: '<p>Merhaba dünya</p>', at: 'end',
    steps: [{ compose: 'に' }, { compose: 'にほ' }, { compose: 'にほん' }, { commit: '日本' }, { compose: 'ご' }, { commit: '語' }], expect: 'Merhaba dünya日本語' },
  // No trailing space in the fixture: HTML parsing collapses a block's trailing whitespace before the editor sees it.
  { id: 'ko-hangul', html: '<p>안녕하세요</p>', at: 'end',
    steps: [{ compose: 'ㅎ' }, { compose: '하' }, { compose: '한' }, { commit: '한' }, { compose: 'ㄱ' }, { compose: '그' }, { compose: '글' }, { commit: '글' }], expect: '안녕하세요한글' },
  { id: 'zh-pinyin-start', html: '<p>first</p><p>second</p>', at: 'start',
    steps: [{ compose: 'n' }, { compose: 'ni' }, { compose: 'nih' }, { compose: 'nihao' }, { commit: '你好' }], expect: '你好first\nsecond' },
  { id: 'cancel', html: '<p>keep</p>', at: 'end', steps: [{ compose: 'に' }, { compose: 'にほ' }, { compose: '' }], expect: 'keep' },
];

/** Nearest-rank percentile; null for no samples. */
export function rank(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
}

export interface LatencyStats { n: number; median: number | null; p95: number | null; max: number | null }
export function latencyStats(xs: number[]): LatencyStats {
  const r = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
  return { n: xs.length, median: r(rank(xs, 50)), p95: r(rank(xs, 95)), max: r(rank(xs, 100)) };
}

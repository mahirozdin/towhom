// SPDX-License-Identifier: AGPL-3.0-only
// Composer paste policy and inline images by CID (P12.02; ADR-0004 integration constraints, carried over from the
// G-04 spike, spikes/G-01/src/composer/{policy,hygiene}.ts). Paste is cleaned BEFORE the editor parses it:
//   * CSS formatting from Office / Google Docs is mapped to elements (bold/italic/underline/strike), then DOMPurify
//     with the composer allowlist; scripts, styles, forms, frames, media and SVG go with their content;
//   * links only http(s), mailto and #fragments (others become plain text);
//   * remote images are dropped and never fetched (tracking); pasted raster data: images up to
//     MAX_INLINE_IMAGE_BYTES become inline parts referenced by `cid:`; only `cid:` images are ever sent;
//   * outgoing HTML gives every block without `dir` a `dir="auto"` (RTL).
// Plain-text paste (the plain composer, a "paste as text") keeps the text and drops control characters other than
// tab and newline. A DOMPurify instance of its own: the reader's hooks (src/reader/sanitize.ts) never mix with these.
import DOMPurify from 'dompurify';

export const COMPOSER_TAGS = ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3',
  'pre', 'code', 'img', 'hr', 'span', 'div'];
export const COMPOSER_ATTRS = ['href', 'src', 'alt', 'dir'];
export const DROP_WITH_CONTENT = ['script', 'style', 'template', 'noscript', 'iframe', 'frame', 'frameset', 'object', 'embed', 'svg', 'math',
  'form', 'input', 'button', 'textarea', 'select', 'video', 'audio', 'meta', 'link', 'base', 'title', 'head'];
/** Largest data: URL (characters) the policy turns into an inline part; larger pasted images are refused. */
export const MAX_INLINE_IMAGE_BYTES = 256 * 1024;
/** Blocks that get `dir="auto"` in outgoing HTML. */
const BLOCKS = ['p', 'div', 'li', 'blockquote', 'h1', 'h2', 'h3', 'pre', 'ul', 'ol'];

export function classifyHref(href: string | null | undefined): 'ok' | 'blocked' {
  // eslint-disable-next-line no-control-regex
  const v = String(href ?? '').replace(/[\u0000- \u007f-\u009f]/g, '');
  return /^(https?:\/\/[^/]|mailto:[^\s]|#)/i.test(v) ? 'ok' : 'blocked';
}

export function classifyImageSrc(src: string | null | undefined): 'cid' | 'data' | 'too_large' | 'remote' | 'blocked' {
  const v = String(src ?? '').trim();
  if (/^cid:[^\s]+$/i.test(v)) return 'cid';
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(v)) return v.length <= MAX_INLINE_IMAGE_BYTES ? 'data' : 'too_large';
  if (/^(https?:)?\/\//i.test(v)) return 'remote';
  return 'blocked';
}

export interface PasteResult {
  html: string;
  /** New inline parts by Content-ID (without "cid:"), as data: URLs. */
  inline: Record<string, string>;
  remoteDropped: number;
  inlined: number;
  imagesRefused: number;
  linksRemoved: number;
}

type Ctx = { inline: Record<string, string>; r: PasteResult; newCid: () => string };
let purify: ReturnType<typeof DOMPurify> | null = null;
let ctx: Ctx | null = null;

function instance(): ReturnType<typeof DOMPurify> {
  if (purify) return purify;
  const p = DOMPurify(window);
  p.addHook('uponSanitizeAttribute', (node, data) => {
    if (!ctx) return;
    const tag = node.nodeName.toLowerCase();
    if (data.attrName === 'href') {
      if (tag !== 'a' || classifyHref(data.attrValue) === 'blocked') {
        data.keepAttr = false;
        ctx.r.linksRemoved++;
      }
      return;
    }
    if (data.attrName === 'src') {
      const kind = tag === 'img' ? classifyImageSrc(data.attrValue) : 'blocked';
      if (kind === 'cid') return;
      if (kind === 'data') {
        const cid = ctx.newCid();
        ctx.inline[cid] = data.attrValue;
        data.attrValue = `cid:${cid}`;
        ctx.r.inlined++;
        return;
      }
      if (kind === 'remote') ctx.r.remoteDropped++;
      else if (kind === 'too_large') ctx.r.imagesRefused++;
      data.keepAttr = false;
    }
  });
  purify = p;
  return p;
}

/** Office/Docs carry formatting in CSS, which the allowlist strips: map it to elements first. */
function semanticPrepass(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const b of Array.from(doc.querySelectorAll('b'))) {
    if (/font-weight\s*:\s*(normal|[1-4]00)\b/i.test(b.getAttribute('style') ?? '')) b.replaceWith(...Array.from(b.childNodes));
  }
  for (const el of Array.from(doc.body.querySelectorAll<HTMLElement>('span[style], font[style]'))) {
    const st = el.style;
    const wrap = (tag: string) => {
      const w = doc.createElement(tag);
      while (el.firstChild) w.appendChild(el.firstChild);
      el.appendChild(w);
    };
    const w = st.fontWeight;
    if (w === 'bold' || w === 'bolder' || Number(w) >= 600) wrap('strong');
    if (st.fontStyle === 'italic' || st.fontStyle === 'oblique') wrap('em');
    const deco = `${st.textDecorationLine ?? ''} ${st.textDecoration ?? ''}`;
    if (/underline/.test(deco)) wrap('u');
    if (/line-through/.test(deco)) wrap('s');
  }
  return doc.body.innerHTML;
}

let seq = 0;
const defaultCid = () => `pasted-${Date.now().toString(36)}-${++seq}@towhom.invalid`;

/** Cleans clipboard HTML for the composer; pasted raster images come back as new inline parts. */
export function sanitizePaste(html: string, newCid: () => string = defaultCid): PasteResult {
  const r: PasteResult = { html: '', inline: {}, remoteDropped: 0, inlined: 0, imagesRefused: 0, linksRemoved: 0 };
  ctx = { inline: r.inline, r, newCid };
  try {
    const frag = instance().sanitize(semanticPrepass(html), {
      ALLOWED_TAGS: COMPOSER_TAGS,
      ALLOWED_ATTR: COMPOSER_ATTRS,
      FORBID_CONTENTS: DROP_WITH_CONTENT,
      // The URL policy is decided in the hook (DOMPurify's URI regexp also hits non-URL attributes).
      ALLOWED_URI_REGEXP: /^/,
      ALLOW_DATA_ATTR: false,
      KEEP_CONTENT: true,
      RETURN_DOM_FRAGMENT: true,
    });
    for (const img of Array.from(frag.querySelectorAll('img'))) if (!img.getAttribute('src')) img.remove();
    for (const a of Array.from(frag.querySelectorAll('a'))) if (!a.getAttribute('href')) a.replaceWith(...Array.from(a.childNodes));
    const box = document.createElement('div');
    box.appendChild(frag);
    r.html = box.innerHTML;
  } finally {
    ctx = null;
  }
  return r;
}

/** Content-IDs the HTML references (`<img src="cid:…">`), in order, without duplicates. */
export function cidReferences(html: string): string[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const out: string[] = [];
  for (const img of Array.from(doc.querySelectorAll('img[src]'))) {
    const m = /^cid:(\S+)$/i.exec((img.getAttribute('src') ?? '').trim());
    if (m?.[1] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/**
 * The inline parts a message sends: exactly those the HTML references (an image deleted from the draft is not sent),
 * and the references with no part (shown as broken, refused at send).
 */
export function inlineForSend(html: string, inline: Readonly<Record<string, string>>): { parts: Record<string, string>; missing: string[] } {
  const parts: Record<string, string> = {};
  const missing: string[] = [];
  for (const cid of cidReferences(html)) {
    const part = Object.prototype.hasOwnProperty.call(inline, cid) ? inline[cid] : undefined;
    if (part) parts[cid] = part;
    else missing.push(cid);
  }
  return { parts, missing };
}

/** Outgoing HTML: every block without `dir` gets `dir="auto"`. */
export function outgoingHtml(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  for (const el of Array.from(doc.body.querySelectorAll(BLOCKS.join(',')))) if (!el.hasAttribute('dir')) el.setAttribute('dir', 'auto');
  return doc.body.innerHTML;
}

/** Plain-text paste: line breaks normalized to \n, control characters other than tab and newline dropped. */
export function sanitizePlainPaste(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

// SPDX-License-Identifier: AGPL-3.0-only
// G-04 (P1.07) composer paste policy and outgoing-HTML audit (browser side; the rules are in policy.ts).
// Paste hygiene runs BEFORE the editor parses the clipboard HTML (TipTap: transformPastedHTML, Lexical: a
// high-priority PASTE_COMMAND handler): DOMPurify with the composer allowlist, links limited to http(s)/mailto/#,
// remote images dropped (never fetched), pasted raster data: images turned into inline parts referenced by cid:.
// A separate DOMPurify instance from the reader's (src/reader/sanitize.ts), so the hooks never mix.
import DOMPurify from 'dompurify';
import { COMPOSER_ATTRS, COMPOSER_TAGS, DROP_WITH_CONTENT, classifyHref, classifyImageSrc } from './policy.ts';

export interface HygieneResult { html: string; remoteDropped: number; inlined: number; linksRemoved: number }

const purify = DOMPurify(window);
let ctx: { inline: Map<string, string>; r: HygieneResult; seq: { n: number } } | null = null;

purify.addHook('uponSanitizeAttribute', (node, data) => {
  if (!ctx) return;
  const tag = node.nodeName.toLowerCase();
  if (data.attrName === 'href') {
    if (tag !== 'a' || classifyHref(data.attrValue) === 'blocked') { data.keepAttr = false; ctx.r.linksRemoved++; }
    return;
  }
  if (data.attrName === 'src') {
    const kind = tag === 'img' ? classifyImageSrc(data.attrValue) : 'blocked';
    if (kind === 'cid') return;
    if (kind === 'data') {
      const cid = `pasted-${++ctx.seq.n}@towhom.example`;
      ctx.inline.set(cid, data.attrValue);
      data.attrValue = `cid:${cid}`;
      ctx.r.inlined++;
      return;
    }
    if (kind === 'remote') ctx.r.remoteDropped++;
    data.keepAttr = false;
  }
});

/** Office/Docs clipboard HTML carries formatting in CSS, which the allowlist strips: map it to semantic elements
 *  first (bold/italic/underline/strike spans → strong/em/u/s) and unwrap Google Docs' non-bold <b> wrapper. */
export function semanticPrepass(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const b of Array.from(doc.querySelectorAll('b'))) {
    if (/font-weight\s*:\s*(normal|[1-4]00)\b/i.test(b.getAttribute('style') ?? '')) b.replaceWith(...Array.from(b.childNodes));
  }
  for (const el of Array.from(doc.body.querySelectorAll<HTMLElement>('span[style], font[style]'))) {
    const st = el.style;
    const wrap = (tag: string) => { const w = doc.createElement(tag); while (el.firstChild) w.appendChild(el.firstChild); el.appendChild(w); };
    const w = st.fontWeight;
    if (w === 'bold' || w === 'bolder' || Number(w) >= 600) wrap('strong');
    if (st.fontStyle === 'italic' || st.fontStyle === 'oblique') wrap('em');
    const deco = `${st.textDecorationLine} ${st.textDecoration}`;
    if (/underline/.test(deco)) wrap('u');
    if (/line-through/.test(deco)) wrap('s');
  }
  return doc.body.innerHTML;
}

/** Cleans clipboard HTML for the composer; registers converted data: images in `inline` (cid → data URL). */
export function hygienize(html: string, inline: Map<string, string>, seq = { n: inline.size }): HygieneResult {
  const r: HygieneResult = { html: '', remoteDropped: 0, inlined: 0, linksRemoved: 0 };
  ctx = { inline, r, seq };
  try {
    const frag = purify.sanitize(semanticPrepass(html), {
      ALLOWED_TAGS: COMPOSER_TAGS,
      ALLOWED_ATTR: COMPOSER_ATTRS,
      FORBID_CONTENTS: DROP_WITH_CONTENT,
      // URL policy is decided in the hook (G-03 finding: DOMPurify's URI regexp also hits non-URL attributes).
      ALLOWED_URI_REGEXP: /^/,
      ALLOW_DATA_ATTR: false,
      KEEP_CONTENT: true,
      RETURN_DOM_FRAGMENT: true,
    }) as DocumentFragment;
    // An image whose source was dropped is removed (an empty <img> would be an inert box in the draft).
    for (const img of Array.from(frag.querySelectorAll('img'))) if (!img.getAttribute('src')) img.remove();
    // A link whose target was refused becomes plain text (an <a> without href is turned into a dead link by editors).
    for (const a of Array.from(frag.querySelectorAll('a'))) if (!a.getAttribute('href')) a.replaceWith(...Array.from(a.childNodes));
    const box = document.createElement('div');
    box.appendChild(frag);
    r.html = box.innerHTML;
  } finally {
    ctx = null;
  }
  return r;
}

export interface Audit {
  /** Security violations: active or fetching content in what the composer would send or show. */
  violations: string[];
  /** Hygiene residue: presentational attributes and foreign elements the policy would not send. */
  residue: { style: number; class: number; attrs: number; tags: number };
  /** Names behind the residue counts (attribute names, CSS property names, foreign tag names) for the report. */
  residueNames: string[];
  images: number;
  cidImages: number;
  links: number;
  dir: { rtl: number; auto: number };
}

/** Audits HTML (the editor's outgoing HTML, or its live DOM with `live`) without rendering it (inert parse). */
export function auditHtml(html: string, opts: { live?: boolean } = {}): Audit {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const a: Audit = { violations: [], residue: { style: 0, class: 0, attrs: 0, tags: 0 }, residueNames: [], images: 0, cidImages: 0, links: 0, dir: { rtl: 0, auto: 0 } };
  const allowed = new Set(COMPOSER_TAGS);
  const drop = new Set(DROP_WITH_CONTENT);
  const names = new Set<string>();
  for (const el of Array.from(doc.body.querySelectorAll('*'))) {
    const tag = el.localName;
    if (drop.has(tag)) a.violations.push(`tag:${tag}`);
    else if (!allowed.has(tag)) { a.residue.tags++; names.add(`<${tag}>`); }
    for (const at of Array.from(el.attributes)) {
      const n = at.name.toLowerCase();
      if (n.startsWith('on')) a.violations.push(`attr:${n}`);
      else if (n === 'style') {
        // The editor's own text serialization (white-space: pre-wrap) is not pasted residue; anything else is.
        const props = at.value.split(';').map((d) => d.split(':')[0].trim().toLowerCase()).filter((x) => x && x !== 'white-space');
        if (props.length) { a.residue.style++; for (const x of props) names.add(`css:${x}`); }
      } else if (n === 'class') { a.residue.class++; names.add(`.${at.value.slice(0, 30)}`); }
      else if (n === 'dir') { if (at.value === 'rtl') a.dir.rtl++; else if (at.value === 'auto') a.dir.auto++; }
      else if (!COMPOSER_ATTRS.includes(n) && !(opts.live && (n.startsWith('data-') || n === 'contenteditable' || n === 'draggable' || n === 'translate' || n === 'spellcheck' || n === 'role'))) { a.residue.attrs++; names.add(`@${n}`); }
    }
    if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href !== null) { a.links++; if (classifyHref(href) === 'blocked') a.violations.push(`href:${href.slice(0, 40)}`); }
    }
    if (tag === 'img') {
      a.images++;
      // Live DOM: an <img> without src (ProseMirror's caret separator) makes no request and is not content.
      if (opts.live && !el.hasAttribute('src')) { a.images--; continue; }
      const kind = classifyImageSrc(el.getAttribute('src'));
      if (kind === 'cid') a.cidImages++;
      else if (kind === 'remote') a.violations.push('img:remote');
      else if (!(opts.live && kind === 'data')) a.violations.push(`img:${kind}`);
    }
    for (const attr of ['background', 'poster', 'srcset']) if (el.hasAttribute(attr)) a.violations.push(`attr:${attr}`);
  }
  a.residueNames = [...names].sort();
  if (/url\(/i.test(Array.from(doc.querySelectorAll('[style]')).map((e) => e.getAttribute('style')).join(' '))) a.violations.push('css:url');
  return a;
}

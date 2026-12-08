// SPDX-License-Identifier: AGPL-3.0-only
// G-03 (P1.06) client sanitizer pass (ADR-0003 step 2): DOMPurify with the reader policy (policy.ts) applied in
// hooks — remote resources blocked and counted, cid: resolved from the message's inline parts, links limited to
// http(s)/mailto/#fragment, CSS scrubbed — plus the size/depth bounds that switch to the simplified text mode
// (size is checked on the bytes, depth on an inert DOMParser parse before DOMPurify runs).
// The backend's first pass (backend/crates/mime, P7) does not exist yet; this spike measures the client pass alone.
import DOMPurify from 'dompurify';
import {
  MAX_DEPTH, MAX_HTML_BYTES, auditCss, classifyLinkUrl, classifyResourceUrl, scrubCss, simplifyText, textToHtml,
} from './policy.ts';

export interface Counts { remoteBlocked: number; cidResolved: number; removed: number }
export interface Sanitized {
  mode: 'full' | 'simplified';
  reason: 'size' | 'depth' | null;
  html: string;
  bytes: number;
  depth: number;
  counts: Counts;
}

/** Resource-loading attributes (href too, except on a/area where it is a link). */
const RESOURCE_ATTRS = new Set(['src', 'srcset', 'background', 'poster', 'lowsrc', 'dynsrc', 'data', 'codebase', 'action', 'formaction',
  'xlink:href', 'href', 'longdesc', 'manifest', 'icon', 'imagesrcset']);
export const FORBID_TAGS = ['form', 'input', 'button', 'textarea', 'select', 'option', 'optgroup', 'iframe', 'frame', 'frameset', 'object',
  'embed', 'applet', 'base', 'link', 'meta', 'script', 'svg', 'math', 'video', 'audio', 'source', 'track', 'template', 'noscript', 'portal',
  'fencedframe', 'isindex', 'keygen', 'marquee', 'xmp', 'plaintext', 'noembed', 'noframes', 'title', 'dialog'];
const FORBID_ATTR = ['ping', 'target', 'formaction', 'action', 'srcdoc', 'autofocus', 'srcset', 'imagesrcset'];
const LINK_TAGS = new Set(['a', 'area']);

const purify = DOMPurify(window);
export const DOMPURIFY_VERSION = purify.version;

let ctx: { counts: Counts; inline: Record<string, string> } | null = null;

purify.addHook('uponSanitizeElement', (node, data) => {
  if (ctx && data.tagName === 'style' && node.textContent) {
    const s = scrubCss(node.textContent);
    ctx.counts.remoteBlocked += s.remote;
    ctx.counts.removed += s.removed;
    node.textContent = s.css;
  }
});

purify.addHook('uponSanitizeAttribute', (node, data) => {
  if (!ctx) return;
  const name = data.attrName;
  if (name === 'style') {
    const s = scrubCss(data.attrValue);
    ctx.counts.remoteBlocked += s.remote;
    ctx.counts.removed += s.removed;
    data.attrValue = s.css;
    return;
  }
  const tag = node.nodeName.toLowerCase();
  if (name === 'href' && LINK_TAGS.has(tag)) {
    if (classifyLinkUrl(data.attrValue) === 'blocked') { data.keepAttr = false; ctx.counts.removed++; }
    return;
  }
  if (!RESOURCE_ATTRS.has(name)) return;
  if (name === 'srcset' || name === 'imagesrcset') {
    for (const cand of data.attrValue.split(',')) {
      if (classifyResourceUrl(cand.trim().split(/\s+/)[0] ?? '') === 'remote') ctx.counts.remoteBlocked++; else ctx.counts.removed++;
    }
    data.keepAttr = false;
    return;
  }
  const c = classifyResourceUrl(data.attrValue);
  if (c === 'data-image' && (name === 'src' || name === 'background' || name === 'poster')) return;
  if (c === 'cid') {
    const part = ctx.inline[data.attrValue.trim().slice(4)];
    if (part && name === 'src') { data.attrValue = part; ctx.counts.cidResolved++; return; }
  }
  if (c === 'remote') ctx.counts.remoteBlocked++; else ctx.counts.removed++;
  data.keepAttr = false;
});

// Web/mail links get target=_blank: the sandbox has no allow-popups, so a click can never navigate the reader frame
// or open a window by itself. The host's click handler opens it externally where that handler can run — WebKit does
// not run host listeners inside a script-less sandboxed frame (G-03 finding), so there the link stays inert.
purify.addHook('afterSanitizeAttributes', (node) => {
  if (!LINK_TAGS.has(node.nodeName.toLowerCase()) || !node.hasAttribute('href')) return;
  node.setAttribute('rel', 'noopener noreferrer');
  if (classifyLinkUrl(node.getAttribute('href') ?? '') !== 'fragment') node.setAttribute('target', '_blank');
});

const CONFIG = {
  FORCE_BODY: true,
  ALLOW_DATA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  FORBID_TAGS,
  FORBID_ATTR,
  // DOMPurify tests every attribute value outside its URI-safe list against this pattern, so it must also pass
  // scheme-less values (dir="rtl", width="600"); the URL policy itself is enforced in the attribute hook.
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|cid):|data:image\/(?:png|gif|jpe?g|webp)[;,]|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
  RETURN_DOM: true as const,
};

function depthOf(root: Element): number {
  let max = 0;
  const stack: Array<[Element, number]> = [[root, 0]];
  while (stack.length) {
    const [el, d] = stack.pop()!;
    if (d > max) max = d;
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) stack.push([c, d + 1]);
  }
  return max;
}

const empty = (): Counts => ({ remoteBlocked: 0, cidResolved: 0, removed: 0 });

/** Client pass for one message body. text/plain is escaped first; HTML over the bounds becomes simplified text. */
export function sanitizeMail(body: string, opts: { kind?: 'html' | 'text'; inline?: Record<string, string> } = {}): Sanitized {
  const bytes = new TextEncoder().encode(body).length;
  const simplified = (reason: 'size' | 'depth', text: string, depth: number, counts: Counts): Sanitized =>
    ({ mode: 'simplified', reason, html: textToHtml(text), bytes, depth, counts });
  if (bytes > MAX_HTML_BYTES) return simplified('size', simplifyText(body), 0, empty());
  const source = opts.kind === 'text' ? textToHtml(body) : body;
  // Depth bound before DOMPurify: its walk is superlinear in nesting depth (fuzz: a 300 KB input nested ~500 deep
  // took ~10 s in DOMPurify against ~0.2 s for the inert parse), so over-deep input never reaches it.
  const rawDepth = depthOf(new DOMParser().parseFromString(source, 'text/html').body ?? document.createElement('body'));
  if (rawDepth > MAX_DEPTH) return simplified('depth', simplifyText(source), rawDepth, empty());
  ctx = { counts: empty(), inline: opts.inline ?? {} };
  try {
    // RETURN_DOM yields null when the parse has no <body> (a <frameset> document): nothing renderable is left.
    const root = purify.sanitize(source, CONFIG) as unknown as HTMLElement | null;
    if (!root) return { mode: 'full', reason: null, html: '', bytes, depth: 0, counts: ctx.counts };
    const depth = depthOf(root);
    if (depth > MAX_DEPTH) return simplified('depth', simplifyText(root.innerHTML), depth, ctx.counts);
    return { mode: 'full', reason: null, html: root.innerHTML, bytes, depth, counts: ctx.counts };
  } finally {
    ctx = null;
  }
}

/** Violations in sanitized HTML, re-parsed the way the reader frame parses it (used by the fuzz smoke). */
export function auditSanitized(html: string): string[] {
  const doc = new DOMParser().parseFromString(`<!doctype html><html><head></head><body>${html}</body></html>`, 'text/html');
  const out: string[] = [];
  const forbidden = new Set(FORBID_TAGS);
  for (const el of Array.from(doc.body.querySelectorAll('*'))) {
    const tag = el.localName;
    if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml') out.push(`foreign:${tag}`);
    if (forbidden.has(tag)) out.push(`tag:${tag}`);
    if (tag === 'style') for (const v of auditCss(el.textContent ?? '')) out.push(v);
    for (const a of Array.from(el.attributes)) {
      const n = a.name.toLowerCase();
      if (n.startsWith('on')) out.push(`on-attr:${n}`);
      else if (n === 'style') for (const v of auditCss(a.value)) out.push(v);
      else if (n === 'target') { if (a.value !== '_blank') out.push('attr:target'); }
      else if (FORBID_ATTR.includes(n)) out.push(`attr:${n}`);
      else if (n === 'href' && LINK_TAGS.has(tag)) { if (classifyLinkUrl(a.value) === 'blocked') out.push('link'); }
      else if (RESOURCE_ATTRS.has(n) && classifyResourceUrl(a.value) !== 'data-image') out.push(`resource:${n}`);
    }
  }
  if (doc.head.children.length) out.push(`head:${Array.from(doc.head.children).map((e) => e.localName).join(',')}`);
  return out;
}

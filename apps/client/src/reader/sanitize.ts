// SPDX-License-Identifier: AGPL-3.0-only
// Client sanitizer pass (P6.07, ADR-0003 step 2): DOMPurify with the reader policy (policy.ts) applied in hooks —
// remote resources blocked and counted, cid: resolved from the message's inline parts, links limited to
// http(s)/mailto/#fragment, CSS scrubbed — plus the size/depth bounds that switch to the simplified text mode (size
// on the bytes, depth on an inert DOMParser parse before DOMPurify runs, because DOMPurify is superlinear in depth).
// Carried over from the G-03 spike (spikes/G-01/src/reader/sanitize.ts). The backend first pass (backend/crates/mime)
// is P7; both passes stay mandatory.
import DOMPurify from 'dompurify';
import {
  MAX_DEPTH, MAX_HTML_BYTES, auditCss, classifyLinkUrl, classifyResourceUrl, scrubCss, simplifyText, textToHtml,
} from './policy';
import { REMOTE_ATTR, isProxiedImageUrl, remoteIndex } from './remote';

export interface SanitizeCounts {
  remoteBlocked: number;
  cidResolved: number;
  removed: number;
  /** Remote-image placeholders filled with an image the user loaded through the backend proxy (P11.04). */
  remoteLoaded: number;
}

export interface Sanitized {
  mode: 'full' | 'simplified';
  reason: 'size' | 'depth' | null;
  html: string;
  bytes: number;
  depth: number;
  counts: SanitizeCounts;
}

export interface SanitizeOptions {
  kind?: 'html' | 'text';
  /** Web and mail addresses of a text body become links (P22.31). */
  links?: boolean;
  /** Inline parts by Content-ID (without "cid:"), as data: URLs. */
  inline?: Readonly<Record<string, string>>;
  /**
   * Remote images the user chose to load, by the server placeholder index (`data-towhom-remote`), as proxied data:
   * URLs (reader/remote.ts). Absent: every placeholder stays blocked.
   */
  remote?: Readonly<Record<number, string>>;
}

export interface MailSanitizer {
  readonly version: string;
  sanitize(body: string, opts?: SanitizeOptions): Sanitized;
  /** Violations in sanitized HTML, re-parsed the way the reader frame parses it (fuzz and escape tests). */
  audit(html: string): string[];
}

/** Resource-loading attributes (href too, except on a/area where it is a link). */
const RESOURCE_ATTRS = new Set(['src', 'srcset', 'background', 'poster', 'lowsrc', 'dynsrc', 'data', 'codebase', 'action',
  'formaction', 'xlink:href', 'href', 'longdesc', 'manifest', 'icon', 'imagesrcset']);
export const FORBID_TAGS = ['form', 'input', 'button', 'textarea', 'select', 'option', 'optgroup', 'iframe', 'frame', 'frameset',
  'object', 'embed', 'applet', 'base', 'link', 'meta', 'script', 'svg', 'math', 'video', 'audio', 'source', 'track', 'template',
  'noscript', 'portal', 'fencedframe', 'isindex', 'keygen', 'marquee', 'xmp', 'plaintext', 'noembed', 'noframes', 'title', 'dialog'];
const FORBID_ATTR = ['ping', 'target', 'formaction', 'action', 'srcdoc', 'autofocus', 'srcset', 'imagesrcset'];
const LINK_TAGS = new Set(['a', 'area']);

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
  const stack: [Element, number][] = [[root, 0]];
  for (let top = stack.pop(); top; top = stack.pop()) {
    const [el, d] = top;
    if (d > max) max = d;
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) stack.push([c, d + 1]);
  }
  return max;
}

const empty = (): SanitizeCounts => ({ remoteBlocked: 0, cidResolved: 0, removed: 0, remoteLoaded: 0 });

/** A sanitizer bound to one window (the app window in the client, a jsdom window in unit tests). */
export function createMailSanitizer(win: Window & typeof globalThis): MailSanitizer {
  const purify = DOMPurify(win);
  let ctx: {
    counts: SanitizeCounts;
    inline: Readonly<Record<string, string>>;
    remote: Readonly<Record<number, string>>;
    placeholders: WeakMap<Element, number>;
  } | null = null;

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
    if (name === REMOTE_ATTR) {
      // The server placeholder never survives itself; afterSanitizeAttributes counts it or fills it.
      const i = remoteIndex(data.attrValue);
      if (tag === 'img' && i !== null) ctx.placeholders.set(node, i);
      data.keepAttr = false;
      return;
    }
    if (name === 'href' && LINK_TAGS.has(tag)) {
      if (classifyLinkUrl(data.attrValue) === 'blocked') {
        data.keepAttr = false;
        ctx.counts.removed++;
      }
      return;
    }
    if (!RESOURCE_ATTRS.has(name)) return;
    if (name === 'srcset' || name === 'imagesrcset') {
      for (const cand of data.attrValue.split(',')) {
        if (classifyResourceUrl(cand.trim().split(/\s+/)[0] ?? '') === 'remote') ctx.counts.remoteBlocked++;
        else ctx.counts.removed++;
      }
      data.keepAttr = false;
      return;
    }
    const c = classifyResourceUrl(data.attrValue);
    if (c === 'data-image' && (name === 'src' || name === 'background' || name === 'poster')) return;
    if (c === 'cid') {
      const part = ctx.inline[data.attrValue.trim().slice(4)];
      if (part && name === 'src' && classifyResourceUrl(part) === 'data-image') {
        data.attrValue = part;
        ctx.counts.cidResolved++;
        return;
      }
    }
    if (c === 'remote') ctx.counts.remoteBlocked++;
    else ctx.counts.removed++;
    data.keepAttr = false;
  });

  // Web/mail links get target=_blank: the sandbox has no allow-popups, so a click can never navigate the reader frame
  // or open a window by itself; the host opens it in the system browser on an explicit click (ReaderFrame).
  // A remote-image placeholder gets the proxied image the user loaded, else it stays an empty, blocked <img>.
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (!ctx) return;
    const i = ctx.placeholders.get(node);
    if (i === undefined || node.hasAttribute('src')) return;
    const url = Object.hasOwn(ctx.remote, i) ? ctx.remote[i] : undefined;
    if (url !== undefined && isProxiedImageUrl(url)) {
      node.setAttribute('src', url);
      ctx.counts.remoteLoaded++;
    } else {
      ctx.counts.remoteBlocked++;
    }
  });

  purify.addHook('afterSanitizeAttributes', (node) => {
    if (!LINK_TAGS.has(node.nodeName.toLowerCase()) || !node.hasAttribute('href')) return;
    node.setAttribute('rel', 'noopener noreferrer');
    if (classifyLinkUrl(node.getAttribute('href') ?? '') !== 'fragment') node.setAttribute('target', '_blank');
  });

  const sanitize = (body: string, opts: SanitizeOptions = {}): Sanitized => {
    const bytes = new TextEncoder().encode(body).length;
    const simplified = (reason: 'size' | 'depth', text: string, depth: number, counts: SanitizeCounts): Sanitized =>
      ({ mode: 'simplified', reason, html: textToHtml(text), bytes, depth, counts });
    if (bytes > MAX_HTML_BYTES) return simplified('size', opts.kind === 'text' ? body.slice(0, MAX_HTML_BYTES) : simplifyText(body), 0, empty());
    const source = opts.kind === 'text' ? textToHtml(body, opts.links) : body;
    const inert = new win.DOMParser().parseFromString(source, 'text/html');
    const rawDepth = depthOf(inert.body ?? inert.createElement('body'));
    if (rawDepth > MAX_DEPTH) return simplified('depth', simplifyText(source), rawDepth, empty());
    ctx = { counts: empty(), inline: opts.inline ?? {}, remote: opts.remote ?? {}, placeholders: new WeakMap() };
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
  };

  const audit = (html: string): string[] => {
    const doc = new win.DOMParser().parseFromString(`<!doctype html><html><head></head><body>${html}</body></html>`, 'text/html');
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
        else if (n === 'target') {
          if (a.value !== '_blank') out.push('attr:target');
        } else if (FORBID_ATTR.includes(n)) out.push(`attr:${n}`);
        else if (n === 'href' && LINK_TAGS.has(tag)) {
          if (classifyLinkUrl(a.value) === 'blocked') out.push('link');
        } else if (RESOURCE_ATTRS.has(n) && classifyResourceUrl(a.value) !== 'data-image'
          && !(tag === 'img' && n === 'src' && isProxiedImageUrl(a.value))) out.push(`resource:${n}`);
      }
    }
    if (doc.head.children.length) out.push(`head:${Array.from(doc.head.children).map((e) => e.localName).join(',')}`);
    return out;
  };

  return { version: purify.version, sanitize, audit };
}

let appSanitizer: MailSanitizer | null = null;

/** The app window's sanitizer (created on first use). */
export function mailSanitizer(): MailSanitizer {
  return (appSanitizer ??= createMailSanitizer(window));
}

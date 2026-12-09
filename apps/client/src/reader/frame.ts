// SPDX-License-Identifier: AGPL-3.0-only
// The reader frame document (P6.07, ADR-0003): sanitized mail goes into an iframe `srcdoc` whose first element is the
// restrictive CSP, and the iframe carries `sandbox="allow-same-origin"` only — no scripts, forms, popups or top
// navigation. `allow-same-origin` lets the host size the frame and catch link clicks; nothing inside runs script.
import { READER_CSP, READER_SANDBOX, classifyLinkUrl } from './policy';

export { READER_CSP, READER_SANDBOX };

const BASE_STYLE = 'html,body{margin:0;padding:0;overflow-wrap:anywhere}body{padding:8px;font:14px/1.5 system-ui,sans-serif}img{max-width:100%;height:auto}';

/** Full document for the sandboxed frame; `html` must already be sanitized (sanitize.ts). */
export function readerDocument(html: string): string {
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${READER_CSP}">` +
    `<meta name="referrer" content="no-referrer"><style>${BASE_STYLE}</style></head><body>${html}</body></html>`;
}

/**
 * The URL a click on a frame link may open in the system browser: only http(s) and mailto, and only after the user
 * clicked (the caller is a click handler). Everything else (fragments, blocked schemes) opens nothing.
 */
export function externalLinkTarget(href: string | null): string | null {
  if (href === null) return null;
  const c = classifyLinkUrl(href);
  return c === 'http' || c === 'mailto' ? href.trim() : null;
}

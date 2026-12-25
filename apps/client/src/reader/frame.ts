// SPDX-License-Identifier: AGPL-3.0-only
// The reader frame document (P6.07, ADR-0003): sanitized mail goes into an iframe `srcdoc` whose first element is the
// restrictive CSP, and the iframe carries `sandbox="allow-same-origin"` only — no scripts, forms, popups or top
// navigation. `allow-same-origin` lets the host size the frame and catch link clicks; nothing inside runs script.
import { READER_CSP, READER_SANDBOX, classifyLinkUrl } from './policy';

export { READER_CSP, READER_SANDBOX };

const BASE_STYLE = 'html,body{margin:0;padding:0;overflow-wrap:anywhere}body{padding:8px;font:14px/1.5 system-ui,sans-serif}img{max-width:100%;height:auto}';

/** The look of a text message (P22.04); HTML mail gets none. */
export interface ReaderTheme {
  fontPx: number;
  lineHeight: number;
  /** `#RRGGBB`, as `background`. */
  color: string;
  background: string;
}

const COLOR = /^#[0-9A-Fa-f]{6}$/;
const between = (v: number, min: number, max: number) => typeof v === 'number' && v >= min && v <= max;

/** The rules of a theme; none unless every value is a number in range or a plain colour, so nothing else can reach the style. */
function themeStyle({ fontPx, lineHeight, color, background }: ReaderTheme): string {
  if (!between(fontPx, 6, 200) || !between(lineHeight, 1, 3) || !COLOR.test(color) || !COLOR.test(background)) return '';
  return `html{background:${background}}body{padding:0;color:${color};font-size:${fontPx}px;line-height:${lineHeight}}a{color:inherit}`;
}

/**
 * Full document for the sandboxed frame; `html` must already be sanitized (sanitize.ts). `theme` is for text only: without it
 * the document is the same, byte for byte, whatever the app looks like.
 */
export function readerDocument(html: string, theme?: ReaderTheme): string {
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${READER_CSP}">` +
    `<meta name="referrer" content="no-referrer"><style>${BASE_STYLE}${theme ? themeStyle(theme) : ''}</style></head><body>${html}</body></html>`;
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

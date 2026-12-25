// SPDX-License-Identifier: AGPL-3.0-only
// Remote images on user action (P11.04, ADR-0003 step 3; .claude/rules/mime-reader.md): the server pass replaces every
// remote image with an inert `<img data-towhom-remote="n">` placeholder (tracking pixels are already dropped there). The
// reader shows them blocked; only when the user asks does it fetch each one by its placeholder index through the
// backend image proxy (RemoteImageSource — the client never sends or opens the remote URL itself, I-03). Bytes that come
// back are bounded, sniffed and accepted only as PNG, GIF, JPEG or WebP, then handed to the sandboxed frame as a data:
// URL, so the frame CSP (`img-src data:`) never changes and nothing inside the frame ever touches the network.
import { MAX_HTML_BYTES } from './policy';

/** Placeholder attribute the server pass writes (backend/crates/mime/src/html.rs). */
export const REMOTE_ATTR = 'data-towhom-remote';
/** At most this many remote images load for one message; the rest stay blocked. */
export const MAX_REMOTE_IMAGES = 100;
/** Largest proxied image accepted (bytes). The backend proxy enforces its own limit first. */
export const MAX_PROXIED_IMAGE_BYTES = 1024 * 1024;
/** A data: URL of the largest accepted image (base64 + prefix). */
export const MAX_PROXIED_DATA_URI = Math.ceil(MAX_PROXIED_IMAGE_BYTES / 3) * 4 + 64;
/** Parallel proxy requests while loading one message's images. */
export const REMOTE_CONCURRENCY = 4;

/**
 * Fetches remote image `index` of a message through the backend image proxy (which hides the user's IP and user agent,
 * strips cookies and enforces size/type limits). Production: the proxy endpoint of TODO P8.20.
 */
export type RemoteImageSource = (accountId: string, messageId: string, index: number, signal?: AbortSignal) => Promise<Blob>;

export class RemoteContentUnavailableError extends Error {
  constructor() {
    super('remote content: the server does not offer this yet');
    this.name = 'RemoteContentUnavailableError';
  }
}

/** No server answered: the images need a connection (P21.04). */
export class RemoteContentOfflineError extends Error {
  constructor() {
    super('remote content: no connection to the server');
    this.name = 'RemoteContentOfflineError';
  }
}

/** Image source used until the backend serves the image proxy (TODO P8.20): loading reports unavailable. */
export const unavailableRemoteImageSource: RemoteImageSource = () => Promise.reject(new RemoteContentUnavailableError());

const INDEX = /^\d{1,6}$/;

/** Parses a placeholder value; null when it is not a plain index. */
export function remoteIndex(value: string | null): number | null {
  const v = (value ?? '').trim();
  return INDEX.test(v) ? Number(v) : null;
}

/** Placeholder indices in an HTML body (sorted, unique, bounded); [] for text bodies and oversized HTML. */
export function remoteImageIndices(body: { kind: 'html' | 'text'; content: string }, parser: DOMParser): number[] {
  if (body.kind !== 'html' || body.content.length > MAX_HTML_BYTES || !body.content.includes(REMOTE_ATTR)) return [];
  const doc = parser.parseFromString(body.content, 'text/html');
  const out = new Set<number>();
  for (const el of Array.from(doc.querySelectorAll(`img[${REMOTE_ATTR}]`))) {
    const i = remoteIndex(el.getAttribute(REMOTE_ATTR));
    if (i !== null) out.add(i);
  }
  return [...out].sort((a, b) => a - b);
}

type ImageType = 'image/png' | 'image/gif' | 'image/jpeg' | 'image/webp';

/** The image type the bytes really are (magic numbers), or null. The declared type is never trusted. */
export function sniffImage(b: Uint8Array): ImageType | null {
  const at = (sig: readonly number[], off = 0) => sig.every((x, i) => b[off + i] === x);
  if (at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (at([0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif';
  if (at([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at([0x52, 0x49, 0x46, 0x46]) && at([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A proxied image as a data: URL, or null when it is empty, too large or not a raster image we render. */
export async function proxiedImageDataUrl(blob: Blob): Promise<string | null> {
  if (blob.size === 0 || blob.size > MAX_PROXIED_IMAGE_BYTES) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_PROXIED_IMAGE_BYTES) return null;
  const type = sniffImage(bytes);
  return type ? `data:${type};base64,${base64(bytes)}` : null;
}

/** A data: URL the sanitizer may place on a remote-image placeholder (produced by proxiedImageDataUrl). */
export function isProxiedImageUrl(url: string): boolean {
  return url.length <= MAX_PROXIED_DATA_URI && /^data:image\/(png|gif|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url);
}

export interface RemoteLoad {
  /** Loaded images by placeholder index, as data: URLs. */
  images: Record<number, string>;
  /** Images the proxy refused, failed or returned in a form we do not render. */
  failed: number;
  /** The server does not offer the image proxy. */
  unavailable: boolean;
  /** The connection was missing or got lost: the images not in `images` can be asked for again. */
  offline: boolean;
}

/** Loads a message's remote images through the proxy, a few at a time; one failure never stops the others. */
export async function loadRemoteImages(
  source: RemoteImageSource, accountId: string, messageId: string, indices: readonly number[], signal?: AbortSignal,
): Promise<RemoteLoad> {
  const queue = indices.slice(0, MAX_REMOTE_IMAGES);
  const out: RemoteLoad = { images: {}, failed: 0, unavailable: false, offline: false };
  const worker = async () => {
    for (let i = queue.shift(); i !== undefined && !out.unavailable && !out.offline; i = queue.shift()) {
      if (signal?.aborted) return;
      try {
        const url = await proxiedImageDataUrl(await source(accountId, messageId, i, signal));
        if (url) out.images[i] = url;
        else out.failed++;
      } catch (e) {
        if (e instanceof RemoteContentUnavailableError) out.unavailable = true;
        else if (e instanceof RemoteContentOfflineError) out.offline = true;
        else out.failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(REMOTE_CONCURRENCY, queue.length) }, worker));
  return out;
}

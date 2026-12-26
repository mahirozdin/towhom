// SPDX-License-Identifier: AGPL-3.0-only
// Attachment bytes on the client (P11.08, UX-11; docs/architecture/sync.md#attachments). Bytes come only through the
// backend stream (I-03: AttachmentSource; production `createAttachmentSource` in src/sync/streams.ts, P8.15) and are never cached by this
// module. Two things can happen to them, both only after a click:
//   - **preview**, for the kinds store/attachments.ts `previewKind` allows (raster images, plain text): the bytes are
//     checked again here — an image must carry a PNG/JPEG/GIF/WebP signature (a program renamed "photo.png" is
//     refused), text must not hold NUL bytes — and sizes are bounded; the result is shown in a sandboxed frame under
//     the reader CSP (no scripts, no network; `previewDocument`);
//   - **save**, handed to the platform as a download (`application/octet-stream`, the cleaned file name): the app never
//     opens or runs a file. Executables need an extra confirmation in the UI and are never previewed.
import { READER_SANDBOX, type ReaderTheme, readerDocument } from '../../reader/frame';
import type { SaveOutcome } from '../../platform/adapter';
import { displayFilename, previewKind, type AttachmentMeta } from '../../store/attachments';

export { READER_SANDBOX as PREVIEW_SANDBOX };

export interface AttachmentRef {
  accountId: string;
  messageId: string;
  partId: string;
}

export interface AttachmentBytes {
  bytes: Uint8Array;
  /** The type the backend served (after its own declared-vs-sniffed check). */
  type: string;
}

/** Fetches one attachment through the backend (scoped stream grant; never from a provider). */
export type AttachmentSource = (ref: AttachmentRef, signal?: AbortSignal) => Promise<AttachmentBytes>;

/**
 * Hands bytes to the platform to save as a file (a download / save dialog) and says how it ended; it must never open
 * the file.
 */
export type AttachmentSaver = (filename: string, bytes: Uint8Array) => Promise<SaveOutcome> | SaveOutcome;

export interface AttachmentServices {
  source: AttachmentSource;
  save: AttachmentSaver;
}

export class AttachmentUnavailableError extends Error {
  constructor() {
    super('attachment: not available from the server');
    this.name = 'AttachmentUnavailableError';
  }
}

/** No server answered: the file needs a connection (P21.04). */
export class AttachmentOfflineError extends Error {
  constructor() {
    super('attachment: no connection to the server');
    this.name = 'AttachmentOfflineError';
  }
}

/** Source without a backend session: preview and save report unavailable. */
export const unavailableAttachmentSource: AttachmentSource = () => Promise.reject(new AttachmentUnavailableError());

/** Saves through the browser's download path as an opaque binary, so nothing renders or runs it. */
export const downloadSaver: AttachmentSaver = (filename, bytes) => {
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: 'application/octet-stream' }));
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  return 'downloaded';
};

export const defaultAttachmentServices: AttachmentServices = { source: unavailableAttachmentSource, save: downloadSaver };

export const PREVIEW_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const PREVIEW_MAX_TEXT_BYTES = 1024 * 1024;

export type ImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

const starts = (b: Uint8Array, sig: readonly number[], at = 0) => sig.every((v, i) => b[at + i] === v);

/** The raster image type the bytes really are (by signature), or null. */
export function sniffImage(b: Uint8Array): ImageType | null {
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts(b, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts(b, [0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif';
  if (starts(b, [0x52, 0x49, 0x46, 0x46]) && starts(b, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

export type Preview =
  | { readonly kind: 'image'; readonly dataUrl: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'refused'; readonly reason: 'mismatch' | 'too_large' | 'not_previewable' };

function base64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** What the preview may show of these bytes; anything that does not check out is refused, never shown. */
export function buildPreview(meta: Pick<AttachmentMeta, 'filename' | 'mimeType'>, bytes: Uint8Array): Preview {
  const kind = previewKind(meta);
  if (kind === 'image') {
    if (bytes.length > PREVIEW_MAX_IMAGE_BYTES) return { kind: 'refused', reason: 'too_large' };
    const type = sniffImage(bytes);
    return type ? { kind: 'image', dataUrl: `data:${type};base64,${base64(bytes)}` } : { kind: 'refused', reason: 'mismatch' };
  }
  if (kind === 'text') {
    if (bytes.length > PREVIEW_MAX_TEXT_BYTES) return { kind: 'refused', reason: 'too_large' };
    if (bytes.includes(0)) return { kind: 'refused', reason: 'mismatch' };
    return { kind: 'text', text: new TextDecoder('utf-8').decode(bytes) };
  }
  return { kind: 'refused', reason: 'not_previewable' };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The sandboxed frame document of a preview (reader CSP: images only from data:, no script, no network). */
export function previewDocument(p: Extract<Preview, { kind: 'image' | 'text' }>, alt: string, theme?: ReaderTheme): string {
  if (p.kind === 'image') return readerDocument(`<img alt="${escapeHtml(alt)}" src="${p.dataUrl}">`);
  const font = theme ? 'font-family:ui-monospace,monospace' : 'font:13px/1.5 ui-monospace,monospace';
  return readerDocument(`<pre style="margin:0;white-space:pre-wrap;overflow-wrap:anywhere;${font}" dir="auto">${escapeHtml(p.text)}</pre>`, theme);
}

/** The name a file is saved under: the cleaned display name, or a neutral one when nothing usable is left. */
export function saveName(filename: string): string {
  return displayFilename(filename) || 'attachment';
}

// SPDX-License-Identifier: AGPL-3.0-only
// Message size limits (P12.02, docs/product/ux.md "Compose": provider-specific size limits). The limit is the
// mailbox's message bound (the backend refines what the server advertises with the provider preset, e.g. 25 MB for
// Google: backend/crates/provider-presets). The estimate is what the composed MIME message will weigh: text parts
// as UTF-8, binary parts (inline images, attachments) base64-encoded with line breaks, plus header room.

/** Header and MIME structure allowance per message. */
export const HEADER_ALLOWANCE = 4096;
/** Share of the limit from which the composer warns before it is reached. */
export const NEAR_LIMIT = 0.9;

export interface SizeParts {
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  /** Inline parts by Content-ID, as data: URLs. */
  readonly inline?: Readonly<Record<string, string>>;
  /** Attachment sizes in bytes. */
  readonly attachments?: readonly number[];
}

const utf8 = (s: string) => new TextEncoder().encode(s).length;

/** Encoded size of `bytes` binary bytes: base64 (4 per 3) with CRLF after every 76 characters. */
export function base64Size(bytes: number): number {
  const chars = Math.ceil(Math.max(0, bytes) / 3) * 4;
  return chars + Math.ceil(chars / 76) * 2;
}

/** Decoded byte size of a base64 data: URL; 0 when it is not one. */
export function dataUrlBytes(url: string): number {
  const m = /^data:[^,]*;base64,([a-z0-9+/=\s]*)$/i.exec(url);
  if (!m) return 0;
  const b64 = (m[1] ?? '').replace(/\s+/g, '');
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/** Estimated size of the sent message in bytes. */
export function estimateMessageBytes(p: SizeParts): number {
  const inline = Object.values(p.inline ?? {}).reduce((n, u) => n + base64Size(dataUrlBytes(u)), 0);
  const files = (p.attachments ?? []).reduce((n, b) => n + base64Size(b), 0);
  return HEADER_ALLOWANCE + utf8(p.subject) + utf8(p.text) + (p.html ? utf8(p.html) : 0) + inline + files;
}

export type SizeState = 'ok' | 'near' | 'over';

/** Where `bytes` stands against `limit` (no limit known: always ok). */
export function sizeState(bytes: number, limit: number | null | undefined): SizeState {
  if (!limit || !Number.isFinite(limit) || limit <= 0) return 'ok';
  if (bytes > limit) return 'over';
  return bytes >= limit * NEAR_LIMIT ? 'near' : 'ok';
}

/** Megabytes with one decimal, as the UI locale writes it. */
export function megabytes(bytes: number, locale: string): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / 1_000_000);
}

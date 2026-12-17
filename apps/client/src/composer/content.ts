// SPDX-License-Identifier: AGPL-3.0-only
// The draft content the backend composes (contracts/openapi.yaml `DraftContent`), from a local draft: the same for
// the composer's provider autosave (composer/autosave.ts) and the dispatch of a queued send (sync/drafts.ts).
// P12.20: a rich draft adds `body_html` (the composed HTML; `body_text` is its plain-text alternative) and its inline
// images as `inline_parts` (Content-ID, image type, base64 bytes) — the backend writes `multipart/alternative`.
// P12.21: the From the user picked goes as `from` (the backend accepts only the account's usable sender addresses).
import type { DraftContent, DraftInlinePart } from '../generated/api';
import type { DraftInput } from '../store/drafts';

const DATA_URL = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;

/** A data: URL as an inline part (`image/jpg` named `image/jpeg`); null when it is not a raster image. */
export function inlinePart(contentId: string, url: string): DraftInlinePart | null {
  const m = DATA_URL.exec(url);
  if (!m?.[1] || !m[2]) return null;
  const type = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  return { content_id: contentId, content_type: type, data: m[2] };
}

export function draftContent(d: DraftInput): DraftContent {
  const base: DraftContent = {
    to: d.to, cc: d.cc, ...(d.bcc?.length ? { bcc: d.bcc } : {}), subject: d.subject, body_text: d.body,
    // P12.21: the picked From (omitted = the account's own address, as older backends expect).
    ...(d.from ? { from: d.from } : {}),
  };
  if (d.html === undefined) return base;
  const parts = Object.entries(d.inline ?? {}).flatMap(([cid, url]) => {
    const p = inlinePart(cid, url);
    return p ? [p] : [];
  });
  return { ...base, body_html: d.html, ...(parts.length ? { inline_parts: parts } : {}) };
}

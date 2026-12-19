// SPDX-License-Identifier: AGPL-3.0-only
// Draft IDs the client chooses (P16.04). The ID of a local draft becomes the backend's DraftId (`POST /v1/drafts`),
// and backend IDs are time-ordered UUIDv7 (RFC 9562 §5.7; docs/architecture/data-model.md, backend/crates/domain/src/
// id.rs): a version 4 UUID is refused as "draft_id must be an ID". Layout: 48-bit Unix time in milliseconds, version
// 7, 12 random bits, variant 10, 62 random bits; canonical lower-case text.

/** A new UUIDv7 for a draft. `now` and `random` are injectable for tests (defaults: Date.now, Web Crypto). */
export function newDraftId(
  now: () => number = Date.now,
  random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b),
): string {
  const b = random(new Uint8Array(16));
  let ms = Math.max(0, Math.floor(now()));
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  b[6] = 0x70 | ((b[6] ?? 0) & 0x0f);
  b[8] = 0x80 | ((b[8] ?? 0) & 0x3f);
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Whether `id` is a draft ID the backend accepts: a canonical lower-case UUIDv7 with the RFC 9562 variant (P16.25).
 * A local draft saved before P16.04 holds a version 4 UUID; the store re-keys it when it opens (store/localStore.ts).
 */
export function isDraftId(id: string): boolean {
  return UUID_V7.test(id);
}

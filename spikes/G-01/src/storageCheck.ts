// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the OPFS probe (unit-tested in scripts/test.mjs).

/** Deterministic byte pattern; `seed` changes it per launch so a stale file never passes. */
export function fillPattern(size: number, seed: number): Uint8Array {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed * 7) & 0xff;
  return b;
}

/** FNV-1a 32-bit over the bytes. */
export function checksum(b: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) {
    h ^= b[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

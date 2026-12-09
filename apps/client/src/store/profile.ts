// SPDX-License-Identifier: AGPL-3.0-only
// Local profile = backend instance + organization (ADR-0002, blueprint §9.5). Each profile has its own database file
// and its own key pair, so changing the server address or the organization opens a separate encrypted store, and data
// of one instance is never read into another (E03).

export interface LocalProfile {
  /** Stable identity of the backend instance (from the capability handshake). */
  instanceId: string;
  /** The organization the session acts in. */
  organizationId: string;
}

export class InvalidProfileError extends Error {
  constructor(field: string) {
    super(`local profile: ${field} must be a non-empty string`);
    this.name = 'InvalidProfileError';
  }
}

function check(p: LocalProfile): void {
  if (typeof p.instanceId !== 'string' || p.instanceId.trim() === '') throw new InvalidProfileError('instanceId');
  if (typeof p.organizationId !== 'string' || p.organizationId.trim() === '') throw new InvalidProfileError('organizationId');
}

/**
 * Opaque, filename-safe key of a profile: `p-` + 32 hex of SHA-256 over the length-prefixed pair (no separator
 * ambiguity: ("a:b","c") and ("a","b:c") differ). The instance address or name never appears in a file name.
 */
export async function profileKey(p: LocalProfile): Promise<string> {
  check(p);
  const text = `${p.instanceId.length}:${p.instanceId}|${p.organizationId.length}:${p.organizationId}`;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let hex = '';
  for (let i = 0; i < 16; i++) hex += (d[i] ?? 0).toString(16).padStart(2, '0');
  return `p-${hex}`;
}

/** OPFS file of a profile's database. */
export function profileDbFile(key: string): string {
  return `/${key}.sqlite3`;
}

// SPDX-License-Identifier: AGPL-3.0-only
// The server address control of the sign-in screen (P6.06, I-12, ADR-0013, D-08). Empty = the official backend
// this build targets; anything else is a custom address that must be HTTPS (plain HTTP only on loopback for
// development) with no credentials, query or fragment. A custom address is remembered locally and reused until
// the user changes it; all data and connections then go only to that server (the network layer binds to it).
import { type BackendEndpoint, DEFAULT_BACKEND_ADDRESS, NetworkBoundaryError, resolveBackend } from '../sync/network';

export type ServerAddress =
  | { readonly kind: 'official' }
  | { readonly kind: 'custom'; /** Canonical form: origin + path, no trailing slash. */ readonly address: string };

export type AddressProblem = 'not_https' | 'invalid' | 'has_credentials_or_query';

/** The entered address cannot be used. */
export class ServerAddressError extends Error {
  readonly problem: AddressProblem;
  constructor(problem: AddressProblem) {
    super(`server address refused: ${problem}`);
    this.name = 'ServerAddressError';
    this.problem = problem;
  }
}

/**
 * Parses what the user typed. Empty (or only spaces) = official. A bare host (`mail.example.org`) means HTTPS.
 * Explicit `http://` is refused unless the host is loopback; so are credentials, a query and a fragment.
 */
export function parseServerAddress(input: string): ServerAddress {
  const raw = input.trim();
  if (raw === '') return Object.freeze({ kind: 'official' });
  if (/\s/.test(raw)) throw new ServerAddressError('invalid');
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  if (hasScheme && !/^https?:\/\//i.test(raw)) throw new ServerAddressError('not_https');
  let url: URL;
  try {
    url = new URL(hasScheme ? raw : `https://${raw}`);
  } catch {
    throw new ServerAddressError('invalid');
  }
  if (url.hostname === '') throw new ServerAddressError('invalid');
  if (url.username || url.password || url.search || url.hash || raw.endsWith('?') || raw.endsWith('#')) {
    throw new ServerAddressError('has_credentials_or_query');
  }
  try {
    const endpoint = resolveBackend(url.href, url.origin);
    return Object.freeze({ kind: 'custom', address: endpoint.httpBase });
  } catch (e) {
    if (e instanceof NetworkBoundaryError) throw new ServerAddressError('not_https');
    throw e;
  }
}

/** Build-time official backend (VITE_TOWHOM_BACKEND, default the same-origin /api prefix). */
export function officialBackendAddress(): string {
  return (import.meta.env['VITE_TOWHOM_BACKEND'] as string | undefined) ?? DEFAULT_BACKEND_ADDRESS;
}

/** The backend endpoint an address resolves to (the official one resolved against the page origin). */
export function endpointFor(address: ServerAddress, pageOrigin: string, official = officialBackendAddress()): BackendEndpoint {
  return resolveBackend(address.kind === 'official' ? official : address.address, pageOrigin);
}

/** Minimal key-value storage (localStorage on the web, the shell's preference store elsewhere). */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const SERVER_ADDRESS_KEY = 'towhom.serverAddress';

/**
 * Remembers the chosen address on this device. Only a custom address is written (official = no entry). Storage
 * that throws (private mode, blocked site data) or holds an unusable value reads as official, never as an error.
 */
export class ServerAddressStore {
  constructor(private readonly storage: KeyValueStorage | undefined) {}

  load(): ServerAddress {
    try {
      const v = this.storage?.getItem(SERVER_ADDRESS_KEY);
      if (!v) return { kind: 'official' };
      const parsed = parseServerAddress(v);
      return parsed;
    } catch {
      return { kind: 'official' };
    }
  }

  save(address: ServerAddress): void {
    try {
      if (address.kind === 'official') this.storage?.removeItem(SERVER_ADDRESS_KEY);
      else this.storage?.setItem(SERVER_ADDRESS_KEY, address.address);
    } catch {
      // Not remembered on this device; the session still uses the address.
    }
  }
}

/** Display text for the address field: empty for official. */
export function addressText(address: ServerAddress): string {
  return address.kind === 'official' ? '' : address.address;
}

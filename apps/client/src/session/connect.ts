// SPDX-License-Identifier: AGPL-3.0-only
// Server selection on the sign-in screen (P6.06): parse the address, bind the network layer to it, run the
// capability handshake and only then remember the address on this device. A refused address is never cached.
// Checks can overlap (P6.13): only the latest remembering check of a store may save, so a stale handshake for
// server A that answers after the check for server B started never overwrites B (or saves A when B was refused).
// Tabs on the same origin have their own store objects but share the storage (P6.16): every remembering check
// also claims a shared token there, so a slow check in one tab never saves over a newer check from another tab.
// P16 review r1: the surface first admits the chosen origin (the desktop page CSP); 'reload' ends the check unsent.
// P16 review r2: a remembered address is reported to the surface (`remembered`), which keeps its origin admitted.
import { createBackendClient } from '../sync/network';
import { type ServerIdentity, handshake } from './handshake';
import { type ServerAddressStore, endpointFor, officialBackendAddress, parseServerAddress } from './serverAddress';

/**
 * The loaded page cannot reach the chosen server yet (P16 review r1): the surface admitted its origin for the next
 * load (Electron: the page CSP the shell serves). Nothing was sent and nothing remembered.
 */
export class PageReloadRequired extends Error {
  constructor() {
    super('the page must reload to reach this server');
    this.name = 'PageReloadRequired';
  }
}

export type AdmitBackend = (origin: string | null) => Promise<'ready' | 'reload'>;

export interface ConnectDeps {
  store: ServerAddressStore;
  pageOrigin: string;
  /** Build-time official backend (default VITE_TOWHOM_BACKEND or /api). */
  official?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Remember the address on this device after the handshake (default true; false when only re-verifying). */
  remember?: boolean;
  /** Asks the surface to let the page reach the server first (PlatformAdapter.admitBackend); omitted = not asked. */
  admit?: AdmitBackend;
  /**
   * Told the origin (null = official) once the address was remembered (PlatformAdapter.rememberBackend, P16 review
   * r2); best effort, a failure never fails the check.
   */
  remembered?: (origin: string | null) => Promise<void>;
}

/** Latest remembering check per address store; a check saves only while it is still the latest. */
const latestCheck = new WeakMap<ServerAddressStore, number>();

/** Verifies the typed address (empty = official) and remembers it. Throws ServerAddressError or HandshakeError. */
export async function connectToServer(input: string, deps: ConnectDeps): Promise<ServerIdentity> {
  const remember = deps.remember ?? true;
  const check = remember ? (latestCheck.get(deps.store) ?? 0) + 1 : 0;
  if (remember) latestCheck.set(deps.store, check);
  const token = remember ? deps.store.beginCheck() : undefined;
  try {
    const address = parseServerAddress(input);
    const endpoint = endpointFor(address, deps.pageOrigin, deps.official ?? officialBackendAddress());
    const origin = address.kind === 'custom' ? endpoint.origin : null;
    if (deps.admit && (await deps.admit(origin)) === 'reload') {
      throw new PageReloadRequired();
    }
    const client = createBackendClient(endpoint, deps.fetch ? { fetch: deps.fetch } : {});
    const server = await handshake(address, endpoint, client, deps.signal);
    if (remember && latestCheck.get(deps.store) === check && deps.store.isLatestCheck(token)) {
      deps.store.save(address);
      await deps.remembered?.(origin).catch(() => undefined);
    }
    return server;
  } finally {
    deps.store.endCheck(token);
  }
}

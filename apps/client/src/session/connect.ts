// SPDX-License-Identifier: AGPL-3.0-only
// Server selection on the sign-in screen (P6.06): parse the address, bind the network layer to it, run the
// capability handshake and only then remember the address on this device. A refused address is never cached.
// Checks can overlap (P6.13): only the latest remembering check of a store may save, so a stale handshake for
// server A that answers after the check for server B started never overwrites B (or saves A when B was refused).
// Tabs on the same origin have their own store objects but share the storage (P6.16): every remembering check
// also claims a shared token there, so a slow check in one tab never saves over a newer check from another tab.
import { createBackendClient } from '../sync/network';
import { type ServerIdentity, handshake } from './handshake';
import { type ServerAddressStore, endpointFor, officialBackendAddress, parseServerAddress } from './serverAddress';

export interface ConnectDeps {
  store: ServerAddressStore;
  pageOrigin: string;
  /** Build-time official backend (default VITE_TOWHOM_BACKEND or /api). */
  official?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Remember the address on this device after the handshake (default true; false when only re-verifying). */
  remember?: boolean;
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
    const client = createBackendClient(endpoint, deps.fetch ? { fetch: deps.fetch } : {});
    const server = await handshake(address, endpoint, client, deps.signal);
    if (remember && latestCheck.get(deps.store) === check && deps.store.isLatestCheck(token)) deps.store.save(address);
    return server;
  } finally {
    deps.store.endCheck(token);
  }
}

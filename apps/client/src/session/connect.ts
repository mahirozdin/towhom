// SPDX-License-Identifier: AGPL-3.0-only
// Server selection on the sign-in screen (P6.06): parse the address, bind the network layer to it, run the
// capability handshake and only then remember the address on this device. A refused address is never cached.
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

/** Verifies the typed address (empty = official) and remembers it. Throws ServerAddressError or HandshakeError. */
export async function connectToServer(input: string, deps: ConnectDeps): Promise<ServerIdentity> {
  const address = parseServerAddress(input);
  const endpoint = endpointFor(address, deps.pageOrigin, deps.official ?? officialBackendAddress());
  const client = createBackendClient(endpoint, deps.fetch ? { fetch: deps.fetch } : {});
  const server = await handshake(address, endpoint, client, deps.signal);
  if (deps.remember ?? true) deps.store.save(address);
  return server;
}

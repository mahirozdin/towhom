// SPDX-License-Identifier: AGPL-3.0-only
// Backend reachability for the start page (P4.05). The client talks only to the ToWhom backend (I-03): the call
// goes through the generated API client (I-16) bound to the backend by the network layer (src/sync/network.ts,
// P6.03). In development and in verify:smoke the Vite server proxies the same-origin /api prefix to the backend.
import type { ApiClient } from '../generated/api';
import { type ServerAddress, endpointFor, officialBackendAddress } from '../session/serverAddress';
import { createBackendClient } from '../sync/network';

export type BackendStatus = 'checking' | 'ok' | 'down';

export async function checkBackend(client: Pick<ApiClient, 'getHealth'>, signal?: AbortSignal): Promise<'ok' | 'down'> {
  try {
    const body: unknown = await client.getHealth(signal ? { signal } : {});
    return typeof body === 'object' && body !== null && (body as { status?: unknown }).status === 'ok' ? 'ok' : 'down';
  } catch {
    return 'down';
  }
}

export interface ConfiguredBackendDeps {
  pageOrigin: string;
  /** Build-time official backend (default VITE_TOWHOM_BACKEND or /api). */
  official?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Startup check against the server this device is configured for (I-12): a saved custom address is asked, never the
 * official backend. An address that cannot resolve here (e.g. the relative official default inside a bundled
 * app:// shell) reads as down without sending anything.
 */
export async function checkConfiguredBackend(address: ServerAddress, deps: ConfiguredBackendDeps): Promise<'ok' | 'down'> {
  let client: ApiClient;
  try {
    const endpoint = endpointFor(address, deps.pageOrigin, deps.official ?? officialBackendAddress());
    client = createBackendClient(endpoint, deps.fetch ? { fetch: deps.fetch } : {});
  } catch {
    return 'down';
  }
  return checkBackend(client, deps.signal);
}

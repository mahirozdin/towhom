// SPDX-License-Identifier: AGPL-3.0-only
// Backend reachability for the start page (P4.05). The client talks only to the ToWhom backend (I-03): the call
// goes through the generated API client (I-16) bound to the backend by the network layer (src/sync/network.ts,
// P6.03). In development and in verify:smoke the Vite server proxies the same-origin /api prefix to the backend.
import type { ApiClient } from '../generated/api';

export type BackendStatus = 'checking' | 'ok' | 'down';

export async function checkBackend(client: Pick<ApiClient, 'getHealth'>, signal?: AbortSignal): Promise<'ok' | 'down'> {
  try {
    const body: unknown = await client.getHealth(signal ? { signal } : {});
    return typeof body === 'object' && body !== null && (body as { status?: unknown }).status === 'ok' ? 'ok' : 'down';
  } catch {
    return 'down';
  }
}

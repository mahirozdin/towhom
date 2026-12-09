// SPDX-License-Identifier: AGPL-3.0-only
// Backend reachability for the start page (P4.05). The client talks only to the ToWhom backend (I-03); in
// development and in verify:smoke the Vite server proxies the same-origin /api prefix to it (vite.config.ts).
// The real API client is generated from contracts/openapi.yaml (P4.06, I-16) and replaces this call.

export type BackendStatus = 'checking' | 'ok' | 'down';

export const HEALTH_PATH = '/api/health';

export async function checkBackend(fetchFn: typeof fetch = fetch, signal?: AbortSignal): Promise<'ok' | 'down'> {
  try {
    const res = await fetchFn(HEALTH_PATH, { cache: 'no-store', ...(signal ? { signal } : {}) });
    if (!res.ok) return 'down';
    const body: unknown = await res.json();
    return typeof body === 'object' && body !== null && (body as { status?: unknown }).status === 'ok' ? 'ok' : 'down';
  } catch {
    return 'down';
  }
}

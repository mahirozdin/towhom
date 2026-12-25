// SPDX-License-Identifier: AGPL-3.0-only
// P8.21 acceptance (client half): the production ServerSearchSource asks only the backend (I-03) through the
// generated client: `POST /v1/search` with the bearer token, the organization, an Idempotency-Key and the
// ServerSearchRequest body unchanged; the SearchResult comes back as the ServerSearchResponse MailSearch merges.
// Expected values come from contracts/openapi.yaml and apps/client/src/features/mail/mailSearch.ts: 503
// provider_unavailable is "server search unavailable" (ServerSearchUnavailableError), any other error is a failure,
// abort propagates.
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../src/generated/api';
import { ServerSearchUnavailableError, type ServerSearchRequest } from '../src/features/mail/mailSearch';
import { createServerSearchSource } from '../src/sync/search';

const ACC = '01900000-0000-7000-8000-00000001a001';
const MSG = '01900000-0000-7000-8000-00000004a003';
const ORG = '01900000-0000-7000-8000-00000000a0a0';
const BASE = 'https://mail.example.org';

interface Seen {
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
}

function backend(answer: () => Response) {
  const seen: Seen[] = [];
  const fetchFn = ((input: string, init: RequestInit) => {
    seen.push({
      url: new URL(input), method: init.method ?? 'GET', headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    if (init.signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
    return Promise.resolve(answer());
  }) as unknown as typeof fetch;
  return { api: createApiClient({ baseUrl: BASE, fetch: fetchFn, token: () => 'twa_session' }), seen };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(status: number, code: string): Response {
  return json(status, { error: { code, message: 'x', retryable: code === 'provider_unavailable', request_id: 'r' } });
}

const REQUEST: ServerSearchRequest = {
  account_ids: [ACC], text: 'ışık raporu', after: '2026-12-01T00:00:00.000Z', unread: true, limit: 50,
};

const HIT = {
  account_id: ACC, message_id: MSG, thread_id: '01900000-0000-7000-8000-00000007a001',
  received_at: '2026-12-09T10:00:00.000Z', sender: 'Mehmet', subject: 'IŞIK raporu', seen: false,
};

describe('production server search source', () => {
  it('posts the request to the backend only and returns its answer', async () => {
    const { api, seen } = backend(() => json(200, { hits: [HIT], complete: false }));
    let n = 0;
    const source = createServerSearchSource(api, { organizationId: ORG, newKey: () => `key-${++n}` });
    const res = await source(REQUEST);
    expect(res).toEqual({ hits: [HIT], complete: false });
    await source(REQUEST);
    expect(seen).toHaveLength(2);
    const [first, second] = seen as [Seen, Seen];
    expect(first.url.origin).toBe(BASE);
    expect(first.url.pathname).toBe('/v1/search');
    expect(first.method).toBe('POST');
    expect(first.body).toEqual(REQUEST);
    expect(first.headers.get('authorization')).toBe('Bearer twa_session');
    expect(first.headers.get('x-organization-id')).toBe(ORG);
    expect([first.headers.get('idempotency-key'), second.headers.get('idempotency-key')]).toEqual(['key-1', 'key-2']);
  });

  it('reports provider_unavailable as unavailable and anything else as a failure', async () => {
    await expect(createServerSearchSource(backend(() => error(503, 'provider_unavailable')).api)(REQUEST))
      .rejects.toBeInstanceOf(ServerSearchUnavailableError);
    for (const [status, code] of [[404, 'not_found'], [400, 'bad_request'], [429, 'rate_limited']] as const) {
      const p = createServerSearchSource(backend(() => error(status, code)).api)(REQUEST);
      await expect(p).rejects.toMatchObject({ code });
      await expect(p).rejects.not.toBeInstanceOf(ServerSearchUnavailableError);
    }
  });

  it('propagates an abort', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const p = createServerSearchSource(backend(() => json(200, { hits: [], complete: true })).api)(REQUEST, ctl.signal);
    await expect(p).rejects.not.toBeInstanceOf(ServerSearchUnavailableError);
    await expect(p).rejects.toBeDefined();
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// P8.20 acceptance (client half): the production image proxy and unsubscribe sources talk only to the backend (I-03)
// and never send a remote or list URL. Expected values come from contracts/openapi.yaml (getRemoteImage,
// unsubscribeMessage) and docs/product/ux.md: an image is asked for by placeholder index and comes back with the type
// the backend served; an unsubscribe sends the message ID plus an Idempotency-Key and no body; a 409 conflict (the
// message does not qualify) is "not available", other errors fail; abort propagates.
import { describe, expect, it } from 'vitest';
import { ApiError, createApiClient } from '../src/generated/api';
import { UnsubscribeUnavailableError } from '../src/reader/unsubscribe';
import { createRemoteImageSource, createUnsubscribeSource } from '../src/sync/remoteContent';

const ACC = '01900000-0000-7000-8000-00000001a001';
const MSG = '01900000-0000-7000-8000-00000004a001';
const ORG = '01900000-0000-7000-8000-00000000a0a0';
const BASE = 'https://mail.example.org';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

interface Seen {
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
}

function backend(route: (url: URL) => Response) {
  const seen: Seen[] = [];
  const fetchFn = ((input: string, init: RequestInit) => {
    const url = new URL(input);
    seen.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body });
    if (init.signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
    return Promise.resolve(route(url));
  }) as unknown as typeof fetch;
  return { api: createApiClient({ baseUrl: BASE, fetch: fetchFn, token: () => 'twa_session' }), seen };
}

function error(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: { code, message: 'x', retryable: false, request_id: 'r' } }), {
    status, headers: { 'content-type': 'application/json' },
  });
}

describe('createRemoteImageSource', () => {
  it('asks the backend proxy by index only and returns the served bytes and type', async () => {
    const { api, seen } = backend(() => new Response(PNG.slice().buffer, { status: 200, headers: { 'content-type': 'image/png' } }));
    const blob = await createRemoteImageSource(api, { organizationId: ORG })(ACC, MSG, 3);
    expect(blob.type).toBe('image/png');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PNG);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.origin).toBe(BASE);
    expect(seen[0]?.url.pathname).toBe(`/v1/accounts/${ACC}/messages/${MSG}/remote-images/3`);
    expect(seen[0]?.url.search).toBe('');
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer twa_session');
    expect(seen[0]?.headers.get('x-organization-id')).toBe(ORG);
  });

  it('fails a refused image and never asks for a malformed index', async () => {
    const { api, seen } = backend(() => error(404, 'not_found'));
    const source = createRemoteImageSource(api);
    await expect(source(ACC, MSG, 0)).rejects.toBeInstanceOf(ApiError);
    await expect(source(ACC, MSG, -1)).rejects.toBeInstanceOf(RangeError);
    await expect(source(ACC, MSG, 1.5)).rejects.toBeInstanceOf(RangeError);
    expect(seen).toHaveLength(1);
  });

  it('propagates abort', async () => {
    const { api } = backend(() => new Response(PNG.slice().buffer, { status: 200 }));
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(createRemoteImageSource(api)(ACC, MSG, 0, ctrl.signal)).rejects.toThrow();
  });
});

describe('createUnsubscribeSource', () => {
  it('posts the message only, with a fresh Idempotency-Key per request', async () => {
    const { api, seen } = backend(() => new Response(JSON.stringify({ status: 'accepted', host: 'news.example' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const source = createUnsubscribeSource(api, { organizationId: ORG });
    await source(ACC, MSG);
    await source(ACC, MSG);
    expect(seen.map((s) => [s.method, s.url.pathname])).toEqual([
      ['POST', `/v1/accounts/${ACC}/messages/${MSG}/unsubscribe`],
      ['POST', `/v1/accounts/${ACC}/messages/${MSG}/unsubscribe`],
    ]);
    expect(seen[0]?.body).toBeUndefined();
    const keys = seen.map((s) => s.headers.get('idempotency-key'));
    expect(keys[0]).toMatch(/^unsub_[0-9a-f-]{36}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('maps a message that does not qualify to "not available" and keeps other errors', async () => {
    const conflict = backend(() => error(409, 'conflict'));
    await expect(createUnsubscribeSource(conflict.api)(ACC, MSG)).rejects.toBeInstanceOf(UnsubscribeUnavailableError);
    const down = backend(() => error(503, 'provider_unavailable'));
    const err = await createUnsubscribeSource(down.api)(ACC, MSG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).not.toBeInstanceOf(UnsubscribeUnavailableError);
  });
});

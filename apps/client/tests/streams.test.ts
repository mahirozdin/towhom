// SPDX-License-Identifier: AGPL-3.0-only
// P8.15 acceptance (client half): the production BodySource and AttachmentSource go through the generated client to
// the backend only (I-03): grant first (bound to this caller and target), then the stream with the bearer token and
// the grant. Expected values come from contracts/openapi.yaml and docs/architecture/sync.md#attachments: the body
// arrives as html/text; inline cid: images become data: URLs only when served as PNG/JPEG/GIF/WebP; attachment bytes
// come back byte for byte with the type the backend served (octet-stream for an executable); not_found, too_large and
// provider_unavailable are "not available" for the UI, anything else is a failure; abort propagates.
import { describe, expect, it } from 'vitest';
import { ApiError, createApiClient } from '../src/generated/api';
import { AttachmentUnavailableError } from '../src/features/mail/attachmentFiles';
import { BodyUnavailableError } from '../src/store/mailbox';
import { createAttachmentSource, createBodySource } from '../src/sync/streams';

const ACC = '01900000-0000-7000-8000-00000001a001';
const MSG = '01900000-0000-7000-8000-00000004a001';
const ORG = '01900000-0000-7000-8000-00000000a0a0';
const BASE = 'https://mail.example.org';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const EXE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03]);

interface Seen {
  url: URL;
  headers: Headers;
}

type Route = (url: URL) => Response;

function backend(routes: Record<string, Route>) {
  const seen: Seen[] = [];
  const fetchFn = ((input: string, init: RequestInit) => {
    const url = new URL(input);
    seen.push({ url, headers: new Headers(init.headers) });
    if (init.signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
    for (const [suffix, route] of Object.entries(routes)) {
      if (url.pathname.endsWith(suffix)) return Promise.resolve(route(url));
    }
    return Promise.resolve(json(404, { error: { code: 'not_found', message: 'Not found', retryable: false, request_id: 'r' } }));
  }) as unknown as typeof fetch;
  const api = createApiClient({ baseUrl: BASE, fetch: fetchFn, token: () => 'twa_session' });
  return { api, seen };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(status: number, code: string): Response {
  return json(status, { error: { code, message: 'x', retryable: code === 'provider_unavailable', request_id: 'r' } });
}

/** Issues a grant naming its target, like the backend does. */
const grant: Route = (url) => {
  const target = url.searchParams.get('target');
  const part = url.searchParams.get('part_id');
  return json(200, { grant: `g-${target}-${part ?? ''}`, url: 'ignored', expires_at: '2026-12-12T08:00:00.000Z' });
};

function bytes(status: number, b: Uint8Array, type: string): Response {
  return new Response(b.slice().buffer, { status, headers: { 'content-type': type, 'content-disposition': 'attachment; filename="x"' } });
}

describe('createBodySource', () => {
  it('hands the header fields on, bounded, and tells when the server cut them (P21.12)', async () => {
    const answer = { kind: 'text', content: 'x', simplified: false, remote_images: 0, inline: [] };
    const headers = [{ name: 'X', value: 'ş'.repeat(9000) }, ...Array.from({ length: 300 }, (_, i) => ({ name: `X-${i}`, value: 'v' }))];
    const { api } = backend({ '/stream-grant': grant, '/body': () => json(200, { ...answer, headers, headers_truncated: true }) });
    const body = await createBodySource(api)(ACC, MSG);
    expect([body.headers?.length, body.headers?.[0]?.value.length, body.headersCut]).toEqual([200, 8192, true]);
    expect(body.checks).toBe(''); // the server vouches for no result (P21.14)
    const vouched = backend({ '/stream-grant': grant, '/body': () => json(200, { ...answer, headers, authentication_results: 'mx.example; dkim=pass' }) });
    expect((await createBodySource(vouched.api)(ACC, MSG)).checks).toBe('mx.example; dkim=pass');
    const old = backend({ '/stream-grant': grant, '/body': () => json(200, answer) });
    expect(await createBodySource(old.api)(ACC, MSG)).toEqual({ kind: 'text', content: 'x' });
  });

  it('reads the source through its own grant, as text, at most 1 MiB of it (P21.12)', async () => {
    const te = new TextEncoder();
    let raw = te.encode('Subject: Ş\r\n\r\nMerhaba');
    const { api, seen } = backend({ '/stream-grant': grant, '/source': () => bytes(200, raw, 'application/octet-stream') });
    const source = createBodySource(api, { organizationId: ORG });
    expect(await source.source(ACC, MSG)).toEqual({ text: 'Subject: Ş\r\n\r\nMerhaba', cut: false });
    expect(seen.map((s) => `${s.url.pathname.split('/').pop()}${s.url.search}`)).toEqual(['stream-grant?target=raw', 'source?grant=g-raw-']);
    raw = new Uint8Array(1024 * 1024 + 1).fill(97);
    const long = await source.source(ACC, MSG);
    expect([long.text.length, long.cut]).toEqual([1024 * 1024, true]);
  });

  it.each([[404, 'not_found'], [413, 'too_large'], [400, 'bad_request']])('a source the server refuses (%i) is not available', async (status, code) => {
    const { api } = backend({ '/stream-grant': () => error(status, code) });
    await expect(createBodySource(api).source(ACC, MSG)).rejects.toBeInstanceOf(BodyUnavailableError);
  });

  it('fetches a grant, then the body with the grant and the bearer token, and inlines cid: images', async () => {
    const { api, seen } = backend({
      '/stream-grant': grant,
      '/body': () => json(200, {
        kind: 'html', content: '<p>Merhaba Ayşe <img src="cid:logo@x"></p>', simplified: false, remote_images: 1,
        inline: [
          { part_id: '2', content_id: 'logo@x', content_type: 'image/png', size: PNG.length },
          { part_id: '3', content_id: 'evil@x', content_type: 'image/svg+xml', size: 10 },
          { part_id: '4', content_id: 'fake@x', content_type: 'image/png', size: 5 },
        ],
      }),
      '/attachments/2': () => bytes(200, PNG, 'image/png'),
      // Declared as PNG, served as octet-stream after the backend's sniff check: not inlined.
      '/attachments/4': () => bytes(200, EXE, 'application/octet-stream'),
    });
    const body = await createBodySource(api, { organizationId: ORG })(ACC, MSG);
    expect(body.kind).toBe('html');
    expect(body.content).toContain('Merhaba Ayşe');
    expect(body.inline).toEqual({ 'logo@x': `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}` });
    // P21.08: what to ask with again, without bytes; the SVG is not among it
    expect(body.parts).toEqual([
      { contentId: 'logo@x', partId: '2', type: 'image/png', size: PNG.length }, { contentId: 'fake@x', partId: '4', type: 'image/png', size: 5 },
    ]);
    expect(await createBodySource(api, { organizationId: ORG }).inline(ACC, MSG, body.parts ?? [])).toEqual(body.inline);

    const paths = seen.map((s) => s.url.pathname + s.url.search);
    expect(paths[0]).toBe(`/v1/accounts/${ACC}/messages/${MSG}/stream-grant?target=body`);
    expect(paths[1]).toBe(`/v1/accounts/${ACC}/messages/${MSG}/body?grant=g-body-`);
    expect(paths).toContain(`/v1/accounts/${ACC}/messages/${MSG}/attachments/2?grant=g-attachment-2`);
    // The SVG part is never requested; every request goes to the backend with the session token and organization.
    expect(paths.some((p) => p.includes('/attachments/3'))).toBe(false);
    for (const s of seen) {
      expect(s.url.origin).toBe(BASE);
      expect(s.headers.get('authorization')).toBe('Bearer twa_session');
      expect(s.headers.get('x-organization-id')).toBe(ORG);
    }
  });

  it('serves plain text without inline lookups', async () => {
    const { api, seen } = backend({
      '/stream-grant': grant,
      '/body': () => json(200, { kind: 'text', content: 'Çizelge ektedir.', simplified: false, remote_images: 0, inline: [] }),
    });
    expect(await createBodySource(api)(ACC, MSG)).toEqual({ kind: 'text', content: 'Çizelge ektedir.' });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.headers.get('x-organization-id')).toBeNull();
  });

  it.each([
    [404, 'not_found'],
    [413, 'too_large'],
    [503, 'provider_unavailable'],
  ])('reports %s %s as not available', async (status, code) => {
    const { api } = backend({ '/stream-grant': grant, '/body': () => error(status, code) });
    await expect(createBodySource(api)(ACC, MSG)).rejects.toBeInstanceOf(BodyUnavailableError);
  });

  it('a refused grant is not available; other errors fail as they are', async () => {
    const refused = backend({ '/stream-grant': () => error(404, 'not_found') });
    await expect(createBodySource(refused.api)(ACC, MSG)).rejects.toBeInstanceOf(BodyUnavailableError);
    const broken = backend({ '/stream-grant': grant, '/body': () => error(500, 'internal') });
    const e = await createBodySource(broken.api)(ACC, MSG).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe('internal');
  });

  it('a failed inline part stays missing; abort propagates', async () => {
    const { api } = backend({
      '/stream-grant': grant,
      '/body': () => json(200, {
        kind: 'html', content: '<p>x</p>', simplified: false, remote_images: 0,
        inline: [{ part_id: '2', content_id: 'a@x', content_type: 'image/png', size: 12 }],
      }),
      '/attachments/2': () => error(503, 'provider_unavailable'),
    });
    // the part is known (P21.08: it is asked for again when the body opens from the cache), its image is not there
    const parts = [{ contentId: 'a@x', partId: '2', type: 'image/png', size: 12 }];
    expect(await createBodySource(api)(ACC, MSG)).toEqual({ kind: 'html', content: '<p>x</p>', parts });
    expect(await createBodySource(api).inline(ACC, MSG, parts)).toEqual({});
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(createBodySource(api)(ACC, MSG, ctrl.signal)).rejects.toThrow();
  });
});

describe('createAttachmentSource', () => {
  it('returns the bytes byte for byte with the served type', async () => {
    const { api, seen } = backend({
      '/stream-grant': grant,
      '/attachments/2.1': () => bytes(200, EXE, 'application/octet-stream'),
    });
    const got = await createAttachmentSource(api)({ accountId: ACC, messageId: MSG, partId: '2.1' });
    expect(Array.from(got.bytes)).toEqual(Array.from(EXE));
    expect(got.type).toBe('application/octet-stream');
    expect(seen[0]?.url.search).toBe('?target=attachment&part_id=2.1');
    const stream = seen[1];
    expect(stream && stream.url.pathname + stream.url.search).toBe(`/v1/accounts/${ACC}/messages/${MSG}/attachments/2.1?grant=g-attachment-2.1`);
    expect(seen[1]?.headers.get('authorization')).toBe('Bearer twa_session');
  });

  it.each([
    [404, 'not_found'],
    [413, 'too_large'],
    [503, 'provider_unavailable'],
  ])('reports %s %s as not available', async (status, code) => {
    const { api } = backend({ '/stream-grant': grant, '/attachments/2': () => error(status, code) });
    await expect(createAttachmentSource(api)({ accountId: ACC, messageId: MSG, partId: '2' }))
      .rejects.toBeInstanceOf(AttachmentUnavailableError);
  });

  it('a non-JSON error is a failure, not unavailable', async () => {
    const { api } = backend({ '/stream-grant': grant, '/attachments/2': () => new Response('<html>', { status: 502 }) });
    const e = await createAttachmentSource(api)({ accountId: ACC, messageId: MSG, partId: '2' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe('unexpected_response');
  });
});

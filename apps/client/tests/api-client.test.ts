// SPDX-License-Identifier: AGPL-3.0-only
// P4.06 acceptance: the TypeScript client generated from contracts/openapi.yaml (I-16) sends the §13.2
// headers, decodes success bodies, turns the typed JSON error into ApiError, reads Retry-After on 429 and
// carries the blueprint §13.2 status map. Expected values come from docs/api/rest.md, not from the generator.
import { describe, expect, it } from 'vitest';
import {
  API_VERSION,
  ApiError,
  ERROR_STATUS,
  HEADERS,
  createApiClient,
  type Capabilities,
} from '../src/generated/api';

interface Call {
  url: string;
  init: RequestInit;
}

function stubFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Call[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return Promise.resolve(new Response(text, { status, headers: { 'content-type': 'application/json', ...headers } }));
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const CAPS: Capabilities = {
  instance: { name: 'Example self-hosted', official: false },
  api: { current: '1.0.0', supported: ['1.0'] },
  features: ['smart_boxes'],
  push: { web_push: true, mobile: 'none' },
};

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

describe('generated API client (P4.06)', () => {
  it('carries the blueprint §13.2 status map', () => {
    expect(ERROR_STATUS.rate_limited).toBe(429);
    expect(ERROR_STATUS.conflict).toBe(409);
    expect(ERROR_STATUS.cursor_expired).toBe(410);
    expect(ERROR_STATUS.invalid_policy).toBe(422);
    expect(ERROR_STATUS.scope_required).toBe(403);
    expect(ERROR_STATUS.provider_unavailable).toBe(503);
  });

  it('names the §13.2 headers and the contract version', () => {
    expect(HEADERS.requestId).toBe('X-Request-Id');
    expect(HEADERS.idempotencyKey).toBe('Idempotency-Key');
    expect(HEADERS.ifMatch).toBe('If-Match');
    expect(HEADERS.etag).toBe('ETag');
    expect(HEADERS.retryAfter).toBe('Retry-After');
    expect(API_VERSION).toBe('1.0.0');
  });

  it('GET /v1/capabilities sends X-Request-Id, no token on a public endpoint, and decodes the body', async () => {
    const { calls, fetchFn } = stubFetch(200, CAPS);
    const client = createApiClient({ baseUrl: 'https://mail.example.org/', fetch: fetchFn, token: () => 'tok' });
    const caps = await client.getCapabilities({ requestId: 'req_abc' });
    expect(caps).toEqual(CAPS);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://mail.example.org/v1/capabilities');
    expect(calls[0]?.init.method).toBe('GET');
    expect(header(calls[0], 'X-Request-Id')).toBe('req_abc');
    expect(header(calls[0], 'Authorization')).toBeNull();
  });

  it('generates an X-Request-Id when none is given', async () => {
    const { calls, fetchFn } = stubFetch(200, { status: 'ok', provider: 'fake' });
    const client = createApiClient({ baseUrl: '/api', fetch: fetchFn });
    expect(await client.getHealth()).toEqual({ status: 'ok', provider: 'fake' });
    expect(calls[0]?.url).toBe('/api/health');
    expect(header(calls[0], 'X-Request-Id')).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
  });

  it('turns the typed JSON error into ApiError', async () => {
    const envelope = {
      error: { code: 'provider_unavailable', message: 'Provider down', retryable: true, request_id: 'req_9' },
    };
    const { fetchFn } = stubFetch(503, envelope);
    const client = createApiClient({ baseUrl: '', fetch: fetchFn });
    const err = await client.getCapabilities().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    const e = err as ApiError;
    expect([e.status, e.code, e.retryable, e.requestId, e.message]).toEqual([
      503,
      'provider_unavailable',
      true,
      'req_9',
      'Provider down',
    ]);
    expect(e.retryAfterSeconds).toBeUndefined();
  });

  it('reads Retry-After on 429', async () => {
    const envelope = { error: { code: 'rate_limited', message: 'Try again later', retryable: true, request_id: 'r' } };
    const { fetchFn } = stubFetch(429, envelope, { 'Retry-After': '30' });
    const err = (await createApiClient({ baseUrl: '', fetch: fetchFn }).getHealth().catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBe('rate_limited');
    expect(err.retryAfterSeconds).toBe(30);
  });

  it('a non-envelope error body becomes unexpected_response, never a success', async () => {
    const { fetchFn } = stubFetch(502, '<html>bad gateway</html>');
    const err = (await createApiClient({ baseUrl: '', fetch: fetchFn }).getHealth().catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect([err.status, err.code, err.retryable]).toEqual([502, 'unexpected_response', false]);
  });

  // P5.13: path, query and JSON body (expected values from docs/api/rest.md).
  it('GET /v1/accounts/{id}/changes encodes the path and query and sends the token', async () => {
    const page = { changes: [], next_cursor: 'c2', has_more: false };
    const { calls, fetchFn } = stubFetch(200, page);
    const client = createApiClient({ baseUrl: '', fetch: fetchFn, token: () => 'tok' });
    expect(await client.getAccountChanges({ accountId: 'a/b', cursor: 'c+1 /=', limit: 10, organizationId: 'o1' })).toEqual(page);
    expect(calls[0]?.url).toBe('/v1/accounts/a%2Fb/changes?cursor=c%2B1%20%2F%3D&limit=10');
    expect(header(calls[0], 'Authorization')).toBe('Bearer tok');
    expect(header(calls[0], 'X-Organization-Id')).toBe('o1');
    const snap = stubFetch(200, {});
    await createApiClient({ baseUrl: '', fetch: snap.fetchFn }).getAccountSnapshot({ accountId: 'a' });
    expect(snap.calls[0]?.url).toBe('/v1/accounts/a/snapshot');
  });

  it('POST /v1/actions sends Idempotency-Key and the JSON body', async () => {
    const op = { operation_id: 'op', status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r' };
    const { calls, fetchFn } = stubFetch(202, op);
    const body = { account_id: 'acc', action: 'set_read' as const, message_ids: ['m1'], value: true };
    expect(await createApiClient({ baseUrl: '', fetch: fetchFn }).createAction({ idempotencyKey: 'k1', body })).toEqual(op);
    expect(calls[0]?.init.method).toBe('POST');
    expect(header(calls[0], 'Idempotency-Key')).toBe('k1');
    expect(header(calls[0], 'Content-Type')).toBe('application/json');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(body);
  });

  it('POST /v1/drafts/{id}/attachments streams the raw bytes as application/octet-stream (P12.19)', async () => {
    const draft = { draft_id: 'd1', account_id: 'acc', revision: 2, held: false };
    const { calls, fetchFn } = stubFetch(200, draft);
    const bytes = new Uint8Array([0, 255, 10, 13, 123]);
    const r = await createApiClient({ baseUrl: '', fetch: fetchFn, token: () => 't' }).addDraftAttachment({
      draftId: 'd1', baseRevision: 1, idempotencyKey: 'k1', attachmentName: 'Rapor%20%C5%9Fubat.pdf', attachmentType: 'application/pdf', body: bytes,
    });
    expect(r).toEqual(draft);
    expect(calls[0]?.url).toBe('/v1/drafts/d1/attachments?base_revision=1');
    expect(header(calls[0], 'Content-Type')).toBe('application/octet-stream');
    expect(header(calls[0], 'X-Attachment-Name')).toBe('Rapor%20%C5%9Fubat.pdf');
    expect(header(calls[0], 'X-Attachment-Type')).toBe('application/pdf');
    expect(header(calls[0], 'Authorization')).toBe('Bearer t');
    expect(calls[0]?.init.body).toBe(bytes);
  });
});

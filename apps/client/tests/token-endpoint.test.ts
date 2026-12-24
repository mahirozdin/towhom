// SPDX-License-Identifier: AGPL-3.0-only
// P6.11 acceptance (client leg): the production TokenEndpoint is `POST /v1/auth/token` on the generated contract
// client over the backend-only network layer. Expected behaviour from docs/api/rest.md "Product sign-in" and the
// contract (TokenRequest / TokenResponse): authorization_code carries code, code_verifier and the exact
// redirect_uri; refresh_token carries only the refresh token; the code exchange has a fresh Idempotency-Key, a refresh
// the key its caller owns (P20.01), none a bearer token; a refused grant rejects (so SessionTokens signs out) and a malformed answer is never accepted.
import { describe, expect, it } from 'vitest';
import { authorizeSignInUrl } from '../src/generated/api';
import { createTokenEndpoint, TokenResponseError } from '../src/session/tokenEndpoint';
import { SessionTokens } from '../src/session/signIn';
import { createBackendClient, resolveBackend } from '../src/sync/network';

const ORIGIN = 'https://mail.example.org';
const PAGE = 'https://app.towhom.example';

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function backend(replies: Array<{ status: number; body: unknown }>) {
  const seen: Seen[] = [];
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    const r = replies.shift() ?? { status: 500, body: {} };
    return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } }));
  }) as typeof fetch;
  const client = createBackendClient(resolveBackend(ORIGIN, PAGE), { fetch: fetchFn, token: () => 'twa_must_not_be_sent' });
  return { client, seen };
}

const pair = (n: number) => ({
  access_token: `twa_${n}`,
  token_type: 'Bearer',
  expires_in: 600,
  refresh_token: `twr_${n}`,
  refresh_expires_in: 2_592_000,
});

const refused = (status: number, code: string) => ({
  status,
  body: { error: { code, message: 'x', retryable: false, request_id: 'req_1' } },
});

describe('TokenEndpoint on the generated client', () => {
  it('redeems a code with the verifier and the exact redirect URI', async () => {
    const { client, seen } = backend([{ status: 200, body: pair(1) }]);
    let n = 0;
    const ep = createTokenEndpoint(client, () => `key-${++n}`);
    const t = await ep.exchangeCode({ code: 'twc_1', codeVerifier: 'v'.repeat(43), redirectUri: `${PAGE}/auth/callback` });
    expect(t).toEqual({ access_token: 'twa_1', refresh_token: 'twr_1', expires_in: 600, refresh_expires_in: 2_592_000 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${ORIGIN}/v1/auth/token`);
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.body).toEqual({
      grant_type: 'authorization_code',
      code: 'twc_1',
      code_verifier: 'v'.repeat(43),
      redirect_uri: `${PAGE}/auth/callback`,
    });
    expect(seen[0]?.headers.get('Idempotency-Key')).toBe('key-1');
    expect(seen[0]?.headers.get('Authorization')).toBeNull();
  });

  it('rotates with only the refresh token and the key of the caller (P20.01)', async () => {
    const { client, seen } = backend([{ status: 200, body: pair(2) }, { status: 200, body: pair(3) }]);
    const ep = createTokenEndpoint(client, () => 'not-this-one');
    expect((await ep.refresh('twr_1', { idempotencyKey: 'key-1' })).refresh_token).toBe('twr_2');
    expect((await ep.refresh('twr_2', { idempotencyKey: 'key-2' })).refresh_token).toBe('twr_3');
    expect(seen.map((s) => s.body)).toEqual([
      { grant_type: 'refresh_token', refresh_token: 'twr_1' },
      { grant_type: 'refresh_token', refresh_token: 'twr_2' },
    ]);
    expect(seen.map((s) => s.headers.get('Idempotency-Key'))).toEqual(['key-1', 'key-2']);
  });

  it.each([
    ['a refused code', refused(400, 'bad_request')],
    ['a reused refresh token', refused(401, 'unauthorized')],
    ['no identity provider', refused(503, 'provider_unavailable')],
    ['a missing access token', { status: 200, body: { ...pair(1), access_token: '' } }],
    ['another token type', { status: 200, body: { ...pair(1), token_type: 'MAC' } }],
    ['a negative lifetime', { status: 200, body: { ...pair(1), expires_in: -1 } }],
    ['a fractional lifetime', { status: 200, body: { ...pair(1), refresh_expires_in: 1.5 } }],
    ['no body shape at all', { status: 200, body: 'ok' }],
  ])('rejects %s', async (_l, reply) => {
    const { client } = backend([reply]);
    await expect(createTokenEndpoint(client).refresh('twr_1', { idempotencyKey: 'key-1' })).rejects.toBeInstanceOf(Error);
  });

  it('reports a malformed answer as a contract mismatch', async () => {
    const { client } = backend([{ status: 200, body: { ...pair(1), token_type: 'MAC' } }]);
    await expect(createTokenEndpoint(client).refresh('twr_1', { idempotencyKey: 'key-1' })).rejects.toBeInstanceOf(TokenResponseError);
  });

  it('a refused refresh signs the session out', async () => {
    const { client } = backend([refused(401, 'unauthorized')]);
    let signedOut = 0;
    const tokens = new SessionTokens(createTokenEndpoint(client), { ...pair(1), expires_in: 0 }, () => 1_000, () => signedOut++);
    expect(await tokens.accessToken()).toBeUndefined();
    expect(signedOut).toBe(1);
    expect(tokens.signedIn).toBe(false);
  });

  it('builds the authorize navigation from the contract', () => {
    const url = new URL(
      authorizeSignInUrl(`${ORIGIN}/`, {
        responseType: 'code',
        redirectUri: `${PAGE}/auth/callback?x=1&y=2`,
        codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        codeChallengeMethod: 'S256',
        state: 's t&=',
        deviceId: 'dev-1',
        platform: 'web',
      }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(`${ORIGIN}/v1/auth/authorize`);
    expect(url.searchParams.get('redirect_uri')).toBe(`${PAGE}/auth/callback?x=1&y=2`);
    expect(url.searchParams.get('state')).toBe('s t&=');
    expect([...url.searchParams.keys()]).toEqual([
      'response_type', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'device_id', 'platform',
    ]);
  });
});

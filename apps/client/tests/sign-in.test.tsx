// SPDX-License-Identifier: AGPL-3.0-only
// P6.06 acceptance: sign-in and server address. Expected behaviour from ADR-0013, docs/self-hosting/deployment.md,
// docs/product/ux.md (onboarding step 1) and the threat model "Product login implementation":
//
// * the address control: empty = official; a custom address must be HTTPS (plain HTTP only on loopback), carries
//   no credentials/query/fragment, and is remembered locally only after a successful handshake;
// * the capability handshake (`GET /v1/capabilities` on the chosen backend, through the network layer): instance
//   identity shown; unreachable / invalid-certificate, non-ToWhom and incompatible-version servers are refused;
//   a custom server claiming to be the official cloud is not shown as official;
// * own profile: a different server address is a different local profile (E03);
// * OIDC in the system browser: PKCE S256 + state, exact redirect URI, single-use and expiring pending login,
//   code redeemed with the verifier; refresh is single-flight and a refused refresh signs out, while any other
//   refresh failure keeps the session and is retried with the same Idempotency-Key (P20.01, ADR-0029);
// * the screen never renders a password field (no embedded credential collector).
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignInView, type SignInState, errorMessage } from '../src/features/signin/SignInScreen';
import { API_VERSION, ApiError } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { createWebAdapter } from '../src/platform/web';
import { connectToServer } from '../src/session/connect';
import { HandshakeError, type ServerIdentity, apiMinor, profileFor } from '../src/session/handshake';
import {
  SERVER_ADDRESS_KEY,
  ServerAddressError,
  ServerAddressStore,
  type KeyValueStorage,
  parseServerAddress,
} from '../src/session/serverAddress';
import {
  PENDING_KEY,
  PENDING_TTL_MS,
  REFRESH_TIMEOUT_MS,
  SessionTokens,
  SignInError,
  type TokenEndpoint,
  type SessionEnd,
  type TokenResponse,
  beginSignIn,
  completeSignIn,
  pkceChallenge,
  wipesStore,
} from '../src/session/signIn';
import { createTokenEndpoint } from '../src/session/tokenEndpoint';
import { createBackendClient, resolveBackend } from '../src/sync/network';
import { profileKey } from '../src/store/profile';

const PAGE = 'https://app.towhom.example';
const MINOR = apiMinor(API_VERSION) ?? 'x';

class MemoryStorage implements KeyValueStorage {
  readonly map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

const caps = (over: Record<string, unknown> = {}) => ({
  instance: { name: 'Acme Mail', official: false },
  api: { current: API_VERSION, supported: [MINOR] },
  features: ['sync'],
  push: { web_push: true, mobile: 'none' },
  ...over,
});

function server(asked: string[], status: number, body: unknown): typeof fetch {
  return (input) => {
    asked.push(String(input));
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  };
}

describe('server address control', () => {
  it('empty or blank means the official cloud', () => {
    expect(parseServerAddress('')).toEqual({ kind: 'official' });
    expect(parseServerAddress('   \t')).toEqual({ kind: 'official' });
  });

  it.each([
    ['mail.example.org', 'https://mail.example.org'],
    ['  https://Mail.Example.ORG/  ', 'https://mail.example.org'],
    ['https://example.org/towhom/', 'https://example.org/towhom'],
    ['https://mail.example.org:8443', 'https://mail.example.org:8443'],
    ['posta.örnek.com.tr', 'https://posta.xn--rnek-4qa.com.tr'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://localhost:8080/api', 'http://localhost:8080/api'],
  ])('accepts %s as %s', (input, address) => {
    expect(parseServerAddress(input)).toEqual({ kind: 'custom', address });
  });

  it.each([
    ['http://mail.example.org', 'not_https'],
    ['ftp://mail.example.org', 'not_https'],
    ['javascript://alert(1)', 'not_https'],
    ['https://user:pw@mail.example.org', 'has_credentials_or_query'],
    ['https://mail.example.org/?next=x', 'has_credentials_or_query'],
    ['https://mail.example.org/#frag', 'has_credentials_or_query'],
    ['mail example org', 'invalid'],
    ['https://', 'invalid'],
  ])('refuses %s (%s)', (input, problem) => {
    expect(() => parseServerAddress(input)).toThrow(ServerAddressError);
    try {
      parseServerAddress(input);
    } catch (e) {
      expect((e as ServerAddressError).problem).toBe(problem);
    }
  });

  it('remembers a custom address, forgets it when set back to official', () => {
    const s = new MemoryStorage();
    const store = new ServerAddressStore(s);
    expect(store.load()).toEqual({ kind: 'official' });
    store.save({ kind: 'custom', address: 'https://mail.example.org' });
    expect(new ServerAddressStore(s).load()).toEqual({ kind: 'custom', address: 'https://mail.example.org' });
    store.save({ kind: 'official' });
    expect(s.map.has(SERVER_ADDRESS_KEY)).toBe(false);
  });

  it('reads blocked or tampered storage as official, never as an insecure address', () => {
    const throwing: KeyValueStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceeded');
      },
      removeItem: () => {},
    };
    const store = new ServerAddressStore(throwing);
    expect(store.load()).toEqual({ kind: 'official' });
    expect(() => store.save({ kind: 'custom', address: 'https://x.example' })).not.toThrow();
    const s = new MemoryStorage();
    s.setItem(SERVER_ADDRESS_KEY, 'http://evil.example');
    expect(new ServerAddressStore(s).load()).toEqual({ kind: 'official' });
    expect(new ServerAddressStore(undefined).load()).toEqual({ kind: 'official' });
  });
});

describe('capability handshake', () => {
  it('asks only the chosen backend, shows its identity and then remembers the address', async () => {
    const asked: string[] = [];
    const s = new MemoryStorage();
    const id = await connectToServer('mail.example.org', {
      store: new ServerAddressStore(s),
      pageOrigin: PAGE,
      fetch: server(asked, 200, caps()),
    });
    expect(asked).toEqual(['https://mail.example.org/v1/capabilities']);
    expect(id).toMatchObject({ name: 'Acme Mail', official: false, instanceId: 'https://mail.example.org', webPush: true, mobilePush: 'none' });
    expect(s.getItem(SERVER_ADDRESS_KEY)).toBe('https://mail.example.org');
  });

  it('empty = the official backend of this build, shown as official', async () => {
    const asked: string[] = [];
    const s = new MemoryStorage();
    s.setItem(SERVER_ADDRESS_KEY, 'https://old.example.org');
    const id = await connectToServer('', {
      store: new ServerAddressStore(s),
      pageOrigin: PAGE,
      official: '/api',
      fetch: server(asked, 200, caps({ instance: { name: 'ToWhom', official: true } })),
    });
    expect(asked).toEqual([`${PAGE}/api/v1/capabilities`]);
    expect(id.official).toBe(true);
    expect(s.map.has(SERVER_ADDRESS_KEY)).toBe(false);
  });

  it('never shows a custom server as the official cloud, whatever it claims', async () => {
    const id = await connectToServer('https://fake-official.example', {
      store: new ServerAddressStore(new MemoryStorage()),
      pageOrigin: PAGE,
      fetch: server([], 200, caps({ instance: { name: 'ToWhom', official: true } })),
    });
    expect(id.official).toBe(false);
  });

  it.each([
    ['an unreachable host or invalid certificate', (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch, 'unreachable'],
    ['a typed 404', server([], 404, { error: { code: 'not_found', message: 'x', retryable: false, request_id: 'r' } }), 'not_towhom'],
    ['an HTML page', server([], 200, '<!doctype html><title>Welcome</title>'), 'not_towhom'],
    ['JSON that is not capabilities', server([], 200, { status: 'ok' }), 'not_towhom'],
    ['an empty instance name', server([], 200, caps({ instance: { name: '  ', official: false } })), 'not_towhom'],
    ['an unknown mobile push mode', server([], 200, caps({ push: { web_push: false, mobile: 'carrier' } })), 'not_towhom'],
    ['a server without this client\'s API minor', server([], 200, caps({ api: { current: '2.0.0', supported: ['2.0', '1.99'] } })), 'incompatible'],
  ])('refuses %s and does not remember the address', async (_l, f, problem) => {
    const s = new MemoryStorage();
    const p = connectToServer('https://mail.example.org', { store: new ServerAddressStore(s), pageOrigin: PAGE, fetch: f });
    await expect(p).rejects.toBeInstanceOf(HandshakeError);
    await expect(p).rejects.toMatchObject({ problem });
    expect(s.map.size).toBe(0);
  });

  it('refuses a plain-HTTP address before any request', async () => {
    const asked: string[] = [];
    await expect(
      connectToServer('http://mail.example.org', { store: new ServerAddressStore(new MemoryStorage()), pageOrigin: PAGE, fetch: server(asked, 200, caps()) }),
    ).rejects.toMatchObject({ problem: 'not_https' });
    expect(asked).toEqual([]);
  });

  it('a different server address opens a different local profile (E03)', async () => {
    const connect = (a: string) =>
      connectToServer(a, { store: new ServerAddressStore(new MemoryStorage()), pageOrigin: PAGE, fetch: server([], 200, caps()) });
    const [a, a2, b] = await Promise.all([connect('mail.example.org'), connect('https://MAIL.example.org/'), connect('other.example.net')]);
    const key = (s: ServerIdentity) => profileKey(profileFor(s, 'org-1'));
    expect(await key(a)).toBe(await key(a2));
    expect(await key(a)).not.toBe(await key(b));
  });
});

async function verified(): Promise<ServerIdentity> {
  return connectToServer('mail.example.org', { store: new ServerAddressStore(new MemoryStorage()), pageOrigin: PAGE, fetch: server([], 200, caps()) });
}

const REDIRECT = `${PAGE}/auth/callback`;
const tokens = (n: number): TokenResponse => ({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 600, refresh_expires_in: 2_592_000 });

async function started(now = 1_000_000, bootstrapCode?: string) {
  const srv = await verified();
  const pending = new MemoryStorage();
  const opened: string[] = [];
  await beginSignIn(srv, {
    pending,
    redirectUri: REDIRECT,
    device: { id: 'dev-1', platform: 'web' },
    ...(bootstrapCode === undefined ? {} : { bootstrapCode }),
    openSystemBrowser: (u) => {
      opened.push(u);
      return Promise.resolve();
    },
    now: () => now,
  });
  const url = new URL(opened[0] ?? '');
  return { srv, pending, url, state: url.searchParams.get('state') ?? '' };
}

function endpoint(): TokenEndpoint & { exchangeCode: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn> } {
  return { exchangeCode: vi.fn(() => Promise.resolve(tokens(1))), refresh: vi.fn(() => Promise.resolve(tokens(2))) };
}

describe('OIDC sign-in in the system browser', () => {
  it('computes the RFC 7636 S256 challenge', async () => {
    expect(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('opens the verified backend\'s authorize URL with PKCE S256, state and the exact redirect URI', async () => {
    const { url, pending } = await started();
    expect(`${url.origin}${url.pathname}`).toBe('https://mail.example.org/v1/auth/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('device_id')).toBe('dev-1');
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = JSON.parse(pending.getItem(PENDING_KEY) ?? '{}') as { verifier: string };
    expect(stored.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('code_challenge')).toBe(await pkceChallenge(stored.verifier));
    expect(url.searchParams.has('client_secret')).toBe(false);
    expect(url.searchParams.has('prompt')).toBe(false); // an ordinary sign-in may use the provider's open session
  });

  it('forwards a fresh server\'s setup code to the authorize URL only, never storing it (P16.10)', async () => {
    const code = 'twb_setup-code-0123456789';
    const { url, pending } = await started(1_000_000, ` ${code} `);
    expect(url.searchParams.get('bootstrap_code')).toBe(code);
    expect(pending.getItem(PENDING_KEY) ?? '').not.toContain(code);
    for (const none of [undefined, '', '   ']) {
      const plain = await started(1_000_000, none);
      expect(plain.url.searchParams.has('bootstrap_code')).toBe(false);
    }
  });

  it('redeems the code once with the verifier and the same redirect URI', async () => {
    const { srv, pending, state } = await started();
    const verifier = (JSON.parse(pending.getItem(PENDING_KEY) ?? '{}') as { verifier: string }).verifier;
    const ep = endpoint();
    const t = await completeSignIn(srv, `${REDIRECT}?code=c-1&state=${state}`, ep, { pending, now: () => 1_000_500 });
    expect(t.access_token).toBe('at-1');
    expect(ep.exchangeCode).toHaveBeenCalledWith({ code: 'c-1', codeVerifier: verifier, redirectUri: REDIRECT });
    // Replay of the same callback: the pending login is gone.
    await expect(completeSignIn(srv, `${REDIRECT}?code=c-1&state=${state}`, ep, { pending })).rejects.toMatchObject({ problem: 'no_pending' });
    expect(ep.exchangeCode).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a forged state', (s: string) => `${REDIRECT}?code=c&state=${s.slice(1)}x`, 'state_mismatch'],
    ['a missing state', () => `${REDIRECT}?code=c`, 'state_mismatch'],
    ['another redirect path', (s: string) => `${PAGE}/evil?code=c&state=${s}`, 'bad_callback'],
    ['another origin', (s: string) => `https://evil.example/auth/callback?code=c&state=${s}`, 'bad_callback'],
    ['a denied login', (s: string) => `${REDIRECT}?error=access_denied&state=${s}`, 'denied'],
    ['no code', (s: string) => `${REDIRECT}?state=${s}`, 'bad_callback'],
    ['not a URL', () => 'not a url', 'bad_callback'],
  ])('refuses %s without redeeming anything', async (_l, cb, problem) => {
    const { srv, pending, state } = await started();
    const ep = endpoint();
    await expect(completeSignIn(srv, cb(state), ep, { pending, now: () => 1_000_001 })).rejects.toMatchObject({ problem });
    expect(ep.exchangeCode).not.toHaveBeenCalled();
    expect(pending.getItem(PENDING_KEY)).toBeNull();
  });

  it('refuses an expired pending login and one started for another server', async () => {
    const a = await started(0);
    await expect(
      completeSignIn(a.srv, `${REDIRECT}?code=c&state=${a.state}`, endpoint(), { pending: a.pending, now: () => PENDING_TTL_MS + 1 }),
    ).rejects.toMatchObject({ problem: 'expired' });
    const b = await started(0);
    const other = await connectToServer('other.example.net', { store: new ServerAddressStore(new MemoryStorage()), pageOrigin: PAGE, fetch: server([], 200, caps()) });
    await expect(completeSignIn(other, `${REDIRECT}?code=c&state=${b.state}`, endpoint(), { pending: b.pending, now: () => 1 })).rejects.toMatchObject({ problem: 'no_pending' });
  });

  it('reports a refused code as rejected', async () => {
    const { srv, pending, state } = await started();
    const ep = endpoint();
    ep.exchangeCode.mockRejectedValueOnce(new Error('400'));
    await expect(completeSignIn(srv, `${REDIRECT}?code=c&state=${state}`, ep, { pending, now: () => 1_000_001 })).rejects.toBeInstanceOf(SignInError);
  });
});

const refusal = (status: number, code: ApiError['code']) =>
  new ApiError({ status, code, message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

describe('session tokens', () => {
  it('serves a fresh access token without refreshing', async () => {
    const ep = endpoint();
    const s = new SessionTokens(ep, tokens(1), () => 0);
    expect(await s.accessToken()).toBe('at-1');
    expect(s.current()).toBe('at-1');
    expect(ep.refresh).not.toHaveBeenCalled();
  });

  it('refreshes once for concurrent callers near expiry (single-flight) and rotates the pair', async () => {
    let now = 0;
    const ep = endpoint();
    const s = new SessionTokens(ep, tokens(1), () => now);
    now = 600_000 - 10_000;
    const got = await Promise.all([s.accessToken(), s.accessToken(), s.accessToken()]);
    expect(got).toEqual(['at-2', 'at-2', 'at-2']);
    expect(ep.refresh).toHaveBeenCalledTimes(1);
    expect(ep.refresh).toHaveBeenCalledWith('rt-1', expect.anything());
    now += 600_000 - 10_000;
    await s.accessToken();
    expect(ep.refresh).toHaveBeenLastCalledWith('rt-2', expect.anything());
  });

  it('signs out when the refresh is refused (revoked or reused session)', async () => {
    let now = 0;
    const out = vi.fn();
    const ep = endpoint();
    ep.refresh.mockRejectedValueOnce(refusal(401, 'unauthorized'));
    const s = new SessionTokens(ep, tokens(1), () => now, out);
    now = 700_000;
    expect(await s.accessToken()).toBeUndefined();
    expect(s.signedIn).toBe(false);
    expect(out).toHaveBeenCalledTimes(1);
    expect(await s.accessToken()).toBeUndefined();
    expect(ep.refresh).toHaveBeenCalledTimes(1);
  });

  it('tells why the session ended: only a 401 session_revoked is a revocation (P20.02, ADR-0029)', async () => {
    const cases: [number, ApiError['code'], string][] = [
      [401, 'session_revoked', 'revoked'],
      [401, 'unauthorized', 'expired'],
      [400, 'bad_request', 'expired'],
      [400, 'session_revoked', 'expired'], // not the contract's answer: keep the data
      [401, 'some_future_code' as ApiError['code'], 'expired'],
    ];
    for (const [status, code, end] of cases) {
      const out = vi.fn();
      const ep = endpoint();
      ep.refresh.mockRejectedValueOnce(refusal(status, code));
      let now = 0;
      const s = new SessionTokens(ep, tokens(1), () => now, out);
      now = 700_000;
      expect(await s.accessToken()).toBeUndefined();
      expect(out.mock.calls, `${status} ${code}`).toEqual([[end]]);
    }
    const out = vi.fn();
    new SessionTokens(endpoint(), tokens(1), () => 0, out).signOut('lockout');
    expect(out.mock.calls).toEqual([['lockout']]);
    expect(['revoked', 'user', 'account_deleted', 'expired', 'lockout', 'replaced'].filter((e) => wipesStore(e as SessionEnd)))
      .toEqual(['revoked', 'user', 'account_deleted']);
  });

  it('a refresh still in flight at sign-out does not bring the session back (P6 review r1)', async () => {
    let now = 0;
    const out = vi.fn();
    const ep = endpoint();
    let answer: (t: TokenResponse) => void = () => undefined;
    ep.refresh.mockReturnValueOnce(new Promise<TokenResponse>((resolve) => { answer = resolve; }));
    const s = new SessionTokens(ep, tokens(1), () => now, out);
    now = 700_000;
    const pending = s.accessToken();
    s.signOut();
    expect(out).toHaveBeenCalledTimes(1);
    answer(tokens(2));
    expect(await pending).toBeUndefined();
    expect(s.signedIn).toBe(false);
    expect(s.current()).toBeUndefined();
    expect(await s.accessToken()).toBeUndefined();
    expect(ep.refresh).toHaveBeenCalledTimes(1);
    expect(out).toHaveBeenCalledTimes(1);
  });

  it('a refresh refused after sign-out does not report a second sign-out', async () => {
    let now = 0;
    const out = vi.fn();
    const ep = endpoint();
    let refuse: (e: Error) => void = () => undefined;
    ep.refresh.mockReturnValueOnce(new Promise<TokenResponse>((_r, reject) => { refuse = reject; }));
    const s = new SessionTokens(ep, tokens(1), () => now, out);
    now = 700_000;
    const pending = s.refreshNow();
    s.signOut();
    refuse(refusal(401, 'unauthorized'));
    expect(await pending).toBeUndefined();
    expect(out).toHaveBeenCalledTimes(1);
  });
});

// P20.01 (ADR-0029): only a 400 or 401 of the token endpoint ends a session.
describe('a failed token refresh never ends the session (P20.01)', () => {
  const T0 = Date.parse('2026-12-24T10:00:00Z');
  type Reply = () => Response | Promise<Response>;
  const wire = (n: number) => ({ ...tokens(n), token_type: 'Bearer' });
  const good = (n: number): Reply => () => new Response(JSON.stringify(wire(n)), { status: 200 });
  const typed = (status: number, code: string, headers: Record<string, string> = {}): Reply => () =>
    new Response(JSON.stringify({ error: { code, message: 'x', retryable: false, request_id: 'req_1' } }), { status, headers });
  const lost: Reply = () => Promise.reject(new TypeError('Failed to fetch'));
  const silent: Reply = () => new Promise<Response>(() => undefined);

  /** The production token endpoint over a scripted backend; tokens(1) are the session's first pair (600 s). */
  function session(replies: Reply[]) {
    const seen: { at: number; token: unknown; key: string | null }[] = [];
    const fetchFn = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { refresh_token: string };
      seen.push({ at: Date.now() - T0, token: body.refresh_token, key: new Headers(init?.headers).get('Idempotency-Key') });
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected refresh');
      return Promise.resolve(reply());
    }) as typeof fetch;
    const hints = new Set<() => void>();
    const connectivity = {
      addEventListener: (_t: 'online', fn: () => void) => void hints.add(fn),
      removeEventListener: (_t: 'online', fn: () => void) => void hints.delete(fn),
    };
    const out = vi.fn();
    const client = createBackendClient(resolveBackend('https://mail.example.org', PAGE), { fetch: fetchFn });
    const s = new SessionTokens(createTokenEndpoint(client), tokens(1), () => Date.now(), out, { connectivity, random: () => 1 });
    return { s, seen, out, hints, online: () => [...hints].forEach((f) => f()) };
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each<[string, Reply]>([
    ['a rejected fetch', lost],
    ['403', typed(403, 'scope_required')],
    ['404', typed(404, 'not_found')],
    ['409', typed(409, 'conflict')],
    ['429', typed(429, 'rate_limited')],
    ['500', typed(500, 'internal')],
    ['502 with HTML', () => new Response('<html>Bad Gateway</html>', { status: 502 })],
    ['503', typed(503, 'provider_unavailable')],
    ['200 that is not JSON', () => new Response('<html>', { status: 200 })],
    ['200 without the contract shape', () => new Response('{"access_token":""}', { status: 200 })],
  ])('%s keeps the session and the next refresh succeeds', async (_l, reply) => {
    const { s, seen, out } = session([reply, good(2)]);
    vi.setSystemTime(T0 + 700_000);
    expect(await s.accessToken()).toBeUndefined();
    expect(s.signedIn).toBe(true);
    expect(out).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await s.accessToken()).toBe('at-2');
    expect(seen).toHaveLength(2);
    expect(out).not.toHaveBeenCalled();
  });

  it.each([[400, 'bad_request'], [401, 'unauthorized']])('%i is a definite refusal: the session ends once, nothing is retried', async (status, code) => {
    const { s, seen, out, hints } = session([typed(status, code)]);
    vi.setSystemTime(T0 + 700_000);
    expect(await s.accessToken()).toBeUndefined();
    expect(s.signedIn).toBe(false);
    expect(out).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(seen).toHaveLength(1);
    expect(hints.size).toBe(0);
  });

  it('a lost answer is retried with the same token and key; the next rotation has a new key', async () => {
    const { s, seen } = session([lost, lost, good(2), good(3)]);
    vi.setSystemTime(T0 + 700_000);
    const before = s.credentials;
    expect(await s.accessToken()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await s.accessToken()).toBe('at-2');
    expect(seen.map((x) => x.token)).toEqual(['rt-1', 'rt-1', 'rt-1']);
    expect(new Set(seen.map((x) => x.key))).toEqual(new Set([before?.idempotencyKey]));
    vi.setSystemTime(Date.now() + 700_000);
    expect(await s.accessToken()).toBe('at-3');
    expect(seen[3]?.token).toBe('rt-2');
    expect(seen[3]?.key).toMatch(/.+/);
    expect(seen[3]?.key).not.toBe(before?.idempotencyKey);
  });

  it('a refresh that never answers is given up after 15 s, releases every caller and is retried', async () => {
    const { s, seen, out } = session([silent, good(2)]);
    vi.setSystemTime(T0 + 700_000);
    const got: unknown[] = [];
    for (let i = 0; i < 3; i++) void s.accessToken().then((t) => got.push(t));
    expect(REFRESH_TIMEOUT_MS).toBe(15_000);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(got).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual([undefined, undefined, undefined]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await s.accessToken()).toBe('at-2');
    expect(seen).toHaveLength(2);
    expect(seen[1]?.key).toBe(seen[0]?.key);
    expect(out).not.toHaveBeenCalled();
  });

  it('a failure 20 s before expiry still serves the valid token, and nothing after its expiry', async () => {
    const { s } = session([lost, lost, lost, lost, lost, lost, lost]);
    vi.setSystemTime(T0 + 580_000);
    expect(await s.accessToken()).toBe('at-1');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await s.accessToken()).toBeUndefined();
    expect(s.signedIn).toBe(true);
  });

  it('retries with pauses doubling from 1 s to 60 s; callers in between start no request', async () => {
    const { s, seen } = session(Array.from({ length: 9 }, () => lost));
    vi.setSystemTime(T0 + 700_000);
    await s.accessToken();
    for (let i = 0; i < 200; i++) {
      await s.accessToken();
      await vi.advanceTimersByTimeAsync(1000);
    }
    const at = seen.map((x) => x.at - 700_000);
    expect(at.slice(1).map((x, i) => x - (at[i] ?? 0))).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
  });

  it('never retries earlier than Retry-After, not even on an online event', async () => {
    const { s, seen, online } = session([typed(429, 'rate_limited', { 'Retry-After': '90' }), good(2)]);
    vi.setSystemTime(T0 + 700_000);
    await s.accessToken();
    online();
    await vi.advanceTimersByTimeAsync(89_999);
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toHaveLength(2);
    expect(await s.accessToken()).toBe('at-2');
  });

  it('an online event shortens a longer pause to Retry-After', async () => {
    const { s, seen, online } = session([lost, lost, lost, typed(503, 'provider_unavailable', { 'Retry-After': '2' }), good(2)]);
    vi.setSystemTime(T0 + 700_000);
    await s.accessToken();
    await vi.advanceTimersByTimeAsync(7000);
    expect(seen).toHaveLength(4); // the next pause is 8 s
    online();
    await vi.advanceTimersByTimeAsync(1999);
    expect(seen).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toHaveLength(5);
  });

  it('an online event retries at once, also when it comes during the failing attempt', async () => {
    const { s, seen, online } = session([lost, lost, lost, silent, good(2)]);
    vi.setSystemTime(T0 + 700_000);
    await s.accessToken();
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen).toHaveLength(3); // the next pause is 4 s
    online();
    expect(seen).toHaveLength(4);
    online(); // this attempt hangs on the old connection
    await vi.advanceTimersByTimeAsync(15_001);
    expect(seen).toHaveLength(5);
    expect(await s.accessToken()).toBe('at-2');
  });

  it('"Retry now" ends the pause and settles with the new token; several share one attempt (P26.21)', async () => {
    const { s, seen } = session([lost, lost, lost, good(2)]);
    vi.setSystemTime(T0 + 700_000);
    await s.accessToken();
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen).toHaveLength(3); // the next pause is 4 s
    await Promise.all([s.retryNow(), s.retryNow()]);
    expect(s.current()).toBe('at-2');
    await s.retryNow(); // nothing waits any more
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toHaveLength(4);
  });

  it('"Retry now" during an attempt that then fails makes one more, and waits for it', async () => {
    const { s, seen } = session([silent, good(2)]);
    vi.setSystemTime(T0 + 700_000);
    void s.accessToken();
    const done = s.retryNow();
    await vi.advanceTimersByTimeAsync(15_001);
    await done;
    expect([seen.length, s.current()]).toEqual([2, 'at-2']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toHaveLength(2);
  });

  it('"Retry now" keeps the pause the server asked for, and does nothing after a sign-out', async () => {
    const { s, seen } = session([typed(429, 'rate_limited', { 'Retry-After': '90' }), good(2)]);
    vi.setSystemTime(T0 + 700_000);
    await s.accessToken();
    await s.retryNow();
    await vi.advanceTimersByTimeAsync(89_999);
    expect(seen).toHaveLength(1);
    s.signOut();
    await s.retryNow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toHaveLength(1);
  });

  it('sign-out during the pause stops the retries and the listener', async () => {
    const { s, seen, hints } = session([lost]);
    vi.setSystemTime(T0 + 700_000);
    await s.accessToken();
    s.signOut();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(seen).toHaveLength(1);
    expect(hints.size).toBe(0);
    expect(s.credentials).toBeUndefined();
  });

  it('renew() replaces a refused access token once; a token already replaced is not refreshed again', async () => {
    const { s, seen } = session([good(2)]);
    expect(await Promise.all([s.renew('at-1'), s.renew('at-1')])).toEqual(['at-2', 'at-2']);
    expect(await s.renew('at-1')).toBe('at-2');
    expect(seen).toHaveLength(1);
  });

  it('a refused access token is not served again while its refresh fails', async () => {
    const { s } = session([lost, good(2)]);
    expect(await s.renew('at-1')).toBeUndefined();
    expect(await s.accessToken()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await s.accessToken()).toBe('at-2');
  });
});

describe('web adapter system browser', () => {
  it('navigates to the authorize URL and uses the page origin\'s callback as redirect URI', async () => {
    const assigned: string[] = [];
    const web = createWebAdapter({ location: { origin: PAGE, assign: (u) => assigned.push(u) } });
    await web.openSystemBrowser('https://mail.example.org/v1/auth/authorize?state=s');
    expect(assigned).toEqual(['https://mail.example.org/v1/auth/authorize?state=s']);
    expect(web.authRedirectUri()).toBe(REDIRECT);
    await expect(web.openSystemBrowser('javascript:alert(1)')).rejects.toThrow();
    expect(assigned).toHaveLength(1);
  });
});

function view(state: SignInState, locale: Locale = 'en', editing = false) {
  return renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <SignInView state={state} address="" editing={editing} onAddressChange={() => {}} onConnect={() => {}} onContinue={() => {}} />
    </I18nProvider>,
  );
}

describe('sign-in screen', () => {
  it('shows the server address control with an empty = official placeholder, and never a password field', async () => {
    const srv = await verified();
    const states: SignInState[] = [{ step: 'idle' }, { step: 'checking' }, { step: 'verified', server: srv }, { step: 'error', message: 'signin.error.unreachable' }];
    for (const st of states) {
      for (const loc of ['en', 'tr'] as const) {
        for (const html of [view(st, loc), view(st, loc, true)]) {
          expect(html).not.toMatch(/type="password"|autocomplete="(current|new)-password"/i);
        }
        expect(view(st, loc)).not.toContain('id="signin-server-address"');
        expect(view(st, loc, true)).toContain('id="signin-server-address"');
      }
    }
    expect(view({ step: 'idle' }, 'en', true)).toContain('placeholder="Official ToWhom cloud"');
    expect(view({ step: 'idle' }, 'tr', true)).toContain('placeholder="Resmî ToWhom bulutu"');
  });

  it('shows the verified instance identity and the continue-in-browser action', async () => {
    const srv = await verified();
    const html = view({ step: 'verified', server: srv });
    expect(html).toContain('Self-hosted server: Acme Mail');
    expect(html).toContain('Continue in your browser');
    expect(view({ step: 'verified', server: srv }, 'tr')).toContain('Kendi sunucunuz: Acme Mail');
  });

  it('offers the setup code of a fresh self-hosted server, never on the official cloud (P16.10)', async () => {
    const srv = await verified();
    const withField = (server: ServerIdentity, locale: Locale = 'en') =>
      renderToStaticMarkup(
        <I18nProvider locale={locale}>
          <SignInView
            state={{ step: 'verified', server }}
            address=""
            onAddressChange={() => {}}
            onConnect={() => {}}
            onContinue={() => {}}
            setupCode=""
            onSetupCodeChange={() => {}}
          />
        </I18nProvider>,
      );
    const html = withField(srv);
    expect(html).toContain('data-signin="setup-code"');
    expect(html).toContain('Setup code (first sign-in on a new server)');
    expect(html).not.toMatch(/type="password"|autocomplete="(current|new)-password"/i);
    expect(withField(srv, 'tr')).toContain('Kurulum kodu (yeni sunucuda ilk giriş)');
    expect(withField({ ...srv, official: true })).not.toContain('data-signin="setup-code"');
    expect(view({ step: 'verified', server: srv })).not.toContain('data-signin="setup-code"');
  });

  it('maps every refusal to a localized message', () => {
    expect(errorMessage(new ServerAddressError('not_https'))).toBe('signin.error.not_https');
    expect(errorMessage(new HandshakeError('incompatible', 'x'))).toBe('signin.error.incompatible');
    expect(errorMessage(new Error('boom'))).toBe('signin.error.unreachable');
    expect(view({ step: 'error', message: 'signin.error.not_https' })).toContain('The address must use HTTPS.');
    expect(view({ step: 'error', message: 'signin.error.not_https' }, 'tr')).toContain('Adres HTTPS kullanmalı.');
  });
});

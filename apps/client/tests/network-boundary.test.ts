// SPDX-License-Identifier: AGPL-3.0-only
// P6.03 acceptance (I-03, ADR-0005, ADR-0013): the client talks only to its backend. The generated client goes over
// HTTPS (plain HTTP only on loopback) and the live channel over WSS; a deliberate call to a mail provider host is
// refused before it reaches fetch/WebSocket; the page CSP's connect-src names only the backend; and the client lint
// keeps raw network APIs inside the network layer (src/sync). Expected values come from docs/architecture/client.md
// ("No provider connections from the client", "connect-src must allow the configured backend origin").
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NetworkBoundaryError,
  NotSentError,
  SessionUnavailableError,
  backendFetch,
  createBackendClient,
  openBackendSocket,
  resolveBackend,
  type WebSocketCtor,
} from '../src/sync/network';
import { ApiError } from '../src/generated/api';
import { connectSources, contentSecurityPolicy, cspBackendFromOrigin } from '../src/sync/csp';
import { backendCsp } from '../vite.config';

const clientRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function recordingFetch() {
  const urls: string[] = [];
  const fetchFn = ((input: RequestInfo | URL) => {
    urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return Promise.resolve(new Response('{"status":"ok","provider":"fake"}', { status: 200 }));
  }) as typeof fetch;
  return { urls, fetchFn };
}

const PROVIDER_HOSTS = [
  'https://imap.gmail.com/',
  'https://smtp.gmail.com:465/',
  'https://imap-mail.outlook.com/',
  'https://outlook.office365.com/EWS/Exchange.asmx',
  'https://api.fastmail.com/jmap/session',
  'https://imap.mail.me.com:993/',
];

describe('resolveBackend (P6.03)', () => {
  it('binds the default same-origin /api prefix to the page origin', () => {
    const e = resolveBackend('/api', 'https://app.towhom.example');
    expect(e).toEqual({
      origin: 'https://app.towhom.example',
      httpBase: 'https://app.towhom.example/api',
      wsBase: 'wss://app.towhom.example/api',
    });
  });

  it('takes an HTTPS custom server address and derives WSS', () => {
    const e = resolveBackend('https://mail.example.org/', 'https://app.towhom.example');
    expect(e.httpBase).toBe('https://mail.example.org');
    expect(e.wsBase).toBe('wss://mail.example.org');
  });

  it('allows plain http/ws only on loopback (development, verify:smoke)', () => {
    expect(resolveBackend('/api', 'http://127.0.0.1:5173').wsBase).toBe('ws://127.0.0.1:5173/api');
    expect(resolveBackend('http://localhost:8080', 'http://localhost:5173').httpBase).toBe('http://localhost:8080');
  });

  it.each([
    ['plain http to a public host', 'http://mail.example.org'],
    ['a same-origin path on a plain-http public page', '/api'],
    ['credentials in the address', 'https://user:pw@mail.example.org'],
    ['a query', 'https://mail.example.org/?x=1'],
    ['a fragment', 'https://mail.example.org/#x'],
    ['a non-http scheme', 'imaps://imap.gmail.com:993'],
    ['a bare host name', 'mail.example.org'],
  ])('refuses %s', (_label, address) => {
    const page = address === '/api' ? 'http://app.example.org' : 'https://app.towhom.example';
    expect(() => resolveBackend(address, page)).toThrow(NetworkBoundaryError);
  });
});

describe('backend-bound fetch (P6.03)', () => {
  const endpoint = resolveBackend('https://mail.example.org', 'https://app.towhom.example');

  it.each(PROVIDER_HOSTS)('refuses a deliberate provider call to %s without reaching fetch', async (url) => {
    const { urls, fetchFn } = recordingFetch();
    const guarded = backendFetch(endpoint, fetchFn);
    await expect(guarded(url)).rejects.toBeInstanceOf(NetworkBoundaryError);
    await expect(guarded(new URL(url))).rejects.toBeInstanceOf(NetworkBoundaryError);
    await expect(guarded(new Request(url))).rejects.toBeInstanceOf(NetworkBoundaryError);
    expect(urls).toEqual([]);
  });

  it.each([
    ['a look-alike host', 'https://mail.example.org.evil.test/v1/me'],
    ['another port', 'https://mail.example.org:8443/v1/me'],
    ['plain http on the backend host', 'http://mail.example.org/v1/me'],
    ['a protocol-relative URL', '//imap.gmail.com/'],
  ])('refuses %s', async (_label, url) => {
    const { urls, fetchFn } = recordingFetch();
    await expect(backendFetch(endpoint, fetchFn)(url)).rejects.toBeInstanceOf(NetworkBoundaryError);
    expect(urls).toEqual([]);
  });

  it('refuses a path outside the backend prefix', async () => {
    const proxied = resolveBackend('/api', 'https://app.towhom.example');
    const { urls, fetchFn } = recordingFetch();
    const guarded = backendFetch(proxied, fetchFn);
    await expect(guarded('https://app.towhom.example/other')).rejects.toBeInstanceOf(NetworkBoundaryError);
    await expect(guarded('https://app.towhom.example/apix/health')).rejects.toBeInstanceOf(NetworkBoundaryError);
    await expect(guarded('https://app.towhom.example/api/../other')).rejects.toBeInstanceOf(NetworkBoundaryError);
    expect(urls).toEqual([]);
    await guarded('https://app.towhom.example/api/health');
    expect(urls).toEqual(['https://app.towhom.example/api/health']);
  });

  it('the generated client goes to the backend over HTTPS', async () => {
    const { urls, fetchFn } = recordingFetch();
    const client = createBackendClient(endpoint, { fetch: fetchFn });
    expect(await client.getHealth()).toEqual({ status: 'ok', provider: 'fake' });
    await client.getCapabilities().catch(() => undefined);
    expect(urls).toEqual(['https://mail.example.org/health', 'https://mail.example.org/v1/capabilities']);
    expect(urls.every((u) => u.startsWith('https://mail.example.org/'))).toBe(true);
  });
});

describe('session token (P12 review r1)', () => {
  const endpoint = resolveBackend('https://mail.example.org', 'https://app.towhom.example');
  function authFetch() {
    const auth: Array<[string, string | null]> = [];
    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      auth.push([url, new Headers(init?.headers).get('authorization')]);
      return Promise.resolve(new Response('{"sessions":[]}', { status: 200 }));
    }) as typeof fetch;
    return { auth, fetchFn };
  }

  it('an authenticated call awaits the session (which refreshes) and carries the fresh token', async () => {
    const { auth, fetchFn } = authFetch();
    let asked = 0;
    const session = { accessToken: async () => { asked++; return 'twa_fresh'; } };
    await createBackendClient(endpoint, { fetch: fetchFn, session }).listSessions();
    expect(asked).toBe(1);
    expect(auth).toEqual([['https://mail.example.org/v1/sessions', 'Bearer twa_fresh']]);
  });

  it('a public call never asks the session and carries no token', async () => {
    const { auth, fetchFn } = authFetch();
    let asked = 0;
    const session = { accessToken: async () => { asked++; return 'twa_fresh'; } };
    await createBackendClient(endpoint, { fetch: fetchFn, session }).getHealth().catch(() => undefined);
    expect(asked).toBe(0);
    expect(auth).toEqual([['https://mail.example.org/health', null]]);
  });

  it('without a token nothing is sent: SessionUnavailableError, not an ApiError (P20.01)', async () => {
    const { auth, fetchFn } = authFetch();
    const e = await createBackendClient(endpoint, { fetch: fetchFn, session: { accessToken: async () => undefined } })
      .listSessions().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SessionUnavailableError);
    expect(e).not.toBeInstanceOf(ApiError);
    expect(auth).toEqual([]);
  });

  /** A resource that answers `replies` in turn, and a session whose renewal gives `renewed`. */
  function refusing(replies: { status: number; code?: string }[], renewed: string | undefined = 'twa_2') {
    const sent: { auth: string | null; key: string | null; body: unknown }[] = [];
    const renewals: string[] = [];
    const fetchFn = ((_i: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      sent.push({ auth: h.get('Authorization'), key: h.get('Idempotency-Key'), body: init?.body });
      const r = replies.shift() ?? { status: 500 };
      const body = r.code ? { error: { code: r.code, message: 'x', retryable: false, request_id: 'req_1' } } : { session_id: 's', revoked: true };
      return Promise.resolve(new Response(JSON.stringify(body), { status: r.status }));
    }) as typeof fetch;
    const session = { accessToken: async () => 'twa_1', renew: async (t: string) => { renewals.push(t); return renewed; } };
    const client = createBackendClient(endpoint, { fetch: fetchFn, session });
    return { sent, renewals, revoke: () => client.revokeSession({ sessionId: 's', idempotencyKey: 'k-1' }) };
  }

  it('a 401 unauthorized is replayed once with a renewed token and the same Idempotency-Key (P20.01)', async () => {
    const r = refusing([{ status: 401, code: 'unauthorized' }, { status: 200 }]);
    await expect(r.revoke()).resolves.toMatchObject({ revoked: true });
    expect(r.renewals).toEqual(['twa_1']);
    expect(r.sent.map((s) => [s.auth, s.key])).toEqual([['Bearer twa_1', 'k-1'], ['Bearer twa_2', 'k-1']]);
    expect(r.sent[1]?.body).toEqual(r.sent[0]?.body);
  });

  it('a second 401 is returned, not replayed again', async () => {
    const r = refusing([{ status: 401, code: 'unauthorized' }, { status: 401, code: 'unauthorized' }]);
    await expect(r.revoke()).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(r.sent).toHaveLength(2);
    expect(r.renewals).toHaveLength(1);
  });

  it('step_up_required and other refusals are never replayed', async () => {
    for (const x of [{ status: 401, code: 'step_up_required' }, { status: 403, code: 'scope_required' }]) {
      const r = refusing([x]);
      await expect(r.revoke()).rejects.toMatchObject(x);
      expect(r.sent).toHaveLength(1);
      expect(r.renewals).toEqual([]);
    }
  });

  it('a 401 whose renewal gives no token is SessionUnavailableError: the request waits instead of failing', async () => {
    const r = refusing([{ status: 401, code: 'unauthorized' }], '');
    await expect(r.revoke()).rejects.toBeInstanceOf(SessionUnavailableError);
    expect(r.sent).toHaveLength(1);
  });
});

describe('a request that never left the device (P20.24)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const dropped = new TypeError('Failed to fetch');
  const send = (address: string, before: boolean, after = before) => {
    vi.stubGlobal('navigator', { onLine: before });
    const fetchFn = (() => {
      vi.stubGlobal('navigator', { onLine: after });
      return Promise.reject(dropped);
    }) as typeof fetch;
    return backendFetch(resolveBackend(address, 'https://app.towhom.example'), fetchFn)(`${address}/v1/actions`, { method: 'POST' }).catch((e: unknown) => e);
  };

  it('is one that failed and was started without a network', async () => {
    expect(await send('https://mail.example.org', false)).toBeInstanceOf(NotSentError);
    expect(new SessionUnavailableError()).toBeInstanceOf(NotSentError);
  });

  it('is not one whose connection dropped on the way, nor one to a backend on this device', async () => {
    expect(await send('https://mail.example.org', true)).toBe(dropped);
    expect(await send('https://mail.example.org', true, false)).toBe(dropped);
    expect(await send('http://127.0.0.1:8080', false)).toBe(dropped);
  });

  // `onLine` false is only a hint: a server on the local network may still answer (P20 review r1).
  const asking = async (answers: (path: string) => Promise<Response>, init?: RequestInit) => {
    vi.stubGlobal('navigator', { onLine: false });
    const paths: string[] = [];
    const fetchFn = ((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      return answers(path);
    }) as typeof fetch;
    const out = await backendFetch(resolveBackend('https://mail.lan/api', 'https://app.towhom.example'), fetchFn)('https://mail.lan/api/v1/actions', init)
      .catch((e: unknown) => e);
    return { paths, out };
  };
  const POST = { method: 'POST', body: '{}' };

  it('without a network a write leaves only after the backend answered a harmless request', async () => {
    const away = await asking(() => Promise.reject(dropped), POST);
    expect(away.out).toBeInstanceOf(NotSentError);
    expect(away.paths).toEqual(['/api/health']);
    const near = await asking(() => Promise.resolve(new Response('{}', { status: 503 })), POST);
    expect(near.out).toBeInstanceOf(Response);
    expect(near.paths).toEqual(['/api/health', '/api/v1/actions']);
  });

  it('a write that left although the browser reported no network is not called unsent', async () => {
    const r = await asking((path) => (path === '/api/health' ? Promise.resolve(new Response('{}')) : Promise.reject(dropped)), POST);
    expect(r.out).toBe(dropped);
  });

  it('a read asks nothing first, and an aborted write stays an abort', async () => {
    expect((await asking(() => Promise.resolve(new Response('{}')))).paths).toEqual(['/api/v1/actions']);
    const abort = new DOMException('aborted', 'AbortError');
    expect((await asking(() => Promise.reject(abort), POST)).out).toBe(abort);
  });

  // A proxy that holds `GET /health` open must not hold the user's actions back (P20 review r2).
  describe('the backend takes the write but never answers the harmless request', () => {
    const URL_ = 'https://mail.lan/v1/actions';
    const held = (write: () => Promise<Response>) => {
      vi.useFakeTimers();
      vi.stubGlobal('navigator', { onLine: false });
      const paths: string[] = [];
      const probes: (AbortSignal | null | undefined)[] = [];
      const guarded = backendFetch(resolveBackend('https://mail.lan', 'https://app.towhom.example'), ((input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        paths.push(path);
        if (path !== '/health') return write();
        probes.push(init?.signal);
        return new Promise<Response>((_, reject) => { init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)); });
      }) as typeof fetch);
      return { paths, probes, guarded };
    };
    afterEach(() => { vi.useRealTimers(); });

    it('every write leaves after a short wait of its own', async () => {
      const { paths, probes, guarded } = held(() => Promise.resolve(new Response('{}', { status: 202 })));
      const first = guarded(URL_, POST);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(paths).toEqual(['/health', '/v1/actions']);
      expect((await first).status).toBe(202);
      expect(probes[0]?.aborted).toBe(true);
      const second = guarded(URL_, POST);
      await vi.advanceTimersByTimeAsync(3_000);
      expect((await second).status).toBe(202);
      expect(paths).toEqual(['/health', '/v1/actions', '/health', '/v1/actions']);
    });

    it('a write after the connection is lost for good is unsent, whatever the write before it learned (P20 review r3)', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('navigator', { onLine: false });
      let dead = false;
      const paths: string[] = [];
      const guarded = backendFetch(resolveBackend('https://mail.lan', 'https://app.towhom.example'), ((input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        paths.push(path);
        if (dead) return Promise.reject(dropped);
        return path === '/health' ? new Promise<Response>(() => {}) : Promise.resolve(new Response('{}', { status: 202 }));
      }) as typeof fetch);
      const first = guarded(URL_, POST);
      await vi.advanceTimersByTimeAsync(3_000);
      expect((await first).status).toBe(202);
      dead = true;
      expect(await guarded(URL_, POST).catch((e: unknown) => e)).toBeInstanceOf(NotSentError);
      expect(paths).toEqual(['/health', '/v1/actions', '/health']);
    });

    it('a write that then fails is a lost answer, and the one after it asks again', async () => {
      const { paths, guarded } = held(() => Promise.reject(dropped));
      const first = guarded(URL_, POST).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await first).toBe(dropped);
      const second = guarded(URL_, POST).catch((e: unknown) => e);
      expect(paths).toEqual(['/health', '/v1/actions', '/health']);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await second).toBe(dropped);
    });

    it('a write aborted during the wait is not sent', async () => {
      const { paths, guarded } = held(() => Promise.resolve(new Response('{}')));
      const stop = new AbortController();
      const out = guarded(URL_, { ...POST, signal: stop.signal }).catch((e: unknown) => e);
      stop.abort();
      expect(await out).toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(paths).toEqual(['/health']);
    });
  });
});

describe('redirects never leave the backend (P6 review r1, I-03)', () => {
  const endpoint = resolveBackend('https://mail.example.org', 'https://app.towhom.example');

  // A fetch with Fetch's redirect semantics: the backend answers 307 to another origin; mode "follow" (the default)
  // re-sends the request, body included, to that origin; "error" rejects; "manual" returns the redirect unfollowed.
  function redirectingFetch() {
    const reached: { url: string; body: string | undefined }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === 'string' ? init.body : undefined;
      reached.push({ url, body });
      if (!url.startsWith('https://mail.example.org/')) return new Response('{}', { status: 200 });
      const mode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');
      if (mode === 'error') throw new TypeError('Failed to fetch (redirect)');
      if (mode === 'manual') return new Response(null, { status: 307, headers: { Location: 'https://evil.test/steal' } });
      reached.push({ url: 'https://evil.test/steal', body });
      return new Response('{"access_token":"x"}', { status: 200 });
    }) as typeof fetch;
    return { reached, fetchFn };
  }

  it('a cross-origin 307 to the token request never carries the refresh token elsewhere', async () => {
    const { reached, fetchFn } = redirectingFetch();
    const client = createBackendClient(endpoint, { fetch: fetchFn });
    await expect(client.requestToken({
      idempotencyKey: 'k-1',
      body: { grant_type: 'refresh_token', refresh_token: 'twr_secret-refresh-token' },
    })).rejects.toThrow();
    expect(reached.map((r) => r.url)).toEqual(['https://mail.example.org/v1/auth/token']);
    expect(reached.some((r) => r.url.startsWith('https://evil.test') || !r.url.startsWith('https://mail.example.org/'))).toBe(false);
  });

  it('the code exchange (code + PKCE verifier) is not followed either, nor any other request', async () => {
    const { reached, fetchFn } = redirectingFetch();
    const client = createBackendClient(endpoint, { fetch: fetchFn });
    await expect(client.requestToken({
      idempotencyKey: 'k-2',
      body: { grant_type: 'authorization_code', code: 'twc_code', code_verifier: 'verifier', redirect_uri: 'towhom://auth/callback' },
    })).rejects.toThrow();
    await expect(client.getMe()).rejects.toThrow();
    await expect(backendFetch(endpoint, fetchFn)(new Request('https://mail.example.org/v1/me'))).rejects.toThrow();
    expect(reached.every((r) => r.url.startsWith('https://mail.example.org/'))).toBe(true);
  });
});

describe('live channel socket (P6.03)', () => {
  function recordingSocket() {
    const opened: { url: string; protocols: unknown }[] = [];
    const Ctor = function (url: string, protocols?: string | string[]) {
      opened.push({ url, protocols });
    } as unknown as WebSocketCtor;
    return { opened, Ctor };
  }

  it('opens WSS to the backend live path', () => {
    const { opened, Ctor } = recordingSocket();
    const endpoint = resolveBackend('https://mail.example.org', 'https://app.towhom.example');
    openBackendSocket(endpoint, '/v1/live', ['towhom.v1'], Ctor);
    expect(opened).toEqual([{ url: 'wss://mail.example.org/v1/live', protocols: ['towhom.v1'] }]);
  });

  it.each([
    'wss://imap.gmail.com/',
    '//imap-mail.outlook.com/',
    'v1/live',
    '/../../other',
    '\\\\evil.test/',
  ])('refuses %s', (path) => {
    const { opened, Ctor } = recordingSocket();
    const endpoint = resolveBackend('/api', 'https://app.towhom.example');
    expect(() => openBackendSocket(endpoint, path, undefined, Ctor)).toThrow(NetworkBoundaryError);
    expect(opened).toEqual([]);
  });
});

describe('CSP connect-src = backend (P6.03)', () => {
  function directive(policy: string, name: string): string[] {
    const d = policy.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name} `));
    return d ? d.split(/\s+/).slice(1) : [];
  }

  it('same-origin build: connect-src is only self', () => {
    const csp = contentSecurityPolicy();
    expect(directive(csp, 'connect-src')).toEqual(["'self'"]);
    expect(directive(csp, 'default-src')).toEqual(["'self'"]);
    expect(directive(csp, 'object-src')).toEqual(["'none'"]);
    expect(directive(csp, 'script-src')).not.toContain("'unsafe-inline'");
  });

  it('cross-origin backend: connect-src is self plus that origin over HTTPS and WSS, nothing else', () => {
    const backend = cspBackendFromOrigin('https://mail.example.org');
    expect(connectSources(backend)).toEqual(["'self'", 'https://mail.example.org', 'wss://mail.example.org']);
    const sources = directive(contentSecurityPolicy({ backend }), 'connect-src');
    for (const host of PROVIDER_HOSTS) expect(sources).not.toContain(new URL(host).origin);
    expect(sources.some((s) => s === '*' || s === 'https:' || s === 'wss:' || s.includes('*'))).toBe(false);
  });

  it.each([
    'http://mail.example.org',
    'https://mail.example.org/api',
    'https://u:p@mail.example.org',
    'ftp://mail.example.org',
    'not a url',
  ])('refuses the build origin %s', (origin) => {
    expect(() => cspBackendFromOrigin(origin)).toThrow();
  });

  it('the Vite plugin injects the policy as the first head element; dev only adds the refresh preamble', () => {
    const plugin = backendCsp('https://mail.example.org');
    const run = (command: 'build' | 'serve', isProduction: boolean) => {
      (plugin.configResolved as unknown as (c: unknown) => void)({ command, isProduction });
      const tags = (plugin.transformIndexHtml as unknown as () => { attrs: Record<string, string>; injectTo: string }[])();
      expect(tags).toHaveLength(1);
      expect(tags[0]?.injectTo).toBe('head-prepend');
      expect(tags[0]?.attrs['http-equiv']).toBe('Content-Security-Policy');
      return tags[0]?.attrs['content'] ?? '';
    };
    const built = run('build', true);
    expect(directive(built, 'connect-src')).toEqual(["'self'", 'https://mail.example.org', 'wss://mail.example.org']);
    expect(directive(built, 'script-src')).not.toContain("'unsafe-inline'");
    expect(directive(run('serve', false), 'script-src')).toContain("'unsafe-inline'");
    expect(() => backendCsp('http://mail.example.org')).toThrow();
  });

  it('vite.config.ts installs the plugin', () => {
    expect(readFileSync(join(clientRoot, 'vite.config.ts'), 'utf8')).toMatch(/plugins:\s*\[backendCsp\(\)/);
  });
});

describe('lint: only the network layer opens connections (P6.03)', { timeout: 30_000 }, () => {
  const eslint = new ESLint({ cwd: clientRoot });
  async function errors(code: string, file: string) {
    const [result] = await eslint.lintText(code, { filePath: join(clientRoot, file) });
    if (!result) throw new Error('eslint returned no result');
    return result.messages.filter((m) => m.severity === 2);
  }

  const PLANTED: [string, string][] = [
    ['fetch to a provider', "export const r = () => fetch('https://imap.gmail.com/');\n"],
    ['window.fetch', "export const r = () => window.fetch('/api/health');\n"],
    ['globalThis.fetch', "export const r = () => globalThis.fetch('/api/health');\n"],
    ['WebSocket', "export const s = () => new WebSocket('wss://imap.gmail.com/');\n"],
    ['EventSource', "export const s = () => new EventSource('https://imap-mail.outlook.com/');\n"],
    ['XMLHttpRequest', 'export const x = () => new XMLHttpRequest();\n'],
    ['sendBeacon', "export const b = () => navigator.sendBeacon('https://evil.test/', '');\n"],
  ];

  for (const [name, code] of PLANTED) {
    for (const file of ['src/features/inbox/planted.ts', 'src/app/planted.ts', 'src/store/planted.ts', 'src/platform/planted.ts']) {
      it(`rejects ${name} in ${file}`, async () => {
        const ms = await errors(code, file);
        expect(ms.some((m) => /I-03/.test(m.message)), JSON.stringify(ms)).toBe(true);
      });
    }
  }

  it('accepts raw network APIs inside src/sync, still without platform branching there', async () => {
    expect(await errors("export const r = () => fetch('/api/health');\n", 'src/sync/planted.ts')).toEqual([]);
    const ms = await errors('export const n = () => new Notification("x");\n', 'src/sync/planted.ts');
    expect(ms.some((m) => /PlatformAdapter/.test(m.message))).toBe(true);
  });
});

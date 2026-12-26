// SPDX-License-Identifier: AGPL-3.0-only
// The client's only network layer (P6.03, I-03, ADR-0005). Every request leaves through here and goes to the one
// configured ToWhom backend: the generated REST client (I-16) over HTTPS, and the live channel over WSS. A request
// to any other host — a mail provider included — is refused before it reaches fetch/WebSocket, and the page CSP
// (`connect-src`, csp.ts) refuses it again in the browser. Plain http/ws is accepted only on a loopback host
// (development, verify:smoke). The client lint keeps fetch/WebSocket/EventSource/XMLHttpRequest inside src/sync.
import { ApiError, type ApiClient, createApiClient } from '../generated/api';
import { isLoopbackHost } from './csp';

/** A request to a host other than the configured backend was refused (I-03). */
export class NetworkBoundaryError extends Error {
  readonly url: string;
  readonly backendOrigin: string;
  constructor(url: string, backendOrigin: string, reason: string) {
    super(`refused ${url}: ${reason} (the client talks only to its backend ${backendOrigin}, I-03)`);
    this.name = 'NetworkBoundaryError';
    this.url = url;
    this.backendOrigin = backendOrigin;
  }
}

/** The one backend this client is bound to. */
export interface BackendEndpoint {
  /** Origin of the backend, e.g. https://mail.example.org. */
  readonly origin: string;
  /** REST base: origin + path prefix, no trailing slash, e.g. https://mail.example.org or http://127.0.0.1:5173/api. */
  readonly httpBase: string;
  /** Live-channel base: the same with wss:// (ws:// only on loopback). */
  readonly wsBase: string;
}

function secureEnough(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

/**
 * Resolves the configured backend address. Relative (`/api`, the default; empty = the page origin) means the
 * backend is served behind the page's own origin. An absolute address must be HTTPS (plain HTTP only on loopback)
 * with no credentials, query or fragment.
 */
export function resolveBackend(address: string, pageOrigin: string): BackendEndpoint {
  const raw = address.trim();
  if (raw !== '' && !raw.startsWith('/') && !/^https?:\/\//i.test(raw)) {
    throw new NetworkBoundaryError(raw, pageOrigin, 'backend address must be https:// or a same-origin path');
  }
  const url = new URL(raw === '' ? '/' : raw, pageOrigin);
  if (!secureEnough(url)) {
    throw new NetworkBoundaryError(url.href, url.origin, 'backend must be HTTPS (plain HTTP only on loopback)');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new NetworkBoundaryError(url.href, url.origin, 'backend address carries credentials, a query or a fragment');
  }
  const path = url.pathname.replace(/\/+$/, '');
  const ws = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return Object.freeze({ origin: url.origin, httpBase: url.origin + path, wsBase: `${ws}//${url.host}${path}` });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function underBase(url: URL, base: string): boolean {
  const b = new URL(base);
  if (url.origin !== b.origin) return false;
  const prefix = b.pathname.replace(/\/+$/, '');
  return prefix === '' || url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
}

/**
 * The request never left the device, so the backend cannot have done what it asks (P20.24). Every other failure
 * without an answer leaves that open. Not an ApiError: no server answered, and the request may be repeated later.
 */
export class NotSentError extends Error {
  constructor(why = 'the device is offline') {
    super(`${why}: the request was not sent`);
    this.name = 'NotSentError';
  }
}

/**
 * Whether the browser reports no network for a request to `url`. Only a hint: a server on the local network can be in
 * reach all the same (P20 review r1).
 */
const saysOffline = (url: URL): boolean =>
  typeof navigator !== 'undefined' && navigator.onLine === false && !isLoopbackHost(url.hostname);

/** How long a write waits for the answer to `GET /health` while the browser reports no network. */
const HEALTH_WAIT_MS = 3_000;

/**
 * Asks the backend for `GET /health`. True: it answered (any status). False: neither an answer nor a failure within
 * HEALTH_WAIT_MS, which says nothing about its reach (a proxy may hold the request open). Rejects as fetch does.
 */
async function answers(inner: typeof fetch, url: string, signal: AbortSignal | null): Promise<boolean> {
  const probe = new AbortController();
  const abort = () => probe.abort(signal?.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => { resolve(false); probe.abort(); }, HEALTH_WAIT_MS);
  });
  try {
    const answer = inner(url, { method: 'GET', cache: 'no-store', redirect: 'error', signal: probe.signal });
    return await Promise.race([answer.then(() => true), late]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * A fetch bound to the backend: a request whose URL (resolved against the backend) leaves the backend origin or
 * its path prefix rejects with NetworkBoundaryError and the underlying fetch is never called. Redirects are never
 * followed (`redirect: 'error'`, P6 review r1): Fetch would re-send a 307/308 with the original body — a refresh
 * token, a code and its PKCE verifier — to whatever origin the answer names, past the URL check above. The API
 * never redirects a fetch; a redirect fails like an unreachable backend. While the browser
 * reports no network, a write first asks the backend for `GET /health`: when that fails, the write is a NotSentError
 * and was really not sent. After any answer, or none within HEALTH_WAIT_MS, it leaves, and its failure then says
 * nothing about its arrival. The writes after an unanswered question leave at once, until one gets no answer or the
 * browser reports a network again (P20 review r2).
 */
export function backendFetch(endpoint: BackendEndpoint, fetchFn?: typeof fetch): typeof fetch {
  const inner = fetchFn ?? globalThis.fetch.bind(globalThis);
  let healthSilent = false;
  return async (input, init) => {
    const raw = requestUrl(input);
    let url: URL;
    try {
      url = new URL(raw, `${endpoint.httpBase}/`);
    } catch {
      throw new NetworkBoundaryError(raw, endpoint.origin, 'not a URL');
    }
    if (!underBase(url, endpoint.httpBase)) {
      throw new NetworkBoundaryError(url.href, endpoint.origin, 'not the backend');
    }
    const send = () => inner(input, { ...init, redirect: 'error' });
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method === 'GET' || method === 'HEAD') return send();
    if (!saysOffline(url)) {
      healthSilent = false;
      return send();
    }
    if (!healthSilent) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
      try {
        healthSilent = !(await answers(inner, `${endpoint.httpBase}/health`, signal));
      } catch (e) {
        throw e instanceof TypeError ? new NotSentError() : e;
      }
    }
    try {
      return await send();
    } catch (e) {
      healthSilent = false;
      throw e;
    }
  };
}

/**
 * The session has no usable access token now (its refresh is waiting for the connection or the server), so the
 * request was not sent. Not an ApiError: no server answered, and the request may be repeated later (P20.01).
 */
export class SessionUnavailableError extends NotSentError {
  constructor() {
    super('no access token available');
    this.name = 'SessionUnavailableError';
  }
}

/** True when no server answered: the connection is down, or the request was never sent (as `classifySyncError`). */
export function noAnswer(e: unknown): boolean {
  return !(e instanceof ApiError) && !(e instanceof NetworkBoundaryError) && !(e instanceof Error && e.name === 'AbortError');
}

/** A signed-in session's access token, refreshed before expiry (SessionTokens). */
export interface AccessTokenSource {
  accessToken(): Promise<string | undefined>;
  /** A token to use instead of `refused`, which a resource answered with `401 unauthorized`. */
  renew?(refused: string): Promise<string | undefined>;
}

export interface BackendClientOptions {
  fetch?: typeof fetch;
  token?: () => string | undefined;
  /**
   * The session whose token authenticates calls. Preferred over `token`: the generated client reads its token
   * synchronously, so an expired access token would go out as no Authorization header at all (P12 review r1). With
   * a session, an authenticated call is marked and the guarded fetch awaits `accessToken()` (refreshing when due)
   * before the request leaves; public calls (token exchange, capabilities) are never marked and carry no token.
   */
  session?: AccessTokenSource;
}

/** Placeholder the generated client writes for an authenticated call; replaced before the request is sent. */
const SESSION_TOKEN_MARK = 'towhom-session-token';

/** `401 unauthorized`; not `step_up_required`, whose token is fine. */
async function tokenRefused(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  try {
    const body = (await res.clone().json()) as { error?: { code?: unknown } } | null;
    return body?.error?.code === 'unauthorized';
  } catch {
    return false;
  }
}

/**
 * Sends a marked call with the session's token; without one nothing is sent. A refused token may have been rotated
 * while the request was on its way: the same request (headers, Idempotency-Key and body) is replayed once with a
 * renewed token, and its answer is final.
 */
function withSessionToken(session: AccessTokenSource, inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (headers.get('Authorization') !== `Bearer ${SESSION_TOKEN_MARK}`) return inner(input, init);
    const token = await session.accessToken();
    if (!token) throw new SessionUnavailableError();
    headers.set('Authorization', `Bearer ${token}`);
    const res = await inner(input, { ...init, headers });
    if (!session.renew || !(await tokenRefused(res))) return res;
    const renewed = await session.renew(token);
    if (!renewed) throw new SessionUnavailableError();
    const again = new Headers(headers);
    again.set('Authorization', `Bearer ${renewed}`);
    return inner(input, { ...init, headers: again });
  };
}

/** The generated API client (I-16) wired through the guarded fetch. */
export function createBackendClient(endpoint: BackendEndpoint, options: BackendClientOptions = {}): ApiClient {
  const guarded = backendFetch(endpoint, options.fetch);
  if (options.session) {
    return createApiClient({
      baseUrl: endpoint.httpBase,
      fetch: withSessionToken(options.session, guarded),
      token: () => SESSION_TOKEN_MARK,
    });
  }
  return createApiClient({
    baseUrl: endpoint.httpBase,
    fetch: guarded,
    ...(options.token ? { token: options.token } : {}),
  });
}

/** Minimal WebSocket constructor shape (the global one, or a test double). */
export type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocket;

/**
 * Opens a live-channel socket to a backend path (e.g. `/v1/live`). Only a relative path is accepted; the URL is
 * always the backend's wsBase, so the socket cannot reach another host.
 */
export function openBackendSocket(
  endpoint: BackendEndpoint,
  path: string,
  protocols?: string | string[],
  ctor?: WebSocketCtor,
): WebSocket {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new NetworkBoundaryError(path, endpoint.origin, 'live channel takes a backend path, not a URL');
  }
  const url = new URL(endpoint.wsBase + path);
  if (!`${url.protocol}//${url.host}${url.pathname}`.startsWith(`${endpoint.wsBase}/`)) {
    throw new NetworkBoundaryError(url.href, endpoint.origin, 'not the backend');
  }
  const Ctor = ctor ?? globalThis.WebSocket;
  return protocols === undefined ? new Ctor(url.href) : new Ctor(url.href, protocols);
}

/** Build-time backend address (VITE_TOWHOM_BACKEND); default the same-origin /api prefix. */
export const DEFAULT_BACKEND_ADDRESS = '/api';

let current: { endpoint: BackendEndpoint; client: ApiClient } | undefined;

/** The app's backend client, resolved once from the build configuration and the page origin. */
export function backend(): { endpoint: BackendEndpoint; client: ApiClient } {
  if (!current) {
    const address = (import.meta.env['VITE_TOWHOM_BACKEND'] as string | undefined) ?? DEFAULT_BACKEND_ADDRESS;
    const endpoint = resolveBackend(address, globalThis.location.origin);
    current = { endpoint, client: createBackendClient(endpoint) };
  }
  return current;
}

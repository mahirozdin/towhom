// SPDX-License-Identifier: AGPL-3.0-only
// Product sign-in, client leg (P6.06; threat model "Product login implementation", credentials rule). The client
// never collects the product-account password: it opens the backend's authorization URL in the system browser
// (PlatformAdapter.openSystemBrowser) with PKCE S256 and a random `state`, receives a one-time code on its exact
// redirect URI and redeems it with the verifier at the backend's token endpoint. Tokens: the access token is
// short-lived; the refresh token rotates on every use, so refreshes are serialized (single-flight) — a rotated
// refresh token presented twice revokes the whole session on the backend, unless it is a retry with the same
// Idempotency-Key. A refresh that fails without a definite refusal keeps the session (P20.01, ADR-0029).
import { ApiError, authorizeSignInUrl } from '../generated/api';
import type { ConnectivityEvents } from '../sync/runtime';
import { type KeyValueStorage, addressText } from './serverAddress';
import type { ServerIdentity } from './handshake';

/** Path of the backend authorization endpoint (opened in the system browser, never fetched). */
export const AUTHORIZE_PATH = '/v1/auth/authorize';
/** A pending login expires like the backend's (10 minutes) and is single-use. */
export const PENDING_TTL_MS = 10 * 60 * 1000;
/** Refresh this long before the access token expires. */
export const REFRESH_SKEW_MS = 30 * 1000;
/** One refresh attempt is given up after this long. */
export const REFRESH_TIMEOUT_MS = 15 * 1000;
/** Pauses between failed refreshes: doubling from the first to the last, with jitter. */
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 60 * 1000;
/** The longest delay setTimeout takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
export const PENDING_KEY = 'towhom.pendingSignIn';

export type SignInProblem = 'state_mismatch' | 'no_pending' | 'expired' | 'denied' | 'not_confirmed' | 'bad_callback' | 'rejected';

export class SignInError extends Error {
  readonly problem: SignInProblem;
  constructor(problem: SignInProblem) {
    super(`sign-in failed: ${problem}`);
    this.name = 'SignInError';
    this.problem = problem;
  }
}

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(bytes = 32): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return base64url(b);
}

/** RFC 7636 S256: BASE64URL(SHA-256(ASCII(verifier))). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(d));
}

/** Constant-time string comparison (the state is a secret of this login). */
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

interface PendingSignIn {
  instanceId: string;
  /**
   * The server address text the login was started against (P6 review r2): the callback verifies this server, not
   * the address setting, which every tab of the origin shares and another tab may have changed meanwhile.
   */
  address?: string;
  redirectUri: string;
  state: string;
  verifier: string;
  createdAt: number;
  /** Started by "Sign in again" (`SignInDeps.again`). */
  again?: boolean;
}

/** What the token endpoint returns (expiries in seconds from now). */
export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  refresh_expires_in: number;
}

/** The backend's token endpoint: code redemption and refresh rotation (production: `tokenEndpoint.ts`). */
export interface TokenEndpoint {
  exchangeCode(request: { code: string; codeVerifier: string; redirectUri: string }): Promise<TokenResponse>;
  /** Every attempt to rotate one refresh token carries the same key; another key on a rotated token is reuse. */
  refresh(refreshToken: string, request: { idempotencyKey: string; signal?: AbortSignal }): Promise<TokenResponse>;
}

export interface Device {
  id: string;
  platform: string;
}

export interface SignInDeps {
  /** Per-tab storage for the pending login (sessionStorage on the web). */
  pending: KeyValueStorage;
  openSystemBrowser(url: string): Promise<void>;
  redirectUri: string;
  device: Device;
  /**
   * The one-time admin bootstrap code of a fresh self-hosted instance (P16.10), forwarded to the backend's
   * authorization endpoint only; never stored. The backend ignores it once the instance is claimed.
   */
  bootstrapCode?: string;
  /**
   * The user signs in again for an action that needs a recent authentication: the identity provider must ask now, not
   * answer from its open session with an old authentication time (P20 review r1).
   */
  again?: boolean;
  now?: () => number;
}

/** The authorization URL on the verified backend. */
export function authorizationUrl(
  server: ServerIdentity,
  p: { redirectUri: string; challenge: string; state: string; device: Device; bootstrapCode?: string | undefined; again?: boolean | undefined },
): string {
  const bootstrapCode = p.bootstrapCode?.trim();
  // Built by the generated contract client (operation authorizeSignIn, a browser navigation; P6.11).
  return authorizeSignInUrl(server.endpoint.httpBase, {
    responseType: 'code',
    redirectUri: p.redirectUri,
    codeChallenge: p.challenge,
    codeChallengeMethod: 'S256',
    state: p.state,
    deviceId: p.device.id,
    platform: p.device.platform,
    ...(bootstrapCode ? { bootstrapCode } : {}),
    ...(p.again ? { prompt: 'login' } : {}),
  });
}

/** Starts a sign-in: stores a fresh pending login (replacing any older one) and opens the system browser. */
export async function beginSignIn(server: ServerIdentity, deps: SignInDeps): Promise<string> {
  const verifier = randomToken(32);
  const state = randomToken(32);
  const pending: PendingSignIn = {
    instanceId: server.instanceId,
    address: addressText(server.address),
    redirectUri: deps.redirectUri,
    state,
    verifier,
    createdAt: (deps.now ?? Date.now)(),
    ...(deps.again ? { again: true } : {}),
  };
  deps.pending.setItem(PENDING_KEY, JSON.stringify(pending));
  const url = authorizationUrl(server, { redirectUri: deps.redirectUri, challenge: await pkceChallenge(verifier), state, device: deps.device, bootstrapCode: deps.bootstrapCode, again: deps.again });
  await deps.openSystemBrowser(url);
  return url;
}

/**
 * The server address the pending login was started against, without consuming it; undefined when there is none.
 * A pending login that predates the `address` field (P6.14) names its server by `instanceId` — the canonical REST
 * base, itself a usable address —, so it still completes against that server rather than the shared address
 * setting another tab may have changed; `officialInstanceId` (the official backend's REST base on this page) maps
 * back to the official address, keeping official-only behaviour — unless `savedAddress` (the address setting's
 * text) is that same URL entered explicitly as a custom address (P6.17): the login was then started against a custom
 * selection, which stays custom (a custom address never shows as the official cloud). The saved address is the
 * caller's last fallback.
 */
export function pendingServerAddress(
  storage: KeyValueStorage,
  officialInstanceId?: string,
  savedAddress?: string,
): string | undefined {
  try {
    const raw = storage.getItem(PENDING_KEY);
    if (!raw) return undefined;
    const p = JSON.parse(raw) as Partial<PendingSignIn>;
    if (typeof p.address === 'string') return p.address;
    if (typeof p.instanceId === 'string' && p.instanceId.trim() !== '') {
      if (p.instanceId !== officialInstanceId) return p.instanceId;
      return savedAddress === p.instanceId ? p.instanceId : '';
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function takePending(storage: KeyValueStorage): PendingSignIn | undefined {
  const raw = storage.getItem(PENDING_KEY);
  storage.removeItem(PENDING_KEY);
  if (!raw) return undefined;
  try {
    const p = JSON.parse(raw) as Partial<PendingSignIn>;
    if (typeof p.instanceId !== 'string' || typeof p.redirectUri !== 'string' || typeof p.state !== 'string' ||
        typeof p.verifier !== 'string' || typeof p.createdAt !== 'number') return undefined;
    return p as PendingSignIn;
  } catch {
    return undefined;
  }
}

function sameRedirect(callback: URL, redirectUri: string): boolean {
  const r = new URL(redirectUri);
  return callback.protocol === r.protocol && callback.host === r.host && callback.pathname === r.pathname;
}

/**
 * Completes a sign-in from the redirect the system browser delivered. The pending login is consumed first, so a
 * callback is accepted at most once; it must be for this server, unexpired, on the exact redirect URI and carry
 * the same `state`. Only then is the code redeemed with the PKCE verifier.
 */
export async function completeSignIn(
  server: ServerIdentity,
  callbackUrl: string,
  tokens: TokenEndpoint,
  deps: Pick<SignInDeps, 'pending' | 'now'>,
): Promise<TokenResponse> {
  const pending = takePending(deps.pending);
  if (!pending || pending.instanceId !== server.instanceId) throw new SignInError('no_pending');
  if ((deps.now ?? Date.now)() - pending.createdAt > PENDING_TTL_MS) throw new SignInError('expired');
  let url: URL;
  try {
    url = new URL(callbackUrl);
  } catch {
    throw new SignInError('bad_callback');
  }
  if (!sameRedirect(url, pending.redirectUri)) throw new SignInError('bad_callback');
  const state = url.searchParams.get('state') ?? '';
  if (!sameSecret(state, pending.state)) throw new SignInError('state_mismatch');
  if (url.searchParams.has('error')) {
    // P20.15: the backend also refuses "Sign in again" when the provider does not say that the user just signed in.
    throw new SignInError(pending.again && url.searchParams.get('error') === 'access_denied' ? 'not_confirmed' : 'denied');
  }
  const code = url.searchParams.get('code');
  if (!code) throw new SignInError('bad_callback');
  try {
    return await tokens.exchangeCode({ code, codeVerifier: pending.verifier, redirectUri: pending.redirectUri });
  } catch {
    throw new SignInError('rejected');
  }
}

/** What survives an attempt, and a reload (the sealed session record, P20.03): never the access token. */
export interface RefreshCredentials {
  readonly refreshToken: string;
  /** The key every attempt to rotate this token carries. */
  readonly idempotencyKey: string;
  /** Expiry of the refresh token by this device's clock (ms); the backend decides, the client never ends a session on it. */
  readonly refreshExpiresAt: number;
}

export interface SessionTokensOptions {
  /** Connectivity hints (`window` in the app): an `online` event retries a failed refresh at once. */
  connectivity?: ConnectivityEvents;
  newKey?: () => string;
  /** Jitter of the pauses, 0..1. */
  random?: () => number;
  /**
   * Stores the credentials before they are used (P20.03): the first pair when the session starts, each rotated one
   * before its tokens are handed out. A failure never stops the session: it goes on in memory.
   */
  persist?: (credentials: RefreshCredentials) => Promise<void>;
}

/** A write to the device's storage that hangs holds a refresh back no longer than this. */
const PERSIST_TIMEOUT_MS = 3000;

/**
 * Why a session ended (P20.02, ADR-0029); it decides what happens to the local store (`wipesStore`):
 *   - `expired`: the token endpoint refused the refresh (400, 401); `revoked`: the same, because the user ended this
 *     session (401 `session_revoked`);
 *   - `user`: signed out here (also: switched server, ended this device in the device list);
 *   - `lockout`: left from the app lock screen (too many wrong codes, or its sign-out);
 *   - `replaced`: another sign-in finished while this session was open;
 *   - `account_deleted`: the user deleted the account here.
 */
export type SessionEnd = 'expired' | 'revoked' | 'user' | 'lockout' | 'replaced' | 'account_deleted';

/** Whether this end deletes the local store, drafts and outbox included. Only a decision by the user does. */
export function wipesStore(end: SessionEnd): boolean {
  return end === 'revoked' || end === 'user' || end === 'account_deleted';
}

/**
 * The end a refused refresh means (ADR-0029); undefined for everything else — no answer, 403, 429, 5xx, a malformed
 * 200 —, which may pass. A 401 with a code this client does not know keeps the local data.
 */
function definiteRefusal(e: unknown): 'expired' | 'revoked' | undefined {
  if (!(e instanceof ApiError) || (e.status !== 400 && e.status !== 401)) return undefined;
  return e.status === 401 && e.code === 'session_revoked' ? 'revoked' : 'expired';
}

/**
 * The session's tokens in memory. `accessToken()` refreshes shortly before expiry; concurrent callers share one
 * refresh (single-flight), so a rotated refresh token is never presented twice. Only a definite refusal (400, 401)
 * signs out. After any other failure the session stays and the refresh is retried in the background with growing
 * pauses, with the same refresh token and Idempotency-Key: the answer may have been lost after the backend rotated,
 * and another key on a rotated token is reuse, which revokes the session. Callers never start an attempt during a
 * pause; they get the current access token while it is valid, else undefined.
 */
export class SessionTokens {
  private access: string | undefined;
  private refreshCredentials: RefreshCredentials | undefined;
  private accessExpiresAt = 0;
  private inflight: Promise<string | undefined> | undefined;
  private abort: AbortController | undefined;
  /** Bumped by signOut(): a refresh started before it must not apply its answer. */
  private epoch = 0;
  private failures = 0;
  /** End of the current pause, and the earliest time the backend allows (Retry-After). */
  private retryAt = 0;
  private notBefore = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** An `online` event came while an attempt was on the wire: if it fails, the next one does not wait. */
  private cameOnline = false;
  /** The write of the current credentials; settles always. Undefined when nothing is stored. */
  private stored: Promise<void> | undefined;
  private readonly persist: SessionTokensOptions['persist'];
  private readonly newKey: () => string;
  private readonly random: () => number;
  private readonly connectivity: ConnectivityEvents | undefined;

  constructor(
    private readonly endpoint: TokenEndpoint,
    initial: TokenResponse | RefreshCredentials,
    private readonly now: () => number = () => Date.now(),
    private readonly onSignedOut: (end: SessionEnd) => void = () => {},
    options: SessionTokensOptions = {},
  ) {
    this.newKey = options.newKey ?? (() => crypto.randomUUID());
    this.random = options.random ?? Math.random;
    this.connectivity = options.connectivity;
    this.persist = options.persist;
    if ('refreshToken' in initial) {
      this.refreshCredentials = initial; // restored: no access token yet, the first use refreshes
    } else {
      const credentials = this.credentialsOf(initial);
      this.stored = this.store(credentials);
      this.apply(initial, credentials);
    }
    // Registered before any mail runtime's listener, so a run started by the same event finds the pause lifted.
    this.connectivity?.addEventListener('online', this.onOnline);
  }

  private credentialsOf(t: TokenResponse): RefreshCredentials {
    return { refreshToken: t.refresh_token, idempotencyKey: this.newKey(), refreshExpiresAt: this.now() + t.refresh_expires_in * 1000 };
  }

  private store(credentials: RefreshCredentials): Promise<void> | undefined {
    if (!this.persist) return undefined;
    const write = this.persist(credentials).catch(() => undefined);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, PERSIST_TIMEOUT_MS);
      void write.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private apply(t: TokenResponse, credentials: RefreshCredentials): void {
    this.access = t.access_token;
    this.refreshCredentials = credentials;
    this.accessExpiresAt = this.now() + t.expires_in * 1000;
    this.failures = 0;
    this.retryAt = 0;
    this.notBefore = 0;
  }

  get signedIn(): boolean {
    return this.refreshCredentials !== undefined;
  }

  /** The current refresh token with its key; undefined when signed out. */
  get credentials(): RefreshCredentials | undefined {
    return this.refreshCredentials;
  }

  /** Current access token for the generated client's `token` option (no refresh). */
  current(): string | undefined {
    return this.now() < this.accessExpiresAt ? this.access : undefined;
  }

  async accessToken(): Promise<string | undefined> {
    if (this.access && this.now() < this.accessExpiresAt - REFRESH_SKEW_MS) return this.access;
    return this.refreshNow();
  }

  /** A token to replace `refused`, which a resource answered with 401: the one rotated meanwhile, or a new one. */
  renew(refused: string): Promise<string | undefined> {
    if (this.access !== refused) return this.accessToken();
    this.accessExpiresAt = 0;
    return this.refreshNow();
  }

  /** Refreshes now, unless an attempt is on the wire (shared) or a failed one's pause still runs. */
  refreshNow(): Promise<string | undefined> {
    if (this.inflight) return this.inflight;
    if (this.now() < this.retryAt) return Promise.resolve(this.current());
    return this.attempt();
  }

  private attempt(): Promise<string | undefined> {
    const presented = this.refreshCredentials;
    if (!presented) return Promise.resolve(undefined);
    this.clearRetry();
    this.cameOnline = false;
    const epoch = this.epoch;
    // P20.03: the key is in the record before the request leaves, and the new token before it is used.
    const sent = this.stored
      ? this.stored.then(() => (epoch === this.epoch ? this.request(presented) : Promise.reject(new Error('the session ended'))))
      : this.request(presented);
    const flight: Promise<string | undefined> = sent
      .then(
        async (t) => {
          // Signed out while the refresh was on the wire: the answer is dropped, never resurrecting the session.
          if (epoch !== this.epoch) return undefined;
          const next = this.credentialsOf(t);
          this.stored = this.store(next);
          if (this.stored) {
            await this.stored;
            if (epoch !== this.epoch) return undefined;
          }
          this.apply(t, next);
          return this.access;
        },
        (e: unknown) => {
          if (epoch !== this.epoch) return undefined;
          const refused = definiteRefusal(e);
          if (refused) {
            this.signOut(refused);
            return undefined;
          }
          this.pause(e);
          return this.current();
        },
      )
      .finally(() => {
        if (this.inflight === flight) this.inflight = undefined;
      });
    this.inflight = flight;
    return flight;
  }

  /** One attempt, given up after REFRESH_TIMEOUT_MS even if the transport ignores the abort. */
  private request({ refreshToken, idempotencyKey }: RefreshCredentials): Promise<TokenResponse> {
    const abort = new AbortController();
    this.abort = abort;
    return new Promise<TokenResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('token refresh timed out'));
        abort.abort();
      }, REFRESH_TIMEOUT_MS);
      this.endpoint.refresh(refreshToken, { idempotencyKey, signal: abort.signal })
        .finally(() => clearTimeout(timer))
        .then(resolve, reject);
    });
  }

  private pause(e: unknown): void {
    this.failures++;
    const now = this.now();
    const full = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failures - 1));
    const wait = this.cameOnline ? 0 : Math.ceil(full / 2 + (this.random() * full) / 2);
    this.notBefore = e instanceof ApiError && e.retryAfterSeconds !== undefined ? now + e.retryAfterSeconds * 1000 : 0;
    this.retryAfter(Math.max(now + wait, this.notBefore));
  }

  private retryAfter(at: number): void {
    this.clearRetry();
    this.retryAt = at;
    // A pause longer than a timer can hold (24 days) has none: a caller after it, or a restart, tries again.
    const delay = Math.max(0, at - this.now());
    if (delay <= MAX_TIMER_MS) this.retryTimer = setTimeout(() => void this.attempt(), delay);
  }

  private clearRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private readonly onOnline = (): void => {
    if (this.inflight) this.cameOnline = true;
    else if (this.failures > 0 && this.now() >= this.notBefore) void this.attempt();
    else if (this.failures > 0) this.retryAfter(this.notBefore);
  };

  /**
   * The user wants no more waiting (P26.21): as when the connection comes back, a pause ends unless the server asked for it.
   * Settles when that refresh is over; an attempt that was on the wire already and failed is made once more.
   */
  async retryNow(): Promise<void> {
    const before = this.inflight;
    this.onOnline();
    await this.inflight;
    if (before && this.failures > 0 && this.now() >= this.notBefore) await (this.inflight ?? this.attempt());
  }

  signOut(end: SessionEnd = 'user'): void {
    const was = this.signedIn;
    this.suspend();
    if (was) this.onSignedOut(end);
  }

  /**
   * Stops using the session here without ending it (P20.03: the page goes away, another tab takes over): no request,
   * no retry, no token from now on, and nobody is told. The stored credentials continue it elsewhere.
   */
  suspend(): void {
    this.epoch++;
    this.inflight = undefined;
    this.clearRetry();
    this.connectivity?.removeEventListener('online', this.onOnline);
    this.access = undefined;
    this.refreshCredentials = undefined;
    this.accessExpiresAt = 0;
    this.abort?.abort();
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Product sign-in, client leg (P6.06; threat model "Product login implementation", credentials rule). The client
// never collects the product-account password: it opens the backend's authorization URL in the system browser
// (PlatformAdapter.openSystemBrowser) with PKCE S256 and a random `state`, receives a one-time code on its exact
// redirect URI and redeems it with the verifier at the backend's token endpoint. Tokens: the access token is
// short-lived; the refresh token rotates on every use, so refreshes are serialized (single-flight) — a rotated
// refresh token presented twice revokes the whole session on the backend.
import { authorizeSignInUrl } from '../generated/api';
import { type KeyValueStorage, addressText } from './serverAddress';
import type { ServerIdentity } from './handshake';

/** Path of the backend authorization endpoint (opened in the system browser, never fetched). */
export const AUTHORIZE_PATH = '/v1/auth/authorize';
/** A pending login expires like the backend's (10 minutes) and is single-use. */
export const PENDING_TTL_MS = 10 * 60 * 1000;
/** Refresh this long before the access token expires. */
export const REFRESH_SKEW_MS = 30 * 1000;
export const PENDING_KEY = 'towhom.pendingSignIn';

export type SignInProblem = 'state_mismatch' | 'no_pending' | 'expired' | 'denied' | 'bad_callback' | 'rejected';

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
  refresh(refreshToken: string): Promise<TokenResponse>;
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
  now?: () => number;
}

/** The authorization URL on the verified backend. */
export function authorizationUrl(
  server: ServerIdentity,
  p: { redirectUri: string; challenge: string; state: string; device: Device; bootstrapCode?: string | undefined },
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
  };
  deps.pending.setItem(PENDING_KEY, JSON.stringify(pending));
  const url = authorizationUrl(server, { redirectUri: deps.redirectUri, challenge: await pkceChallenge(verifier), state, device: deps.device, bootstrapCode: deps.bootstrapCode });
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
  if (url.searchParams.has('error')) throw new SignInError('denied');
  const code = url.searchParams.get('code');
  if (!code) throw new SignInError('bad_callback');
  try {
    return await tokens.exchangeCode({ code, codeVerifier: pending.verifier, redirectUri: pending.redirectUri });
  } catch {
    throw new SignInError('rejected');
  }
}

/**
 * The session's tokens in memory. `accessToken()` refreshes shortly before expiry; concurrent callers share one
 * refresh (single-flight), so a rotated refresh token is never presented twice. A refused refresh signs out.
 */
export class SessionTokens {
  private access: string | undefined;
  private refreshToken: string | undefined;
  private accessExpiresAt = 0;
  private inflight: Promise<string | undefined> | undefined;
  /** Bumped by signOut(): a refresh started before it must not apply its answer. */
  private epoch = 0;

  constructor(
    private readonly endpoint: TokenEndpoint,
    initial: TokenResponse,
    private readonly now: () => number = () => Date.now(),
    private readonly onSignedOut: () => void = () => {},
  ) {
    this.apply(initial);
  }

  private apply(t: TokenResponse): void {
    this.access = t.access_token;
    this.refreshToken = t.refresh_token;
    this.accessExpiresAt = this.now() + t.expires_in * 1000;
  }

  get signedIn(): boolean {
    return this.refreshToken !== undefined;
  }

  /** Current access token for the generated client's `token` option (no refresh). */
  current(): string | undefined {
    return this.now() < this.accessExpiresAt ? this.access : undefined;
  }

  async accessToken(): Promise<string | undefined> {
    if (this.access && this.now() < this.accessExpiresAt - REFRESH_SKEW_MS) return this.access;
    return this.refreshNow();
  }

  refreshNow(): Promise<string | undefined> {
    if (this.inflight) return this.inflight;
    const presented = this.refreshToken;
    if (!presented) return Promise.resolve(undefined);
    const epoch = this.epoch;
    const flight: Promise<string | undefined> = this.endpoint
      .refresh(presented)
      .then(
        (t) => {
          // Signed out while the refresh was on the wire: the answer is dropped, never resurrecting the session.
          if (epoch !== this.epoch) return undefined;
          this.apply(t);
          return this.access;
        },
        () => {
          if (epoch === this.epoch) this.signOut();
          return undefined;
        },
      )
      .finally(() => {
        if (this.inflight === flight) this.inflight = undefined;
      });
    this.inflight = flight;
    return flight;
  }

  signOut(): void {
    this.epoch++;
    this.inflight = undefined;
    const was = this.signedIn;
    this.access = undefined;
    this.refreshToken = undefined;
    this.accessExpiresAt = 0;
    if (was) this.onSignedOut();
  }
}

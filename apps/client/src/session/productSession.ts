// SPDX-License-Identifier: AGPL-3.0-only
// The signed-in product session of the shipped app (P6 review r1): the device identity a sign-in starts with, and
// the completion of a sign-in from the redirect the surface delivered (PlatformAdapter.onAuthCallback). The server
// is verified again by the capability handshake against the address the pending login was started with (P6 review
// r2; the saved address only as fallback) — the web page reloaded on the redirect, so nothing of the first check
// survives —, then the one-time code is redeemed at that server's token endpoint over
// the backend-only network layer (I-03). The access token lives in memory only (SessionTokens); the refresh token is
// also kept in the device's sealed session record (P20.03, sessionRecord.ts), from which `resumeSession` continues the
// session after a reload without waiting for the network.
import type { DevicePlatform } from '../platform/adapter';
import type { ConnectivityEvents } from '../sync/runtime';
import type { ServerIdentity } from './handshake';
import type { KeyValueStorage } from './serverAddress';
import type { SessionRecord, StoredSession } from './sessionRecord';
import { type Device, type SessionEnd, SessionTokens, type SessionTokensOptions, SignInError, type SignInProblem, type TokenEndpoint, completeSignIn } from './signIn';

/** Storage key of this installation's device ID (not a secret; sessions are listed and revoked per device). */
export const DEVICE_ID_KEY = 'towhom.deviceId';
const DEVICE_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** This installation's device: a stable ID (created once, kept in `storage`) and the surface's platform. */
export function deviceIdentity(
  storage: KeyValueStorage | undefined,
  platform: DevicePlatform,
  newId: () => string = () => crypto.randomUUID(),
): Device {
  let id: string | null;
  try {
    id = storage?.getItem(DEVICE_ID_KEY) ?? null;
  } catch {
    id = null;
  }
  if (!id || !DEVICE_ID.test(id)) {
    id = newId();
    try {
      storage?.setItem(DEVICE_ID_KEY, id);
    } catch {
      // Blocked storage: this run still signs in, with a device ID that will not survive a restart.
    }
  }
  return { id, platform };
}

/** A completed product sign-in. */
export interface SignedIn {
  readonly server: ServerIdentity;
  readonly tokens: SessionTokens;
  /** The session's record on this device; absent when nothing is stored (public computer, no secure key storage). */
  readonly record?: SessionRecord | undefined;
  /** Continued from the record (P20.03), not signed in just now: it starts behind the app lock when one is set. */
  readonly restored?: true;
  /** The organization the record names, if it was learned: its local store opens without waiting for the network. */
  readonly organizationId?: string;
}

export interface FinishSignInDeps {
  /** Runs the capability handshake against the pending login's server address (fallback: the saved one). */
  connect(): Promise<ServerIdentity>;
  /** The token endpoint of that server (production: createTokenEndpoint over createBackendClient). */
  tokenEndpoint(server: ServerIdentity): TokenEndpoint;
  /** The pending-login storage the sign-in was started with. */
  pending: KeyValueStorage;
  /** Called once when the session ends (refused refresh, sign-out), with the reason. */
  onSignedOut(end: SessionEnd): void;
  now?: () => number;
  /** Connectivity hints for the session's refresh retries. */
  connectivity?: ConnectivityEvents;
  /** The record the new session is kept in, asked for once the code exchange succeeded; undefined = store nothing. */
  record?(server: ServerIdentity): SessionRecord | undefined;
}

/** SessionTokens options of a session kept in `record`. */
function tokenOptions(connectivity: ConnectivityEvents | undefined, record: SessionRecord | undefined): SessionTokensOptions {
  return { ...(connectivity ? { connectivity } : {}), ...(record ? { persist: (c) => record.save(c) } : {}) };
}

/** What went wrong, for the sign-in screen's message. */
export function signInProblem(e: unknown): SignInProblem | 'unreachable' {
  return e instanceof SignInError ? e.problem : 'unreachable';
}

/** Completes a sign-in from `callbackUrl`: handshake, code redemption, tokens in memory. */
export async function finishSignIn(callbackUrl: string, deps: FinishSignInDeps): Promise<SignedIn> {
  const server = await deps.connect();
  const endpoint = deps.tokenEndpoint(server);
  const now = deps.now ?? (() => Date.now());
  const first = await completeSignIn(server, callbackUrl, endpoint, { pending: deps.pending, now });
  const record = deps.record?.(server);
  return { server, record, tokens: new SessionTokens(endpoint, first, now, deps.onSignedOut, tokenOptions(deps.connectivity, record)) };
}

/** Continues a stored session (P20.03); nothing is sent before the first access token is needed. */
export function resumeSession(
  stored: StoredSession, record: SessionRecord,
  deps: Pick<FinishSignInDeps, 'tokenEndpoint' | 'onSignedOut' | 'now' | 'connectivity'>,
): SignedIn {
  const { server, organizationId, refreshToken, idempotencyKey, refreshExpiresAt } = stored;
  return {
    server, record, restored: true,
    ...(organizationId === null ? {} : { organizationId }),
    tokens: new SessionTokens(
      deps.tokenEndpoint(server), { refreshToken, idempotencyKey, refreshExpiresAt }, deps.now ?? (() => Date.now()),
      deps.onSignedOut, tokenOptions(deps.connectivity, record),
    ),
  };
}

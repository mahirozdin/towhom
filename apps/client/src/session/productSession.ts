// SPDX-License-Identifier: AGPL-3.0-only
// The signed-in product session of the shipped app (P6 review r1): the device identity a sign-in starts with, and
// the completion of a sign-in from the redirect the surface delivered (PlatformAdapter.onAuthCallback). The server
// is verified again by the capability handshake against the address the pending login was started with (P6 review
// r2; the saved address only as fallback) — the web page reloaded on the redirect, so nothing of the first check
// survives —, then the one-time code is redeemed at that server's token endpoint over
// the backend-only network layer (I-03) and the tokens live in memory only (SessionTokens).
import type { DevicePlatform } from '../platform/adapter';
import type { ConnectivityEvents } from '../sync/runtime';
import type { ServerIdentity } from './handshake';
import type { KeyValueStorage } from './serverAddress';
import { type Device, type SessionEnd, SessionTokens, SignInError, type SignInProblem, type TokenEndpoint, completeSignIn } from './signIn';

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
  const options = deps.connectivity ? { connectivity: deps.connectivity } : {};
  return { server, tokens: new SessionTokens(endpoint, first, now, deps.onSignedOut, options) };
}

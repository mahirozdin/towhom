// SPDX-License-Identifier: AGPL-3.0-only
// Capability and version handshake (P6.06, ADR-0013): before sign-in the client asks the chosen backend
// `GET /v1/capabilities` over HTTPS through the backend-only network layer (I-03) and shows the instance
// identity. The browser/OS validates the certificate: an invalid one fails the request like an unreachable
// host and the address is refused. A server that does not serve this client's API minor version is refused.
import { API_VERSION, ApiError, type ApiClient, type MobilePushMode } from '../generated/api';
import type { BackendEndpoint } from '../sync/network';
import type { LocalProfile } from '../store/profile';
import type { ServerAddress } from './serverAddress';

export type HandshakeProblem = 'unreachable' | 'not_towhom' | 'incompatible';

export class HandshakeError extends Error {
  readonly problem: HandshakeProblem;
  constructor(problem: HandshakeProblem, detail: string) {
    super(`capability handshake failed: ${problem} (${detail})`);
    this.name = 'HandshakeError';
    this.problem = problem;
  }
}

/** A backend the client has verified and may sign in to. */
export interface ServerIdentity {
  readonly address: ServerAddress;
  readonly endpoint: BackendEndpoint;
  /**
   * Namespace of this backend's local profiles (ADR-0002): the canonical absolute REST base. Changing the
   * server address therefore always opens a separate encrypted local store; data of one instance is never read
   * into another (E03).
   */
  readonly instanceId: string;
  /** Instance display name from the server. */
  readonly name: string;
  /** Official cloud: only when the address is the build's official one and the server says so. */
  readonly official: boolean;
  readonly apiVersion: string;
  readonly features: readonly string[];
  readonly webPush: boolean;
  readonly mobilePush: MobilePushMode;
}

const MOBILE_PUSH: readonly MobilePushMode[] = ['official_relay', 'operator_push', 'none'];

/** `major.minor` of a semver string, or undefined. */
export function apiMinor(version: string): string | undefined {
  const m = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(version.trim());
  return m ? `${m[1]}.${m[2]}` : undefined;
}

const isStr = (v: unknown): v is string => typeof v === 'string';

/** Runs the handshake against `endpoint` with `client` (the generated client bound to that endpoint). */
export async function handshake(
  address: ServerAddress,
  endpoint: BackendEndpoint,
  client: Pick<ApiClient, 'getCapabilities'>,
  signal?: AbortSignal,
): Promise<ServerIdentity> {
  let body: unknown;
  try {
    body = await client.getCapabilities(signal ? { signal } : {});
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw e;
    // A typed error answer is a server, just not a usable ToWhom one; anything else (DNS, TLS, refused) is unreachable.
    if (e instanceof ApiError) throw new HandshakeError('not_towhom', `status ${e.status}`);
    throw new HandshakeError('unreachable', e instanceof Error ? e.name : 'error');
  }
  if (typeof body !== 'object' || body === null) throw new HandshakeError('not_towhom', 'body');
  const { instance, api, features, push } = body as Record<string, unknown>;
  const inst = (instance ?? {}) as Record<string, unknown>;
  const ver = (api ?? {}) as Record<string, unknown>;
  const p = (push ?? {}) as Record<string, unknown>;
  const name = isStr(inst['name']) ? inst['name'].trim() : '';
  if (
    name === '' ||
    typeof inst['official'] !== 'boolean' ||
    !isStr(ver['current']) ||
    !Array.isArray(ver['supported']) ||
    !Array.isArray(features) ||
    typeof p['web_push'] !== 'boolean' ||
    !MOBILE_PUSH.includes(p['mobile'] as MobilePushMode)
  ) {
    throw new HandshakeError('not_towhom', 'capabilities shape');
  }
  const mine = apiMinor(API_VERSION);
  const served = (ver['supported'] as unknown[]).filter(isStr).map((v) => apiMinor(v) ?? v);
  if (!mine || !served.includes(mine)) throw new HandshakeError('incompatible', `client ${API_VERSION}`);
  return Object.freeze({
    address,
    endpoint,
    instanceId: endpoint.httpBase,
    name,
    official: address.kind === 'official' && inst['official'] === true,
    apiVersion: ver['current'] as string,
    features: Object.freeze(features.filter(isStr)),
    webPush: p['web_push'] as boolean,
    mobilePush: p['mobile'] as MobilePushMode,
  });
}

/** The local profile of an organization on a verified server. */
export function profileFor(server: ServerIdentity, organizationId: string): LocalProfile {
  return { instanceId: server.instanceId, organizationId };
}

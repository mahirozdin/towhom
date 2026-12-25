// SPDX-License-Identifier: AGPL-3.0-only
// The production TokenEndpoint (P6.11): `POST /v1/auth/token` through the generated contract client, so it runs
// over the backend-only network layer (I-03, I-16). authorization_code redeems the one-time code with the PKCE
// verifier and the exact redirect URI; refresh_token rotates the pair. The code exchange carries a fresh
// Idempotency-Key; a refresh carries its caller's (SessionTokens), so that a retry of a lost answer is a retry on the
// backend, not reuse (P20.01).
// An answer that does not have the contract's shape is refused, so SessionTokens never stores a malformed token.
import type { ApiClient, TokenRequest, TokenResponse as WireTokenResponse } from '../generated/api';
import type { TokenEndpoint, TokenResponse } from './signIn';

export class TokenResponseError extends Error {
  constructor() {
    super('token response does not match the contract');
    this.name = 'TokenResponseError';
  }
}

function nonNegativeInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0;
}

function checked(t: WireTokenResponse): TokenResponse {
  const ok =
    typeof t === 'object' && t !== null &&
    typeof t.access_token === 'string' && t.access_token.length > 0 &&
    typeof t.refresh_token === 'string' && t.refresh_token.length > 0 &&
    t.token_type === 'Bearer' &&
    nonNegativeInt(t.expires_in) && nonNegativeInt(t.refresh_expires_in);
  if (!ok) throw new TokenResponseError();
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_in: t.expires_in,
    refresh_expires_in: t.refresh_expires_in,
  };
}

/** A TokenEndpoint over the generated client of the verified backend (createBackendClient). */
export function createTokenEndpoint(
  client: Pick<ApiClient, 'requestToken'>,
  newKey: () => string = () => crypto.randomUUID(),
): TokenEndpoint {
  const call = async (body: TokenRequest, idempotencyKey: string, signal?: AbortSignal): Promise<TokenResponse> =>
    checked(await client.requestToken({ idempotencyKey, body, ...(signal ? { signal } : {}) }));
  return {
    exchangeCode: ({ code, codeVerifier, redirectUri }) =>
      call({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri }, newKey()),
    refresh: (refreshToken, { idempotencyKey, signal }) =>
      call({ grant_type: 'refresh_token', refresh_token: refreshToken }, idempotencyKey, signal),
  };
}

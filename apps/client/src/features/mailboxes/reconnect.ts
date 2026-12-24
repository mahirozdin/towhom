// SPDX-License-Identifier: AGPL-3.0-only
// A new password for a mailbox whose provider refused the old one (P20.13, ADR-0033): `PUT
// /v1/accounts/{account_id}/credential`. The password is only in that request's body: never stored, logged or kept here
// (I-10). Each submission has its own Idempotency-Key, because a repeated key replays the first answer and would never
// store a corrected password. A mailbox that signs in with OAuth gets the provider's page instead.
// The app provides the one `Reconnector` of the session through `ReconnectContext`; the mail tree, Settings and
// onboarding show `ReconnectMailbox` where they show the mailbox's state. Without a provider there is no button.
import { createContext } from 'react';
import type { ApiClient, CredentialMethod } from '../../generated/api';
import type { KeyValueStorage } from '../../session/serverAddress';

export interface Reconnector {
  /** Stores the new password; from then on the mailbox is connecting. Rejects with the client's ApiError. */
  renew(accountId: string, method: CredentialMethod, secret: string): Promise<void>;
  /** Opens the provider's sign-in page for an OAuth mailbox; false = it could not be opened. */
  authorize(accountId: string): Promise<boolean>;
  /**
   * Starts a product sign-in without ending this session; the form of `accountId` is open again afterwards. False = an
   * open draft could not be saved, so the page was not left.
   */
  signInAgain(accountId: string): Promise<boolean>;
  /** Whether this page came back from such a sign-in for `accountId`. */
  returning(accountId: string): boolean;
  /** The way back was used or is no longer wanted. */
  forgetReturn(): void;
}

export const ReconnectContext = createContext<Reconnector | null>(null);

/** Per-tab storage key of the mailbox a "Sign in again" returns to (an account ID, nothing else). */
export const RECONNECT_RETURN_KEY = 'towhom.reconnect';

export interface ReconnectorOptions {
  api: Pick<ApiClient, 'renewAccountCredential'>;
  organizationId?: string | undefined;
  authorize: Reconnector['authorize'];
  /** Per-tab storage for the way back. */
  pending?: KeyValueStorage | undefined;
  /** The password is stored: the app shows the mailbox as connecting and asks for its next state. */
  onRenewed(accountId: string): Promise<void>;
}

/** The session's reconnector without `signInAgain`, which the app adds: it notes the way back, then starts the sign-in. */
export function createReconnector(o: ReconnectorOptions): Omit<Reconnector, 'signInAgain'> & { returnTo(accountId: string): void } {
  const storage = <T>(access: (s: KeyValueStorage) => T): T | undefined => {
    try {
      return o.pending ? access(o.pending) : undefined;
    } catch {
      return undefined; // blocked storage: the form is just not open after the sign-in
    }
  };
  return {
    renew: async (accountId, method, secret) => {
      await o.api.renewAccountCredential({
        accountId,
        idempotencyKey: crypto.randomUUID(),
        ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }),
        body: { auth_method: method, secret },
      });
      await o.onRenewed(accountId);
    },
    authorize: o.authorize,
    returnTo: (accountId) => void storage((s) => s.setItem(RECONNECT_RETURN_KEY, accountId)),
    returning: (accountId) => storage((s) => s.getItem(RECONNECT_RETURN_KEY)) === accountId,
    forgetReturn: () => void storage((s) => s.removeItem(RECONNECT_RETURN_KEY)),
  };
}

/** Why a renewal did not happen, as the form says it. */
export type ReconnectProblem = 'step_up' | 'not_needed' | 'not_allowed' | 'refused' | 'busy' | 'failed';

export function reconnectProblem(e: unknown): ReconnectProblem {
  // The generated client's ApiError carries the typed code; anything without one (network, abort) is a failure.
  switch ((e as { code?: unknown } | null)?.code) {
    case 'step_up_required': return 'step_up';
    case 'conflict': return 'not_needed';
    case 'scope_required':
    case 'not_found': return 'not_allowed';
    case 'bad_request': return 'refused';
    case 'rate_limited': return 'busy';
    default: return 'failed';
  }
}

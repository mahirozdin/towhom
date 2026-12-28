// SPDX-License-Identifier: AGPL-3.0-only
// From aliases (P12.21, owner decision KR39, ADR-0027). Everything goes through the backend (I-03):
//   - `GET /v1/accounts/{id}/sender-addresses`: the account's own address, a JMAP account's provider identities (usable
//     at once) or an IMAP/SMTP account's declared aliases with their status; `declarable` says whether the account
//     takes declared aliases;
//   - `POST` declares an alias (unverified), `POST …/{alias}/verify` runs its one test submission (a human action:
//     one short message From the alias To the mailbox's own address; accepted → verified for good, refused →
//     failed), `DELETE …/{alias}` removes it;
//   - `PUT /v1/accounts/{id}/sender-name` (P21.07): the name recipients see, for every address without its own.
// The composer's From picker offers only `usable` addresses; the backend refuses anything else.
import type { ApiClient, SenderAddress } from '../../generated/api';
import type { SettingsApiOptions } from './settings';

export type SenderAliasApi = Pick<ApiClient, 'listSenderAddresses' | 'addSenderAlias' | 'verifySenderAlias' | 'removeSenderAlias' | 'setSenderName'>;

export interface SenderList {
  addresses: SenderAddress[];
  /** The account takes declared aliases (IMAP/SMTP); a JMAP account's come from its provider. */
  declarable: boolean;
}

export interface SenderAliasSource {
  /** The account's sender addresses. */
  list(accountId: string, signal?: AbortSignal): Promise<SenderList>;
  /** Declares an alias (unverified until verified once). */
  add(accountId: string, address: string): Promise<SenderAddress>;
  /** Runs the alias's one test submission; resolves with its new state (verified or failed). */
  verify(accountId: string, aliasId: string): Promise<SenderAddress>;
  /** Removes the alias; resolves also when it was already gone. */
  remove(accountId: string, aliasId: string): Promise<void>;
  /** Sets the name recipients see, or removes it (an empty name); resolves with the account's own address. */
  setName(accountId: string, name: string): Promise<SenderAddress>;
}

/** What the composer needs: the From choices of one account. */
export interface SenderChoices extends Pick<SenderAliasSource, 'list'> {
  /** P21.12: the account's own address as this device knows it, without a request; null = not known. */
  known?(accountId: string): Promise<string | null>;
  /** P22.36: sets the name recipients see; omitted = the composer does not ask for one. */
  setName?: SenderAliasSource['setName'];
}

/** Longest name recipients see (characters, the contract's limit). */
export const MAX_SENDER_NAME = 256;

const withOrg = (o: SettingsApiOptions) => (o.organizationId === undefined ? {} : { organizationId: o.organizationId });

function codeOf(e: unknown): unknown {
  return (e as { code?: unknown } | null)?.code;
}

/** The backend answered that this member may not send from the account; what this device knew says nothing against it. */
export function mayNotSend(e: unknown): boolean {
  return codeOf(e) === 'scope_required' || codeOf(e) === 'not_found';
}

export function createSenderAliasSource(api: SenderAliasApi, o: SettingsApiOptions = {}): SenderAliasSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return {
    list: async (accountId, signal) => {
      const r = await api.listSenderAddresses({ accountId, ...withOrg(o), ...(signal ? { signal } : {}) });
      return { addresses: r.addresses, declarable: r.declarable };
    },
    add: (accountId, address) => api.addSenderAlias({
      accountId, idempotencyKey: newKey(), ...withOrg(o), body: { address: address.trim() },
    }),
    verify: (accountId, aliasId) => api.verifySenderAlias({ accountId, aliasId, idempotencyKey: newKey(), ...withOrg(o) }),
    remove: async (accountId, aliasId) => {
      try {
        await api.removeSenderAlias({ accountId, aliasId, idempotencyKey: newKey(), ...withOrg(o) });
      } catch (e) {
        // Already gone (removed on another device): the outcome the member asked for.
        if (codeOf(e) !== 'not_found') throw e;
      }
    },
    setName: (accountId, name) => api.setSenderName({
      accountId, idempotencyKey: newKey(), ...withOrg(o), body: { name: name.trim() },
    }),
  };
}

/** The From choices of a list: usable addresses only, the account's own first, each address once (case-insensitive). */
export function fromChoices(addresses: readonly SenderAddress[]): SenderAddress[] {
  const seen = new Set<string>();
  const out: SenderAddress[] = [];
  const ordered = [...addresses.filter((a) => a.source === 'account'), ...addresses.filter((a) => a.source !== 'account')];
  for (const a of ordered) {
    const key = a.address.toLowerCase();
    if (!a.usable || seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

/** A sender as recipients see it. */
export function senderText(s: Pick<SenderAddress, 'address' | 'name'>): string {
  return s.name ? `${s.name} <${s.address}>` : s.address;
}

export type SenderProblem = 'invalid' | 'duplicate' | 'not_allowed' | 'unavailable' | 'failed';

/** Why a name was refused: "bad request" is then about the name. */
export function nameProblem(e: unknown): SenderProblem | 'bad_name' {
  const p = senderProblem(e);
  return p === 'invalid' ? 'bad_name' : p;
}

/** Why an alias change failed, as the screen tells it. */
export function senderProblem(e: unknown): SenderProblem {
  switch (codeOf(e)) {
    case 'bad_request': return 'invalid';
    case 'conflict': return 'duplicate';
    case 'scope_required': return 'not_allowed';
    case 'provider_unavailable': return 'unavailable';
    default: return 'failed';
  }
}

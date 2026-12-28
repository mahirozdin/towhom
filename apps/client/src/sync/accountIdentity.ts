// SPDX-License-Identifier: AGPL-3.0-only
// The addresses each mailbox sends from (P21.07, docs/product/ux.md UX-04). A list is read from the backend once per
// account; the account's own address and its name are kept sealed in the local settings, so that From still names the
// sender when the list cannot be loaded. Provider identities and aliases are not kept (ADR-0027). Settings reads the
// current list, and what it changes is seen here at once.
import { type SenderAliasSource, type SenderChoices, type SenderList, mayNotSend } from '../features/settings/senderAliases';
import { identitySetting } from '../store/mailboxes';
import type { MailStoreCaller } from '../store/mailbox';

/** The account's own address as this device keeps it. */
interface KnownIdentity {
  address: string;
  name?: string;
}

export interface AccountIdentities {
  /** From choices: one request per account; without an answer, the own address known from the last time. */
  choices: SenderChoices;
  /** For Settings: always asks, and a change drops the list read before it. */
  settings: SenderAliasSource;
  /** Drops what was read: onboarding may have set a name (P22.36). */
  forget(): void;
}

export function createAccountIdentities(store: MailStoreCaller, source: SenderAliasSource): AccountIdentities {
  const lists = new Map<string, Promise<SenderList>>();
  const keep = async (accountId: string, list: SenderList) => {
    const own = list.addresses.find((a) => a.source === 'account');
    if (!own) return;
    const known: KnownIdentity = { address: own.address, ...(own.name ? { name: own.name } : {}) };
    await store.call('setSetting', identitySetting(accountId), known).catch(() => undefined);
  };
  const known = async (accountId: string): Promise<SenderList | null> => {
    const own = await store.call('getSetting', identitySetting(accountId)).catch(() => null) as KnownIdentity | null;
    return own && { declarable: false, addresses: [{ ...own, source: 'account', status: 'verified', usable: true }] };
  };
  const read = (accountId: string): Promise<SenderList> => {
    const before = lists.get(accountId);
    if (before) return before;
    const list = source.list(accountId);
    lists.set(accountId, list);
    list.then((l) => keep(accountId, l), () => {
      if (lists.get(accountId) === list) lists.delete(accountId); // the next composer asks again
    });
    return list;
  };
  const changing = async <T>(accountId: string, change: Promise<T>): Promise<T> => {
    try {
      return await change;
    } finally {
      lists.delete(accountId);
    }
  };
  const setName = (accountId: string, name: string) => changing(accountId, source.setName(accountId, name));
  return {
    forget: () => lists.clear(),
    choices: {
      setName,
      list: (accountId) => read(accountId).catch(async (e: unknown) => {
        const own = mayNotSend(e) ? null : await known(accountId);
        if (!own) throw e;
        return own;
      }),
      known: async (accountId) => (await known(accountId))?.addresses[0]?.address ?? null,
    },
    settings: {
      list: async (accountId, signal) => {
        const list = await source.list(accountId, signal);
        lists.set(accountId, Promise.resolve(list));
        await keep(accountId, list);
        return list;
      },
      add: (accountId, address) => changing(accountId, source.add(accountId, address)),
      verify: (accountId, aliasId) => changing(accountId, source.verify(accountId, aliasId)),
      remove: (accountId, aliasId) => changing(accountId, source.remove(accountId, aliasId)),
      setName,
    },
  };
}

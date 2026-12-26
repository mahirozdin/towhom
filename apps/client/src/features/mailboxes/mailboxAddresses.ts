// SPDX-License-Identifier: AGPL-3.0-only
// The own address of every active mailbox, by which the mail area and Settings name it (P21.12, docs/product/ux.md
// UX-02). What this device knows shows at once, also offline; a mailbox whose address is not known yet is asked for again
// after a sync, unless the server refused this member.
import { useEffect, useRef, useState } from 'react';
import type { MailboxAccount } from '../../store/importance';
import type { MailStoreCaller } from '../../store/mailbox';
import { type SenderChoices, mayNotSend } from '../settings/senderAliases';

export interface MailboxAddresses {
  accounts: readonly MailboxAccount[];
  /** By account ID; a mailbox without an entry is named by its provider. */
  addresses: ReadonlyMap<string, string>;
}

const NOTHING: MailboxAddresses = { accounts: [], addresses: new Map() };

export function useMailboxAddresses(store: MailStoreCaller, senders: SenderChoices | undefined, refreshKey?: number): MailboxAddresses {
  const [known, setKnown] = useState(NOTHING);
  /** Mailboxes that need no further question: answered or refused. */
  const settled = useRef(new Set<string>());
  useEffect(() => {
    let live = true;
    const put = (id: string, address: string | null | undefined) => {
      if (live && address) setKnown((k) => (k.addresses.get(id) === address ? k : { ...k, addresses: new Map(k.addresses).set(id, address) }));
    };
    void store.call('listAccounts').then((accounts) => {
      if (!live) return;
      setKnown((k) => ({ ...k, accounts }));
      if (!senders) return;
      for (const { accountId } of accounts) {
        if (settled.current.has(accountId)) continue;
        void senders.known?.(accountId).then((a) => put(accountId, a), () => undefined);
        senders.list(accountId).then((l) => {
          if (!live) return; // a newer read is on its way: it shows the answer
          const own = l.addresses.find((a) => a.source === 'account')?.address;
          if (own) settled.current.add(accountId);
          put(accountId, own);
        }, (e: unknown) => {
          if (mayNotSend(e)) settled.current.add(accountId);
        });
      }
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, senders, refreshKey]);
  return known;
}

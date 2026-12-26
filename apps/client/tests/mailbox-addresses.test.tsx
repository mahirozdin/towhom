// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.08 — a mailbox is called by its address also when the server's answer comes between two syncs (UX-02).
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { useMailboxAddresses } from '../src/features/mailboxes/mailboxAddresses';
import type { SenderChoices, SenderList } from '../src/features/settings/senderAliases';
import type { MailStoreCaller } from '../src/store/mailbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('an answer that arrives while the next sync reads the accounts still names the mailbox', async () => {
  const reads: ((accounts: unknown) => void)[] = [];
  const store = { call: () => new Promise((r) => { reads.push(r); }) } as unknown as MailStoreCaller;
  let answer: (l: SenderList) => void = () => undefined;
  const list = new Promise<SenderList>((r) => { answer = r; });
  const senders: SenderChoices = { list: () => list, known: () => Promise.resolve(null) };
  function Names({ sync }: { sync: number }) {
    return <p>{useMailboxAddresses(store, senders, sync).addresses.get('a-1') ?? 'gmail'}</p>;
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  const accounts = [{ accountId: 'a-1', providerPreset: 'gmail', connectionState: 'connected' }];
  await act(async () => root.render(<Names sync={1} />));
  await act(async () => reads[0]?.(accounts));
  await act(async () => root.render(<Names sync={2} />));
  await act(async () => answer({ declarable: false, addresses: [{ address: 'deniz@posta.example', source: 'account', status: 'verified', usable: true }] }));
  await act(async () => reads[1]?.(accounts));
  expect(host.textContent).toBe('deniz@posta.example');
  await act(async () => root.unmount());
});

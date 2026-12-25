// SPDX-License-Identifier: AGPL-3.0-only
// P22.03c — Starred and Sent over every active mailbox, in the store (docs/development/live-mvp/p22-design.md, D1). Expected:
//   * Starred: flagged mail of any folder except Trash and Spam, archived mail too; pending changes count (a pending star is in,
//     a pending move to Trash is out); mail that waits in the Screener is left out, as in the other views;
//   * Sent: mail in a folder of role `sent`; the Screener is about received mail and changes nothing;
//   * both: newest first, paged without a double or a gap, no disabled mailbox, narrowed to one mailbox by the filter;
//   * the mail of other views is unchanged.
import { describe, expect, it } from 'vitest';
import type { InboxView } from '../src/store/importance';
import { LocalStore } from '../src/store/localStore';
import { MemoryKeyStore } from '../src/store/keyStore';
import { account, folder, memDb, message } from './store-support';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (i: number) => new Date(T0 + i * 60_000).toISOString();
const star = { flags: { seen: true, flagged: true, answered: false, draft: false } };

async function fixture() {
  const store = await LocalStore.open({ db: await memDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('a'));
  await store.upsertAccount(account('b'));
  await store.upsertAccount({ ...account('c'), connection_state: 'disabled' });
  for (const x of ['a', 'b', 'c']) {
    await store.upsertFolders(x, [folder(`${x}-in`, 'INBOX', 'inbox'), folder(`${x}-sent`, 'Sent', 'sent'), folder(`${x}-ar`, 'Arşiv', 'archive'), folder(`${x}-junk`, 'Spam', 'junk'), folder(`${x}-tr`, 'Çöp', 'trash')]);
  }
  await store.upsertMessages('a', [
    message('a1', iso(10), ['a-in'], star), message('a2', iso(9), ['a-ar'], star), message('a3', iso(8), ['a-in']),
    message('a4', iso(7), ['a-tr'], star), message('a5', iso(6), ['a-junk'], star), message('a6', iso(5), ['a-sent']), message('a7', iso(3), ['a-sent'], star),
  ]);
  await store.upsertMessages('b', [message('b1', iso(9), ['b-in'], star), message('b2', iso(5), ['b-sent']), message('b3', iso(12), ['b-sent'])]);
  await store.upsertMessages('c', [message('c1', iso(20), ['c-in'], star), message('c2', iso(21), ['c-sent'])]);
  const list = async (view: InboxView, more: { accountId?: string } = {}) => (await store.listInbox({ view, ...more })).map((m) => m.messageId);
  /** The view page by page. */
  const paged = async (view: InboxView, limit: number) => {
    const all: string[] = [];
    for (;;) {
      const last = all.length === 0 ? null : (await store.getMessage(all.at(-1) as string));
      const page = await store.listInbox({ view, limit, ...(last ? { before: { receivedAt: last.receivedAt, messageId: last.messageId } } : {}) });
      if (page.length === 0) return all;
      all.push(...page.map((m) => m.messageId));
    }
  };
  return { store, list, paged };
}

describe('Starred (P22.03c)', () => {
  it('has archived mail and leaves out Trash, Spam and a disabled mailbox', async () => {
    const { list, paged } = await fixture();
    expect(await list('starred')).toEqual(['a1', 'b1', 'a2', 'a7']);
    expect(await list('starred', { accountId: 'b' })).toEqual(['b1']);
    expect(await paged('starred', 1)).toEqual(['a1', 'b1', 'a2', 'a7']);
    expect(await list('all')).toEqual(['a1', 'b1', 'a3']);
  });

  it('follows changes that are still pending', async () => {
    const { store, list } = await fixture();
    await store.enqueueAction({ accountId: 'a', kind: 'set_flagged', messageIds: ['a3'], value: true });
    await store.enqueueAction({ accountId: 'a', kind: 'trash', messageIds: ['a1'] });
    await store.enqueueAction({ accountId: 'a', kind: 'archive', messageIds: ['a3'] });
    await store.enqueueAction({ accountId: 'b', kind: 'set_flagged', messageIds: ['b1'], value: false });
    await store.enqueueAction({ accountId: 'a', kind: 'move', messageIds: ['a5'], targetFolderId: 'a-in' });
    expect(await list('starred')).toEqual(['a2', 'a3', 'a5', 'a7']);
  });

  it('a mailbox without a Trash folder: deleted mail is in no folder and leaves too', async () => {
    const { store, list } = await fixture();
    await store.upsertAccount(account('d'));
    await store.upsertFolders('d', [folder('d-in', 'INBOX', 'inbox')]);
    await store.upsertMessages('d', [message('d1', iso(30), ['d-in'], star)]);
    expect(await list('starred', { accountId: 'd' })).toEqual(['d1']);
    await store.enqueueAction({ accountId: 'd', kind: 'trash', messageIds: ['d1'] });
    expect(await list('starred', { accountId: 'd' })).toEqual([]);
  });

  it('leaves out mail that waits in the Screener; Sent does not', async () => {
    const { store, list } = await fixture();
    await store.setScreener(true, iso(100));
    await store.upsertMessages('a', [message('new', iso(110), ['a-in'], star), message('own', iso(111), ['a-sent'])]);
    expect(await list('screener')).toEqual(['new']);
    expect(await list('starred')).toEqual(['a1', 'b1', 'a2', 'a7']);
    expect(await list('sent')).toEqual(['own', 'b3', 'b2', 'a6', 'a7']);
  });
});

describe('Sent (P22.03c)', () => {
  it('spans the mailboxes, newest first, paged without a double', async () => {
    const { list, paged } = await fixture();
    // b2 and a6 came at the same moment: the ID decides
    const all = ['b3', 'b2', 'a6', 'a7'];
    expect(await list('sent')).toEqual(all);
    for (const limit of [1, 2, 3]) expect(await paged('sent', limit)).toEqual(all);
  });

  it('follows a pending move', async () => {
    const { store, list } = await fixture();
    await store.enqueueAction({ accountId: 'b', kind: 'move', messageIds: ['b3'], targetFolderId: 'b-in' });
    await store.enqueueAction({ accountId: 'a', kind: 'move', messageIds: ['a3'], targetFolderId: 'a-sent' });
    expect(await list('sent')).toEqual(['a3', 'b2', 'a6', 'a7']);
  });
});

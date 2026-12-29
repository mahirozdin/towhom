// SPDX-License-Identifier: AGPL-3.0-only
// P22.03c — Starred and Sent over every active mailbox, in the store (docs/development/live-mvp/p22-design.md, D1). Expected:
//   * Starred: flagged mail of any folder except Trash and Spam, archived mail too; pending changes count (a pending star is in,
//     a pending move to Trash is out); mail that waits in the Screener is left out, as in the other views;
//   * Sent: mail in a folder of role `sent`; the Screener is about received mail and changes nothing;
//   * both: newest first, paged without a double or a gap, no disabled mailbox, narrowed to one mailbox by the filter;
//   * the mail of other views is unchanged.
// P24.01 — Archive, Spam and Trash over every active mailbox (docs/development/folders/p24-shared-boxes.md, S1–S7). Expected values
// come from its table of cases:
//   * Spam, Trash: every folder of the role; a folder that is only called so is none;
//   * Archive: a mailbox with a folder of role `archive` = that folder; Gmail (labels, no such folder) = All Mail without Inbox, Spam,
//     Trash, Sent and Drafts; any other mailbox = nothing;
//   * the Screener does not filter them; list and unread count follow pending changes together; the account filter narrows the list only.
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
  // Gmail: no archive folder, one message has several labels (its mail: `gmail()`)
  await store.upsertAccount({ ...account('g'), provider_preset: 'gmail' });
  await store.upsertFolders('g', [
    folder('g-in', 'INBOX', 'inbox'), folder('g-all', '[Gmail]/Tüm Postalar', 'all'), folder('g-sent', '[Gmail]/Gönderilmiş', 'sent'), folder('g-dr', '[Gmail]/Taslaklar', 'drafts'),
    folder('g-junk', '[Gmail]/Spam', 'junk'), folder('g-tr', '[Gmail]/Çöp kutusu', 'trash'), folder('g-fa', 'Faturalar'),
  ]);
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

const SHARED = ['archive', 'junk', 'trash'] as const;
type Store = Awaited<ReturnType<typeof fixture>>['store'];

/** Gmail's mail, one message per kind of place. */
const gmail = (store: Store) => store.upsertMessages('g', [
  message('g-inbox', iso(40), ['g-in', 'g-all']), message('g-only', iso(39), ['g-all']), message('g-label', iso(38), ['g-all', 'g-fa']),
  message('g-sent1', iso(37), ['g-all', 'g-sent']), message('g-draft', iso(36), ['g-all', 'g-dr']), message('g-trash', iso(35), ['g-tr']),
  message('g-spam', iso(34), ['g-junk']), message('g-self', iso(33), ['g-all', 'g-sent', 'g-in']), message('g-self-ar', iso(32), ['g-all', 'g-sent']),
]);

/** The three lists; their unread counts must say the same. */
async function boxes(store: Store) {
  const counts = await store.boxCounts();
  const out: Record<string, string[]> = {};
  for (const view of SHARED) {
    const rows = await store.listInbox({ view });
    expect([view, counts[`${view}Unread`]]).toEqual([view, rows.filter((m) => !m.flags.seen).length]);
    out[view] = rows.map((m) => m.messageId);
  }
  return out;
}

describe('Archive, Spam and Trash over every mailbox (P24.01)', () => {
  it('Gmail: Archive is All Mail without Inbox, Sent, Drafts, Spam and Trash (cases 1-4)', async () => {
    const { store, list } = await fixture();
    await gmail(store);
    const only = { accountId: 'g' };
    expect(await list('archive', only)).toEqual(['g-only', 'g-label']);
    expect(await list('junk', only)).toEqual(['g-spam']);
    expect(await list('trash', only)).toEqual(['g-trash']);
    expect(await list('sent', only)).toEqual(['g-sent1', 'g-self', 'g-self-ar']);
  });

  it('Gmail connected by its server address: known by its labels', async () => {
    const { store, list } = await fixture();
    await store.upsertAccount(account('h'));
    await store.upsertFolders('h', [folder('h-in', 'INBOX', 'inbox'), folder('h-all', '[Gmail]/All Mail', 'all')]);
    await store.upsertMessages('h', [message('h1', iso(2), ['h-all'])]);
    expect(await list('archive', { accountId: 'h' })).toEqual([]); // All Mail of a server without labels, as far as is known
    await store.upsertMessages('h', [message('h2', iso(3), ['h-all', 'h-in'])]);
    expect(await list('archive', { accountId: 'h' })).toEqual(['h1']);
  });

  it('a mailbox with an archive folder: only what is in that folder, whatever All Mail holds (case 5)', async () => {
    const { store, list } = await fixture();
    await store.upsertAccount(account('d'));
    await store.upsertFolders('d', [folder('d-in', 'INBOX', 'inbox'), folder('d-ar', 'Archive', 'archive'), folder('d-all', 'All', 'all')]);
    await store.upsertMessages('d', [message('d1', iso(50), ['d-ar']), message('d2', iso(51), ['d-all']), message('d3', iso(52), ['d-in'])]);
    expect(await list('archive')).toEqual(['d1', 'a2']);
    // the same with labels: the folder of the role still decides
    await store.upsertAccount({ ...account('w'), provider_preset: 'google_workspace' });
    await store.upsertFolders('w', [folder('w-ar', 'Archive', 'archive'), folder('w-all', 'All', 'all')]);
    await store.upsertMessages('w', [message('w1', iso(53), ['w-all', 'w-ar']), message('w2', iso(54), ['w-all'])]);
    expect(await list('archive')).toEqual(['w1', 'd1', 'a2']);
  });

  it('no Archive and no All Mail, All Mail without labels, Gmail that hides All Mail: nothing, and Spam and Trash work (case 6)', async () => {
    const { store } = await fixture();
    for (const [id, preset, roles] of [['n', 'generic', []], ['o', 'generic', ['all']], ['q', 'gmail', []]] as const) {
      await store.upsertAccount({ ...account(id), provider_preset: preset });
      await store.upsertFolders(id, [
        folder(`${id}-in`, 'INBOX', 'inbox'), folder(`${id}-junk`, 'Spam', 'junk'), folder(`${id}-tr`, 'Trash', 'trash'), folder(`${id}-x`, 'Projeler'),
        ...roles.map((r) => folder(`${id}-${r}`, 'All', r)),
      ]);
      await store.upsertMessages(id, [
        message(`${id}1`, iso(60), [`${id}-in`]), message(`${id}2`, iso(61), [`${id}-junk`]), message(`${id}3`, iso(62), [`${id}-tr`]), message(`${id}4`, iso(63), [`${id}-x`]),
        ...roles.map((r) => message(`${id}5`, iso(64), [`${id}-${r}`])),
      ]);
    }
    expect(await boxes(store)).toEqual({ archive: ['a2'], junk: ['q2', 'o2', 'n2', 'a5'], trash: ['q3', 'o3', 'n3', 'a4'] });
  });

  it('two folders of one role are both in; a folder that is only called Spam or Archive is not (cases 7, 8)', async () => {
    const { store } = await fixture();
    await store.upsertFolders('a', [folder('a-tr2', 'Deleted Items', 'trash'), folder('a-x', 'Spam'), folder('a-y', 'Archive')]);
    await store.upsertMessages('a', [message('t2', iso(70), ['a-tr2']), message('x1', iso(71), ['a-x']), message('y1', iso(72), ['a-y'])]);
    expect(await boxes(store)).toEqual({ archive: ['a2'], junk: ['a5'], trash: ['t2', 'a4'] });
  });

  it('a pending archive or delete changes the box at once, its undo brings it back (case 9)', async () => {
    const { store } = await fixture();
    await gmail(store);
    const before = { archive: ['g-only', 'g-label', 'a2'], junk: ['g-spam', 'a5'], trash: ['g-trash', 'a4'] };
    expect(await boxes(store)).toEqual(before);
    const arA = await store.enqueueAction({ accountId: 'a', kind: 'archive', messageIds: ['a3'] });
    const arG = await store.enqueueAction({ accountId: 'g', kind: 'archive', messageIds: ['g-inbox'] });
    expect(await boxes(store)).toEqual({ ...before, archive: ['g-inbox', 'g-only', 'g-label', 'a2', 'a3'] });
    const delA = await store.enqueueAction({ accountId: 'a', kind: 'trash', messageIds: ['a2'] });
    const delG = await store.enqueueAction({ accountId: 'g', kind: 'trash', messageIds: ['g-label'] });
    expect(await boxes(store)).toEqual({ ...before, archive: ['g-inbox', 'g-only', 'a3'], trash: ['g-label', 'g-trash', 'a2', 'a4'] });
    // out of the box into the inbox: gone from it, although the provider still has it there
    const back = await store.enqueueAction({ accountId: 'g', kind: 'move', messageIds: ['g-only'], targetFolderId: 'g-in' });
    expect((await boxes(store))['archive']).toEqual(['g-inbox', 'a3']);
    // read while pending: only the number changes
    const seen = await store.enqueueAction({ accountId: 'a', kind: 'set_read', messageIds: ['a3'], value: true });
    expect((await store.boxCounts()).archiveUnread).toBe(1);
    expect((await boxes(store))['archive']).toEqual(['g-inbox', 'a3']);
    for (const a of [seen, back, delG, delA, arG, arA]) expect((await store.undoAction({ actionId: a.actionId, accountId: a.accountId, kind: a.kind, prior: [] })).outcome).toBe('cancelled');
    expect(await boxes(store)).toEqual(before);
  });

  it('no mail of a disabled mailbox; the account filter narrows the list, never the counts (case 10)', async () => {
    const { store, list } = await fixture();
    await gmail(store);
    await store.upsertMessages('c', [message('c3', iso(80), ['c-ar']), message('c4', iso(81), ['c-junk']), message('c5', iso(82), ['c-tr'])]);
    expect(await boxes(store)).toEqual({ archive: ['g-only', 'g-label', 'a2'], junk: ['g-spam', 'a5'], trash: ['g-trash', 'a4'] });
    expect(await list('archive', { accountId: 'g' })).toEqual(['g-only', 'g-label']);
    expect(await list('archive', { accountId: 'c' })).toEqual([]);
    // a2, a4 and a5 are read; the Gmail mail is not
    const counts = { archiveUnread: 2, junkUnread: 1, trashUnread: 1 };
    expect(await store.boxCounts()).toMatchObject(counts);
    expect(await store.boxCounts('a')).toMatchObject(counts);
    // a disabled Gmail leaves too
    await store.upsertAccount({ ...account('g', 2), provider_preset: 'gmail', connection_state: 'disabled' });
    expect(await boxes(store)).toEqual({ archive: ['a2'], junk: ['a5'], trash: ['a4'] });
  });

  it('equal dates in two mailboxes: each message once, whatever the page size (case 11)', async () => {
    const { store, paged } = await fixture();
    for (const [x, ar] of [['a', 'a-ar'], ['g', 'g-all']] as const) {
      await store.upsertMessages(x, [1, 2, 3].flatMap((i) => [
        message(`${x}-ar${i}`, iso(90), [ar]), message(`${x}-sp${i}`, iso(90), [`${x}-junk`]), message(`${x}-tr${i}`, iso(90), [`${x}-tr`]),
      ]));
    }
    const six = (k: string) => ['g', 'a'].flatMap((x) => [3, 2, 1].map((i) => `${x}-${k}${i}`));
    for (const limit of [1, 2, 3]) {
      expect(await paged('archive', limit)).toEqual([...six('ar'), 'a2']);
      expect(await paged('junk', limit)).toEqual([...six('sp'), 'a5']);
      expect(await paged('trash', limit)).toEqual([...six('tr'), 'a4']);
    }
  });

  it('a message without an envelope, a sender or a subject is in its box; the Screener filters none (cases 12, 13)', async () => {
    const { store, list } = await fixture();
    await gmail(store);
    await store.putEnvelope('g-only', { sender: '', subject: '', snippet: '' });
    await store.putEnvelope('g-spam', { sender: 'Bilinmeyen <yeni@örnek.com.tr>', subject: '', snippet: '' });
    await store.setScreener(true, iso(0));
    expect(await list('screener')).toContain('g-inbox');
    expect(await boxes(store)).toEqual({ archive: ['g-only', 'g-label', 'a2'], junk: ['g-spam', 'a5'], trash: ['g-trash', 'a4'] });
    await store.recordScreenerChoice('g-spam', 'deny', iso(100));
    expect(await list('junk')).toEqual(['g-spam', 'a5']);
  });

  it('an empty store and a mailbox without a folder: empty lists, counts 0 (case 14)', async () => {
    const store = await LocalStore.open({ db: await memDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
    const none = { archive: [], junk: [], trash: [] };
    expect(await boxes(store)).toEqual(none);
    await store.upsertAccount({ ...account('g'), provider_preset: 'gmail' });
    expect(await boxes(store)).toEqual(none);
    expect(await store.boxCounts()).toMatchObject({ archiveUnread: 0, junkUnread: 0, trashUnread: 0 });
  });

  it('finds archived mail below thousands of messages of the inbox, page by page, with pending changes', { timeout: 30_000 }, async () => {
    const { store, paged } = await fixture();
    const at = (i: number) => iso(10_000 - Math.floor(i / 2)); // two messages a minute
    // by hand: of every 1,000 messages 3 are archived in Gmail and 2 in `a`; the first 50 of all have five more
    const places = (i: number): [string, string[]] => {
      const k = i % 1000;
      if (k === 500 || k === 501) return ['g', ['g-all']];
      if (k === 502) return ['g', ['g-all', 'g-fa']];
      if (k === 503 || k === 504 || (i >= 40 && i < 45)) return ['a', ['a-ar']];
      const g = [['g-all', 'g-in'], ['g-all', 'g-sent'], ['g-all', 'g-dr'], ['g-tr'], ['g-junk']];
      return i % 7 === 0 ? ['a', ['a-in']] : ['g', g[k < 900 ? 0 : i % 5] as string[]];
    };
    const all = Array.from({ length: 6_500 }, (_, i) => ({ i, id: `n${String(i).padStart(5, '0')}`, place: places(i) }));
    for (const x of ['a', 'g']) await store.upsertMessages(x, all.filter((m) => m.place[0] === x).map((m) => message(m.id, at(m.i), m.place[1])));
    await store.enqueueAction({ accountId: 'g', kind: 'archive', messageIds: ['n05601'] }); // far down, into Archive
    await store.enqueueAction({ accountId: 'g', kind: 'trash', messageIds: ['n03501'] }); // and out of it
    const expected = all.filter((m) => (m.i % 1000 >= 500 && m.i % 1000 <= 504) || (m.i >= 40 && m.i < 45) || m.i === 5_601)
      .filter((m) => m.i !== 3501)
      .sort((x, y) => Math.floor(x.i / 2) - Math.floor(y.i / 2) || (x.id < y.id ? 1 : -1)).map((m) => m.id);
    expect(expected).toHaveLength(6 * 5 + 5 + 1 - 1);
    for (const limit of [7, 50]) expect(await paged('archive', limit)).toEqual([...expected, 'a2']);
    expect((await store.boxCounts()).archiveUnread).toBe(expected.length); // a2 is read
  });

  it('reads only: no action is queued', async () => {
    const { store } = await fixture();
    await gmail(store);
    await boxes(store);
    expect(await store.listActions()).toEqual([]);
  });
});

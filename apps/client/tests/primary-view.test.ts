// SPDX-License-Identifier: AGPL-3.0-only
// P26.01 acceptance: Primary, its list and its number (docs/development/folders/p26-primary-strip-drag.md, rows 1–12, 14, 15).
// Expected values come from docs/product/folders.md (sentence 2, "What a folder can contain", scenarios) and from ADR-0037, never
// from the code. `same` holds the list against the number each time, over an archive that is not sent yet too (row 12).
import { describe, expect, it } from 'vitest';
import { KeptReminders } from '../src/features/reminders/reminderLoads';
import { hiddenBySnooze } from '../src/features/reminders/reminderTime';
import type { Change, MessageMeta, UserFolder } from '../src/generated/api';
import type { HiddenMail } from '../src/store/folderMembers';
import type { StoredMessage } from '../src/store/localStore';
import { MessagePager } from '../src/store/mailbox';
import type { ReminderView } from '../src/sync/reminders';
import { EMPTY, FakeFolderServer, callerOf, device, filterOf, operation, place } from './folder-support';
import { account, folder, message } from './store-support';

const S = 'ayse@firma.example';
const M = 'mehmet@firma.example';
const read = { seen: true, flagged: false, answered: false, draft: false };
const own = (id: string, filter = EMPTY, position = 1, pin?: number): UserFolder => ({
  folder_id: id, name: id, icon: 'folder', color: 0, definition: filter, position, notify: false, revision: 1, ...(pin === undefined ? {} : { pin_position: pin }),
});
const iso = (i: number) => new Date(Date.parse('2026-12-01T10:00:00Z') + i * 60_000).toISOString().replace('.000Z', 'Z');
type Device = Awaited<ReturnType<typeof device>>;

async function mailboxes(...folders: UserFolder[]): Promise<Device> {
  const d = await device(new FakeFolderServer());
  for (const id of ['a', 'b']) {
    await d.store.upsertAccount(account(id));
    await d.store.upsertFolders(id, [folder(`${id}-in`, 'INBOX', 'inbox'), folder(`${id}-ar`, 'Arşiv', 'archive'), folder(`${id}-ju`, 'Spam', 'junk'),
      folder(`${id}-tr`, 'Çöp', 'trash'), folder(`${id}-se`, 'Sent', 'sent')]);
    await d.store.setCursor(id, 'c0', '2026-12-29T09:00:00Z');
  }
  if (folders.length > 0) await d.store.applyUserFolders(folders);
  return d;
}
interface NewMail { from?: string | null; subject?: string; at?: string[]; over?: Partial<MessageMeta> }
/** One message a minute, the last one the newest; `from` null = its envelope is not there yet. */
async function mail(d: Device, all: Record<string, NewMail>) {
  for (const [i, [id, m]] of Object.entries(all).entries()) {
    const at = m.at ?? ['a-in'];
    await d.store.upsertMessages(at[0]?.split('-')[0] ?? 'a', [message(id, iso(i), at, m.over)]);
    if (m.from !== null) await d.store.putEnvelopes([letter(id, m.from ?? S, m.subject)]);
  }
}
const letter = (messageId: string, sender: string, subject = 'Konu') =>
  ({ messageId, envelope: { sender, subject, snippet: '' }, participants: sender.includes('@') ? [{ role: 'from' as const, address: sender }] : [] });
const ids = (rows: readonly StoredMessage[]) => rows.map((m) => m.messageId);
const primary = async (d: Device, snoozed?: HiddenMail) => d.store.listInbox({ view: 'primary', limit: 500, ...(snoozed ? { snoozed } : {}) });
const inFolder = async (d: Device, folderId: string) => ids(await d.store.listUserFolder({ folderId, limit: 500 }));

/** Primary holds these, and its number is the unread ones of them; the same while an archive waits to be sent, and after its undo. */
async function same(d: Device, want: readonly string[], snoozed?: HiddenMail) {
  const agree = async (expected: readonly string[]) => {
    const rows = await primary(d, snoozed);
    expect(ids(rows)).toEqual(expected);
    expect((await d.store.boxCounts(undefined, undefined, snoozed)).primaryUnread).toBe(rows.filter((m) => !m.flags.seen).length);
    return rows;
  };
  const first = (await agree(want)).find((m) => !m.flags.seen);
  if (!first) return;
  const { actionId } = await d.store.enqueueAction({ accountId: first.accountId, kind: 'archive', messageIds: [first.messageId] });
  await agree(want.filter((id) => id !== first.messageId));
  await d.store.undoAction({ actionId, accountId: first.accountId, kind: 'archive', prior: [] });
  await agree(want);
}
/** Runs the scan to its end. */
async function scanAll(d: Device) {
  while ((await d.store.scanFolderChunk(500)).more);
}

describe('what Primary holds', () => {
  it('1: not what a pinned filter takes; what an unpinned one takes, and the row says in which folder it is', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1), own('B', filterOf(M), 2));
    await mail(d, { x: { from: S }, y: { from: M }, z: { from: 'z@baska.example' }, old: { from: M, over: { flags: read } } });
    await same(d, ['old', 'z', 'y']);
    expect((await primary(d)).map((m) => [m.messageId, m.userFolders?.folders])).toEqual([['old', ['B']], ['z', []], ['y', ['B']]]);
    expect([await inFolder(d, 'A'), await inFolder(d, 'B')]).toEqual([['x'], ['old', 'y']]);
    expect((await d.store.listInbox({ view: 'all' }))[0]?.userFolders).toBeUndefined(); // only the rows of Primary ask for it
  });

  it('2, 3: moved to an unpinned folder it is gone; moved to Primary it stays, whatever a pinned filter says', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1), own('B', filterOf(S), 2), own('C', EMPTY, 3));
    await mail(d, { one: { from: M }, two: { from: M }, x: { from: S } });
    await same(d, ['two', 'one']);
    await d.does(operation(place('C', 'one')));
    await same(d, ['two']);
    await d.does(operation(place('primary', 'x')));
    await same(d, ['x', 'two']);
    expect([await inFolder(d, 'A'), await inFolder(d, 'B')]).toEqual([[], []]);
    // it is only where it was moved to: no folder is named, although the filter of B matches
    expect((await primary(d))[0]?.userFolders?.folders).toEqual([]);
  });

  it('4: in two pinned folders, in Primary not, in All Inbox once', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1), own('B', filterOf(S), 2, 2));
    await mail(d, { x: { from: S } });
    await same(d, []);
    expect([await inFolder(d, 'A'), await inFolder(d, 'B'), ids(await d.store.listInbox({ view: 'all' }))]).toEqual([['x'], ['x'], ['x']]);
  });

  it('5: without its pin the filtered mail is back at once, what was moved by hand is not', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1));
    await mail(d, { f1: {}, f2: { over: { flags: read } }, f3: {}, hand: { from: M } });
    await d.does(operation(place('A', 'hand')));
    await same(d, []);
    await d.does({ kind: 'setting', folder: 'A', set: { pinned: false } });
    await same(d, ['f3', 'f2', 'f1']);
    expect(await inFolder(d, 'A')).toEqual(['hand', 'f3', 'f2', 'f1']);
    // a deleted folder gives the last one back too
    await d.does({ kind: 'delete', folder: 'A' });
    await same(d, ['hand', 'f3', 'f2', 'f1']);
  });

  it('the server keeps no folders any more: Primary has all of the inbox again, list and number; when it does again, all is as before', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1), own('B', EMPTY, 2));
    await mail(d, { f1: {}, hand: { from: M }, other: { from: M }, kept: {} });
    await d.does(operation(place('B', 'hand')));
    await d.does(operation(place('primary', 'kept')));
    await same(d, ['kept', 'other']);
    expect([await d.store.setFoldersKept(false), await d.store.setFoldersKept(false)]).toEqual([true, false]);
    await same(d, ['kept', 'other', 'hand', 'f1']);
    expect(await d.store.mailPlace('f1')).toEqual({ primary: true, folders: [], settled: true });
    expect(await d.store.mailSpots(['hand'])).toEqual({ hand: { primary: true, folders: [] } });
    expect([await d.store.setFoldersKept(true), await d.store.setFoldersKept(true)]).toEqual([true, false]);
    await same(d, ['kept', 'other']);
    expect([await inFolder(d, 'A'), await inFolder(d, 'B')]).toEqual([['f1'], ['hand']]);
  });

  it('the server keeps no folders any more, before this device had a list: one that comes late takes nothing out of Primary', async () => {
    const d = await mailboxes();
    await mail(d, { f1: {}, other: { from: M } });
    expect(await d.store.setFoldersKept(false)).toBe(false); // nothing on the screen changes yet
    await d.store.applyUserFolders([own('A', filterOf(S), 1, 1)]);
    await scanAll(d);
    await same(d, ['other', 'f1']);
    expect(await d.store.mailSpots(['f1'])).toEqual({ f1: { primary: true, folders: [] } });
    expect(await d.store.setFoldersKept(true)).toBe(true);
    await same(d, ['other']);
  });

  it('a server without folders and a device without folders: neither answer changes what the user sees', async () => {
    const d = await mailboxes();
    expect([await d.store.setFoldersKept(false), await d.store.setFoldersKept(true)]).toEqual([false, false]);
    await d.store.applyUserFolders([own('A', filterOf(S), 1, 1)]);
    await mail(d, { f1: {}, other: { from: M } });
    await scanAll(d);
    await same(d, ['other']);
  });

  it('6: archived, only sent, Spam and Trash are not in it; what was sent to oneself is', async () => {
    const d = await mailboxes();
    await mail(d, { archived: { at: ['a-ar'] }, sent: { at: ['a-se'] }, spam: { at: ['a-ju'] }, trash: { at: ['a-tr'] }, self: { at: ['a-in', 'a-se'] } });
    await same(d, ['self']);
  });

  it('7: a message without its envelope is in it until the envelope says whose it is', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1));
    await mail(d, { x: { from: null } });
    await same(d, ['x']);
    await d.store.putEnvelopes([letter('x', S)]);
    await same(d, []);
    expect(await inFolder(d, 'A')).toEqual(['x']);
  });

  it('8: no sender, an empty subject and a sender that is no address stay in it', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1));
    await mail(d, { nobody: { from: '' }, untitled: { from: M, subject: '' }, odd: { from: 'firma.example' } });
    await same(d, ['odd', 'untitled', 'nobody']);
  });

  it('9: a pinned subject filter takes both Turkish capitals of i', async () => {
    const d = await mailboxes(own('A', JSON.stringify({
      version: 1, senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any: ['faturaniz haz'] }] }], except: { senders: [], rows: [] },
    }), 1, 1));
    await mail(d, { dotless: { subject: 'FATURANIZ HAZIR' }, dotted: { subject: 'FATURANİZ HAZİR' }, other: { subject: 'Toplantı' } });
    await same(d, ['other']);
    expect(await inFolder(d, 'A')).toEqual(['dotted', 'dotless']);
  });

  it('10: messages of one second at the end of a page come once each', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1));
    const metas = Array.from({ length: 120 }, (_, i) => message(`m${String(i).padStart(3, '0')}`, iso(i >= 58 && i <= 62 ? 60 : i), ['a-in']));
    await d.store.upsertMessages('a', metas);
    await d.store.putEnvelopes(metas.map((m, i) => letter(m.message_id, i % 10 === 0 ? S : M)));
    const want = ids(await d.store.listInbox({ view: 'all', limit: 500 })).filter((id) => !id.endsWith('0'));
    expect(want).toHaveLength(108);
    // 50 and 47: the end of a page falls between those of one second
    for (const size of [1, 47, 50, 51]) {
      const pager = new MessagePager(callerOf(d.store), { inbox: { view: 'primary' } }, size);
      while (pager.current.hasMore) await pager.loadMore();
      expect(ids(pager.current.items), `pages of ${size}`).toEqual(want);
    }
    await same(d, want);
  });

  it('11: a place in a folder that is not there does not count: the filters decide, in the folders too', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1), own('B', filterOf(M), 2));
    await mail(d, { x: { from: S }, y: { from: M }, z: { from: 'z@baska.example' } });
    const placed = { seq: 1, event_id: 'e-1', kind: 'placements.updated', entity_id: 'a', entity_revision: 1, fields: [],
      placements: ['x', 'y', 'z'].map((id) => ({ message_id: id, placement: 'gone' })) } satisfies Change;
    await d.store.applyChangePage('a', { changes: [placed], next_cursor: 'c1', has_more: false });
    expect(d.places()).toEqual({ x: 'gone', y: 'gone', z: 'gone' });
    await same(d, ['z', 'y']);
    expect([await inFolder(d, 'A'), await inFolder(d, 'B')]).toEqual([['x'], ['y']]);
    expect((await primary(d)).map((m) => m.userFolders?.folders)).toEqual([[], ['B']]);
    expect(await d.store.userFolderCounts()).toEqual({ A: 1, B: 1 });
    expect([await d.store.countUserFolder('A'), await d.store.countUserFolder('B')]).toEqual([1, 1]);
    // the folder arrives after the place: now the place counts
    await d.store.applyUserFolders([own('A', filterOf(S), 1, 1), own('B', filterOf(M), 2), own('gone', EMPTY, 3)]);
    await same(d, []);
    expect([await inFolder(d, 'A'), await inFolder(d, 'gone')]).toEqual([[], ['z', 'y', 'x']]);
  });

  it('12, 13: the number counts every mailbox, the account filter narrows only the list; a disabled mailbox counts nowhere', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1));
    await mail(d, { a1: { from: M }, a2: { from: M, over: { flags: read } }, b1: { from: M, at: ['b-in'] }, b2: { from: M, at: ['b-in'] }, b3: { at: ['b-in'] } });
    await same(d, ['b2', 'b1', 'a2', 'a1']);
    expect(ids(await d.store.listInbox({ view: 'primary', accountId: 'a' }))).toEqual(['a2', 'a1']);
    expect((await d.store.boxCounts('a')).primaryUnread).toBe(3);
    await d.store.upsertAccount({ ...account('b', 2), connection_state: 'disabled' });
    await same(d, ['a2', 'a1']);
  });

  it('a filter made later takes its mail out of Primary with the scan', async () => {
    const d = await mailboxes();
    await mail(d, { x: { from: S }, y: { from: M } });
    await d.store.applyUserFolders([own('A', filterOf(S), 1, 1)]);
    await same(d, ['y', 'x']);
    await scanAll(d);
    await same(d, ['y']);
  });

  it('14: the Screener keeps an unknown sender out, as of All Inbox', async () => {
    const d = await mailboxes();
    await mail(d, { m1: { from: S } });
    await d.store.setScreener(true, iso(5));
    await d.store.upsertMessages('a', [message('m8', iso(8), ['a-in']), message('m9', iso(9), ['a-in'])]);
    await d.store.putEnvelopes([letter('m8', S), letter('m9', 'yeni@firma.example')]);
    await same(d, ['m8', 'm1']);
    expect(ids(await d.store.listInbox({ view: 'all' }))).toEqual(['m8', 'm1']);
    await d.store.recordScreenerChoice('m9', 'allow');
    await same(d, ['m9', 'm8', 'm1']);
  });

  it('15: a snoozed message, then its thread, is in neither; after the end or an Undo it is in both, and a page stays full', async () => {
    const d = await mailboxes();
    const metas = Array.from({ length: 60 }, (_, i) => message(`m${String(i).padStart(2, '0')}`, iso(i), ['a-in'], i >= 57 ? { thread_id: 'T' } : {}));
    await d.store.upsertMessages('a', metas);
    await d.store.putEnvelopes(metas.map((m) => letter(m.message_id, S)));
    const all = metas.map((m) => m.message_id).reverse();
    const snooze = (id: string, target: Partial<ReminderView>) =>
      ({ id, kind: 'snooze', state: 'pending', dueAt: '2026-12-30T09:00:00Z', accountId: 'a', messageId: null, threadId: null, ...target }) as ReminderView;
    const kept = new KeptReminders(callerOf(d.store));
    const hidden = (at = '2026-12-29T09:00:00Z'): HiddenMail => {
      const h = hiddenBySnooze(kept.current, new Date(at));
      return { messages: [...h.messages], threads: [...h.threads] };
    };
    kept.keep([snooze('r1', { messageId: 'm59' })]);
    await same(d, all.slice(1), hidden());
    kept.keep([snooze('r1', { messageId: 'm56' }), snooze('r2', { threadId: 'T' })]);
    await same(d, all.slice(4), hidden());
    expect(await d.store.listInbox({ view: 'primary', limit: 50, snoozed: hidden() })).toHaveLength(50);
    await same(d, all, hidden('2026-12-30T09:00:01Z'));
    kept.took([snooze('r1', { messageId: 'm56', state: 'cancelled' } as Partial<ReminderView>)]);
    await same(d, all.slice(3), hidden());
  });
});

describe('where a message is, for its notification (P26.02)', () => {
  const where = async (d: Device, id: string) => {
    const p = await d.store.mailPlace(id);
    return p && [p.primary, p.folders.map((f) => `${f.folderId}${f.notify ? '+' : ''}`), p.settled];
  };

  it('Primary and the folders say what their lists hold; not settled while a filter waits for the headers', async () => {
    const d = await mailboxes({ ...own('A', filterOf(S), 1, 1), notify: true }, own('B', filterOf(M), 2), own('C', EMPTY, 3));
    await mail(d, { x: {}, y: { from: M }, z: { from: 'z@baska.example' }, late: { from: null }, spam: { at: ['a-ju'] } });
    expect(await where(d, 'x')).toEqual([false, ['A+'], true]);
    expect(await where(d, 'y')).toEqual([true, ['B'], true]);
    expect(await where(d, 'z')).toEqual([true, [], true]);
    expect(await where(d, 'spam')).toEqual([false, [], true]);
    expect(await where(d, 'late')).toEqual([true, [], false]);
    await d.store.putEnvelopes([letter('late', S)]);
    expect(await where(d, 'late')).toEqual([false, ['A+'], true]);
    expect(await where(d, 'none')).toBeNull();
    await d.does(operation(place('C', 'x')));
    expect(await where(d, 'x')).toEqual([false, ['C'], true]);
  });

  it('without a filter nothing is waited for; one that asks for attachments waits for the second envelope step', async () => {
    const plain = await mailboxes(own('C', EMPTY, 1));
    await mail(plain, { late: { from: null } });
    expect(await where(plain, 'late')).toEqual([true, [], true]);
    const files = '{"version":1,"senders":[],"cards":[{"id":"0193d3c2-7a10-7000-8000-00000000c001","rows":[{"field":"has_attachment","is":true}]}],"except":{"senders":[],"rows":[]}}';
    const d = await mailboxes(own('A', files, 1, 1));
    await mail(d, { x: { from: null } });
    await d.store.putEnvelopes([{ ...letter('x', S), state: 'headers' }]);
    expect(await where(d, 'x')).toEqual([true, [], false]);
    await d.store.putEnvelopes([{ ...letter('x', S), envelope: { sender: S, subject: 'Konu', snippet: '', hasAttachments: true } }]);
    expect(await where(d, 'x')).toEqual([false, ['A'], true]);
  });
});

describe('what a pin kept away (P26.04)', () => {
  it('counts the mail of the filter that Primary shows, not what the user placed, another pin holds, a snooze hides or lies in Archive', async () => {
    const d = await mailboxes(own('A', filterOf(S, M), 1), own('B', filterOf(M), 2, 1));
    await mail(d, { x: {}, y: { over: { flags: read } }, z: {}, hand: {}, back: {}, other: { from: M }, filed: { at: ['a-ar'] }, else: { from: 'can@baska.example' } });
    await d.does(operation(place('A', 'hand'), place('primary', 'back')));
    expect(await d.store.countFolderInPrimary('A')).toBe(3);
    expect(await d.store.countFolderInPrimary('A', { messages: ['z'], threads: [] })).toBe(2);
    expect(await d.store.countFolderInPrimary('B')).toBe(0);
    expect(await d.store.countFolderInPrimary('gone')).toBe(0);
  });
});

it('P26.06: mailSpots says for several messages at once which lists have them', async () => {
  const d = await mailboxes(own('A', filterOf(S), 1, 1), own('B', filterOf(S, M), 2), own('C', EMPTY, 3));
  await mail(d, {
    s: { from: S }, m: { from: M }, x: { from: 'can@baska.example' }, hand: { from: S }, back: { from: S },
    archived: { from: M, at: ['a-ar'] }, spam: { from: S, at: ['a-ju'] }, sent: { from: S, at: ['a-se'] },
  });
  await d.does(operation(place('C', 'hand'), place('primary', 'back')));
  while ((await d.store.scanFolderChunk(500)).more);
  expect(await d.store.mailSpots(['s', 'm', 'x', 'hand', 'back', 'archived', 'spam', 'sent', 'unknown'])).toEqual({
    s: { primary: false, folders: ['A', 'B'] }, m: { primary: true, folders: ['B'] }, x: { primary: true, folders: [] }, hand: { primary: false, folders: ['C'] },
    back: { primary: true, folders: [] }, archived: { primary: false, folders: ['B'] }, spam: { primary: false, folders: [] }, sent: { primary: false, folders: [] },
  });
  expect(await d.store.mailSpots([])).toEqual({});
});

describe('what can still leave Primary (P26.21)', () => {
  it('names what waits for its headers, from the step that counts it: not by hand, not elsewhere, not missing at the server', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1));
    await mail(d, {
      headers: { from: M }, hand: { from: null }, junk: { from: null, at: ['a-ju'] }, none: { from: null },
      seen: { from: null, over: { flags: read } }, other: { from: null, at: ['b-in'] }, n: { from: null },
    });
    await d.store.markEnvelopesMissing('a', ['none']);
    await d.does(operation(place('primary', 'hand')));
    const { arrivals, primaryUnread } = await d.store.boxCounts(undefined, undefined, undefined, true);
    expect(arrivals?.mail.filter((m) => m.waits).map((m) => [m.messageId, m.accountId, m.unread]).sort()).toEqual([['n', 'a', true], ['other', 'b', true], ['seen', 'a', false]]);
    expect(arrivals?.mail.filter((m) => m.unread && !m.waits).map((m) => m.messageId).sort()).toEqual(['hand', 'headers', 'none']);
    expect([primaryUnread, arrivals?.from, arrivals?.live]).toEqual([5, null, ['a', 'b']]);
    expect(await d.store.boxCounts()).not.toHaveProperty('arrivals');
  });

  it('P26.23: more than 200 are all named; of a large mailbox only the newest, and the count has the rest', async () => {
    const d = await mailboxes();
    await d.store.upsertMessages('a', Array.from({ length: 1003 }, (_, i) => message(`m${i}`, iso(i), ['a-in'])));
    const { arrivals, primaryUnread } = await d.store.boxCounts(undefined, undefined, undefined, true);
    expect([primaryUnread, arrivals?.mail.length, arrivals?.from]).toEqual([1003, 1001, iso(2)]);
  });

  it('P26 close review: the newest mail of Primary, however much newer mail lies elsewhere', async () => {
    const d = await mailboxes(own('A', filterOf(S), 1, 1));
    await mail(d, { m: { from: M }, n: { from: null } });
    const sent = Array.from({ length: 1001 }, (_, i) => message(`s${i}`, iso(10 + i), ['b-se']));
    await d.store.upsertMessages('b', sent);
    await d.store.putEnvelopes(sent.map((m) => letter(m.message_id, M)));
    const { arrivals, primaryUnread } = await d.store.boxCounts(undefined, undefined, undefined, true);
    expect(arrivals?.mail.map((m) => [m.messageId, m.waits]).sort()).toEqual([['m', false], ['n', true]]);
    expect([primaryUnread, arrivals?.from, arrivals?.live]).toEqual([2, null, ['a', 'b']]);
  });

  it('P26 close review: many of the same second at the end of the newest ones are all named', async () => {
    const d = await mailboxes();
    await d.store.upsertMessages('a', Array.from({ length: 1010 }, (_, i) => message(`m${i}`, iso(i < 20 ? 0 : i), ['a-in'])));
    const { arrivals, primaryUnread } = await d.store.boxCounts(undefined, undefined, undefined, true);
    expect([primaryUnread, arrivals?.mail.length, arrivals?.from]).toEqual([1010, 1010, iso(0)]);
  });

  it('a device that still fills has no new mail: more than 1,000 messages without headers', async () => {
    const d = await mailboxes();
    const all = Array.from({ length: 1001 }, (_, i) => message(`m${i}`, iso(i), ['a-in']));
    await d.store.upsertMessages('a', all.slice(1));
    expect((await d.store.boxCounts(undefined, undefined, undefined, true)).arrivals).toMatchObject({ live: ['a', 'b'] });
    await d.store.upsertMessages('a', all.slice(0, 1));
    expect((await d.store.boxCounts(undefined, undefined, undefined, true)).arrivals?.live).toEqual([]);
  });

  it('a mailbox that takes its first snapshot is not one of `live`', async () => {
    const d = await mailboxes();
    d.db.exec("UPDATE sync_cursors SET phase = 'snapshot' WHERE account_id = 'b'");
    expect((await d.store.boxCounts(undefined, undefined, undefined, true)).arrivals?.live).toEqual(['a']);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// P25.06 acceptance, the list and the count of a folder (docs/development/folders/p25-folders-and-filters.md, rows 1, 3–5, 13, 16).
// Expected values come from docs/product/folders.md ("What a folder can contain", "Counts") and from the example file
// matches.v1.json of the contract, never from the code.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { MessageMeta, UserFolder } from '../src/generated/api';
import { KeptReminders } from '../src/features/reminders/reminderLoads';
import { hiddenBySnooze } from '../src/features/reminders/reminderTime';
import type { HiddenMail } from '../src/store/folderMembers';
import { belongsToUserFolders } from '../src/store/importance';
import type { LocalStore } from '../src/store/localStore';
import { MessagePager } from '../src/store/mailbox';
import type { ReminderView } from '../src/sync/reminders';
import { EMPTY, FakeFolderServer, callerOf, device, operation, place } from './folder-support';
import { account, folder, message } from './store-support';

const S = 'ayse@firma.example';
const definition = (over: Record<string, unknown> = {}) => JSON.stringify({ version: 1, senders: [], cards: [], except: { senders: [], rows: [] }, ...over });
const FIRMA = definition({ senders: [{ kind: 'domain', value: 'firma.example' }] });
const own = (id: string, filter = EMPTY, position = 1, over: Partial<UserFolder> = {}): UserFolder =>
  ({ folder_id: id, name: id, icon: 'folder', color: 0, definition: filter, position, notify: false, revision: 1, ...over });
const iso = (i: number) => new Date(Date.parse('2026-12-01T10:00:00Z') + i * 60_000).toISOString().replace('.000Z', 'Z');

/** Runs the scan to its end. */
export async function scanAll(store: LocalStore, chunk = 500) {
  while ((await store.scanFolderChunk(chunk)).more);
}
const from = (messageId: string, sender = S) => ({ messageId, envelope: { sender, subject: 'Konu', snippet: '' }, participants: [{ role: 'from' as const, address: sender }] });
const ids = async (store: LocalStore, folderId: string, more: { accountId?: string; snoozed?: HiddenMail } = {}) =>
  (await store.listUserFolder({ folderId, ...more })).map((m) => m.messageId);

/** An IMAP mailbox `a`, Gmail `g`, a disabled one `x`. */
async function mailboxes() {
  const d = await device(new FakeFolderServer());
  for (const [id, preset] of [['a', 'generic'], ['g', 'gmail'], ['x', 'generic']] as const) await d.store.upsertAccount({ ...account(id), provider_preset: preset });
  await d.store.upsertFolders('a', [folder('a-in', 'INBOX', 'inbox'), folder('a-ar', 'Arşiv', 'archive'), folder('a-ju', 'Spam', 'junk'), folder('a-tr', 'Çöp', 'trash'),
    folder('a-se', 'Sent', 'sent'), folder('a-dr', 'Drafts', 'drafts'), folder('a-fa', 'Vergi')]);
  await d.store.upsertFolders('g', [folder('g-in', 'INBOX', 'inbox'), folder('g-all', 'All Mail', 'all'), folder('g-se', 'Sent', 'sent'), folder('g-ju', 'Spam', 'junk'),
    folder('g-tr', 'Trash', 'trash'), folder('g-dr', 'Drafts', 'drafts')]);
  await d.store.upsertFolders('x', [folder('x-in', 'INBOX', 'inbox')]);
  return d;
}
type Device = Awaited<ReturnType<typeof mailboxes>>;
/** Mail of S at these folders, a minute apart, the last one the newest. */
async function mail(d: Device, places: Record<string, string[]>, over: Partial<MessageMeta> = {}) {
  for (const [i, [id, at]] of Object.entries(places).entries()) {
    await d.store.upsertMessages(at[0]?.split('-')[0] ?? 'a', [message(id, iso(i), at, over)]);
    await d.store.putEnvelopes([from(id)]);
  }
}

// ── 1: the examples of the contract ────────────────────────────────────────────────────────────────────────────────

interface Facts {
  account?: string; received_at?: string; from?: string; to_cc?: string[]; subject?: string; has_attachment?: boolean; size?: number; expect: 'in' | 'out';
}
const examples = JSON.parse(readFileSync(new URL('../../../contracts/folder-schema/examples/matches.v1.json', import.meta.url), 'utf8')) as {
  defaults: { account: string; received_at: string }; accounts: string[];
  cases: { name: string; definition: unknown; paused_at?: string; messages: Facts[] }[];
};

describe('1: the matches of the contract through a real store', () => {
  let asked = 0;
  it.each(examples.cases.map((c) => [c.name, c] as const))('%s', async (_, c) => {
    // The store has the whole header or none: a header without this field is known and empty, a message with no fact has no
    // envelope, and then no filter lets it in. What the file says of a half-known header is asked in folder-filter.test.ts.
    const half = (m: Facts) => (m.from === undefined || m.to_cc === undefined || m.subject === undefined);
    const definition = JSON.stringify(c.definition);
    const uses = (field: string) => definition.includes(`"field":"${field}"`);
    const askable = c.messages.filter((m) => !half(m) || m.expect === 'in' || !(
      (m.from === undefined && (/"except":\{"senders":\[\{/.test(definition))) || (m.to_cc === undefined && uses('to_cc')) || (m.subject === undefined && uses('subject'))
    ));
    for (const first of ['mail', 'filter'] as const) {
      const d = await device(new FakeFolderServer());
      for (const a of examples.accounts) {
        await d.store.upsertAccount(account(a));
        await d.store.upsertFolders(a, [folder(`${a}-in`, 'INBOX', 'inbox')]);
      }
      const rows = askable.map((m, i) => ({ m, id: `m${i}`, at: m.account ?? examples.defaults.account }));
      for (const { m, id, at } of rows) {
        await d.store.upsertMessages(at, [message(id, m.received_at ?? examples.defaults.received_at, [`${at}-in`], m.size === undefined ? { size: 1 } : { size: m.size })]);
      }
      const write = async () => {
        for (const { m, id } of rows) {
          if (m.from === undefined && m.to_cc === undefined && m.subject === undefined && m.has_attachment === undefined && m.size === undefined) continue;
          await d.store.putEnvelope(id, { sender: m.from ?? '', subject: m.subject ?? '', snippet: '', ...(m.has_attachment === undefined ? {} : { hasAttachments: m.has_attachment }) },
            (m.to_cc ?? []).map((address, i) => ({ role: i % 2 ? 'cc' as const : 'to' as const, address })));
        }
      };
      const filter = () => d.store.applyUserFolders([own('F', definition, 1, c.paused_at === undefined ? {} : { paused_at: c.paused_at })]);
      if (first === 'mail') {
        await write();
        await filter();
        await scanAll(d.store, 2);
      } else {
        await filter();
        await scanAll(d.store);
        await write();
      }
      expect((await ids(d.store, 'F')).sort(), `${first} first`).toEqual(rows.filter(({ m }) => m.expect === 'in').map(({ id }) => id).sort());
    }
    asked += askable.length;
  });
  it('asked nearly every message of the file', () => expect(asked).toBeGreaterThanOrEqual(examples.cases.reduce((n, c) => n + c.messages.length, 0) - 12));
});

// ── The list ───────────────────────────────────────────────────────────────────────────────────────────────────────

describe('what a folder shows', () => {
  it('3: the inbox and archived mail, never Spam, Trash or what was only sent; a pending move counts at once', async () => {
    const d = await mailboxes();
    await d.store.applyUserFolders([own('F', FIRMA)]);
    await mail(d, {
      inbox: ['a-in'], archived: ['a-ar'], elsewhere: ['a-fa'], spam: ['a-ju'], trash: ['a-tr'], sent: ['a-se'], draft: ['a-dr'], self: ['a-in', 'a-se'],
      'g-inbox': ['g-all', 'g-in'], 'g-archived': ['g-all'], 'g-sent': ['g-all', 'g-se'], 'g-self': ['g-all', 'g-in', 'g-se'], 'g-draft': ['g-all', 'g-dr'], 'g-spam': ['g-ju'],
      disabled: ['x-in'], nowhere: [],
    });
    await scanAll(d.store);
    const want = ['g-self', 'g-archived', 'g-inbox', 'self', 'elsewhere', 'archived', 'inbox'];
    await d.store.upsertAccount({ ...account('x', 2), connection_state: 'disabled' });
    expect(await ids(d.store, 'F')).toEqual(want);
    expect(await ids(d.store, 'F', { accountId: 'g' })).toEqual(['g-self', 'g-archived', 'g-inbox']);
    await d.store.enqueueAction({ accountId: 'a', kind: 'trash', messageIds: ['inbox'] });
    expect(await ids(d.store, 'F')).toEqual(want.filter((id) => id !== 'inbox'));
    // the same mail comes back without a scan
    await d.store.enqueueAction({ accountId: 'a', kind: 'move', messageIds: ['trash'], targetFolderId: 'a-in' });
    expect(await ids(d.store, 'F')).toContain('trash');
    expect(await d.store.scanFolderChunk(500)).toEqual({ more: false, scanned: false, changed: false });
  });

  it('the rule in TypeScript and the one of the list agree on every combination of folders', async () => {
    const d = await mailboxes();
    await d.store.applyUserFolders([own('F', FIRMA)]);
    const roles = ['in', 'ar', 'ju', 'tr', 'se', 'dr', 'fa'].map((x) => `a-${x}`);
    const metas = Array.from({ length: 2 ** roles.length }, (_, n) => message(`c${n}`, iso(n), roles.filter((_r, i) => n & (1 << i))));
    await d.store.upsertMessages('a', metas);
    await d.store.putEnvelopes(metas.map((m) => from(m.message_id)));
    const folders = await d.store.listMailboxFolders();
    expect((await d.store.listUserFolder({ folderId: 'F', limit: 500 })).map((m) => m.messageId).sort())
      .toEqual(metas.filter((m) => belongsToUserFolders({ accountId: 'a', folderIds: m.folder_ids }, folders)).map((m) => m.message_id).sort());
  });

  it('4: in both folders whose filter matches; placed by hand only where it was put; in Primary in none', async () => {
    const d = await mailboxes();
    await d.store.applyUserFolders([own('F', FIRMA), own('G', FIRMA, 2), own('H', EMPTY, 3)]);
    await mail(d, { m1: ['a-in'], m2: ['a-in'] });
    expect([await ids(d.store, 'F'), await ids(d.store, 'G'), await ids(d.store, 'H')]).toEqual([['m2', 'm1'], ['m2', 'm1'], []]);
    const why = async (folderId: string) => (await d.store.listUserFolder({ folderId })).map((m) => [m.messageId, m.userFolders?.byHand, [...m.userFolders?.folders ?? []].sort().join()]);
    expect(await why('F')).toEqual([['m2', false, 'F,G'], ['m1', false, 'F,G']]); // P25.09: what the rows say
    await d.does(operation(place('G', 'm1')));
    expect([await ids(d.store, 'F'), await ids(d.store, 'G')]).toEqual([['m2'], ['m2', 'm1']]);
    expect([await why('F'), await why('G')]).toEqual([[['m2', false, 'F,G']], [['m2', false, 'F,G'], ['m1', true, 'G']]]);
    expect((await d.store.getMessage('m1'))?.userFolders).toBeUndefined(); // only in a list of a folder
    await d.does(operation(place('H', 'm1')));
    expect([await ids(d.store, 'F'), await ids(d.store, 'G'), await ids(d.store, 'H')]).toEqual([['m2'], ['m2'], ['m1']]);
    await d.does(operation(place('primary', 'm1')));
    expect([await ids(d.store, 'F'), await ids(d.store, 'G'), await ids(d.store, 'H')]).toEqual([['m2'], ['m2'], []]);
    // the folder is deleted: what lay there follows the filters again
    await d.does(operation(place('H', 'm2')));
    await d.does({ kind: 'delete', folder: 'H' });
    expect([await ids(d.store, 'F'), await ids(d.store, 'H')]).toEqual([['m2'], []]);
  });

  it('5: every message once in the order of All Inbox, also within one second, over both ways into the folder and with drifted rows', async () => {
    const d = await mailboxes();
    await d.store.applyUserFolders([own('F', FIRMA)]);
    const second = '2026-12-01T12:00:00Z';
    // against the order of the IDs: the pager of All Inbox orders one second by message ID
    const at: [string, string, string[]][] = [['b2', second, ['a-in', 'a-fa']], ['a9', second, ['a-in']], ['c1', second, ['a-in']], ['old', iso(0), ['a-in']],
      ['new', '2026-12-02T10:00:00Z', ['a-in']], ['a1', second, ['a-in']], ['d4', second, ['a-in']], ['moved', iso(1), ['a-in']]];
    for (const [id, receivedAt, places] of at) await d.store.upsertMessages('a', [message(id, receivedAt, places)]);
    await d.store.putEnvelopes(at.map(([id]) => from(id)));
    await d.does(operation(place('F', 'a9', 'd4')));
    // its ID says another time now (`key_stale`)
    await d.store.upsertMessages('a', [message('moved', '2026-12-01T12:00:01Z', ['a-in'], { revision: 2 })]);
    const all = (await d.store.listInbox({ view: 'all' })).map((m) => m.messageId);
    expect(all).toEqual(['new', 'moved', 'd4', 'c1', 'b2', 'a9', 'a1', 'old']);
    for (const size of [1, 2, 3, 50]) {
      const pager = new MessagePager(callerOf(d.store), { userFolder: { folderId: 'F' } }, size);
      const read: string[] = [];
      for (let n = 0; n < 12 && pager.current.hasMore; n++) await pager.loadMore();
      read.push(...pager.current.items.map((m) => m.messageId));
      expect(read, `pages of ${size}`).toEqual(all);
    }
  });

  it('the Screener keeps out of a folder what it keeps out of All Inbox', async () => {
    const d = await mailboxes();
    await d.store.applyUserFolders([own('F', definition({ senders: [{ kind: 'domain', value: 'firma.example' }] }))]);
    await mail(d, { m1: ['a-in'] });
    await d.store.setScreener(true, iso(5));
    await d.store.upsertMessages('a', [message('m9', iso(9), ['a-in']), message('m8', iso(8), ['a-in'])]);
    await d.store.putEnvelopes([from('m9', 'yeni@firma.example'), from('m8')]);
    expect(await ids(d.store, 'F')).toEqual(['m8', 'm1']);
    expect((await d.store.listInbox({ view: 'all' })).map((m) => m.messageId)).toEqual(['m8', 'm1']);
    expect(await d.store.userFolderCounts()).toEqual({ F: 2 });
    await d.store.recordScreenerChoice('m9', 'allow');
    expect(await ids(d.store, 'F')).toEqual(['m9', 'm8', 'm1']);
  });
});

// ── The number ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('the unread number of a folder', () => {
  it('13: the unread rows of its list, archived mail too; a message in two folders counts in both', async () => {
    const d = await mailboxes();
    await d.store.applyUserFolders([own('F', FIRMA), own('G', FIRMA, 2), own('H', EMPTY, 3)]);
    await mail(d, { m1: ['a-in'], m2: ['a-ar'], m3: ['a-ju'], m4: ['g-all', 'g-in'], m5: ['a-se'] });
    await mail(d, { r1: ['a-in'] }, { flags: { seen: true, flagged: false, answered: false, draft: false } });
    await d.does(operation(place('H', 'm4')));
    const agree = async (want: Record<string, number>) => {
      expect(await d.store.userFolderCounts()).toEqual(want);
      for (const f of ['F', 'G', 'H']) expect((await d.store.listUserFolder({ folderId: f })).filter((m) => !m.flags.seen), f).toHaveLength(want[f] ?? -1);
    };
    await agree({ F: 2, G: 2, H: 1 });
    await d.store.enqueueAction({ accountId: 'a', kind: 'set_read', messageIds: ['m1'], value: true });
    await agree({ F: 1, G: 1, H: 1 });
    await d.store.enqueueAction({ accountId: 'g', kind: 'trash', messageIds: ['m4'] });
    await agree({ F: 1, G: 1, H: 0 });
  });

  it('16: a live snooze takes the message, or its whole thread, out of the list and out of the number', async () => {
    const d = await mailboxes();
    await d.store.applyUserFolders([own('F', FIRMA)]);
    const metas = Array.from({ length: 60 }, (_, i) => message(`m${String(i).padStart(2, '0')}`, iso(i), ['a-in'], i >= 57 ? { thread_id: 'T' } : {}));
    await d.store.upsertMessages('a', metas);
    await d.store.putEnvelopes(metas.map((m) => from(m.message_id)));
    const now = new Date('2026-12-29T09:00:00Z');
    const snooze = (id: string, target: Partial<ReminderView>, dueAt = '2026-12-30T09:00:00Z') =>
      ({ id, kind: 'snooze', state: 'pending', dueAt, accountId: 'a', messageId: null, threadId: null, ...target }) as ReminderView;
    const hidden = (reminders: readonly ReminderView[], at = now): HiddenMail => {
      const h = hiddenBySnooze(reminders, at);
      return { messages: [...h.messages], threads: [...h.threads] };
    };
    const kept = new KeptReminders(callerOf(d.store));
    kept.keep([snooze('r1', { messageId: 'm56' }), snooze('r2', { threadId: 'T' })]);
    const page = async (snoozed: HiddenMail) => (await d.store.listUserFolder({ folderId: 'F', limit: 50, snoozed })).map((m) => m.messageId);
    const without = await page(hidden(kept.current));
    expect(without).toHaveLength(50); // a full page, although four of the newest are hidden
    expect(without[0]).toBe('m55');
    expect(await d.store.userFolderCounts(hidden(kept.current))).toEqual({ F: 56 });
    // an app that starts without a connection knows it too
    const offline = new KeptReminders(callerOf(d.store));
    await offline.earlier();
    expect(await page(hidden(offline.current))).toEqual(without);
    // Undo of one; the end of the other
    kept.took([snooze('r1', { messageId: 'm56', state: 'cancelled' } as Partial<ReminderView>)]);
    expect((await page(hidden(kept.current)))[0]).toBe('m56');
    const later = hidden(kept.current, new Date('2026-12-30T09:00:01Z'));
    expect((await page(later)).slice(0, 4)).toEqual(['m59', 'm58', 'm57', 'm56']);
    expect(await d.store.userFolderCounts(later)).toEqual({ F: 60 });
  });
});

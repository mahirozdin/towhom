// SPDX-License-Identifier: AGPL-3.0-only
// P25.06 acceptance, the scan (docs/development/folders/p25-folders-and-filters.md, rows 2, 6–8, 10–12): who is in a folder follows
// the envelopes, the facts of a message and the filter; a scan goes step by step, survives a restart and lets lists through.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserFolder } from '../src/generated/api';
import { COUNTS_EVERY_MS, CountReads } from '../src/features/mail/countReads';
import { MIGRATIONS, migrate } from '../src/store/migrations';
import { transaction } from '../src/store/sql';
import { rekeyStaleTx } from '../src/store/syncApply';
import type { LocalStore } from '../src/store/localStore';
import { FolderScanner } from '../src/sync/folderScan';
import { EMPTY, FakeFolderServer, callerOf, device, filterOf, operation, place } from './folder-support';
import { account, containsText, fileBytes, folder, memDb, message } from './store-support';

const S = 'ayse@firma.example';
const M = 'mehmet@firma.example';
const own = (id: string, definition: string, position = 1, over: Partial<UserFolder> = {}): UserFolder =>
  ({ folder_id: id, name: id, icon: 'folder', color: 0, definition, position, notify: false, revision: 1, ...over });
const card = (...rows: object[]) => JSON.stringify({ version: 1, senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows }], except: { senders: [], rows: [] } });
const iso = (i: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + i * 60_000).toISOString().replace('.000Z', 'Z');
const id = (i: number) => `m${String(i).padStart(4, '0')}`;
const from = (messageId: string, sender: string) => ({ messageId, envelope: { sender, subject: 'Konu', snippet: '' } });

/** `n` messages in the inbox, the even ones of S, the odd ones of M; `envelopes` of the newest have theirs. */
async function withMail(n: number, envelopes = n) {
  const d = await device(new FakeFolderServer());
  await d.store.upsertAccount(account('a'));
  await d.store.upsertFolders('a', [folder('in', 'INBOX', 'inbox')]);
  await d.store.upsertMessages('a', Array.from({ length: n }, (_, i) => message(id(i), iso(i), ['in'])));
  await d.store.setCursor('a', 'c', iso(0));
  await d.store.putEnvelopes(Array.from({ length: envelopes }, (_, k) => n - 1 - k).map((i) => from(id(i), i % 2 ? M : S)));
  return d;
}
const members = async (s: LocalStore, folderId: string) => (await s.listUserFolder({ folderId, limit: 500 })).map((m) => m.messageId);
async function steps(s: LocalStore, chunk = 500) {
  let n = 0;
  for (; (await s.scanFolderChunk(chunk)).more; n++);
  return n;
}
const evens = (n: number) => Array.from({ length: n }, (_, i) => id(i)).filter((_, i) => i % 2 === 0).reverse();

afterEach(() => void vi.useRealTimers());

describe('who is in a folder', () => {
  it('2: a message without an envelope is in no folder and in All Inbox; once the envelope is there it is in the folder', async () => {
    const d = await withMail(1, 0);
    await d.store.applyUserFolders([own('F', filterOf(S)), own('G', card({ field: 'size', larger_than: 1 }), 2)]);
    await steps(d.store);
    expect([await members(d.store, 'F'), await members(d.store, 'G')]).toEqual([[], []]);
    expect(await d.store.listInbox({ view: 'all' })).toHaveLength(1);
    await d.store.putEnvelopes([from(id(0), S)]);
    expect([await members(d.store, 'F'), await members(d.store, 'G')]).toEqual([[id(0)], [id(0)]]);
  });

  it('a fact that changes later is tested in the next step: the time, the size, the attachments', async () => {
    const d = await withMail(2);
    const late = JSON.stringify({ version: 1, senders: [{ kind: 'address', value: S, after: '2026-12-20T00:00:00Z' }], cards: [], except: { senders: [], rows: [] } });
    await d.store.applyUserFolders([own('late', late), own('large', card({ field: 'size', larger_than: 1000 }), 2), own('files', card({ field: 'has_attachment', is: true }), 3)]);
    await steps(d.store);
    await d.store.upsertMessages('a', [message(id(0), '2026-12-21T00:00:00Z', ['in'], { revision: 2, size: 5000 })]);
    expect((await d.store.folderScanProgress()).map((p) => p.complete)).toEqual([false, false, false]);
    expect(await d.store.scanFolderChunk(500)).toEqual({ more: true, scanned: false, changed: true });
    expect(await steps(d.store)).toBe(0);
    expect([await members(d.store, 'late'), await members(d.store, 'large'), await members(d.store, 'files')]).toEqual([[id(0)], [id(0)], []]);
    await d.store.putEnvelopes([{ messageId: id(1), envelope: { sender: M, subject: '', snippet: '', hasAttachments: true } }]);
    expect(await members(d.store, 'files')).toEqual([id(1)]);
    // the same metadata once more changes nothing
    await d.store.upsertMessages('a', [message(id(0), '2026-12-21T00:00:00Z', ['in'], { revision: 3, size: 5000 })]);
    expect(await steps(d.store)).toBe(0);
  });

  it('12: a paused filter keeps what came before; after Resume the mail in between joins', async () => {
    const d = await withMail(2, 0);
    await d.store.applyUserFolders([own('F', filterOf(S))]);
    await d.does(operation({ pause: { folder: 'F', at: iso(1) } }));
    await d.store.putEnvelopes([from(id(0), S), from(id(1), S)]);
    expect(await members(d.store, 'F')).toEqual([id(0)]);
    await steps(d.store);
    expect(await members(d.store, 'F')).toEqual([id(0)]);
    await d.does(operation({ resume: { folder: 'F' } }));
    await steps(d.store);
    expect(await members(d.store, 'F')).toEqual([id(1), id(0)]);
  });

  it('a filter taken away, a deleted folder and a message that is gone leave no match behind; the values of a filter are nowhere in plain text', async () => {
    const d = await withMail(4);
    await d.store.applyUserFolders([own('F', filterOf(S)), own('G', filterOf(S), 2)]);
    await steps(d.store);
    const matches = () => Number(d.db.selectValue('SELECT count(*) FROM folder_matches'));
    expect(matches()).toBe(4);
    expect(containsText(await fileBytes(d.db), S)).toBe(false);
    await d.does({ kind: 'delete', folder: 'G' });
    expect(matches()).toBe(2);
    await d.store.removeMessages([id(0)]);
    expect(matches()).toBe(1);
    await d.does({ kind: 'filter', folder: 'F', base: filterOf(S), definition: EMPTY });
    expect([matches(), await steps(d.store)]).toEqual([0, 0]);
  });

  it('a store from before this version tests its folders once', async () => {
    const db = await memDb();
    migrate(db, MIGRATIONS.slice(0, 25));
    db.exec(`INSERT INTO user_folders (folder_id, shown, body, icon, color, position, notify, revision) VALUES ('F', 1, X'00', 'folder', 0, 1, 0, 1), ('G', 0, X'00', 'folder', 0, 2, 0, 1)`);
    migrate(db);
    expect(db.selectArrays('SELECT folder_id, next, done FROM folder_scans')).toEqual([['F', null, 0]]);
  });
});

describe('the scan', () => {
  it('a new filter walks the mail from the newest, and what matched before stays until its part is read', async () => {
    const d = await withMail(10);
    await d.store.applyUserFolders([own('F', filterOf(S))]);
    await steps(d.store, 3);
    expect(await members(d.store, 'F')).toEqual(evens(10));
    await d.does({ kind: 'filter', folder: 'F', base: filterOf(S), definition: filterOf(M) });
    expect(await members(d.store, 'F')).toEqual(evens(10));
    await d.store.scanFolderChunk(4);
    expect(await members(d.store, 'F')).toEqual(['m0009', 'm0007', 'm0004', 'm0002', 'm0000']);
    await steps(d.store, 4);
    expect(await members(d.store, 'F')).toEqual(['m0009', 'm0007', 'm0005', 'm0003', 'm0001']);
  });

  it('pinned folders go first; folders that stand at the same place share one walk', async () => {
    const d = await withMail(10);
    await d.store.applyUserFolders([own('A', filterOf(S))]);
    await d.store.scanFolderChunk(5);
    await d.store.applyUserFolders([own('A', filterOf(S)), own('B', filterOf(S), 2), own('P', filterOf(S), 3, { pin_position: 1 })]);
    const first = async () => {
      const p = await d.store.folderScanProgress();
      return p.map((f) => f.done);
    };
    expect(await first()).toEqual([5, 0, 0]);
    await d.store.scanFolderChunk(5); // P is pinned, and B stands where P does
    expect(await first()).toEqual([5, 5, 5]);
    await d.store.scanFolderChunk(5); // now all three stand at one place
    expect(await first()).toEqual([10, 10, 10]);
  });

  it('6: a list asked for during the scan waits for one step, not for the scan', async () => {
    vi.useFakeTimers();
    const d = await withMail(3000);
    await d.store.applyUserFolders([own('F', filterOf(S))]);
    const order: string[] = [];
    const caller = callerOf(d.store);
    const scanner = new FolderScanner({ store: { call: ((method: 'scanFolderChunk', limit: number) => caller.call(method, limit).then((r) => {
      order.push('step');
      return r;
    })) as never } });
    const done = scanner.run().then(() => order.push('scanned'));
    const list = d.store.listInbox({ view: 'all' }).then((l) => order.push(`list of ${l.length}`));
    await list;
    expect(order).toEqual(['step', 'list of 50']);
    await vi.advanceTimersByTimeAsync(0);
    while (!order.includes('scanned')) await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(order.filter((x) => x === 'step').length).toBeGreaterThanOrEqual(6);
    expect(await d.store.userFolderCounts()).toEqual({ F: 1500 });
  });

  it('7: an app that closed in the middle goes on from there and ends as if it had not closed', async () => {
    const d = await withMail(12);
    await d.store.applyUserFolders([own('F', filterOf(S))]);
    await d.store.scanFolderChunk(5);
    const before = (await d.store.folderScanProgress())[0];
    expect(before).toEqual({ folderId: 'F', done: 5, total: 12, complete: false });
    await d.restart();
    expect((await d.store.folderScanProgress())[0]).toEqual(before);
    await d.store.scanFolderChunk(5);
    expect((await d.store.folderScanProgress())[0]?.done).toBe(10);
    await steps(d.store, 5);
    expect(await members(d.store, 'F')).toEqual(evens(12));
    expect((await d.store.folderScanProgress())[0]).toEqual({ folderId: 'F', done: 12, total: 12, complete: true });
  });

  it('7: a row that gets another ID in the middle (`rekeyStaleTx`) is not left out', async () => {
    const d = await withMail(12);
    await d.store.applyUserFolders([own('F', filterOf(S))]);
    await d.store.scanFolderChunk(5);
    // two old rows whose IDs did not follow their time move above the place where the scan stands
    d.db.exec(`DROP TRIGGER messages_facts_changed; UPDATE messages SET received_at = '2026-12-05T00:00:00Z' WHERE message_id IN ('m0002', 'm0003')`);
    transaction(d.db, () => rekeyStaleTx(d.db, '_reindex'));
    await steps(d.store, 5);
    expect((await members(d.store, 'F')).sort()).toEqual(evens(12).sort());
    expect(d.db.selectValue('SELECT count(*) FROM folder_matches f JOIN messages m ON m.id = f.message')).toBe(6);
    // and once the scan is over, what matched goes with its message
    d.db.exec(`UPDATE messages SET received_at = '2026-12-06T00:00:00Z' WHERE message_id = 'm0004'`);
    transaction(d.db, () => rekeyStaleTx(d.db, '_reindex'));
    expect((await members(d.store, 'F'))[0]).toBe('m0004');
    expect(await steps(d.store, 5)).toBe(0);
  });

  it('8: a filter that changes during its own scan begins it again; nothing of the old one stays', async () => {
    const d = await withMail(12);
    await d.store.applyUserFolders([own('F', filterOf(S))]);
    await d.store.scanFolderChunk(5);
    await d.does({ kind: 'filter', folder: 'F', base: filterOf(S), definition: filterOf(M) });
    expect((await d.store.folderScanProgress())[0]?.done).toBe(0);
    await steps(d.store, 5);
    expect((await members(d.store, 'F')).every((m) => Number(m.slice(1)) % 2 === 1)).toBe(true);
    expect(await members(d.store, 'F')).toHaveLength(6);
  });

  it('11: 6,400 of 20,000 headers and no hit: seen 6,400, not complete, never empty', async () => {
    const d = await withMail(20_000, 6400);
    await d.store.applyUserFolders([own('F', filterOf('kimse@baska.example')), own('files', card({ field: 'has_attachment', is: true }), 2), own('none', EMPTY, 3)]);
    await steps(d.store);
    expect(await d.store.folderScanProgress()).toEqual([
      { folderId: 'F', done: 6400, total: 20_000, complete: false }, { folderId: 'files', done: 6400, total: 20_000, complete: false },
      { folderId: 'none', done: 20_000, total: 20_000, complete: true },
    ]);
  }, 60_000);

  it('seen: also a message the server has no headers for; a filter for attachments waits for the second step; no end while a mailbox takes its snapshot', async () => {
    const d = await withMail(3, 0);
    await d.store.applyUserFolders([own('F', filterOf(S)), own('files', card({ field: 'has_attachment', is: true }), 2)]);
    await steps(d.store);
    await d.store.putEnvelopes([{ ...from(id(0), S), state: 'headers' }, { ...from(id(1), S), state: 'preview_unavailable' }]);
    await d.store.markEnvelopesMissing('a', [id(2)]);
    const progress = async () => (await d.store.folderScanProgress()).map((p) => [p.done, p.complete]);
    expect(await progress()).toEqual([[3, true], [2, false]]);
    await d.store.putEnvelopes([{ messageId: id(0), envelope: { sender: S, subject: '', snippet: '', attachments: [] } }]);
    expect(await progress()).toEqual([[3, true], [3, true]]);
    await d.store.upsertAccount(account('b')); // connected elsewhere, its mail has not begun to arrive
    expect(await progress()).toEqual([[3, false], [3, false]]);
  });

  it('scanning touches no provider action and no decision (E09, I-05, I-07)', async () => {
    const d = await withMail(6);
    await d.store.applyUserFolders([own('F', filterOf(S))]);
    await d.does(operation(place('F', id(1))));
    await steps(d.store);
    for (const t of ['pending_actions', 'classifications', 'user_overrides', 'message_overlay']) expect(d.db.selectValue(`SELECT count(*) FROM ${t}`), t).toBe(0);
  });
});

describe('the scanner', () => {
  it('says that something changed at once, then at most every two seconds, and once at its end; stopped, nothing more', async () => {
    vi.useFakeTimers();
    const shown: number[] = [];
    let left = 100;
    const start = Date.now();
    const scanner: FolderScanner = new FolderScanner({
      store: { call: (async () => {
        await new Promise((r) => { setTimeout(r, 50); });
        return left-- > 0 ? { more: true, scanned: true, changed: false } : { more: false, scanned: false, changed: false };
      }) as never },
      onChange: () => shown.push(Date.now() - start),
    });
    void scanner.run();
    await vi.advanceTimersByTimeAsync(1000);
    expect(scanner.running).toBe(true);
    await vi.advanceTimersByTimeAsync(9000);
    expect(shown).toHaveLength(4);
    expect(shown[0]).toBe(50);
    expect(shown.slice(1).every((t, i) => t - (shown[i] ?? 0) >= (i === 2 ? 0 : 2000))).toBe(true);
    expect(scanner.running).toBe(false);
    // a look that finds nothing is no change
    void scanner.run();
    await vi.advanceTimersByTimeAsync(100);
    expect(shown).toHaveLength(4);
    left = 100;
    void scanner.run();
    scanner.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect([shown.length, left]).toEqual([4, 99]);
  });

  it('a store that fails ends the scan quietly; the next call goes on', async () => {
    let fails = true;
    let calls = 0;
    const scanner = new FolderScanner({ store: { call: (async () => {
      calls++;
      if (fails) throw new Error('closed');
      return { more: false, scanned: false, changed: false };
    }) as never } });
    await scanner.run();
    fails = false;
    await scanner.run();
    expect(calls).toBe(2);
  });
});

describe('10: the numbers during a fill', () => {
  it('are read at most every two seconds, six times in ten, and once after its end; what the user did at once', async () => {
    vi.useFakeTimers();
    let filling = true;
    const reads: number[] = [];
    const start = Date.now();
    const counts = new CountReads(() => reads.push(Date.now() - start), () => filling);
    for (let t = 0; t < 10_000; t += 200) {
      counts.changed(false);
      await vi.advanceTimersByTimeAsync(200);
    }
    const during = reads.length;
    expect(during).toBeLessThanOrEqual(6);
    expect(reads.slice(1).every((t, i) => t - (reads[i] ?? 0) >= COUNTS_EVERY_MS)).toBe(true);
    filling = false;
    counts.changed(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toHaveLength(during + 1);
    filling = true;
    counts.changed(false);
    const at = reads.length;
    counts.changed(true);
    expect(reads).toHaveLength(at + 1);
    counts.changed(false);
    counts.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toHaveLength(at + 1);
  });
});

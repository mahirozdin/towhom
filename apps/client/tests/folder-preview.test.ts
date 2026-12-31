// SPDX-License-Identifier: AGPL-3.0-only
// P25.08 rows 9 to 13: what saving a filter would do, over a real store (docs/product/folders.md "Counts" and "Scenarios", 6 and 12).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserFolder } from '../src/generated/api';
import { FolderPreview, PREVIEW_AGAIN_MS, PREVIEW_CHUNK, PREVIEW_WAIT_MS, type Preview } from '../src/features/folders/folderPreview';
import { PREVIEW_ROWS, type PreviewChunk } from '../src/store/folderMembers';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { LocalStore } from '../src/store/localStore';
import { busyElsewhere } from './act-support';
import { EMPTY, FakeFolderServer, callerOf, device, operation, place } from './folder-support';
import { account, folder, message } from './store-support';

const S = 'ayse@firma.example';
const B = 'can@baska.example';
const iso = (i: number) => new Date(Date.parse('2026-12-01T10:00:00Z') + i * 60_000).toISOString().replace('.000Z', 'Z');
const filter = (over: Record<string, unknown>) => JSON.stringify({ version: 1, senders: [], cards: [], except: { senders: [], rows: [] }, ...over });
const senders = (...values: string[]) => filter({ senders: values.map((value) => ({ kind: value.includes('@') ? 'address' : 'domain', value })) });
const own = (id: string, definition: string, over: Partial<UserFolder> = {}): UserFolder => ({ folder_id: id, name: id, icon: 'folder', color: 0, definition, position: 1, notify: false, revision: 1, ...over });
const scanAll = async (store: LocalStore) => { while ((await store.scanFolderChunk(500)).more); };

async function box() {
  const d = await device(new FakeFolderServer());
  await d.store.upsertAccount(account('a'));
  await d.store.upsertFolders('a', [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), folder('ju', 'Spam', 'junk'), folder('tr', 'Çöp', 'trash'), folder('se', 'Sent', 'sent'), folder('fa', 'Vergi')]);
  d.db.exec("INSERT OR REPLACE INTO sync_cursors (account_id, cursor, updated_at, phase) VALUES ('a', 'c', '2026-12-29T09:20:00Z', 'live')");
  let n = 0;
  /** `count` messages of a sender, each a minute newer than the one before. */
  const mail = async (count: number, sender: string | null, over: { subject?: string; at?: string[] } = {}) => {
    const ids = Array.from({ length: count }, () => `m${String(n++).padStart(5, '0')}`);
    await d.store.upsertMessages('a', ids.map((id) => message(id, iso(Number(id.slice(1))), over.at ?? ['in'])));
    if (sender !== null) {
      await d.store.putEnvelopes(ids.map((messageId) => ({ messageId, envelope: { sender, subject: over.subject ?? 'Konu', snippet: '' }, participants: sender === '' ? [] : [{ role: 'from' as const, address: sender }] })));
    }
    return ids;
  };
  return { ...d, store: d.store, mail };
}
/** All steps of one preview. */
async function whole(store: LocalStore, definition: string, folderId: string | null, limit = 500) {
  const sum = { now: 0, in: 0, out: 0, blocked: 0, byHand: 0 };
  const rows: PreviewChunk['rows'][number][] = [];
  let steps = 0;
  for (let before: number | null = null; ;) {
    const c: PreviewChunk = await store.previewFolderChunk(definition, folderId, before, limit);
    steps++;
    for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += c[k];
    rows.push(...c.rows);
    if (c.next === null) return { ...sum, rows, steps, partial: c.partial };
    before = c.next;
  }
}

describe('9: what comes in, goes out and stays', () => {
  it('128 now, 5 in, 2 out: 131 after saving, and the list has 131 then; the newest first, whatever the size of a step', async () => {
    const d = await box();
    await d.mail(126, S);
    const gone = await d.mail(2, 'reklam@firma.example');
    const come = await d.mail(5, B);
    await d.mail(20, 'x@yabanci.example');
    await d.store.applyUserFolders([own('F', senders('firma.example'))]);
    await scanAll(d.store);
    expect(await d.store.countUserFolder('F')).toBe(128);
    const next = filter({ senders: [{ kind: 'domain', value: 'firma.example' }, { kind: 'address', value: B }], except: { senders: [{ kind: 'address', value: 'reklam@firma.example' }], rows: [] } });
    for (const step of [500, 7]) {
      const p = await whole(d.store, next, 'F', step);
      expect(p).toMatchObject({ now: 128, in: 5, out: 2, blocked: 0, byHand: 0, partial: false });
      expect(p.rows.filter((r) => r.change === 'in').map((r) => [r.messageId, r.by])).toEqual(come.toReversed().map((id) => [id, 'sender:1']));
      expect(p.rows.filter((r) => r.change === 'out').map((r) => [r.messageId, r.by])).toEqual(gone.toReversed().map((id) => [id, 'except_sender:0']));
      expect(p.rows.map((r) => r.messageId)).toEqual(p.rows.map((r) => r.messageId).toSorted().reverse());
    }
    await d.does({ kind: 'filter', folder: 'F', base: senders('firma.example'), definition: next });
    await scanAll(d.store);
    expect(await d.store.countUserFolder('F')).toBe(131);
  });
  it('the numbers count every message, the rows are the newest hundred of each kind', async () => {
    const d = await box();
    await d.mail(PREVIEW_ROWS + 30, S);
    const p = await whole(d.store, senders(S), null);
    expect([p.in, p.rows.length, p.rows[0]?.messageId]).toEqual([130, PREVIEW_ROWS, 'm00129']);
  });
  it('a paused folder takes nothing new in', async () => {
    const d = await box();
    await d.mail(3, S);
    await d.store.applyUserFolders([own('F', EMPTY, { paused_at: iso(2) })]);
    expect(await whole(d.store, senders(S), 'F')).toMatchObject({ now: 0, in: 2, out: 0 });
  });
});

describe('10: Spam, Trash and what was moved by hand', () => {
  it('are named apart and are in no number; what lies here by hand stays', async () => {
    const d = await box();
    await d.mail(4, S);
    await d.mail(1, S, { at: ['ju'] });
    await d.mail(1, S, { at: ['tr'] });
    await d.mail(1, S, { at: ['se'] }); // only in Sent: in no folder, and no match to name
    const elsewhere = await d.mail(3, S);
    const here = await d.mail(2, B);
    await d.store.applyUserFolders([own('F', EMPTY), own('G', EMPTY, { position: 2 })]);
    await d.does(operation(place('G', ...elsewhere.slice(0, 2)), place('primary', elsewhere[2] ?? ''), place('F', ...here)));
    const p = await whole(d.store, senders(S), 'F');
    expect(p).toMatchObject({ now: 2, in: 4, out: 0, blocked: 2, byHand: 3 });
    expect(p.rows.filter((r) => here.includes(r.messageId)).map((r) => [r.change, r.by])).toEqual([['stay', null], ['stay', null]]);
    // by hand it stays, also when the filter keeps its sender out
    expect(await whole(d.store, filter({ except: { senders: [{ kind: 'address', value: B }], rows: [] } }), 'F')).toMatchObject({ now: 2, in: 0, out: 0 });
  });
});

describe('11: mail with something missing', () => {
  it('no sender, no subject, one message in two provider folders: told as it is, and counted once', async () => {
    const d = await box();
    await d.mail(1, '', { subject: 'Fatura' });
    await d.mail(1, S, { subject: '' });
    await d.mail(1, S, { subject: 'Fatura', at: ['in', 'fa'] });
    const p = await whole(d.store, filter({ senders: [{ kind: 'address', value: S }], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any: ['fatura'] }] }] }), null);
    expect(p.in).toBe(3);
    expect(p.rows.map((r) => [r.sender, r.subject])).toEqual([[S, 'Fatura'], [S, ''], ['', 'Fatura']]);
  });
});

describe('12, 13: the run on the page', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** The store, with every step written down and held until it is let go. */
  function held(store: MailStoreCaller) {
    const calls: { definition: string; before: number | null }[] = [];
    const waiting: (() => void)[] = [];
    let hold = false;
    const caller = { call: async (...args: unknown[]) => {
      const [method, definition, , before] = args as [string, string, string | null, number | null];
      if (method === 'previewFolderChunk') {
        calls.push({ definition, before });
        if (hold) await new Promise<void>((res) => { waiting.push(res); });
      }
      return (store.call as (...a: unknown[]) => Promise<unknown>)(...args);
    } } as MailStoreCaller;
    return { caller, calls, hold: (on: boolean) => { hold = on; }, next: () => waiting.shift()?.() };
  }
  /** Turns in which nothing runs on another thread: the crypto of the store takes as long as the machine is busy. */
  const settle = async () => {
    for (let i = 0; i < 200;) {
      await new Promise((res) => { setImmediate(res); });
      if (!busyElsewhere()) i++;
    }
  };
  const seen = (p: FolderPreview) => { const all: Preview[] = []; p.subscribe(() => all.push(p.snapshot())); return all; };

  it('13: six changes in one second are one finished run of the last one; no number of an older filter shows', async () => {
    const d = await box();
    await d.mail(PREVIEW_CHUNK * 2 + 10, S);
    await d.mail(5, B);
    const h = held(callerOf(d.store));
    const p = new FolderPreview(h.caller);
    p.ask({ definition: senders(B), folder: null });
    await vi.advanceTimersByTimeAsync(PREVIEW_WAIT_MS);
    await settle();
    expect(p.snapshot()).toMatchObject({ partial: false, numbers: { in: 5 } });
    const all = seen(p);
    h.calls.length = 0;
    const last = senders(S);
    for (let i = 0; i < 5; i++) {
      p.ask({ definition: senders(`k${i}@firma.example`), folder: null });
      expect(p.snapshot().numbers).toBeNull();
      await vi.advanceTimersByTimeAsync(PREVIEW_WAIT_MS - 1);
    }
    p.ask({ definition: last, folder: null });
    await vi.advanceTimersByTimeAsync(PREVIEW_WAIT_MS);
    await settle();
    expect(new Set(h.calls.map((c) => c.definition))).toEqual(new Set([last]));
    expect(h.calls).toHaveLength(3);
    expect(all.flatMap((s) => (s.numbers ? [[s.numbers.in, s.partial]] : []))).toEqual([[495, true], [995, true], [1010, false]]);
  });
  it('13: a change drops the run on its way', async () => {
    const d = await box();
    await d.mail(PREVIEW_CHUNK + 1, S);
    const h = held(callerOf(d.store));
    h.hold(true);
    const p = new FolderPreview(h.caller);
    p.ask({ definition: senders(S), folder: null });
    await vi.advanceTimersByTimeAsync(PREVIEW_WAIT_MS);
    p.ask({ definition: senders(B), folder: null });
    h.hold(false);
    h.next();
    await settle();
    expect([h.calls.length, p.snapshot().numbers]).toEqual([1, null]);
    await vi.advanceTimersByTimeAsync(PREVIEW_WAIT_MS);
    await settle();
    expect(p.snapshot()).toMatchObject({ partial: false, numbers: { in: 0 } });
  });
  it('12: headers still arrive: "at least 42", then more, in one step and without going back; the end says the exact number', async () => {
    const d = await box();
    await d.mail(42, S);
    const late = await d.mail(8, null);
    const p = new FolderPreview(callerOf(d.store));
    p.ask({ definition: senders(S), folder: null });
    await vi.advanceTimersByTimeAsync(PREVIEW_WAIT_MS);
    await settle();
    expect(p.snapshot()).toMatchObject({ partial: true, numbers: { in: 42 } });
    const all = seen(p);
    await d.store.putEnvelopes(late.map((messageId) => ({ messageId, envelope: { sender: S, subject: 'Konu', snippet: '' }, participants: [{ role: 'from', address: S }] })));
    for (let i = 0; i < 5; i++) p.refresh();
    await vi.advanceTimersByTimeAsync(PREVIEW_AGAIN_MS);
    await settle();
    expect(all.map((s) => [s.numbers?.in, s.partial])).toEqual([[50, false]]);
  });
  it('a new folder without a filter asks nothing; a store that fails says so and a change tries again', async () => {
    const calls: string[] = [];
    let broken = true;
    const p = new FolderPreview({ call: async (m: string) => {
      calls.push(m);
      if (broken) throw new Error('disk');
      return { now: 0, in: 1, out: 0, blocked: 0, byHand: 0, rows: [], next: null, partial: false };
    } } as unknown as MailStoreCaller);
    p.ask({ definition: EMPTY, folder: null });
    await vi.advanceTimersByTimeAsync(PREVIEW_WAIT_MS);
    expect([calls, p.snapshot().numbers?.in, p.snapshot().partial]).toEqual([[], 0, false]);
    p.ask({ definition: senders(S), folder: null });
    await vi.advanceTimersByTimeAsync(PREVIEW_WAIT_MS);
    expect(p.snapshot()).toMatchObject({ failed: true, numbers: null });
    broken = false;
    p.refresh();
    await vi.advanceTimersByTimeAsync(PREVIEW_AGAIN_MS);
    expect(p.snapshot()).toMatchObject({ failed: false, numbers: { in: 1 } });
  });
});

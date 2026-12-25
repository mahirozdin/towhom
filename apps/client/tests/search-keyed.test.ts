// SPDX-License-Identifier: AGPL-3.0-only
// P11.11 acceptance — newest-first local search at 100k without sorting every hit (docs/benchmarks/client-perf.md:
// "the simple-search median is over the 100 ms budget on every surface … candidates are the FTS match feeding a
// newest-first sort over all hits and the per-mailbox coverage counts"). The speed-up must not change a result, so the
// expected values come from the UX-05 contract, computed here independently of the store:
//   * the result is every match, ordered newest first by received_at then message ID (descending), capped at `limit`,
//     `truncated` when more match — also with many hits in one second, sub-second and offset spellings, sparse hits
//     over years, filters (unread, date range, mailbox, folder), messages whose received_at changed after they were
//     stored, instants that have no time key, and a store whose rows all predate the time keys;
//   * coverage counts (messages, indexed, bodies, oldest) stay exact;
//   * no search statement sorts every FTS hit: none plans an FTS scan together with a temp B-tree ORDER BY;
//   * the views across every mailbox (All Inbox, Important) read their newest page in index order (no temp B-tree
//     sort of every message) and still list exactly the newest inbox messages.
import { describe, expect, it } from 'vitest';
import type { MessageMeta } from '../src/generated/api';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { LocalProfile } from '../src/store/profile';
import type { SearchQuery } from '../src/store/search';
import type { SqlDb } from '../src/store/sql';
import { account, folder, memDb, message, wrapDb, type MemDb } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };

interface Row { id: string; at: string; account: string; folder: string; seen: boolean; text: string }

/** Newest first by the received_at text, then message ID, both descending (the UX-05 list order). */
const newestFirst = (a: Row, b: Row) => (a.at === b.at ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.at < b.at ? 1 : -1);

function expected(rows: Row[], keep: (r: Row) => boolean, limit: number) {
  const all = rows.filter(keep).sort(newestFirst);
  return { ids: all.slice(0, limit).map((r) => r.id), truncated: all.length > limit };
}

async function storeWith(rows: Row[], db?: SqlDb) {
  const store = await LocalStore.open({ db: db ?? (await memDb()), profile: P, keyStore: new MemoryKeyStore() });
  for (const a of ['acc-a', 'acc-b']) {
    await store.upsertAccount(account(a));
    await store.upsertFolders(a, [folder(`${a}-in`, 'INBOX', 'inbox'), folder(`${a}-ar`, 'Archive', 'archive')]);
  }
  for (const a of ['acc-a', 'acc-b']) {
    const metas: MessageMeta[] = rows.filter((r) => r.account === a).map((r) => message(r.id, r.at, [r.folder],
      { flags: { seen: r.seen, flagged: false, answered: false, draft: false } }));
    await store.upsertMessages(a, metas);
  }
  for (const r of rows) await store.putEnvelope(r.id, { sender: 'Ayşe Yılmaz', subject: r.text, snippet: '' });
  for (const a of ['acc-a', 'acc-b']) await store.setCursor(a, 'c-1', '2026-12-09T00:00:00Z');
  return store;
}

/** 360 messages over ~70 days, newest last inserted first; bursts of six in one second; 1 in 3 says "invoice". */
function corpus(): Row[] {
  const rows: Row[] = [];
  const t0 = Date.parse('2026-12-01T12:00:00Z');
  for (let i = 0; i < 360; i++) {
    const burst = Math.floor(i / 6);
    const at = new Date(t0 - burst * 4 * 3_600_000).toISOString().replace('.000Z', 'Z');
    const acct = i % 4 === 3 ? 'acc-b' : 'acc-a';
    rows.push({
      id: `m${String((i * 37) % 360).padStart(3, '0')}`, at, account: acct, folder: `${acct}-${i % 5 === 4 ? 'ar' : 'in'}`,
      seen: i % 3 === 1, text: i % 3 === 0 ? `invoice ${i}` : `notes ${i}`,
    });
  }
  return rows;
}

const ids = async (store: LocalStore, q: SearchQuery) => {
  const r = await store.searchMail(q);
  return { ids: r.messages.map((m) => m.messageId), truncated: r.truncated };
};
const has = (w: string) => (r: Row) => r.text.split(' ').includes(w);

describe('newest-first search through time-keyed IDs (P11.11)', { timeout: 60_000 }, () => {
  it('returns exactly the newest matches in list order, with bursts in one second and every filter', async () => {
    const rows = corpus();
    const store = await storeWith(rows);
    expect(await ids(store, { text: 'invoice' })).toEqual(expected(rows, has('invoice'), 50));
    expect(await ids(store, { text: 'invoice', limit: 7 })).toEqual(expected(rows, has('invoice'), 7));
    expect(await ids(store, { text: 'notes', limit: 200 })).toEqual(expected(rows, has('notes'), 200));
    expect(await ids(store, { text: 'invoice', unread: true, limit: 10 })).toEqual(expected(rows, (r) => has('invoice')(r) && !r.seen, 10));
    expect(await ids(store, { text: 'notes', accountId: 'acc-b', folderId: 'acc-b-ar', limit: 3 }))
      .toEqual(expected(rows, (r) => has('notes')(r) && r.folder === 'acc-b-ar', 3));
    const after = '2026-10-20T00:00:00Z';
    const before = '2026-11-05T08:00:00Z';
    expect(await ids(store, { text: 'invoice', after, before, limit: 5 }))
      .toEqual(expected(rows, (r) => has('invoice')(r) && r.at >= after && r.at < before, 5));
    expect(await ids(store, { text: 'invoice 333' })).toEqual(expected(rows, (r) => r.text === 'invoice 333', 50));
    store.close();
  });

  it('keeps the text order for sub-second and offset spellings, sparse hits over years, and moved or keyless instants', async () => {
    const rows: Row[] = [
      { id: 'a1', at: '2026-12-01T10:00:00Z', account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'rapor' },
      { id: 'a2', at: '2026-12-01T10:00:00.500Z', account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'rapor' },
      { id: 'a3', at: '2026-12-01T20:00:00+12:00', account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'rapor' },
      { id: 'a4', at: '2026-12-01T03:00:00-11:00', account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'rapor' },
      { id: 'a5', at: '2019-03-01T00:00:00Z', account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'rapor' },
      { id: 'a6', at: '1969-07-20T20:17:00Z', account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'rapor' },
      { id: 'a7', at: '2026-12-01T09:59:59Z', account: 'acc-b', folder: 'acc-b-in', seen: false, text: 'rapor' },
      { id: 'a8', at: 'not a date', account: 'acc-b', folder: 'acc-b-in', seen: false, text: 'rapor' },
    ];
    for (let i = 0; i < 40; i++) {
      rows.push({ id: `f${i}`, at: new Date(Date.parse('2026-11-30T00:00:00Z') - i * 86_400_000).toISOString(), account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'filler' });
    }
    const store = await storeWith(rows);
    for (const limit of [1, 2, 3, 4, 5, 8, 50]) expect(await ids(store, { text: 'rapor', limit })).toEqual(expected(rows, has('rapor'), limit));
    // a5 moves to the newest instant and f39 to the oldest (higher revisions): their IDs no longer say their time
    const moved = [{ ...rows.find((r) => r.id === 'a5') as Row, at: '2026-12-02T00:00:00Z' }];
    await store.upsertMessages('acc-a', moved.map((r) => message(r.id, r.at, [r.folder], { revision: 2 })));
    await store.upsertMessages('acc-a', [message('f39', '2020-01-01T00:00:00Z', ['acc-a-in'], { revision: 2 })]);
    const now = rows.map((r) => (r.id === 'a5' ? { ...r, at: '2026-12-02T00:00:00Z' } : r.id === 'f39' ? { ...r, at: '2020-01-01T00:00:00Z' } : r));
    for (const limit of [1, 3, 50]) expect(await ids(store, { text: 'rapor', limit })).toEqual(expected(now, has('rapor'), limit));
    expect(await ids(store, { text: 'filler', limit: 40 })).toEqual(expected(now, has('filler'), 40));
    store.close();
  });

  it('stays exact on a store whose rows predate the time keys (all stale) and states the same coverage', async () => {
    const rows = corpus();
    const db = await memDb();
    const store = await storeWith(rows, db);
    const fresh = await store.searchMail({ text: 'invoice' });
    db.exec('UPDATE messages SET key_stale = 1');
    expect(await ids(store, { text: 'invoice' })).toEqual(expected(rows, has('invoice'), 50));
    expect(await ids(store, { text: 'notes', unread: true, limit: 9 })).toEqual(expected(rows, (r) => has('notes')(r) && !r.seen, 9));
    const coverage = (await store.searchMail({ text: 'invoice' })).coverage;
    expect(coverage).toEqual(fresh.coverage);
    expect(coverage.mailboxes.map((m) => [m.accountId, m.messages, m.indexed, m.bodies, m.oldest])).toEqual([
      ['acc-a', 270, 270, 0, rows.filter((r) => r.account === 'acc-a').map((r) => r.at).sort()[0]],
      ['acc-b', 90, 90, 0, rows.filter((r) => r.account === 'acc-b').map((r) => r.at).sort()[0]],
    ]);
    store.close();
  });

  it('re-keys a cache upgraded from before the time keys at open, so a 100k upgrade leaves the full-sort path (P11 review r1)', async () => {
    // A v7 cache: SQLite-assigned IDs 1..n (nothing to do with time), every row stale after migration v8, FTS rows at
    // those IDs, children (locations, classifications, bodies) pointing at them. Over MAX_STALE_KEYS stale rows the
    // search sorts every hit; the next open must give these rows time keys and keep every result and child row.
    const base = await memDb();
    const sqls: string[] = [];
    const keep: MemDb = {
      raw: base.raw,
      exec: (sql, opts) => (opts ? base.exec(sql, opts) : base.exec(sql)),
      selectValue: (sql, bind) => base.selectValue(sql, bind),
      selectArrays: (sql, bind) => { sqls.push(sql); return base.selectArrays(sql, bind); },
      close: () => undefined,
    };
    const rows = corpus();
    const old = await storeWith(rows, keep);
    await old.putBody('m010', { kind: 'text', text: 'quarterly invoice attached' }, '2026-12-09T00:00:00Z');
    await old.applyClassifications('acc-a', rows.filter((r) => r.account === 'acc-a').map((r, k) => ({
      messageId: r.id, decision: k % 2 === 0 ? 'important' : 'not_important', reasons: [], score: 0.9, modelVersion: 'dm', revision: 1,
    })));
    const important = new Set(rows.filter((r) => r.account === 'acc-a').filter((_, k) => k % 2 === 0).map((r) => r.id));
    const children = ['message_locations', 'participants', 'body_cache', 'attachment_cache', 'classifications', 'user_overrides',
      'message_overlay', 'overlay_locations', 'attachments', 'message_correspondents'];
    base.exec('BEGIN');
    base.exec('PRAGMA defer_foreign_keys = ON');
    base.exec('CREATE TEMP TABLE v7 AS SELECT id AS old, row_number() OVER (ORDER BY message_id) AS new FROM messages');
    base.exec('UPDATE messages SET id = -id');
    base.exec('UPDATE messages SET id = (SELECT new FROM v7 WHERE old = -messages.id), key_stale = 1');
    for (const t of children) base.exec(`UPDATE ${t} SET message = (SELECT new FROM v7 WHERE old = ${t}.message)`);
    base.exec("INSERT INTO settings (k, v) VALUES ('_fts_reindex', X'01')");
    base.exec('COMMIT');
    await (old as unknown as { reindexSearch(): Promise<void> }).reindexSearch(); // FTS rows at the v7 IDs
    expect(base.selectValue('SELECT max(id) FROM messages')).toBe(rows.length);
    expect(await ids(old, { text: 'invoice' })).toEqual(expected(rows, (r) => has('invoice')(r) || r.id === 'm010', 50));
    await old.close();

    const store = await LocalStore.open({ db: keep, profile: P, keyStore: (old as unknown as { keyStore: MemoryKeyStore }).keyStore });
    expect(base.selectValue('SELECT count(*) FROM messages WHERE key_stale = 1')).toBe(0);
    expect(base.selectArrays('PRAGMA foreign_key_check')).toEqual([]);
    sqls.length = 0;
    expect(await ids(store, { text: 'invoice' })).toEqual(expected(rows, (r) => has('invoice')(r) || r.id === 'm010', 50));
    expect(sqls.some((s) => s.includes('ORDER BY f.rowid DESC')), 'the keyed newest-first read ran').toBe(true);
    expect(await ids(store, { text: 'notes', unread: true, limit: 9 })).toEqual(expected(rows, (r) => has('notes')(r) && !r.seen, 9));
    expect(await ids(store, { text: 'quarterly' })).toEqual({ ids: ['m010'], truncated: false });
    const imp = (await store.listInbox({ view: 'important', limit: 30 })).map((m) => m.messageId);
    expect(imp).toEqual(expected(rows, (r) => r.folder.endsWith('-in') && important.has(r.id), 30).ids);
    // a message synced after the upgrade gets a time key too, and nothing is left stale
    await store.upsertMessages('acc-a', [message('n001', '2026-12-05T00:00:00Z', ['acc-a-in'])]);
    await store.putEnvelope('n001', { sender: 'Ayşe Yılmaz', subject: 'invoice new', snippet: '' });
    const now = [...rows, { id: 'n001', at: '2026-12-05T00:00:00Z', account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'invoice new' }];
    expect(await ids(store, { text: 'invoice', limit: 3 })).toEqual(expected(now, (r) => has('invoice')(r) || r.id === 'm010', 3));
    expect(base.selectValue('SELECT count(*) FROM messages WHERE key_stale = 1')).toBe(0);
    expect(base.selectValue("SELECT count(*) FROM messages WHERE id / 1048576 IS NOT CAST(strftime('%s', received_at) AS INTEGER)")).toBe(0);
    await store.close();
    // rows whose IDs already are time keys but are flagged stale (a v8 store): re-keying onto taken IDs stays consistent
    base.exec('UPDATE messages SET key_stale = 1');
    const again = await LocalStore.open({ db: keep, profile: P, keyStore: (old as unknown as { keyStore: MemoryKeyStore }).keyStore });
    expect(base.selectValue('SELECT count(*) FROM messages WHERE key_stale = 1')).toBe(0);
    expect(base.selectArrays('PRAGMA foreign_key_check')).toEqual([]);
    expect(await ids(again, { text: 'invoice', limit: 3 })).toEqual(expected(now, (r) => has('invoice')(r) || r.id === 'm010', 3));
    expect(await ids(again, { text: 'quarterly' })).toEqual({ ids: ['m010'], truncated: false });
    await again.close();
    base.close();
  });

  it('re-keys a stale row sitting at ID 0 while another stale row takes ID 0, and the store still opens (P11 review r1)', async () => {
    // An epoch-dated message is the first of its second, so it gets ID 0. Sync later moves it to 2026 and moves another
    // message to the epoch; with enough stale rows the next open re-keys and hands ID 0 to that other message.
    const base = await memDb();
    const db = wrapDb(base, { close: () => undefined });
    const rows = corpus();
    const m1 = rows.find((r) => r.id === 'm001') as Row;
    const epoch = { id: 'e000', at: '1970-01-01T00:00:00Z', account: 'acc-a', folder: 'acc-a-in', seen: false, text: 'invoice epoch' };
    const store = await storeWith([...rows, epoch], db);
    expect(db.selectValue("SELECT id FROM messages WHERE message_id = 'e000'")).toBe(0);
    await store.upsertMessages('acc-a', [message('e000', '2026-12-03T00:00:00Z', ['acc-a-in'], { revision: 2 })]);
    await store.upsertMessages(m1.account, [message('m001', '1970-01-01T00:00:00Z', [m1.folder], { revision: 2 })]);
    db.exec("UPDATE messages SET key_stale = 1 WHERE message_id IN (SELECT message_id FROM messages ORDER BY message_id LIMIT 80)");
    await store.close();
    const again = await LocalStore.open({ db, profile: P, keyStore: (store as unknown as { keyStore: MemoryKeyStore }).keyStore });
    expect(db.selectValue('SELECT count(*) FROM messages WHERE key_stale = 1')).toBe(0);
    expect(db.selectArrays('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.selectValue("SELECT id FROM messages WHERE message_id = 'm001'")).toBe(0);
    expect(db.selectValue("SELECT count(*) FROM messages WHERE id / 1048576 IS NOT CAST(strftime('%s', received_at) AS INTEGER)")).toBe(0);
    const now = [...rows.map((r) => (r.id === 'm001' ? { ...r, at: '1970-01-01T00:00:00Z' } : r)), { ...epoch, at: '2026-12-03T00:00:00Z' }];
    for (const limit of [1, 3, 50, 500]) expect(await ids(again, { text: 'invoice', limit })).toEqual(expected(now, has('invoice'), limit));
    expect(await ids(again, { text: 'notes', limit: 500 })).toEqual(expected(now, has('notes'), 500));
    await again.close();
    base.close();
  });

  it('a date-bounded search does not read the hits newer than its range as candidates (P11.16)', async () => {
    // A date range that ends long before the newest hits: the exact re-sort must stay inside the range, so the candidate
    // pass scales with the hits in the range (plus the two-day margin below it), not with every newer hit.
    const base = await memDb();
    const scans: number[][] = [];
    const spy: MemDb = {
      raw: base.raw,
      exec: (sql, opts) => (opts ? base.exec(sql, opts) : base.exec(sql)),
      selectValue: (sql, bind) => base.selectValue(sql, bind),
      selectArrays: (sql, bind) => {
        const out = base.selectArrays(sql, bind);
        if (/^SELECT rowid FROM fts_messages WHERE fts_messages MATCH/.test(sql)) scans.push(out.map(([id]) => Number(id)));
        return out;
      },
      close: () => base.close(),
    };
    const rows = corpus();
    const store = await storeWith(rows, spy);
    const after = '2026-11-21T00:00:00Z';
    const before = '2026-11-25T00:00:00Z';
    scans.length = 0;
    expect(await ids(store, { text: 'notes', after, before, limit: 3 }))
      .toEqual(expected(rows, (r) => has('notes')(r) && r.at >= after && r.at < before, 3));
    expect(scans, 'the candidate pass ran').toHaveLength(1);
    const beforeSecond = Date.parse(before) / 1000;
    const newer = (scans[0] ?? []).filter((id) => Math.floor(id / 2 ** 20) > beforeSecond);
    expect(newer, 'candidates newer than the range').toEqual([]);
    store.close();
  });

  it('no search statement sorts every FTS hit', async () => {
    const base = await memDb();
    const plans: string[][] = [];
    const spy: MemDb = {
      raw: base.raw,
      exec: (sql, opts) => (opts ? base.exec(sql, opts) : base.exec(sql)),
      selectValue: (sql, bind) => base.selectValue(sql, bind),
      selectArrays: (sql, bind) => {
        if (/fts_messages MATCH/.test(sql) && !sql.startsWith('EXPLAIN')) {
          plans.push(base.selectArrays(`EXPLAIN QUERY PLAN ${sql}`, bind).map((r) => String(r[3])));
        }
        return base.selectArrays(sql, bind);
      },
      close: () => base.close(),
    };
    const rows = corpus();
    const store = await storeWith(rows, spy);
    await store.upsertMessages('acc-a', [message('m000', '2027-01-01T00:00:00Z', ['acc-a-in'], { revision: 5 })]); // one stale row
    plans.length = 0;
    await store.searchMail({ text: 'invoice' });
    await store.searchMail({ text: 'notes', unread: true, accountId: 'acc-a', folderId: 'acc-a-in', after: '2026-10-01T00:00:00Z' });
    expect(plans.length).toBeGreaterThanOrEqual(2);
    for (const plan of plans) {
      const ftsScan = plan.some((d) => /^SCAN (fts_messages|f)\b.*VIRTUAL TABLE/.test(d) && !/INDEX \d+:=/.test(d));
      const sorts = plan.some((d) => d.includes('TEMP B-TREE FOR ORDER BY'));
      expect(ftsScan && sorts, plan.join(' | ')).toBe(false);
    }
    store.close();
  });

  it('All Inbox and Important across mailboxes read the newest page in index order, with the same rows', async () => {
    const base = await memDb();
    const plans: string[][] = [];
    const spy: MemDb = {
      raw: base.raw,
      exec: (sql, opts) => (opts ? base.exec(sql, opts) : base.exec(sql)),
      selectValue: (sql, bind) => base.selectValue(sql, bind),
      selectArrays: (sql, bind) => {
        if (sql.includes("f.role = 'inbox'") && sql.includes('ORDER BY m.received_at DESC') && !sql.startsWith('EXPLAIN')) {
          plans.push(base.selectArrays(`EXPLAIN QUERY PLAN ${sql}`, bind).map((r) => String(r[3])));
        }
        return base.selectArrays(sql, bind);
      },
      close: () => base.close(),
    };
    const rows = corpus();
    const store = await storeWith(rows, spy);
    await store.applyClassifications('acc-a', rows.filter((r) => r.account === 'acc-a').map((r, k) => ({
      messageId: r.id, decision: k % 2 === 0 ? 'important' : 'not_important', reasons: [], score: 0.9, modelVersion: 'dm', revision: 1,
    })));
    const important = new Set(rows.filter((r) => r.account === 'acc-a').filter((_, k) => k % 2 === 0).map((r) => r.id));
    const inbox = (r: Row) => r.folder.endsWith('-in');
    plans.length = 0;
    const all = (await store.listInbox({ view: 'all', limit: 30 })).map((m) => m.messageId);
    const imp = (await store.listInbox({ view: 'important', limit: 30 })).map((m) => m.messageId);
    expect(all).toEqual(expected(rows, inbox, 30).ids);
    expect(imp).toEqual(expected(rows, (r) => inbox(r) && important.has(r.id), 30).ids);
    expect(plans).toHaveLength(2);
    for (const plan of plans) expect(plan.some((d) => d.includes('TEMP B-TREE FOR ORDER BY')), plan.join(' | ')).toBe(false);
    store.close();
  });
});

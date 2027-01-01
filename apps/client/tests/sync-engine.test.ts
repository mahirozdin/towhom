// SPDX-License-Identifier: AGPL-3.0-only
// P6.04 acceptance: the sync engine (blueprint §8.2/§8.3, ADR-0006). Each change page is applied in one SQLite
// transaction with its cursor; next_cursor is followed with gaps in change_seq; duplicate and re-delivered events
// are ignored; cursor_expired / reset_required take a snapshot that drops what the backend no longer has and keeps
// local pending actions; an interrupted snapshot resumes; pages go through the store Worker protocol. Property tests
// drive random histories, page sizes, delivery faults, pruning, crashes and incoming races and require the local
// store to equal the backend after every quiet sync.
import { describe, expect, it } from 'vitest';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { LocalProfile } from '../src/store/profile';
import type { SqlDb } from '../src/store/sql';
import { EVENT_MEMORY, receivedAtFromMs, SyncStateError } from '../src/store/syncApply';
import { SyncEngine, storeClientSyncStore, type SyncApi } from '../src/sync/engine';
import { memDb, wrapDb, type MemDb } from './store-support';
import { FakeBackend, int, pick, rng, serverProjection, type Projection } from './sync-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const ACC = 'acc-1';
const T0 = Date.parse('2026-12-01T00:00:00Z');

/** A store on an in-memory database whose statements can be made to fail (crash injection). */
async function crashable() {
  const real = await memDb();
  const fault = { armed: false, after: 0, match: null as RegExp | null, hits: 0 };
  const db = wrapDb(real, {
    exec: (sql, opts) => {
      if (fault.armed && sql !== 'ROLLBACK' && (fault.match === null || fault.match.test(sql))) {
        if (fault.after-- <= 0) {
          fault.armed = false;
          fault.hits++;
          throw new Error('injected crash');
        }
      }
      return opts ? real.exec(sql, opts) : real.exec(sql);
    },
  });
  const store = await LocalStore.open({ db, profile: P, keyStore: new MemoryKeyStore() });
  return { real, db, store, fault };
}

function localProjection(db: SqlDb, accountId = ACC): Projection {
  const folders = db.selectArrays('SELECT folder_id FROM folders WHERE account_id = ? ORDER BY folder_id', [accountId]).map((r) => String(r[0]));
  const messages = db.selectArrays(`SELECT id, message_id, thread_id, received_at, size, seen, flagged, answered, draft
    FROM messages WHERE account_id = ? ORDER BY message_id`, [accountId]).map((r) => ({
    id: String(r[1]), thread: String(r[2]), received: Date.parse(String(r[3])), size: Number(r[4]),
    flags: { seen: r[5] === 1, flagged: r[6] === 1, answered: r[7] === 1, draft: r[8] === 1 },
    folders: db.selectArrays('SELECT folder_id FROM message_locations WHERE message = ? ORDER BY folder_id', [Number(r[0])]).map((x) => String(x[0])),
  }));
  return { folders, messages };
}

function seeded(seed = 7) {
  const b = new FakeBackend(ACC, rng(seed));
  const inbox = b.addFolder('Gelen Kutusu', 'inbox');
  const archive = b.addFolder('Arşiv', 'archive');
  const work = b.addFolder('İş/Proje');
  return { b, inbox, archive, work };
}

const idAt = (ms: readonly { message_id: string }[], i: number): string => {
  const m = ms[i];
  if (!m) throw new Error(`no message at ${i}`);
  return m.message_id;
};

const flagsEv = (seq: number, eventId: string, entity: string, rev: number, seen: boolean) => ({
  seq, event_id: eventId, kind: 'message.flags', entity_id: entity, entity_revision: rev,
  fields: [{ key: 'seen', type: 'flag' as const, value: String(seen) }],
});

describe('sync engine (P6.04)', () => {
  it('bootstraps from a paged snapshot, then follows next_cursor across gaps in change_seq', async () => {
    const { b, inbox, work } = seeded();
    for (let i = 0; i < 7; i++) b.createMessage(T0 + i * 60_000, [inbox.folder_id]);
    const { real, store } = await crashable();
    const engine = new SyncEngine({ api: b, store, snapshotLimit: 3, changesLimit: 2 });

    const first = await engine.sync(ACC);
    expect(first.snapshots).toBe(1);
    expect(first.snapshotPages).toBe(3);
    expect(localProjection(real)).toEqual(serverProjection(b));
    expect((await store.getSyncState(ACC))?.phase).toBe('live');

    const ids = [...b.messages.keys()];
    b.setFlags(ids[0] as string, { seen: true, flagged: true });
    b.move(ids[1] as string, [inbox.folder_id, work.folder_id]);
    b.deleteMessage(ids[2] as string);
    const fresh = b.createMessage(T0 + 3_600_000, [work.folder_id]);
    const seqs = b.log.map((c) => c.seq);
    expect(seqs.some((s, i) => i > 0 && s - (seqs[i - 1] as number) > 1)).toBe(true); // the feed has gaps

    const second = await engine.sync(ACC);
    expect(second.snapshots).toBe(0);
    expect(second.changePages).toBe(2);
    expect(localProjection(real)).toEqual(serverProjection(b));
    const st = await store.getSyncState(ACC);
    expect(st?.lastSeq).toBe(b.head);
    expect(st?.cursor).toBe(`cur.${b.head}.sig`);
    expect((await store.getMessage(fresh.message_id))?.receivedAt).toBe(fresh.received_at);
  });

  it('ignores a duplicate event ID even at a new seq with a higher revision, and positions at or below the applied seq', async () => {
    const { b, inbox } = seeded();
    const m = b.createMessage(T0, [inbox.folder_id]);
    const { store } = await crashable();
    await new SyncEngine({ api: b, store }).sync(ACC);
    const res = await store.applyChangePage(ACC, {
      changes: [flagsEv(b.head + 2, 'ev-a', m.message_id, 5, true), flagsEv(b.head + 2, 'ev-a', m.message_id, 5, true)],
      next_cursor: 'c1', has_more: false,
    });
    expect(res).toEqual({ applied: 1, skipped: 1, resync: false });
    const again = await store.applyChangePage(ACC, {
      changes: [flagsEv(b.head + 9, 'ev-a', m.message_id, 9, false), flagsEv(b.head + 1, 'ev-b', m.message_id, 9, false)],
      next_cursor: 'c2', has_more: false,
    });
    expect(again).toEqual({ applied: 0, skipped: 2, resync: false });
    expect((await store.getMessage(m.message_id))?.flags.seen).toBe(true);
    expect((await store.getSyncState(ACC))?.cursor).toBe('c2');
  });

  it('never lets a replayed older revision overwrite what the snapshot already holds', async () => {
    const { b, inbox } = seeded();
    const m = b.createMessage(T0, [inbox.folder_id]);
    b.setFlags(m.message_id, { seen: true });
    b.setFlags(m.message_id, { flagged: true }); // revision 3 at the backend
    b.prune(b.head);
    const { store } = await crashable();
    await new SyncEngine({ api: b, store }).sync(ACC);
    expect((await store.getSyncState(ACC))?.lastSeq).toBeNull();
    const res = await store.applyChangePage(ACC, {
      changes: [flagsEv(b.head + 1, 'ev-old', m.message_id, 2, false), flagsEv(b.head + 2, 'ev-same', m.message_id, 3, false)],
      next_cursor: 'c', has_more: false,
    });
    expect(res).toEqual({ applied: 0, skipped: 2, resync: false });
    expect((await store.getMessage(m.message_id))?.flags).toEqual({ seen: true, flagged: true, answered: false, draft: false });
  });

  it('applies a page atomically: a failure mid-page leaves rows and cursor as they were, a retry converges', async () => {
    const { b, inbox, archive } = seeded();
    const ms = [0, 1, 2].map((i) => b.createMessage(T0 + i, [inbox.folder_id]));
    const { real, store, fault } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    await engine.sync(ACC);
    const before = localProjection(real);
    const stBefore = await store.getSyncState(ACC);

    b.setFlags(idAt(ms, 0), { seen: true });
    b.move(idAt(ms, 1), [archive.folder_id]);
    b.deleteMessage(idAt(ms, 2));
    for (const match of [/^UPDATE sync_cursors SET cursor/, /^COMMIT$/, /^DELETE FROM messages/]) {
      Object.assign(fault, { armed: true, after: 0, match });
      await expect(engine.sync(ACC)).rejects.toThrow('injected crash');
      expect(localProjection(real)).toEqual(before);
      expect(await store.getSyncState(ACC)).toEqual(stBefore);
    }
    await engine.sync(ACC);
    expect(localProjection(real)).toEqual(serverProjection(b));
  });

  it('cursor_expired takes a snapshot: rows the backend no longer has go, local pending actions stay', async () => {
    const { b, inbox, work } = seeded();
    const ms = [0, 1, 2, 3].map((i) => b.createMessage(T0 + i, [inbox.folder_id]));
    const { real, store } = await crashable();
    const engine = new SyncEngine({ api: b, store, snapshotLimit: 2 });
    await engine.sync(ACC);
    real.exec(`INSERT INTO pending_actions (action_id, account_id, seq, kind, state, payload, created_at)
      VALUES ('act-1', '${ACC}', 1, 'set_read', 'QUEUED', x'00', '2026-12-09T00:00:00Z')`);

    b.deleteMessage(idAt(ms, 0));
    b.deleteFolder(work.folder_id);
    b.setFlags(idAt(ms, 1), { flagged: true });
    b.prune(b.head); // the client was offline past the tombstone retention window
    const r = await engine.sync(ACC);
    expect(r.snapshots).toBe(1);
    expect(localProjection(real)).toEqual(serverProjection(b));
    expect(real.selectValue('SELECT count(*) FROM pending_actions')).toBe(1);
    expect((await store.getSyncState(ACC))?.lastSeq).toBeNull();
  });

  it('reset_required from the live channel resyncs, and a snapshot also picks up folders a change cannot carry', async () => {
    const { b, inbox } = seeded();
    b.createMessage(T0, [inbox.folder_id]);
    const { real, store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    await engine.sync(ACC);

    const proj = b.addFolder('Yeni klasör');
    b.emit('folder.created', proj.folder_id, 1, []);
    b.createMessage(T0 + 5, [proj.folder_id]);
    const r = await engine.sync(ACC); // folder.created → resync (names never travel in a change)
    expect(r.snapshots).toBe(1);
    expect(localProjection(real)).toEqual(serverProjection(b));
    expect((await store.listFolders(ACC)).map((f) => f.name)).toContain('Yeni klasör');

    const reset = await engine.reset(ACC);
    expect(reset.snapshots).toBe(1);
    expect(localProjection(real)).toEqual(serverProjection(b));
  });

  it('takes the path of a folder with one snapshot, keeps what is stored of its messages, and seals it (P24.02)', async () => {
    const { b, work } = seeded();
    const m = b.createMessage(T0, [work.folder_id]);
    const { real, store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    await engine.sync(ACC); // a server that does not know the path yet
    const paths = async () => new Map((await store.listMailboxFolders()).map((f) => [f.folderId, f.path]));
    expect([...(await paths()).values()]).toEqual([undefined, undefined, undefined]);
    await store.putBody(m.message_id, { kind: 'text', text: 'Gizli metin' }, '2026-12-01T11:00:00Z');
    const kept = () => real.selectArrays('SELECT id, message_id, envelope_state FROM messages');
    const before = kept();

    const listed = (path: string[]) => {
      const f = b.folders.get(work.folder_id);
      if (!f) throw new Error('no folder');
      f.path = path;
      f.revision++;
      b.emit('folder.updated', f.folder_id, f.revision, []);
    };
    listed(['İş', 'Proje']);
    expect((await engine.sync(ACC)).snapshots).toBe(1);
    expect((await paths()).get(work.folder_id)).toEqual(['İş', 'Proje']);
    expect(kept()).toEqual(before);
    expect(await store.getBody(m.message_id)).toEqual({ kind: 'text', text: 'Gizli metin' });
    expect((await engine.sync(ACC)).snapshots).toBe(0);

    listed(['Work', 'Proje']); // the parent was renamed
    await engine.sync(ACC);
    expect((await paths()).get(work.folder_id)).toEqual(['Work', 'Proje']);
    const raw = real.selectValue('SELECT path FROM folders WHERE folder_id = ?', [work.folder_id]);
    expect(raw).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(raw as Uint8Array)).not.toContain('Proje');

    delete b.folders.get(work.folder_id)?.path; // back on a server without the field
    await engine.reset(ACC);
    expect((await paths()).get(work.folder_id)).toBeUndefined();
  });

  it('resumes an interrupted snapshot from its stored token without re-reading the first page', async () => {
    const { b, inbox } = seeded();
    for (let i = 0; i < 9; i++) b.createMessage(T0 + i, [inbox.folder_id]);
    const { real, store, fault } = await crashable();
    const engine = new SyncEngine({ api: b, store, snapshotLimit: 3 });
    Object.assign(fault, { armed: true, after: 1, match: /^UPDATE sync_cursors SET snapshot_token/ });
    await expect(engine.sync(ACC)).rejects.toThrow('injected crash');
    const st = await store.getSyncState(ACC);
    expect(st?.phase).toBe('snapshot');
    expect(st?.snapshotToken).not.toBeNull();

    const tokens: (string | undefined)[] = [];
    const api: SyncApi = {
      getAccountSnapshot: (o) => { tokens.push(o.pageToken); return b.getAccountSnapshot(o); },
      getAccountChanges: (o) => b.getAccountChanges(o),
    };
    await new SyncEngine({ api, store, snapshotLimit: 3 }).sync(ACC);
    expect(tokens[0]).toBe(st?.snapshotToken);
    expect(localProjection(real)).toEqual(serverProjection(b));
  });

  it('ignores unknown kinds, resyncs on a change it cannot apply alone, refuses a change page mid-snapshot', async () => {
    const { b, inbox } = seeded();
    const m = b.createMessage(T0, [inbox.folder_id]);
    const { real, store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    await engine.sync(ACC);

    b.unknownEvent();
    const r1 = await engine.sync(ACC);
    expect(r1).toMatchObject({ snapshots: 0, applied: 0, skipped: 1 });

    const res = await store.applyChangePage(ACC, {
      changes: [flagsEv(b.head + 1, 'ev-unknown', 'm-never-seen', 3, true)], next_cursor: `cur.${b.head}.sig`, has_more: false,
    });
    expect(res.resync).toBe(true);
    expect((await store.getSyncState(ACC))?.phase).toBe('resync');
    expect(await store.getMessage('m-never-seen')).toBeNull();
    const r2 = await engine.sync(ACC);
    expect(r2.snapshots).toBe(1);
    expect(localProjection(real)).toEqual(serverProjection(b));

    const first = await b.getAccountSnapshot({ accountId: ACC, limit: 1 });
    b.createMessage(T0 + 1, [inbox.folder_id]);
    await store.applySnapshotPage(ACC, { ...first, next_page_token: 'more' }, true);
    await expect(store.applyChangePage(ACC, { changes: [], next_cursor: 'x', has_more: false })).rejects.toThrow(SyncStateError);
    expect(m.message_id).toBeTruthy();
  });

  // P25.04, row 13 (the release before this one ignored both kinds) and P25.05: places are written, the mail is as it was.
  it('takes what the user did with their own folders, from a change page and from a snapshot, without a resync', async () => {
    const { b, inbox } = seeded();
    const m = b.createMessage(T0, [inbox.folder_id]);
    const { real, store } = await crashable();
    let told = 0;
    const engine = new SyncEngine({ api: b, store, onFolders: () => { told++; } });
    const placed = () => real.selectArrays('SELECT folder_id FROM folder_placements WHERE placed = 1');
    await engine.sync(ACC);
    expect(told).toBe(1); // the snapshot took the place of the events before it

    const folder = '01900000-0000-7000-8000-0000000f2501';
    b.emit('user_folders.updated', ACC, 1, []);
    b.emit('placements.updated', ACC, 1, []).placements = [{ message_id: m.message_id, placement: folder }, { message_id: 'm-never-seen' }];
    b.setFlags(m.message_id, { seen: true });
    expect(await engine.sync(ACC)).toMatchObject({ snapshots: 0, applied: 2, skipped: 1 });
    expect((await store.getSyncState(ACC))?.phase).toBe('live');
    expect(localProjection(real)).toEqual(serverProjection(b));
    expect([told, placed()]).toEqual([2, [[folder]]]);

    m.placement = 'primary';
    await engine.reset(ACC);
    expect([told, placed()]).toEqual([3, [[null]]]);
    expect(localProjection(real)).toEqual(serverProjection(b));
  });

  it('decodes received_at_ms in the snapshot format and remembers a bounded number of event IDs', async () => {
    expect(receivedAtFromMs(T0)).toBe('2026-12-01T00:00:00Z');
    expect(receivedAtFromMs(T0 + 5)).toBe('2026-12-01T00:00:00.005Z');
    const { b, inbox } = seeded();
    const m = b.createMessage(T0, [inbox.folder_id]);
    const { real, store } = await crashable();
    await new SyncEngine({ api: b, store }).sync(ACC);
    const changes = Array.from({ length: EVENT_MEMORY + 50 }, (_, i) => flagsEv(b.head + 1 + i, `ev-${i}`, m.message_id, 2 + i, i % 2 === 0));
    await store.applyChangePage(ACC, { changes, next_cursor: 'c', has_more: false });
    expect(Number(real.selectValue('SELECT count(*) FROM sync_events'))).toBe(EVENT_MEMORY);
  });

  it('applies pages inside the store Worker protocol (host ↔ client over a MessageChannel)', async () => {
    const db: MemDb = await memDb();
    const handle = createStoreHost({
      openDb: async () => db, deleteDb: async () => undefined, keyStore: new MemoryKeyStore(), memoryKeyStore: () => new MemoryKeyStore(),
    });
    const ch = new MessageChannel();
    ch.port2.onmessage = async (e: MessageEvent<StoreRequest>) => ch.port2.postMessage(await handle(e.data));
    ch.port1.start();
    try {
      const client = new LocalStoreClient(ch.port1 as unknown as StorePort);
      await client.open(P, { persistent: true });
      const { b, inbox, archive } = seeded();
      const ms = [0, 1, 2, 3, 4].map((i) => b.createMessage(T0 + i, [inbox.folder_id]));
      const engine = new SyncEngine({ api: b, store: storeClientSyncStore(client), snapshotLimit: 2, changesLimit: 2 });
      await engine.sync(ACC);
      b.move(idAt(ms, 0), [archive.folder_id]);
      b.setFlags(idAt(ms, 3), { answered: true });
      await engine.sync(ACC);
      expect(localProjection(db)).toEqual(serverProjection(b));
      expect((await client.call('getSyncState', ACC))?.lastSeq).toBe(b.head);
    } finally {
      ch.port1.close();
      ch.port2.close();
    }
  });

  it('coalesces hints during a run into one follow-up run', async () => {
    const { b, inbox } = seeded();
    b.createMessage(T0, [inbox.folder_id]);
    const { real, store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    await engine.sync(ACC);
    b.calls.changes = 0;
    const runs = [engine.sync(ACC), engine.sync(ACC), engine.sync(ACC)];
    b.createMessage(T0 + 1, [inbox.folder_id]);
    const reports = await Promise.all(runs);
    expect(new Set(reports).size).toBe(1);
    expect(b.calls.changes).toBe(2);
    expect(localProjection(real)).toEqual(serverProjection(b));
  });
});

type Rnd = () => number;

function randomOp(b: FakeBackend, r: Rnd, allowFolders: boolean): void {
  const ids = [...b.messages.keys()];
  const folders = [...b.folders.keys()];
  const someFolders = () => folders.filter(() => r() < 0.4);
  const op = r();
  if (op < 0.3 || ids.length === 0) {
    b.createMessage(T0 + int(r, 0, 40) * 1000, someFolders());
  } else if (op < 0.5) {
    const flags: Record<string, boolean> = {};
    for (const k of ['seen', 'flagged', 'answered', 'draft']) if (r() < 0.5) flags[k] = r() < 0.5;
    if (Object.keys(flags).length === 0) flags['seen'] = true;
    b.setFlags(pick(r, ids), flags);
  } else if (op < 0.65) {
    b.move(pick(r, ids), someFolders());
  } else if (op < 0.8) {
    b.deleteMessage(pick(r, ids));
  } else if (op < 0.88) {
    b.unknownEvent();
  } else if (allowFolders && op < 0.94 && folders.length > 1) {
    b.deleteFolder(pick(r, folders));
  } else if (allowFolders) {
    const f = b.addFolder(`Klasör ${int(r, 1, 999)}`);
    b.emit('folder.created', f.folder_id, 1, []);
  } else {
    b.unknownEvent();
  }
}

describe('sync engine properties (P6.04)', () => {
  const SEEDS = Array.from({ length: 40 }, (_, i) => 1000 + i * 7919);

  it.each(SEEDS)('converges to the backend under random histories, pages, faults, pruning and crashes (seed %i)', async (seed) => {
    const r = rng(seed);
    const b = new FakeBackend(ACC, rng(seed ^ 0x5bd1e995));
    b.addFolder('Gelen Kutusu', 'inbox');
    b.addFolder('Arşiv', 'archive');
    for (let i = 0; i < int(r, 0, 12); i++) randomOp(b, r, false);
    if (r() < 0.5) b.prune(b.head);
    b.faults = { duplicate: r() * 0.5, lag: r() * 0.5 };

    let racing = false;
    const api: SyncApi = {
      getAccountSnapshot: async (o) => { const p = await b.getAccountSnapshot(o); if (racing && r() < 0.3) randomOp(b, r, false); return p; },
      getAccountChanges: async (o) => { const p = await b.getAccountChanges(o); if (racing && r() < 0.3) randomOp(b, r, false); return p; },
    };
    const { real, store, fault } = await crashable();
    const engine = new SyncEngine({ api, store, snapshotLimit: int(r, 1, 6), changesLimit: int(r, 1, 8), maxSnapshotsPerRun: 16 });
    let lastSeq: number | null = null;

    for (let round = 0; round < 10; round++) {
      for (let i = 0; i < int(r, 0, 6); i++) randomOp(b, r, true);
      if (r() < 0.15 && b.head > 0) b.prune(int(r, b.floor, b.head));
      racing = r() < 0.3;
      if (r() < 0.3) Object.assign(fault, { armed: true, after: int(r, 0, 25), match: null });
      try {
        await engine.sync(ACC);
      } catch (e) {
        expect((e as Error).message).toBe('injected crash');
      }
      fault.armed = false;
      racing = false;
      await engine.sync(ACC); // a quiet run: nothing changes on the backend meanwhile
      expect(localProjection(real), `seed ${seed} round ${round}`).toEqual(serverProjection(b));
      const st = await store.getSyncState(ACC);
      expect(st?.phase).toBe('live');
      expect(st?.cursor).toBe(`cur.${b.head}.sig`);
      // The applied position never moves back: a snapshot's watermark is at or past every position applied before.
      if (st?.lastSeq != null && lastSeq !== null) expect(st.lastSeq).toBeGreaterThanOrEqual(lastSeq);
      lastSeq = st?.lastSeq ?? lastSeq;
    }
    // Events re-delivered or duplicated never apply twice, and no local message is left that the backend lacks.
    expect(localProjection(real).messages.length).toBe(b.messages.size);
  });
});


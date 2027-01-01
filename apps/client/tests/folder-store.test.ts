// SPDX-License-Identifier: AGPL-3.0-only
// P25.05 acceptance, the store (docs/development/folders/p25-folders-and-filters.md, rows 1, 6–10, 13): what the user sees is
// the server's state with the queue on top, in the same tables the lists read; a sync page, a re-keyed row and a purge keep
// that true. Expected places and filters of the operations come from the scenario file of the contract, not from the code.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Change, UserFolder } from '../src/generated/api';
import { MIGRATIONS, StoreSchemaTooNewError, migrate, schemaVersion } from '../src/store/migrations';
import { createStoreHost } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import { profileDbFile, profileKey } from '../src/store/profile';
import type { FolderOp, FolderPatch } from '../src/store/userFolders';
import { SyncEngine } from '../src/sync/engine';
import { EMPTY, FakeFolderServer, PROFILE, add, device, filterOf, operation, place, sendersOf } from './folder-support';
import { account, containsText, fileBytes, folder, memDb, message, wrapDb } from './store-support';
import { FakeBackend } from './sync-support';

const ACC = 'a1';
const S = 'ayse@firma.example';
const row = (id: string, over: Partial<UserFolder> = {}): UserFolder => ({
  folder_id: id, name: id, icon: 'folder', color: 0, definition: EMPTY, position: 1, notify: false, revision: 1, ...over,
});
const filterChange = (definition: string, base = EMPTY, id = 'A'): FolderOp => ({ kind: 'filter', folder: id, base, definition });
const placed = (seq: number, ...placements: NonNullable<Change['placements']>): Change =>
  ({ seq, event_id: `e${seq}`, kind: 'placements.updated', entity_id: ACC, entity_revision: 1, fields: [], placements });

/** A device with messages m1…mn of one mailbox in its inbox. */
async function withMail(n = 3) {
  const d = await device(new FakeFolderServer());
  await d.store.upsertAccount(account(ACC));
  await d.store.upsertFolders(ACC, [folder('inbox', 'INBOX', 'inbox')]);
  await d.store.upsertMessages(ACC, Array.from({ length: n }, (_, i) => message(`m${i + 1}`, `2026-12-0${i + 1}T10:00:00Z`, ['inbox'])));
  await d.store.setCursor(ACC, 'c0', '2026-12-29T09:00:00Z');
  return d;
}

// ── The operations of the contract ─────────────────────────────────────────────────────────────────────────────────

interface Seen { placed: Record<string, string>; pinned: string[]; filters: Record<string, unknown> }
interface Scenario {
  name: string; folders: Record<string, { definition: unknown; paused_at?: string }>; messages: Record<string, { received_at: string }>; before: Seen;
  steps: { operation?: { changes: (FolderPatch | Record<string, unknown>)[] }; unpin?: string; refused?: string; after: Seen }[];
}
const { cases } = JSON.parse(readFileSync(new URL('../../../contracts/folder-schema/examples/scenarios.v1.json', import.meta.url), 'utf8')) as { cases: Scenario[] };
const PATCHES = ['place', 'add', 'close', 'pause', 'resume', 'pin'];

/** The step as an operation of the queue, or null: undo comes with P26.05, a move in the mailbox is none. */
function opOf(step: Scenario['steps'][number]): FolderOp | null {
  if (step.unpin !== undefined) return { kind: 'setting', folder: step.unpin, set: { pinned: false } };
  const changes = step.operation?.changes;
  if (!changes) return null;
  if (changes.every((c) => PATCHES.includes(Object.keys(c)[0] ?? ''))) return { kind: 'operation', changes: changes as FolderPatch[] };
  const only = changes.length === 1 ? changes[0] as { delete?: { folder: string } } : undefined;
  return only?.delete ? { kind: 'delete', folder: only.delete.folder } : null;
}

describe('the scenarios of the contract through the store', () => {
  let steps = 0;
  it.each(cases.map((c) => [c.name, c] as const))('%s', async (_, c) => {
    const d = await device(new FakeFolderServer());
    await d.store.upsertAccount(account(ACC));
    await d.store.upsertFolders(ACC, [folder('inbox', 'INBOX', 'inbox')]);
    await d.store.upsertMessages(ACC, Object.entries(c.messages).map(([id, m]) => message(id, m.received_at, ['inbox'])));
    await d.store.setCursor(ACC, 'c0', '2026-12-29T09:00:00Z');
    await d.store.applyUserFolders(Object.entries(c.folders).map(([id, f], i) => {
      const pin = c.before.pinned.indexOf(id);
      return row(id, {
        definition: JSON.stringify(f.definition), position: i + 1, ...(f.paused_at === undefined ? {} : { paused_at: f.paused_at }), ...(pin < 0 ? {} : { pin_position: pin + 1 }),
      });
    }));
    await d.store.applyChangePage(ACC, { changes: [placed(1, ...Object.entries(c.before.placed).map(([message_id, placement]) => ({ message_id, placement })))], next_cursor: 'c1', has_more: false });
    const seen = async (): Promise<Seen> => {
      const list = await d.store.listUserFolders();
      return {
        placed: d.places(), pinned: list.filter((f) => f.pinPosition !== null).sort((a, b) => Number(a.pinPosition) - Number(b.pinPosition)).map((f) => f.folderId),
        filters: Object.fromEntries(list.map((f) => [f.folderId, JSON.parse(f.definition)])),
      };
    };
    const expected = ({ placed: p, pinned, filters }: Seen) => ({ placed: p, pinned, filters });
    expect(await seen()).toEqual(expected(c.before));
    for (const step of c.steps) {
      const op = opOf(step);
      if (op === null) return;
      const r = await d.store.enqueueFolderOp(op);
      expect(r.refused).toBe(step.refused);
      expect(await seen()).toEqual(expected(step.after));
      steps++;
    }
  });
  it('covered most of the table', () => expect(steps).toBeGreaterThan(55));
});

// ── The rows of the task ───────────────────────────────────────────────────────────────────────────────────────────

describe('folders in the local store', () => {
  it('1: an older store keeps its mail, gets three empty tables and asks every mailbox for one snapshot; an older app refuses it', async () => {
    const db = await memDb();
    migrate(db, MIGRATIONS.slice(0, 23));
    db.exec(`INSERT INTO accounts (account_id, kind, protocol, provider_preset, connection_state, revision) VALUES ('a1', 'personal', 'imap', 'generic', 'connected', 1);
      INSERT INTO messages (message_id, account_id, thread_id, received_at, seen, flagged, answered, draft, size, revision, envelope, envelope_state)
        VALUES ('m1', 'a1', 't1', '2026-12-01T10:00:00Z', 1, 0, 0, 0, 100, 4, X'0102', 2);
      INSERT INTO sync_cursors (account_id, cursor, updated_at, phase, snapshot_gen) VALUES ('a1', 'c7', '2026-12-01T10:00:00Z', 'live', 1);`);
    const mail = () => db.selectArrays('SELECT id, message_id, received_at, seen, revision, hex(envelope), envelope_state FROM messages');
    const before = mail();
    expect(migrate(db)).toEqual({ from: 23, to: MIGRATIONS.length });
    expect(mail()).toEqual(before);
    for (const t of ['user_folders', 'folder_placements', 'pending_folder_ops']) expect(db.selectValue(`SELECT count(*) FROM ${t}`), t).toBe(0);
    expect(db.selectArrays('SELECT cursor, phase FROM sync_cursors')).toEqual([['c7', 'resync']]);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(() => migrate(db, MIGRATIONS.slice(0, 24))).toThrow(StoreSchemaTooNewError);
  });

  it('6: a place of a message that is not here is ignored without a resync; that folders changed is told', async () => {
    const d = await withMail();
    const page = await d.store.applyChangePage(ACC, {
      changes: [placed(1, { message_id: 'gone', placement: 'A' }), { ...placed(2), kind: 'user_folders.updated' }, placed(3, { message_id: 'm1', placement: 'A' }, { message_id: 'm2', placement: 'primary' })],
      next_cursor: 'c1', has_more: false,
    });
    expect(page).toEqual({ applied: 1, skipped: 2, resync: false, folders: true });
    expect(d.places()).toEqual({ m1: 'A', m2: 'primary' });
    await d.store.applyChangePage(ACC, { changes: [placed(4, { message_id: 'm1' })], next_cursor: 'c2', has_more: false });
    expect(d.places()).toEqual({ m2: 'primary' });
    // nobody writes a place through the feed of another mailbox
    await d.store.upsertAccount(account('a2'));
    await d.store.setCursor('a2', 'c0', '2026-12-29T09:00:00Z');
    await d.store.applyChangePage('a2', { changes: [placed(1, { message_id: 'm2', placement: 'A' })], next_cursor: 'c1', has_more: false });
    expect(d.places()).toEqual({ m2: 'primary' });
  });

  it('7: a snapshot replaces the places of its mailbox; two waiting operations stay and count on top', async () => {
    const d = await device(new FakeFolderServer());
    const [b, c] = [new FakeBackend(ACC), new FakeBackend('a2')];
    c.idTag = 'x';
    const [inbox, other] = [b.addFolder('INBOX', 'inbox'), c.addFolder('INBOX', 'inbox')];
    const [m1, m2, m3] = [1, 2, 3].map((n) => b.createMessage(Date.UTC(2026, 11, n), [inbox.folder_id])) as [ReturnType<typeof b.createMessage>, ReturnType<typeof b.createMessage>, ReturnType<typeof b.createMessage>];
    const far = c.createMessage(Date.UTC(2026, 11, 4), [other.folder_id]);
    m1.placement = 'A';
    m2.placement = 'A';
    far.placement = 'A';
    const engine = new SyncEngine({ api: b, store: d.store });
    await engine.sync(ACC);
    await new SyncEngine({ api: c, store: d.store }).sync('a2');
    await d.store.applyUserFolders([row('A'), row('B', { position: 2 })]);
    await d.does(operation(place('B', m1.message_id, 'late')));
    await d.does(operation(place('primary', m3.message_id)));
    const { message_id: one } = m1;
    expect(d.places()).toEqual({ [one]: 'B', [m2.message_id]: 'A', [m3.message_id]: 'primary', [far.message_id]: 'A' });

    delete m1.placement;
    m2.placement = 'primary';
    await engine.reset(ACC);
    expect(await d.store.listFolderOps()).toHaveLength(2);
    expect(d.places()).toEqual({ [one]: 'B', [m2.message_id]: 'primary', [m3.message_id]: 'primary', [far.message_id]: 'A' });
    // the queue is on top from the page on, not only after the changes behind it
    m2.placement = 'A';
    await d.store.applySnapshotPage(ACC, await b.getAccountSnapshot({ accountId: ACC }), true);
    expect(d.places()).toEqual({ [one]: 'B', [m2.message_id]: 'A', [m3.message_id]: 'primary', [far.message_id]: 'A' });
    m2.placement = 'primary';
    await d.store.applySnapshotPage(ACC, await b.getAccountSnapshot({ accountId: ACC }), true);
    // the server refuses the first: what it had counts
    const [first] = await d.store.listFolderOps();
    await d.store.settleFolderOp(first?.opKey ?? '', { type: 'refused', code: 'folder_not_found' });
    expect(d.places()).toEqual({ [m2.message_id]: 'primary', [m3.message_id]: 'primary', [far.message_id]: 'A' });
  });

  it('a waiting operation finds its message when that arrives later', async () => {
    const d = await withMail(1);
    await d.store.applyUserFolders([row('A')]);
    await d.does(operation(place('A', 'm-new', 'm1')));
    expect(d.places()).toEqual({ m1: 'A' });
    const b = FakeBackend.fullFields(message('m-new', '2026-12-20T10:00:00Z', ['inbox']));
    await d.store.applyChangePage(ACC, { changes: [{ seq: 1, event_id: 'e1', kind: 'message.created', entity_id: 'm-new', entity_revision: 1, fields: b }], next_cursor: 'c1', has_more: false });
    expect(d.places()).toEqual({ m1: 'A', 'm-new': 'A' });
  });

  it('8: a row that gets a new key keeps its place', async () => {
    const d = await withMail(3);
    await d.store.applyChangePage(ACC, { changes: [placed(1, { message_id: 'm1', placement: 'A' }, { message_id: 'm3', placement: 'primary' })], next_cursor: 'c1', has_more: false });
    // rows from before the time keys: their numbers are re-used by others on the way
    d.db.exec('PRAGMA foreign_keys = OFF');
    for (const [id, old] of [['m1', 3], ['m2', 1], ['m3', 2]] as const) {
      const now = Number(d.db.selectValue('SELECT id FROM messages WHERE message_id = ?', [id]));
      for (const t of ['message_locations', 'folder_placements']) d.db.exec(`UPDATE ${t} SET message = ${old} WHERE message = ${now}`);
      d.db.exec(`UPDATE messages SET id = ${old}, key_stale = 1 WHERE id = ${now}`);
    }
    // more than MAX_STALE_KEYS stale rows make `open` re-key
    d.db.exec(`WITH RECURSIVE n (i) AS (SELECT 10 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO messages (id, message_id, account_id, thread_id, received_at, seen, flagged, answered, draft, size, revision, key_stale)
      SELECT i, 'old-' || i, '${ACC}', 't', '2020-01-01T00:00:00Z', 1, 0, 0, 0, 1, 1, 1 FROM n`);
    d.db.exec('PRAGMA foreign_keys = ON');
    await d.restart();
    expect(Number(d.db.selectValue("SELECT id FROM messages WHERE message_id = 'm1'"))).toBeGreaterThan(1_000_000);
    expect(d.places()).toEqual({ m1: 'A', m3: 'primary' });
  });

  it('9: a removed mailbox takes its places, not the folders; a purge and a sign-out take everything', async () => {
    const d = await withMail();
    await d.store.applyUserFolders([row('A')]);
    await d.does(operation(place('A', 'm1')));
    await d.does({ kind: 'create', folder: 'B', name: 'Faturalar' });
    const counts = () => ['user_folders', 'folder_placements', 'pending_folder_ops'].map((t) => Number(d.db.selectValue(`SELECT count(*) FROM ${t}`)));
    expect(counts()).toEqual([2, 1, 2]);
    await d.store.purgeAccount(ACC);
    expect(counts()).toEqual([2, 0, 2]);
    expect(await d.names()).toEqual(['A', 'Faturalar']);
    await d.store.purgeAll();
    expect(counts()).toEqual([0, 0, 0]);
    expect(await d.store.listUserFolders()).toEqual([]);
  });

  it('9: a public computer opens no file, and an offline sign-out keeps the waiting work of another server', async () => {
    const files = new Map<string, Awaited<ReturnType<typeof memDb>>>();
    let inMemory = 0;
    const keys = new MemoryKeyStore();
    const host = createStoreHost({
      openDb: async (f, persistent) => {
        if (!persistent) inMemory++;
        const db = (persistent ? files.get(f) : undefined) ?? wrapDb(await memDb(), { close: () => undefined });
        if (persistent) files.set(f, db);
        return db;
      },
      deleteDb: async (f) => void files.delete(f), listDbs: async () => [...files.keys()], keyStore: keys, memoryKeyStore: () => new MemoryKeyStore(),
    });
    let id = 0;
    const ask = async (r: Record<string, unknown>) => {
      const a = await host({ id: ++id, ...r } as never);
      if (!a.ok) throw new Error(a.error.message);
      return a.value;
    };
    const make = { op: 'call', method: 'enqueueFolderOp', args: [{ kind: 'create', folder: 'A', name: 'Faturalar' }] };
    await ask({ op: 'open', profile: PROFILE, persistent: false });
    await ask(make);
    expect(await ask({ op: 'call', method: 'listUserFolders', args: [] })).toMatchObject([{ name: 'Faturalar' }]);
    expect([inMemory, files.size]).toEqual([1, 0]);

    const other = { ...PROFILE, instanceId: 'https://other.example' };
    await ask({ op: 'open', profile: other, persistent: true });
    await ask(make);
    await ask({ op: 'close' });
    // a file from before the table is read all the same
    const old = profileDbFile(`p-${'0'.repeat(32)}`);
    const db = await memDb();
    migrate(db, MIGRATIONS.slice(0, 24));
    files.set(old, wrapDb(db, { close: () => undefined }));
    await ask({ op: 'wipeProfiles', keep: [], instanceId: PROFILE.instanceId });
    expect([...files.keys()]).toEqual([profileDbFile(await profileKey(other))]);
  });

  it('10: neither the name nor a value of the filter is readable in the file', async () => {
    const d = await withMail();
    await d.store.applyUserFolders([row('A', { name: 'Gizli Faturalar', definition: filterOf('kisi@gizli-firma.example') })]);
    await d.does(filterChange(filterOf('kisi@gizli-firma.example', 'yeni@sakli.example'), filterOf('kisi@gizli-firma.example')));
    await d.does({ kind: 'setting', folder: 'A', set: { name: 'Mahrem Klasör' } });
    await d.does(operation(add('A', 'ucuncu@ortulu.example')));
    const bytes = await fileBytes(d.db);
    for (const text of ['Gizli', 'gizli-firma', 'sakli', 'Mahrem', 'ortulu', 'ucuncu']) expect(containsText(bytes, text), text).toBe(false);
    expect(containsText(bytes, 'folder_placements')).toBe(true); // the search itself works
  });

  it('13: two saves and a move between them all count, in order', async () => {
    const d = await withMail();
    await d.store.applyUserFolders([row('A')]);
    await d.does(filterChange(filterOf('a@a.example')));
    await d.does(operation(place('A', 'm1'), add('A', S)));
    const now = (await d.folder('A'))?.definition ?? '';
    expect(sendersOf(now)).toEqual(['a@a.example', S]);
    await d.does(filterChange(filterOf('a@a.example', S, 'b@b.example'), now));
    expect(sendersOf((await d.folder('A'))?.definition)).toEqual(['a@a.example', S, 'b@b.example']);
    expect(await d.store.listFolderOps()).toHaveLength(3);
  });

  it('refuses at once what cannot count on this device', async () => {
    const d = await withMail();
    const newer = '{"version":1,"senders":[],"cards":[],"except":{"senders":[],"rows":[]},"mood":"new"}';
    await d.store.applyUserFolders([row('A', { name: 'Ödeme', definition: filterOf('x@x.example') }), row('B', { name: 'İş', position: 2, definition: newer })]);
    const refused = async (op: FolderOp) => (await d.store.enqueueFolderOp(op)).refused;
    expect(await refused({ kind: 'create', folder: 'C', name: ' ÖDEME ' })).toBe('name_in_use');
    expect(await refused({ kind: 'create', folder: 'C', name: '  ' })).toBe('invalid_name');
    expect(await refused({ kind: 'create', folder: 'C', name: 'x'.repeat(81) })).toBe('invalid_name');
    expect(await refused({ kind: 'create', folder: 'A', name: 'Yeni' })).toBe('id_in_use');
    expect(await refused({ kind: 'delete', folder: 'C' })).toBe('folder_not_found');
    expect(await refused({ kind: 'setting', folder: 'A', set: { pin_position: 1 } })).toBe('not_pinned');
    expect(await refused({ kind: 'setting', folder: 'A', set: { name: 'a', notify: true } })).toBe('bad_request');
    expect(await refused(filterChange(filterOf('y@y.example'), newer, 'B'))).toBe('not_editable');
    // the editor was opened before another device changed the same entry
    expect(await refused({ kind: 'filter', folder: 'A', base: EMPTY, definition: JSON.stringify({ ...JSON.parse(EMPTY), except: { senders: [{ kind: 'address', value: 'x@x.example' }], rows: [] } }) })).toBe('conflict');
    expect(await d.store.listFolderOps()).toEqual([]);
    expect((await d.store.listUserFolders()).map((f) => [f.name, f.editable])).toEqual([['Ödeme', true], ['İş', false]]);
  });

  describe('a deletion taken back gives the pin its place again (P26.19)', () => {
    /** A, B, C and D pinned, `gone` deleted, `then` done meanwhile, the deletion taken back. */
    const run = async (gone: string, ...then: FolderOp[]) => {
      const d = await withMail();
      await d.store.applyUserFolders(['A', 'B', 'C', 'D', 'E'].map((id, i) => row(id, { position: i + 1, ...(i < 4 ? { pin_position: i + 1 } : {}) })));
      const { undo } = await d.does({ kind: 'delete', folder: gone });
      for (const op of then) await d.does(op);
      const back = await d.does(undo as FolderOp);
      return { back, d, pins: async () => (await d.store.listUserFolders()).filter((f) => f.pinPosition !== null).sort((a, b) => Number(a.pinPosition) - Number(b.pinPosition)).map((f) => f.folderId) };
    };
    const unpin = (folder: string): FolderOp => ({ kind: 'setting', folder, set: { pinned: false } });

    it.each<[string, string, FolderOp[], string[]]>([
      ['1: nothing else happened', 'B', [], ['A', 'B', 'C', 'D']],
      ['3: a later one left', 'B', [unpin('C')], ['A', 'B', 'D']],
      ['4: at most to the end', 'D', [unpin('A'), unpin('B')], ['C', 'D']],
      ['another one took a place', 'B', [{ kind: 'setting', folder: 'E', set: { pinned: true } }], ['A', 'B', 'C', 'D', 'E']],
    ])('%s', async (_, gone, then, want) => {
      const { d, pins } = await run(gone, ...then);
      expect(await pins()).toEqual(want);
      expect((await d.store.listFolderOps()).slice(-2).map((q) => (q.op.kind === 'setting' ? q.op.set : q.op.kind))).toEqual(['undelete', { pin_position: gone === 'B' ? 2 : 4 }]);
    });

    it('6: without a pin nothing more is sent', async () => {
      const { d, pins } = await run('E');
      expect([await d.names(), await pins()]).toEqual([['A', 'B', 'C', 'D', 'E'], ['A', 'B', 'C', 'D']]);
      expect((await d.store.listFolderOps()).map((q) => q.op.kind)).toEqual(['delete', 'undelete']);
    });

    it('what the user does with the pin afterwards counts', async () => {
      const { d, pins } = await run('B');
      await d.does({ kind: 'setting', folder: 'B', set: { pin_position: 1 } });
      expect(await pins()).toEqual(['B', 'A', 'C', 'D']);
      await d.does(unpin('B'));
      expect(await pins()).toEqual(['A', 'C', 'D']);
    });
  });

  describe('a later setting takes the place of a waiting one', () => {
    const set = (id: string, s: Extract<FolderOp, { kind: 'setting' }>['set']): FolderOp => ({ kind: 'setting', folder: id, set: s });
    const run = async (...ops: FolderOp[]) => {
      const d = await withMail();
      await d.store.applyUserFolders(['A', 'B', 'C', 'D'].map((id, i) => row(id, { position: i + 1 })));
      for (const op of ops) await d.does(op);
      return {
        names: await d.names(), pins: (await d.store.listUserFolders()).filter((f) => f.pinPosition !== null).sort((a, b) => Number(a.pinPosition) - Number(b.pinPosition)).map((f) => f.folderId),
        queue: (await d.store.listFolderOps()).map((q) => (q.op.kind === 'setting' ? [q.op.folder, q.op.set] : q.op.kind)),
      };
    };

    it('of the same folder and kind only', async () => {
      expect((await run(set('A', { name: 'x' }), set('A', { notify: true }), set('B', { name: 'y' }), set('A', { name: 'z' }), set('A', { notify: false }))).queue)
        .toEqual([['A', { name: 'z' }], ['A', { notify: false }], ['B', { name: 'y' }]]);
      expect((await run(set('A', { icon: 'star' }), set('A', { color: 3 }), set('A', { icon: 'at' }))).queue).toEqual([['A', { icon: 'at', color: 3 }]]);
    });

    it('the last wish of the pin button is one request', async () => {
      const r = await run(set('A', { pinned: true }), set('B', { pinned: true }), set('A', { pinned: false }));
      expect(r).toMatchObject({ pins: ['B'], queue: [['A', { pinned: false }], ['B', { pinned: true }]] });
    });

    it('but never changes what the user sees: an older name or place that others built on stays', async () => {
      const names = await run(set('A', { name: 'x' }), set('B', { name: 'A' }), set('A', { name: 'B' }));
      expect(names.names).toEqual(['B', 'A', 'C', 'D']);
      const order = await run(set('A', { position: 4 }), set('B', { position: 2 }), set('A', { position: 1 }));
      expect(order.names).toEqual(['A', 'C', 'B', 'D']); // B, C, D, A · C, B, D, A · A, C, B, D
      expect(order.queue).toHaveLength(3);
      const pin = await run(set('B', { pinned: true }), set('A', { pinned: true, replaces: 'B' }), set('A', { pinned: false }));
      expect(pin.pins).toEqual([]);
    });
  });

  it('a new store of the same profile shows the same folders', async () => {
    const d = await withMail();
    await d.store.applyUserFolders([row('A', { pin_position: 1, paused_at: '2026-12-01T00:00:00Z' })]);
    await d.does({ kind: 'create', folder: 'B', name: 'Faturalar', color: 2, icon: 'star', pinned: true });
    const before = await d.store.listUserFolders();
    expect(before).toMatchObject([{ folderId: 'A', pinPosition: 1, pausedAt: '2026-12-01T00:00:00Z' }, { folderId: 'B', name: 'Faturalar', color: 2, icon: 'star', pinPosition: 2, revision: 0 }]);
    const again = await LocalStore.open({ db: d.db, profile: PROFILE, keyStore: d.keyStore });
    expect(await again.listUserFolders()).toEqual(before);
  });
});

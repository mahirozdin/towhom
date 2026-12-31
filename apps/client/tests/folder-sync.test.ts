// SPDX-License-Identifier: AGPL-3.0-only
// P25.05 acceptance, the queue (docs/development/folders/p25-folders-and-filters.md, rows 2–5, 11–15; cases 10a, 10b, 10d of
// docs/product/folders.md): what the user did offline is sent once and in order, a refusal takes back only what it must, and a
// saved filter is merged with what other devices wrote.
import { describe, expect, it, vi } from 'vitest';
import { startMailRuntimes, onlyInThisPage, unsentWork, type MailRuntimeApi, type MailRuntimeStore } from '../src/app/mailRuntimes';
import { API_VERSION } from '../src/generated/api';
import { type ServerIdentity } from '../src/session/handshake';
import type { FolderOp } from '../src/store/userFolders';
import { MAX_MERGES, createUserFolderSource } from '../src/sync/userFolders';
import { idleTurns } from './act-support';
import { ACC, ORG, SERVER, connectivity, storeDevice } from './app-support';
import { EMPTY, FakeFolderServer, add, apiError, callerOf, device, filterOf, operation, place, sendersOf } from './folder-support';
import { account, folder, message } from './store-support';
import { FakeBackend } from './sync-support';

const create = (id: string, name = id): FolderOp => ({ kind: 'create', folder: id, name });
const save = (id: string, definition: string, base = EMPTY): FolderOp => ({ kind: 'filter', folder: id, base, definition });
const rename = (id: string, name: string): FolderOp => ({ kind: 'setting', folder: id, set: { name } });

/** Two devices of one user, their server with folders A and B, and the messages m1 and m2 on the first. */
async function world() {
  const server = new FakeFolderServer();
  server.other(create('A'));
  server.other(create('B'));
  const d = await device(server);
  await d.store.upsertAccount(account(ACC));
  await d.store.upsertFolders(ACC, [folder('inbox', 'INBOX', 'inbox')]);
  await d.store.upsertMessages(ACC, ['m1', 'm2'].map((id) => message(id, '2026-12-01T10:00:00Z', ['inbox'])));
  await d.dispatcher.run();
  expect(await d.names()).toEqual(['A', 'B']);
  return { server, d };
}
const what = (server: FakeFolderServer) => server.requests.map((r) => r.what);

describe('the queue of the user\'s folders', () => {
  it('2: work without a connection survives a restart and is sent once, in order; the list stays the same', async () => {
    const { server, d } = await world();
    server.online = false;
    await d.does(create('F', 'Faturalar'));
    await d.does(save('F', filterOf('a@a.example')));
    await d.does({ kind: 'delete', folder: 'B' });
    await d.dispatcher.run();
    const before = await d.store.listUserFolders();
    expect(before.map((f) => f.name)).toEqual(['A', 'Faturalar']);
    expect(server.requests).toEqual([]);

    await d.restart();
    server.online = true;
    await d.dispatcher.wake();
    expect(what(server)).toEqual(['create', 'filter F', 'delete B']);
    expect(await d.store.listFolderOps()).toEqual([]);
    const after = await d.store.listUserFolders();
    expect(after.map(({ revision: _r, ...f }) => { void _r; return f; })).toEqual(before.map(({ revision: _r, ...f }) => { void _r; return f; }));
    expect(server.folder('F')).toMatchObject({ name: 'Faturalar', definition: filterOf('a@a.example') });
    expect(server.folder('B')).toBeUndefined();
    expect(d.results.map((r) => [r.type, r.op.kind])).toEqual([['done', 'create'], ['done', 'filter'], ['done', 'delete']]);
    expect(d.results[2]).toMatchObject({ operationId: expect.any(String) });
  });

  it('3: an answer that was lost: the same request again under its key, one folder', async () => {
    const { server, d } = await world();
    await d.does(create('F', 'Faturalar'));
    server.loseAnswers = 1;
    await d.dispatcher.run();
    expect(await d.names()).toEqual(['A', 'B', 'Faturalar']);
    await d.dispatcher.run(); // the backoff holds
    expect(server.requests).toHaveLength(1);
    await d.dispatcher.wake();
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]).toEqual(server.requests[0]);
    expect(await d.names()).toEqual(['A', 'B', 'Faturalar']);
    expect(await d.store.listFolderOps()).toEqual([]);
  });

  it('3: the same for a saved filter, also when the list was read in between and another device went on', async () => {
    const { server, d } = await world();
    await d.does(save('A', filterOf('a@a.example')));
    server.loseAnswers = 1;
    await d.dispatcher.run();
    server.other(operation(add('A', 'b@b.example')));
    await d.dispatcher.wake();
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]).toEqual(server.requests[0]);
    expect(sendersOf(server.folder('A')?.definition)).toEqual(['a@a.example', 'b@b.example']);
    expect(sendersOf((await d.folder('A'))?.definition)).toEqual(['a@a.example', 'b@b.example']);
  });

  it('4 (case 10d): a move into a folder deleted elsewhere is refused whole; the next operation leaves', async () => {
    const { server, d } = await world();
    server.online = false;
    await d.does(operation(place('B', 'm1'), add('B', 'a@a.example'), add('A', 'a@a.example')));
    await d.does(rename('A', 'Yeni'));
    expect(d.places()).toEqual({ m1: 'B' });
    server.other({ kind: 'delete', folder: 'B' });
    server.online = true;
    await d.dispatcher.wake();
    expect(what(server)).toEqual(['operation', 'update A']);
    expect(d.results).toMatchObject([{ type: 'refused', code: 'folder_not_found', dropped: [] }, { type: 'done' }]);
    expect(d.places()).toEqual({});
    expect(await d.store.listUserFolders()).toMatchObject([{ name: 'Yeni', definition: EMPTY }]);
  });

  it('a folder another device deleted too needs no refusal', async () => {
    const { server, d } = await world();
    await d.does({ kind: 'delete', folder: 'B' });
    server.other({ kind: 'delete', folder: 'B' });
    server.failWith = [apiError(404, 'not_found', 'Not found')];
    await d.dispatcher.run();
    expect(d.results).toMatchObject([{ type: 'done' }]);
    expect(await d.names()).toEqual(['A']);
  });

  it('5 (case 10a): two devices add different entries: both end with both', async () => {
    const { server, d } = await world();
    const e = await device(server);
    await e.dispatcher.run();
    await d.does(operation(place('B', 'm1'), add('B', 'a@a.example')));
    await e.does(operation(add('B', 'b@b.example')));
    await Promise.all([d.dispatcher.run(), e.dispatcher.run()]);
    await Promise.all([d.dispatcher.refresh(), e.dispatcher.refresh()]);
    for (const x of [d, e]) expect(sendersOf((await x.folder('B'))?.definition).sort()).toEqual(['a@a.example', 'b@b.example']);
    expect(d.places()).toEqual({ m1: 'B' });
  });

  it('12: a rename, then a saved filter: the second carries the revision after the first', async () => {
    const { server, d } = await world();
    const { revision } = server.folder('A') ?? { revision: 0 };
    await d.does(rename('A', 'Yeni'));
    await d.does(save('A', filterOf('a@a.example')));
    await d.dispatcher.run();
    expect(server.requests.map((r) => [r.what, r.ifMatch])).toEqual([['update A', undefined], ['filter A', `"${revision + 1}"`]]);
    expect(server.folder('A')).toMatchObject({ name: 'Yeni', definition: filterOf('a@a.example') });
  });

  it('13: two saves of one filter, a permanent move, a save: everything is in the filter, nothing is asked', async () => {
    const { server, d } = await world();
    const now = async () => (await d.folder('A'))?.definition ?? '';
    await d.does(save('A', filterOf('a@a.example')));
    await d.does(save('A', filterOf('a@a.example', 'b@b.example'), await now()));
    await d.does(operation(place('A', 'm1'), add('A', 'c@c.example')));
    await d.does(save('A', filterOf('a@a.example', 'c@c.example', 'd@d.example'), await now())); // takes b out
    await d.dispatcher.run();
    expect(server.requests).toHaveLength(4);
    expect(sendersOf(server.folder('A')?.definition)).toEqual(['a@a.example', 'c@c.example', 'd@d.example']);
    expect(await now()).toBe(server.folder('A')?.definition);
    expect((await d.folder('A'))?.conflicts).toEqual([]);
  });

  describe('14: a filter saved offline while another device changed the folder', () => {
    it.each<[string, FolderOp, string[]]>([
      ['its name', rename('A', 'Yeni'), ['a@a.example']],
      ['another entry', operation(add('A', 'b@b.example')), ['b@b.example', 'a@a.example']],
    ])('%s: merged without a question', async (_, theirs, senders) => {
      const { server, d } = await world();
      await d.does(save('A', filterOf('a@a.example')));
      let first = true;
      server.before = (r) => {
        if (first && r.what === 'filter A') server.other(theirs);
        first = false;
      };
      await d.dispatcher.run();
      expect(what(server)).toEqual(['filter A', 'filter A']);
      expect(server.requests[1]?.key).not.toBe(server.requests[0]?.key);
      expect(sendersOf(server.folder('A')?.definition)).toEqual(senders);
      expect(await d.folder('A')).toMatchObject({ name: server.folder('A')?.name, definition: server.folder('A')?.definition, conflicts: [] });
    });

    it('another entry, and the list was read first: the newer entry is never written over', async () => {
      const { server, d } = await world();
      await d.does(save('A', filterOf('a@a.example')));
      server.other(operation(add('A', 'b@b.example')));
      await d.dispatcher.refresh();
      expect(sendersOf(server.folder('A')?.definition)).toEqual(['b@b.example', 'a@a.example']);
      expect(server.requests).toHaveLength(1);
    });

    it('the same entry: the edit waits for an answer, also after a restart; the server\'s filter counts and a later move leaves', async () => {
      const { server, d } = await world();
      const dated = (after: string) => JSON.stringify({ version: 1, senders: [{ kind: 'address', value: 'a@a.example', after }], cards: [], except: { senders: [], rows: [] } });
      server.other(operation(add('A', 'a@a.example')));
      await d.dispatcher.refresh();
      const { id } = await d.does(save('A', dated('2026-12-01T00:00:00Z'), filterOf('a@a.example')));
      await d.does(operation(place('A', 'm2')));
      server.other(save('A', dated('2026-11-01T00:00:00Z'), filterOf('a@a.example')));
      const changes = d.changes;
      await d.dispatcher.refresh();
      expect(d.changes).toBeGreaterThan(changes);
      expect(what(server)).toEqual(['operation']);
      await d.restart();
      await d.dispatcher.run();
      expect(what(server)).toEqual(['operation']);
      expect(await d.folder('A')).toMatchObject({ definition: dated('2026-11-01T00:00:00Z'), conflicts: [id] });
      expect(await d.store.listFolderOps()).toMatchObject([{ id, conflict: true, op: { definition: dated('2026-12-01T00:00:00Z') } }]);
      expect(d.places()).toEqual({ m2: 'A' });
      // it ends with its folder
      server.other({ kind: 'delete', folder: 'A' });
      await d.dispatcher.refresh();
      expect(await d.store.listFolderOps()).toEqual([]);
    });

    it('the same entry: that the edit waits is a change of its own, for a screen that read the server\'s filter before', async () => {
      const { server, d } = await world();
      const theirs = filterOf('a@a.example').replace('"a@a.example"', '"a@a.example","after":"2026-11-01T00:00:00Z"');
      server.other(operation(add('A', 'a@a.example')));
      await d.dispatcher.refresh();
      const { id } = await d.does(save('A', EMPTY, filterOf('a@a.example')));
      server.other(save('A', theirs, filterOf('a@a.example')));
      const { folders } = await server.listUserFolders({});
      expect(await d.store.applyUserFolders(folders)).toBe(true);
      expect(await d.folder('A')).toMatchObject({ conflicts: [] }); // what the screen reads now
      expect(await d.store.claimFolderOp(new Date().toISOString(), true)).toEqual({ op: null, changed: true });
      expect(await d.folder('A')).toMatchObject({ conflicts: [id] });
      expect(await d.store.claimFolderOp(new Date().toISOString(), true)).toEqual({ op: null, changed: false });
    });

    it('again and again: at most three tries in one run, then later', async () => {
      const { server, d } = await world();
      await d.does(save('A', filterOf('a@a.example')));
      let n = 0;
      server.before = (r) => {
        if (r.what === 'filter A' && n < 4) server.other(operation(add('A', `x${++n}@x.example`)));
      };
      await d.dispatcher.run();
      expect(server.requests).toHaveLength(MAX_MERGES);
      expect(sendersOf((await d.folder('A'))?.definition)).toEqual(['x1@x.example', 'x2@x.example', 'x3@x.example', 'a@a.example']);
      await d.dispatcher.run();
      expect(server.requests).toHaveLength(MAX_MERGES);
      d.clock.now += 60_000;
      await d.dispatcher.run();
      expect(server.requests).toHaveLength(MAX_MERGES + 2);
      expect(sendersOf(server.folder('A')?.definition)).toEqual(['x1@x.example', 'x2@x.example', 'x3@x.example', 'x4@x.example', 'a@a.example']);
    });
  });

  it('15: the creation is refused for its name: the move into the folder goes with it, one result with one reason', async () => {
    const { server, d } = await world();
    server.online = false;
    const { id } = await d.does(create('F', 'Faturalar'));
    await d.does(operation(place('F', 'm1'), add('F', 'a@a.example')));
    await d.does(operation(place('A', 'm2')));
    expect(d.places()).toEqual({ m1: 'F', m2: 'A' });
    server.other(create('G', 'FATURALAR'));
    server.online = true;
    await d.dispatcher.wake();
    expect(d.results.filter((r) => r.type === 'refused')).toEqual([
      { type: 'refused', id, op: create('F', 'Faturalar'), code: 'name_in_use', dropped: [operation(place('F', 'm1'), add('F', 'a@a.example'))] },
    ]);
    expect(what(server)).toEqual(['create', 'operation']);
    expect(await d.names()).toEqual(['A', 'B', 'FATURALAR']);
    expect(d.places()).toEqual({ m2: 'A' });
  });

  it('waits as the outbox does: a pause of the server outlives a connection that is back, eight failures end it', async () => {
    const { server, d } = await world();
    await d.does(rename('A', 'Yeni'));
    server.failWith = [apiError(429, 'rate_limited', 'Try again later', { retryable: true, retryAfterSeconds: 60 })];
    await d.dispatcher.run();
    await d.dispatcher.wake();
    expect(server.requests).toHaveLength(1);
    d.clock.now += 61_000;
    server.failWith = Array.from({ length: 8 }, () => apiError(500, 'internal', 'Internal error', { retryable: true }));
    for (let i = 0; i < 9; i++) await d.dispatcher.wake();
    expect(server.requests).toHaveLength(9);
    expect(new Set(server.requests.map((r) => r.key)).size).toBe(1);
    expect(d.results).toMatchObject([{ type: 'refused', code: 'retries_exhausted' }]);
    expect(await d.names()).toEqual(['A', 'B']);
  });

  it('a newer value while the older one is on its way: both arrive, the newer one last', async () => {
    const { server, d } = await world();
    await d.does(rename('A', 'Bir'));
    let once = true;
    const real = server.updateUserFolder;
    server.updateUserFolder = async (o) => {
      const answer = await real(o);
      if (once) await d.does(rename('A', 'İki'));
      once = false;
      return answer;
    };
    await d.dispatcher.run();
    expect(server.requests.map((r) => r.body)).toEqual([{ name: 'Bir' }, { name: 'İki' }]);
    expect(await d.names()).toEqual(['İki', 'B']);
    expect(await d.store.listFolderOps()).toEqual([]);
  });

  it('the source shows at once, asks to send, and keeps what the server offers', async () => {
    const { server, d } = await world();
    let asked = 0;
    const source = createUserFolderSource(callerOf(d.store), () => { asked++; });
    server.online = false;
    expect(await source.change(create('F', 'Faturalar'))).toMatchObject({ notPinned: [] });
    expect(await source.change(create('G', 'faturalar'))).toEqual({ refused: 'name_in_use' });
    expect(asked).toBe(1);
    expect((await source.list()).map((f) => f.name)).toEqual(['A', 'B', 'Faturalar']);
    expect(await source.offer()).toMatchObject({ fields: ['from', 'to_cc', 'subject', 'has_attachment', 'size', 'account'], changes: ['place', 'add', 'close', 'pause', 'resume', 'pin'], history_days: 90, limits: { pinned: 8 } });
  });
});

// ── In the session ─────────────────────────────────────────────────────────────────────────────────────────────────

describe('the runtimes of the session', () => {
  /** `list`: the server's list of folders does not arrive before it. */
  async function session(features: readonly string[], first: FolderOp = create('A'), list: Promise<void> = Promise.resolve()) {
    const server = new FakeFolderServer();
    server.other(first);
    const mail = new FakeBackend(ACC);
    const inbox = mail.addFolder('INBOX', 'inbox');
    const m = mail.createMessage(Date.UTC(2026, 11, 1), [inbox.folder_id]);
    const identity = { instanceId: SERVER, name: 'x', official: false, apiVersion: API_VERSION, features, webPush: false, mobilePush: 'none' } as unknown as ServerIdentity;
    const store = await storeDevice();
    const api = {
      ...server,
      listUserFolders: async (r: Parameters<typeof server.listUserFolders>[0]) => { await list; return server.listUserFolders(r); },
      getMe: async () => ({ organization_id: ORG }), listAccounts: async () => ({ accounts: [mail.account] }),
      getAccountSnapshot: mail.getAccountSnapshot.bind(mail), getAccountChanges: mail.getAccountChanges.bind(mail),
      createAction: mail.createAction.bind(mail), getOperation: mail.getOperation.bind(mail),
    } as unknown as MailRuntimeApi;
    const c = connectivity();
    const runtimes = startMailRuntimes({ api, store, server: identity, publicComputer: true, connectivity: c.events });
    await runtimes.ready;
    await idleTurns(40);
    const names = async () => ((await (store as unknown as ReturnType<typeof callerOf>).call('listUserFolders'))).map((f) => f.name);
    return { server, mail, m, store: store as unknown as ReturnType<typeof callerOf> & MailRuntimeStore, c, runtimes, names };
  }

  it('sends after something was queued, reads the list when the feed says so, and counts what waits as unsent', async () => {
    const s = await session(['user_folders']);
    expect(await s.names()).toEqual(['A']);
    s.server.online = false;
    await s.store.call('enqueueFolderOp', create('F', 'Faturalar'));
    s.runtimes.kickFolders();
    await idleTurns(40);
    expect(await unsentWork(s.store)).toMatchObject({ drafts: 0, sends: 0, actions: 1 });
    expect(await onlyInThisPage(s.store)).toBe(true);
    s.server.online = true;
    s.c.online();
    await idleTurns(40);
    expect(what(s.server)).toEqual(['create']);
    expect(await onlyInThisPage(s.store)).toBe(false);

    s.server.other(rename('A', 'Başka cihaz'));
    s.mail.emit('user_folders.updated', ACC, 1, []);
    await s.runtimes.kick(ACC);
    await idleTurns(40);
    expect(await s.names()).toEqual(['Başka cihaz', 'Faturalar']);
    s.runtimes.stop();
    await s.runtimes.closed;
  });

  it('11: a server without folders gets no folder request', async () => {
    const s = await session([]);
    await s.store.call('enqueueFolderOp', create('F'));
    s.runtimes.kickFolders();
    s.c.online();
    await s.runtimes.kick();
    await idleTurns(40);
    expect([s.server.lists, s.server.requests.length]).toEqual([0, 0]);
    s.runtimes.stop();
    await s.runtimes.closed;
  });

  it('P26.11: the first list comes after the server said that it keeps no folders any more: Primary keeps its mail', async () => {
    const features = ['user_folders'];
    let arrive = (): void => undefined;
    const list = new Promise<void>((res) => { arrive = res; });
    const from = 'a@a.example';
    const s = await session(features, { kind: 'create', folder: 'A', name: 'A', definition: filterOf(from), pinned: true }, list);
    await s.store.call('putEnvelopes', [{ messageId: s.m.message_id, envelope: { sender: from, subject: 'Konu', snippet: '' }, participants: [{ role: 'from', address: from }] }]);
    const primary = async () => (await s.store.call('listInbox', { view: 'primary' })).map((m) => m.messageId);
    expect([await s.names(), await primary()]).toEqual([[], [s.m.message_id]]);
    features.length = 0; // a new handshake, as App tells it
    s.runtimes.kickFolders();
    await idleTurns(40);
    arrive();
    // the folder is stored and its filter has taken the mail
    await vi.waitFor(async () => expect((await s.store.call('listUserFolder', { folderId: 'A', limit: 9 })).map((m) => m.messageId)).toEqual([s.m.message_id]), 5000);
    expect([await s.names(), await primary()]).toEqual([['A'], [s.m.message_id]]);
    features.push('user_folders');
    s.runtimes.kickFolders();
    await idleTurns(40);
    expect(await primary()).toEqual([]);
    s.runtimes.stop();
    await s.runtimes.closed;
  });
});

describe('P25.07: a deletion taken back', () => {
  /** A and B on the server, a filter in A, m1 put into A by hand; the undo as the screen gets it. */
  async function deleted(online: boolean) {
    const { server, d } = await world();
    await d.does(save('A', filterOf('a@a.example')));
    await d.does(operation(place('A', 'm1')));
    await d.dispatcher.run();
    const before = await d.store.listUserFolders();
    server.requests.length = 0;
    server.online = online;
    const { undo } = await d.does({ kind: 'delete', folder: 'A' });
    if (online) await d.dispatcher.run();
    expect([await d.names(), d.places()]).toEqual([['B'], {}]);
    if (!undo) throw new Error('no way back');
    return { server, d, undo, before };
  }
  const same = (list: { revision: number }[]) => list.map(({ revision: _r, ...f }) => { void _r; return f; });

  it('after the server deleted it: folder, filter, place in the order and what lay in it, at once and on the server', async () => {
    const { server, d, undo, before } = await deleted(true);
    server.online = false;
    await d.does(undo);
    await d.dispatcher.run();
    expect(same(await d.store.listUserFolders())).toEqual(same(before));
    expect(d.places()).toEqual({ m1: 'A' });
    await d.restart(); // what waits outlives the page
    server.online = true;
    await d.dispatcher.wake();
    expect(what(server)).toEqual(['delete A', 'undo op-2']);
    expect(same(await d.store.listUserFolders())).toEqual(same(before));
    expect([d.places(), await d.store.listFolderOps()]).toEqual([{ m1: 'A' }, []]);
    expect(server.state.placements.get('m1')).toBe('A');
    expect(d.results.filter((r) => r.type === 'refused')).toEqual([]);
  });

  it('without a connection: both go out in order, also after a restart; the folder never leaves again', async () => {
    const { server, d, undo, before } = await deleted(false);
    await d.does(undo);
    await d.restart();
    expect(same(await d.store.listUserFolders())).toEqual(same(before));
    server.online = true;
    await d.dispatcher.wake();
    expect(what(server)).toEqual(['delete A', 'undo op-2']);
    expect(same(await d.store.listUserFolders())).toEqual(same(before));
    expect(d.places()).toEqual({ m1: 'A' });
  });

  it('while the request of the deletion is on its way, also when its answer is lost', async () => {
    const { server, d, undo } = await deleted(false);
    server.online = true;
    server.loseAnswers = 1;
    const run = d.dispatcher.run();
    await d.does(undo);
    await run;
    d.clock.now += 600_000;
    await d.dispatcher.run();
    expect(what(server)).toEqual(['delete A', 'delete A', 'undo op-2']);
    expect(await d.names()).toEqual(['A', 'B']);
  });

  it('a refused deletion takes its undo with it: the folder was never gone', async () => {
    const { server, d, undo, before } = await deleted(false);
    await d.does(undo);
    server.online = true;
    server.failWith = [apiError(403, 'scope_required')];
    await d.dispatcher.run();
    expect(what(server)).toEqual(['delete A']);
    expect(same(await d.store.listUserFolders())).toEqual(same(before));
    expect(d.results.filter((r) => r.type === 'refused').map((r) => r.op.kind)).toEqual(['delete']); // and nobody is told that the Undo failed
    expect(await d.store.listFolderOps()).toEqual([]);
  });

  it('the name is in use meanwhile: "(2)" here and there; a message put elsewhere since stays there', async () => {
    const { server, d, undo } = await deleted(true);
    await d.does(create('N', 'a'));
    await d.does(operation(place('B', 'm1')));
    await d.does(undo);
    expect(await d.names()).toEqual(['A (2)', 'B', 'a']);
    expect(d.places()).toEqual({ m1: 'B' });
    await d.dispatcher.run();
    expect(await d.names()).toEqual(['A (2)', 'B', 'a']);
    expect(d.places()).toEqual({ m1: 'B' });
    expect(server.folder('A')?.name).toBe('A (2)');
  });

  it('another device deleted it first: nothing of this device can bring it back, and that is said', async () => {
    const { server, d, undo } = await deleted(false);
    server.other({ kind: 'delete', folder: 'A' });
    await d.does(undo);
    server.online = true;
    await d.dispatcher.wake();
    expect(await d.names()).toEqual(['B']);
    expect(d.results).toContainEqual(expect.objectContaining({ type: 'refused', code: 'not_found', op: expect.objectContaining({ kind: 'undelete' }) as unknown }));
    // the same once the answer is there
    expect(await d.store.enqueueFolderOp(undo)).toEqual({ refused: 'not_found' });
  });

  it('over 200 folders it is refused at once', async () => {
    const { server, d, undo } = await deleted(true);
    for (let i = 0; i < 199; i++) server.other(create(`X${i}`));
    await d.dispatcher.refresh();
    expect(await d.store.enqueueFolderOp(undo)).toEqual({ refused: 'too_many_folders' });
  });
});

describe('P25.07 row 9: the order', () => {
  it('two devices move folders at the same time: the last write wins on both, none is lost or stands twice', async () => {
    const { server, d } = await world();
    server.other(create('C'));
    const other = await device(server);
    await Promise.all([d.dispatcher.refresh(), other.dispatcher.run()]);
    await d.does({ kind: 'setting', folder: 'A', set: { position: 3 } });
    await other.does({ kind: 'setting', folder: 'A', set: { position: 2 } });
    await d.dispatcher.run();
    await other.dispatcher.run();
    for (const x of [d, other]) {
      await x.dispatcher.refresh();
      expect(await x.names()).toEqual(['B', 'A', 'C']);
    }
  });
});

describe('P25.09: an operation of the history taken back', () => {
  /** m1 and m2 go to A for good; m2 is moved on to B. */
  async function moved() {
    const { server, d } = await world();
    await d.does(operation(place('A', 'm1', 'm2'), add('A', 'x@y.example')));
    await d.does(operation(place('B', 'm2')));
    await d.dispatcher.run();
    server.requests.length = 0;
    d.results.length = 0;
    const undo: FolderOp = { kind: 'undo', folder: 'A', operationId: 'op-1', filter: true };
    return { server, d, undo };
  }

  it('case 9: nothing shows before the answer; then only that operation is gone, and the result counts what is back and what stayed', async () => {
    const { server, d, undo } = await moved();
    await d.does(undo);
    expect([d.places(), sendersOf((await d.folder('A'))?.definition)]).toEqual([{ m1: 'A', m2: 'B' }, ['x@y.example']]);
    await d.dispatcher.run();
    expect([d.places(), sendersOf((await d.folder('A'))?.definition)]).toEqual([{ m2: 'B' }, []]);
    expect(d.results).toMatchObject([{ type: 'done', undone: { back: 1, stayed: 1 } }]);
    expect(what(server)).toEqual(['undo op-1']);
  });

  it('pressed twice it is one entry; a lost answer is asked again under the same key, and the numbers are the same', async () => {
    const { server, d, undo } = await moved();
    expect((await d.does(undo)).id).toBe((await d.does(undo)).id);
    server.loseAnswers = 1;
    await d.dispatcher.run();
    d.clock.now += 60_000;
    await d.dispatcher.run();
    expect(new Set(server.requests.map((r) => r.key)).size).toBe(1);
    expect([server.requests.length, d.results.length]).toEqual([2, 1]);
    expect(d.results[0]).toMatchObject({ undone: { back: 1, stayed: 1 } });
  });

  it('the sync that brings the new places before the answer changes no number', async () => {
    const { server, d, undo } = await moved();
    await d.does(undo);
    const apply = server.undoFolderOperation;
    server.undoFolderOperation = async (o) => {
      const answer = await apply(o);
      // what the feed does with a new place: the server's part is written at once
      await d.store.settleFolderOp('another', { type: 'done', placements: answer.placements });
      return answer;
    };
    await d.dispatcher.run();
    expect(d.results).toMatchObject([{ undone: { back: 1, stayed: 1 } }]);
  });

  it('one that left the history is refused, and nothing here changes', async () => {
    const { server, d, undo } = await moved();
    server.prune(server.log.length);
    await d.does(undo);
    await d.dispatcher.run();
    expect(d.results).toMatchObject([{ type: 'refused', code: 'not_found' }]);
    expect([d.places(), await d.store.listFolderOps()]).toEqual([{ m1: 'A', m2: 'B' }, []]);
  });
});

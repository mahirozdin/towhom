// SPDX-License-Identifier: AGPL-3.0-only
// P26.05 acceptance (docs/development/folders/p26-primary-strip-drag.md, rows 1–16): a move and the answer to its question leave as
// one operation, its undo shows the state without it whether it was sent or not, and what the server refuses is back where it was.
// Expected places and filters of the moves come from the scenario file of the contract, not from the code.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Change, UserFolder } from '../src/generated/api';
import { parseDefinition } from '../src/store/folderFilter';
import { type FolderState, type Operation, replay } from '../src/store/folderOperations';
import { MIGRATIONS, migrate } from '../src/store/migrations';
import { type FolderOp, type FolderPatch, foldersOf } from '../src/store/userFolders';
import { createUserFolderSource } from '../src/sync/userFolders';
import { ACC } from './app-support';
import { EMPTY, FakeFolderServer, add, apiError, callerOf, device, filterOf, operation, place, sendersOf } from './folder-support';
import { account, containsText, fileBytes, folder, memDb, message } from './store-support';

const S = 'ayse@firma.example';
const T = '2026-12-29T09:20:00Z';
type Device = Awaited<ReturnType<typeof device>>;
const close = (from: string, value: string, ...release: string[]): FolderPatch => ({ close: { folder: from, sender: { kind: 'address', value }, release } });
const create = (id: string, pinned = false): FolderOp => ({ kind: 'create', folder: id, name: id, pinned });
const row = (id: string, over: Partial<UserFolder> = {}): UserFolder =>
  ({ folder_id: id, name: id, icon: 'folder', color: 0, definition: EMPTY, position: 1, notify: false, revision: 1, ...over });
const what = (server: FakeFolderServer) => server.requests.map((r) => r.what);

let seq = 0;
/** The feed tells a device where messages are now. */
async function feed(d: Device, server: FakeFolderServer, ids: readonly string[]): Promise<void> {
  const change: Change = {
    seq: ++seq, event_id: `f${seq}`, kind: 'placements.updated', entity_id: ACC, entity_revision: 1, fields: [],
    placements: ids.map((message_id) => {
      const placement = server.state.placements.get(message_id);
      return { message_id, ...(placement === undefined ? {} : { placement }) };
    }),
  };
  await d.store.applyChangePage(ACC, { changes: [change], next_cursor: `c${seq}`, has_more: false });
}

async function mailbox(d: Device, ids: readonly string[]): Promise<void> {
  await d.store.upsertAccount(account(ACC));
  await d.store.upsertFolders(ACC, [folder('inbox', 'INBOX', 'inbox')]);
  await d.store.upsertMessages(ACC, ids.map((id) => message(id, '2026-12-01T10:00:00Z', ['inbox'])));
  await d.store.setCursor(ACC, 'c0', '2026-12-29T09:00:00Z');
}
const MAIL = ['m1', 'm2', 'm3', 'm4'];

/** Folders A (takes S), B and C on the server and one device with four messages. */
async function world() {
  const server = new FakeFolderServer();
  for (const id of ['A', 'B', 'C']) server.other(create(id));
  server.other(operation(add('A', S)));
  const d = await device(server);
  await mailbox(d, MAIL);
  await d.dispatcher.run();
  server.requests.length = 0;
  d.results.length = 0;
  return { server, d };
}
const filters = async (d: Device) => Object.fromEntries((await d.store.listUserFolders()).map((f) => [f.folderId, sendersOf(f.definition)]));
const PERMANENT = [place('B', 'm1'), add('B', S), close('A', S)];
/** A move with the undo the screen gets for it. */
async function moves(d: Device, changes: readonly FolderPatch[], held = false) {
  const { id, undo } = await d.does(operation(...changes), held);
  if (!undo) throw new Error('no way back');
  return { id, undo };
}

describe('the held move', () => {
  it('stands here at once and is not sent; the answer makes one request of both', async () => {
    const { server, d } = await world();
    const { id } = await moves(d, [place('B', 'm1')], true);
    expect(d.places()).toEqual({ m1: 'B' });
    await d.dispatcher.wake();
    d.clock.now += 600_000;
    await d.dispatcher.run();
    expect(server.requests).toEqual([]);
    expect(await d.store.listFolderOps()).toMatchObject([{ id, state: 'held' }]);
    const answered = await d.store.answerFolderOp(id, PERMANENT);
    expect(answered).toMatchObject({ id, notPinned: [], undo: { kind: 'revert', of: id } });
    expect(await filters(d)).toEqual({ A: [], B: [S], C: [] });
    await d.dispatcher.run();
    expect(server.requests.map((r) => r.body)).toEqual([{ changes: PERMANENT }]);
    expect(await d.store.listFolderOps()).toEqual([]);
  });

  it('left alone it is "only this message"', async () => {
    const { server, d } = await world();
    const { id } = await moves(d, [place('B', 'm1')], true);
    expect((await d.store.answerFolderOp(id)).refused).toBeUndefined();
    await d.dispatcher.run();
    expect(server.requests.map((r) => r.body)).toEqual([{ changes: [place('B', 'm1')] }]);
    expect(await d.store.answerFolderOp(id, PERMANENT)).toEqual({ refused: 'not_held' });
    expect(await filters(d)).toEqual({ A: [S], B: [], C: [] });
  });

  it.each<[string, (d: Device) => Promise<unknown>]>([
    ['another move', (d) => d.does(operation(place('C', 'm2')), true)],
    ['a change of a folder', (d) => d.does({ kind: 'setting', folder: 'C', set: { notify: true } })],
    ['the next start of the app', (d) => d.restart()],
  ])('is sent when %s comes first', async (_, next) => {
    const { server, d } = await world();
    const { id } = await moves(d, [place('B', 'm1')], true);
    await next(d);
    await d.dispatcher.run();
    expect(server.requests[0]?.body).toEqual({ changes: [place('B', 'm1')] });
    expect((await d.store.listFolderOps()).filter((q) => q.id === id)).toEqual([]);
    expect(d.places()).toMatchObject({ m1: 'B' });
  });

  it('something refused at once leaves it held', async () => {
    const { d } = await world();
    const { id } = await moves(d, [place('B', 'm1')], true);
    expect(await d.store.enqueueFolderOp({ kind: 'create', folder: 'X', name: 'a' })).toEqual({ refused: 'name_in_use' });
    expect(await d.store.listFolderOps()).toMatchObject([{ id, state: 'held' }]);
  });

  it('through the source: each step asks to send', async () => {
    const { d } = await world();
    let asked = 0;
    const source = createUserFolderSource(callerOf(d.store), () => { asked++; });
    const held = await source.hold([place('B', 'm1')]);
    if (held.refused !== undefined) throw new Error(held.refused);
    expect(asked).toBe(1);
    expect(await d.store.listFolderOps()).toMatchObject([{ state: 'held' }]);
    await source.answer(held.id);
    expect(asked).toBe(2);
    expect(await d.store.listFolderOps()).toMatchObject([{ state: 'queued' }]);
  });
});

describe('the rows of the task', () => {
  it('1: offline a move counts at once; online there is exactly one request', async () => {
    const { server, d } = await world();
    server.online = false;
    await moves(d, [place('A', 'm1')]);
    expect(d.places()).toEqual({ m1: 'A' });
    await d.dispatcher.run();
    expect(server.requests).toEqual([]);
    server.online = true;
    await d.dispatcher.wake();
    await d.dispatcher.wake();
    expect(what(server)).toEqual(['operation']);
  });

  it('2: an offline permanent move outlives the app and is one request; filters and place are right all the time', async () => {
    const { server, d } = await world();
    server.online = false;
    const { id } = await moves(d, [place('B', 'm1')], true);
    await d.store.answerFolderOp(id, PERMANENT);
    const right = async () => expect([d.places(), await filters(d)]).toEqual([{ m1: 'B' }, { A: [], B: [S], C: [] }]);
    await right();
    await d.dispatcher.run();
    await d.restart();
    await right();
    server.online = true;
    await d.dispatcher.wake();
    await right();
    expect(server.requests.map((r) => r.body)).toEqual([{ changes: PERMANENT }]);
  });

  it('3: a lost answer: the same key, one operation on the server', async () => {
    const { server, d } = await world();
    const before = server.log.length;
    await moves(d, PERMANENT);
    server.loseAnswers = 1;
    await d.dispatcher.run();
    await d.restart();
    await d.dispatcher.wake();
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]).toEqual(server.requests[0]);
    expect(server.log).toHaveLength(before + 1);
  });

  it('4 (10d): B is deleted elsewhere: refused whole, the message is back, and the result names the folder that is gone', async () => {
    const { server, d } = await world();
    server.online = false;
    await moves(d, PERMANENT);
    server.other({ kind: 'delete', folder: 'B' });
    server.online = true;
    await d.dispatcher.wake();
    expect(d.places()).toEqual({});
    expect(await filters(d)).toEqual({ A: [S], C: [] });
    expect(d.results).toMatchObject([{ type: 'refused', code: 'folder_not_found', target: 'B', back: 1, dropped: [] }]);
  });

  it('4: a refused move does not say that a message is back which a later move took elsewhere', async () => {
    const { server, d } = await world();
    server.online = false;
    await moves(d, [place('B', 'm1', 'm2')]);
    await moves(d, [place('C', 'm1')]);
    server.other({ kind: 'delete', folder: 'B' });
    server.online = true;
    await d.dispatcher.wake();
    expect(d.results[0]).toMatchObject({ type: 'refused', back: 1 });
    expect(d.places()).toEqual({ m1: 'C' });
  });

  it('5 (10c): two devices move one message: the last one at the server counts on both', async () => {
    const { server, d } = await world();
    const e = await device(server);
    await mailbox(e, MAIL);
    await e.dispatcher.run();
    await moves(d, [place('B', 'm1')]);
    await moves(e, [place('C', 'm1')]);
    await d.dispatcher.run();
    await e.dispatcher.run();
    await feed(d, server, MAIL);
    await feed(e, server, MAIL);
    expect([d.places(), e.places()]).toEqual([{ m1: 'C' }, { m1: 'C' }]);
    // the undo of the first leaves it there, at once and at the server
    const { undo } = await moves(d, [place('B', 'm2')]);
    await d.dispatcher.run();
    server.other(operation(place('C', 'm2')));
    await feed(d, server, MAIL);
    server.online = false;
    await d.does(undo);
    expect(d.places()).toEqual({ m1: 'C', m2: 'C' });
  });

  it('6 (10a): two devices add different senders: both have both', async () => {
    const { server, d } = await world();
    const e = await device(server);
    await e.dispatcher.run();
    await moves(d, [place('B', 'm1'), add('B', 'a@a.example')]);
    await moves(e, [add('B', 'b@b.example')]);
    await d.dispatcher.run();
    await e.dispatcher.run();
    await d.dispatcher.refresh();
    for (const x of [d, e]) expect(sendersOf((await x.folder('B'))?.definition)).toEqual(['a@a.example', 'b@b.example']);
  });

  it('9 (11a): messages from three places are back in their own places', async () => {
    const { server, d } = await world();
    await d.does(operation(place('A', 'm1'), place('primary', 'm2'), place('C', 'm3')));
    await d.dispatcher.run();
    const before = d.places();
    const { undo } = await moves(d, [place('B', ...MAIL)]);
    await d.dispatcher.run();
    expect(d.places()).toEqual({ m1: 'B', m2: 'B', m3: 'B', m4: 'B' });
    await d.does(undo);
    expect(d.places()).toEqual(before);
    await d.dispatcher.run();
    expect(d.places()).toEqual(before);
    expect(Object.fromEntries(server.state.placements)).toEqual(before);
  });

  it('10: a clock that is three hours ahead: the time of the server counts, also for the undo', async () => {
    const { server, d } = await world();
    const ahead = '2026-12-29T12:20:00Z';
    const { undo } = await moves(d, [place('B', 'm1'), { add: { folder: 'B', sender: { kind: 'address', value: S }, after: ahead } }, { close: { folder: 'A', sender: { kind: 'address', value: S }, at: ahead, release: [] } }]);
    expect((await d.folder('B'))?.definition).toContain(ahead);
    await d.dispatcher.run();
    expect(JSON.parse((await d.folder('B'))?.definition ?? '')).toMatchObject({ senders: [{ value: S, after: T }] });
    expect(JSON.parse((await d.folder('A'))?.definition ?? '')).toMatchObject({ senders: [{ value: S, before: T }] });
    server.online = false;
    await d.does(undo);
    expect([(await d.folder('A'))?.definition, (await d.folder('B'))?.definition]).toEqual([filterOf(S), EMPTY]);
  });

  it('11: one message twice in a selection is one placement', async () => {
    const { server, d } = await world();
    await moves(d, [place('B', 'm1', 'm2', 'm1')]);
    await d.dispatcher.run();
    expect(server.requests.map((r) => r.body)).toEqual([{ changes: [place('B', 'm1', 'm2')] }]);
  });

  it('12: a message that is gone is left out; when it was the only one, the operation goes', async () => {
    const { server, d } = await world();
    server.online = false;
    await moves(d, [place('B', 'm1', 'm2')]);
    await moves(d, [place('C', 'm3')]);
    server.gone.add('m1').add('m3');
    server.online = true;
    await d.dispatcher.wake();
    expect(d.results).toMatchObject([{ type: 'done', skipped: ['m1'] }, { type: 'refused', code: 'messages_not_found' }]);
    expect(d.places()).toMatchObject({ m2: 'B' });
    expect(d.places()).not.toHaveProperty('m3');
    expect(await d.store.listFolderOps()).toEqual([]);
  });

  it('13: the filter became full on another device: refused whole', async () => {
    const { server, d } = await world();
    server.online = false;
    await moves(d, PERMANENT);
    server.other({ kind: 'filter', folder: 'B', base: EMPTY, definition: filterOf(...Array.from({ length: 500 }, (_, i) => `s${i}@viele.example`)) });
    server.online = true;
    await d.dispatcher.wake();
    expect(d.results).toMatchObject([{ type: 'refused', code: 'too_many_senders', target: 'B', back: 1 }]);
    expect(d.places()).toEqual({});
    expect((await filters(d)).A).toEqual([S]);
  });

  it('14: the session ended with two waiting: both are sent once after the next sign-in', async () => {
    const { server, d } = await world();
    await moves(d, [place('A', 'm1')]);
    await moves(d, [place('B', 'm2')]);
    server.failWith = [apiError(401, 'unauthorized', 'Sign in again')];
    await d.dispatcher.run();
    expect(d.results).toEqual([]);
    expect(await d.store.listFolderOps()).toMatchObject([{ state: 'queued', attempts: 0 }, { state: 'queued' }]);
    server.requests.length = 0;
    await d.restart();
    await d.dispatcher.wake();
    expect(server.requests.map((r) => r.body)).toEqual([{ changes: [place('A', 'm1')] }, { changes: [place('B', 'm2')] }]);
    expect(d.places()).toEqual({ m1: 'A', m2: 'B' });
  });

  it('15: a filter of a newer app comes while two wait: kept whole, both count on top; moves work, editing is off', async () => {
    const { server, d } = await world();
    server.online = false;
    await moves(d, [place('B', 'm1'), add('B', S)]);
    const { undo } = await moves(d, [place('B', 'm2')]);
    const newer = JSON.stringify({ ...JSON.parse(filterOf('neu@neu.example')) as object, mood: 'new' });
    server.state = foldersOf(server.state.list.map((f) => (f.folder_id === 'B' ? { ...f, definition: newer, revision: f.revision + 1 } : f)));
    server.online = true;
    server.failWith = [apiError(503, 'provider_unavailable', 'Later', { retryable: true })];
    await d.dispatcher.refresh();
    const now = await d.folder('B');
    expect(JSON.parse(now?.definition ?? '')).toMatchObject({ mood: 'new', senders: [{ value: 'neu@neu.example' }, { value: S }] });
    expect(now?.editable).toBe(false);
    expect(d.places()).toEqual({ m1: 'B', m2: 'B' });
    await d.does(undo);
    await d.dispatcher.wake();
    expect(JSON.parse(server.folder('B')?.definition ?? '')).toMatchObject({ mood: 'new', senders: [{ value: 'neu@neu.example' }, { value: S }] });
    expect(d.places()).toEqual({ m1: 'B' });
  });

  it('16: another device takes the eighth place first: the move counts without the pin', async () => {
    const { server, d } = await world();
    for (let i = 1; i <= 7; i++) server.other(create(`P${i}`, true));
    server.other(create('Q'));
    await d.dispatcher.refresh();
    server.online = false;
    await moves(d, [...PERMANENT, { pin: { folder: 'B' } }]);
    expect((await d.folder('B'))?.pinPosition).toBe(8);
    server.before = () => server.other({ kind: 'setting', folder: 'Q', set: { pinned: true } });
    server.online = true;
    await d.dispatcher.run();
    expect(what(server)).toEqual(['operation']);
    expect(d.results).toMatchObject([{ type: 'done', notPinned: ['B'] }]);
    expect((await d.folder('B'))?.pinPosition).toBeNull();
    expect(d.places()).toEqual({ m1: 'B' });
    expect(await filters(d)).toMatchObject({ A: [], B: [S] });
  });
});

describe('the undo of a move (rows 7 and 8)', () => {
  type Stage = 'held' | 'queued' | 'on its way' | 'after a lost answer' | 'after the answer';
  /** Moves by the filters, then undoes; the requests that went out, and what the user saw before the server knew of the undo. */
  async function undone(stage: Stage) {
    const { server, d } = await world();
    await d.does(operation(place('A', 'm1')));
    await d.dispatcher.run();
    server.requests.length = 0;
    const before = [d.places(), await filters(d)];
    const { undo } = await moves(d, [...PERMANENT.slice(0, 2), close('A', S, 'm1'), { pin: { folder: 'B' } }], stage === 'held');
    if (stage === 'held') await d.dispatcher.run();
    if (stage === 'after the answer') await d.dispatcher.run();
    if (stage === 'after a lost answer') {
      server.loseAnswers = 1;
      await d.dispatcher.run();
      await feed(d, server, MAIL); // the server had it: the feed says so before the answer does
      await d.store.applyUserFolders((await server.listUserFolders({})).folders);
      expect(d.places()).toEqual({ m1: 'B' });
    }
    if (stage === 'on its way') {
      let shown: unknown;
      server.before = (r) => {
        if (r.what === 'operation') shown = d.does(undo).then(async () => [d.places(), await filters(d)]);
      };
      await d.dispatcher.run();
      expect(await shown).toEqual(before);
    } else {
      await d.does(undo);
      expect([d.places(), await filters(d)]).toEqual(before);
    }
    expect((await d.folder('B'))?.pinPosition).toBeNull();
    if (stage !== 'queued') await d.restart(); // what waits outlives the page
    expect([d.places(), await filters(d)]).toEqual(before);
    await d.dispatcher.wake();
    expect([d.places(), await filters(d)]).toEqual(before);
    expect(Object.fromEntries(server.state.placements)).toEqual(before[0]);
    expect(server.folder('B')?.pin_position).toBeUndefined();
    expect(await d.store.listFolderOps()).toEqual([]);
    expect((await d.store.enqueueFolderOp(undo)).refused).toBe('not_found'); // pressed once more
    return what(server).map((w) => w.split(' ')[0]);
  }

  it.each<[Stage, string[]]>([
    ['held', []],
    ['queued', []],
    ['on its way', ['operation', 'undo']],
    ['after a lost answer', ['operation', 'operation', 'undo']],
    ['after the answer', ['operation', 'undo']],
  ])('%s', async (stage, requests) => expect(await undone(stage)).toEqual(requests));

  it('pressed twice while it waits it is one', async () => {
    const { server, d } = await world();
    const { undo } = await moves(d, PERMANENT);
    await d.dispatcher.run();
    server.online = false;
    const one = await d.does(undo);
    expect((await d.does(undo)).id).toBe(one.id);
    expect(await d.store.listFolderOps()).toHaveLength(1);
  });

  it('says how many messages it brought back, and which stayed', async () => {
    const { d } = await world();
    const { undo } = await moves(d, [place('B', 'm1', 'm2')]);
    await moves(d, [place('C', 'm2')]);
    await d.dispatcher.run();
    d.results.length = 0;
    await d.does(undo);
    await d.dispatcher.run();
    expect(d.results).toMatchObject([{ type: 'done', undone: { back: 1, stayed: 1 } }]);
  });

  it('a refused operation takes its undo with it', async () => {
    const { server, d } = await world();
    const { undo } = await moves(d, PERMANENT);
    server.failWith = [apiError(500, 'internal', 'Internal error', { retryable: true })]; // it may have been done
    await d.dispatcher.run();
    await d.does(undo);
    expect(await d.store.listFolderOps()).toMatchObject([{ state: 'sending' }, { op: { kind: 'revert' } }]);
    server.failWith = [apiError(422, 'invalid_policy', 'too_large')];
    await d.dispatcher.wake();
    expect(d.results).toMatchObject([{ type: 'refused', dropped: [{ kind: 'revert' }] }]);
    expect(d.places()).toEqual({});
    expect(await filters(d)).toEqual({ A: [S], B: [], C: [] });
    expect(await d.store.listFolderOps()).toEqual([]);
  });

  it('a refused undo leaves the move', async () => {
    const { server, d } = await world();
    const { undo } = await moves(d, PERMANENT);
    await d.dispatcher.run();
    await d.does(undo);
    server.failWith = [apiError(404, 'not_found', 'Not found')];
    await d.dispatcher.run();
    expect(d.places()).toEqual({ m1: 'B' });
    expect(await filters(d)).toEqual({ A: [], B: [S], C: [] });
    expect(d.results.at(-1)).toMatchObject({ type: 'refused', op: { kind: 'revert' }, target: 'B', code: 'not_found' });
  });

  it('a pin the user pressed after the move stays', async () => {
    const { server, d } = await world();
    const { undo } = await moves(d, [place('B', 'm1'), { pin: { folder: 'B' } }]);
    await d.does({ kind: 'setting', folder: 'B', set: { pinned: false } });
    await d.does({ kind: 'setting', folder: 'B', set: { pinned: true } });
    await d.dispatcher.run();
    server.online = false;
    await d.does(undo);
    expect((await d.folder('B'))?.pinPosition).toBe(1);
  });

  it('a pin that a later move wanted too goes with the last of them', async () => {
    const { server, d } = await world();
    const pin = { pin: { folder: 'B' } };
    const [first, second] = [await moves(d, [place('B', 'm1'), pin]), await moves(d, [place('B', 'm2'), pin])];
    await d.dispatcher.run();
    await d.does(first.undo);
    expect((await d.folder('B'))?.pinPosition).toBe(1);
    await d.dispatcher.run();
    expect((await d.folder('B'))?.pinPosition).toBe(1);
    server.online = false;
    await d.does(second.undo);
    expect((await d.folder('B'))?.pinPosition).toBeNull();
    server.online = true;
    await d.dispatcher.wake();
    expect(server.folder('B')?.pin_position).toBeUndefined();
  });

  it('what is kept of sent operations stays small; an older one is no longer undone from here', async () => {
    const { d } = await world();
    const first = await moves(d, [place('B', 'm1')]);
    for (let i = 0; i < 20; i++) await moves(d, [place(i % 2 === 0 ? 'A' : 'C', 'm2')]);
    const last = await moves(d, [place('B', 'm1')]);
    await d.dispatcher.run();
    expect((await d.store.enqueueFolderOp(first.undo)).refused).toBe('not_found');
    await d.does(last.undo);
    expect(d.places()).toEqual({ m1: 'B', m2: 'C' });
  });

  it('random operations, undos, lost answers and restarts equal the state without the undone ones', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      let n = seed * 7919;
      const random = (max: number) => {
        n = (n * 1103515245 + 12345) % 2147483648;
        return Math.floor(n / 65536) % max;
      };
      const pick = <T>(xs: readonly T[]) => xs[random(xs.length)] as T;
      const { server, d } = await world();
      const start: FolderState = {
        folders: new Map(['A', 'B', 'C'].map((id) => [id, { definition: parseDefinition(server.folder(id)?.definition ?? '').definition, pausedAt: null }])),
        placements: new Map(), pins: [],
      };
      const done: { operation: Operation; undo: FolderOp; undone: boolean }[] = [];
      const check = async (at: string) => {
        const want = replay(start, done.filter((o) => !o.undone).map((o) => o.operation));
        const list = await d.store.listUserFolders();
        expect({
          places: d.places(), filters: Object.fromEntries(list.map((f) => [f.folderId, JSON.parse(f.definition)])), pins: list.filter((f) => f.pinPosition !== null).map((f) => f.folderId),
        }, `seed ${seed}, ${at}`).toEqual({
          places: Object.fromEntries(want.placements), filters: Object.fromEntries([...want.folders].map(([id, f]) => [id, f.definition])), pins: want.pins.map((p) => p.folder).sort(),
        });
      };
      for (let step = 0; step < 14; step++) {
        const kind = random(10);
        if (kind < 4) {
          const [to, from, who] = [pick(['A', 'B', 'C', 'primary']), pick(['A', 'B', 'C']), pick([S, 'b@b.example', 'c@c.example'])];
          const changes = [
            place(to, ...new Set([pick(MAIL), pick(MAIL)])),
            ...(to !== 'primary' && random(2) === 0 ? [add(to, who)] : []),
            ...(from !== to && random(2) === 0 ? [close(from, who, pick(MAIL))] : []),
            ...(to !== 'primary' && random(4) === 0 ? [{ pin: { folder: to } }] : []),
          ];
          const { undo } = await moves(d, changes, random(3) === 0);
          done.push({ operation: { id: `o${done.length}`, changes }, undo, undone: false });
        } else if (kind < 7) {
          const left = done.filter((o) => !o.undone);
          if (left.length === 0) continue;
          const own = pick(left);
          await d.does(own.undo);
          own.undone = true;
        } else if (kind === 7) {
          server.online = random(3) > 0;
          server.loseAnswers = random(2);
          await d.dispatcher.wake();
          server.online = true;
        } else if (kind === 8) {
          await feed(d, server, MAIL);
          await d.store.applyUserFolders((await server.listUserFolders({})).folders);
        } else await d.restart();
        await check(`step ${step} (${kind})`);
      }
      server.loseAnswers = 0;
      await d.restart();
      await d.dispatcher.wake();
      await feed(d, server, MAIL);
      await check('the end');
      expect(await d.store.listFolderOps()).toEqual([]);
    }
  }, 60_000);
});

// ── The operations of the contract ─────────────────────────────────────────────────────────────────────────────────

interface Seen { placed: Record<string, string>; pinned: string[]; filters: Record<string, unknown> }
interface Scenario {
  name: string; folders: Record<string, { definition: unknown; paused_at?: string }>; messages: Record<string, { received_at: string }>; before: Seen;
  steps: { operation?: { id: string; changes: FolderPatch[] }; undo?: string; after: Seen }[];
}
const { cases } = JSON.parse(readFileSync(new URL('../../../contracts/folder-schema/examples/scenarios.v1.json', import.meta.url), 'utf8')) as { cases: Scenario[] };
const PATCHES = ['place', 'add', 'close', 'pause', 'resume', 'pin'];
const undoable = cases.filter((c) => c.steps.some((s) => s.undo !== undefined)
  && c.steps.every((s) => s.undo !== undefined || s.operation?.changes.every((x) => PATCHES.includes(Object.keys(x)[0] ?? ''))));

describe('a deleted pinned folder taken back (P26.19)', () => {
  const pins = async (d: Device) => (await d.store.listUserFolders()).filter((f) => f.pinPosition !== null).sort((a, b) => Number(a.pinPosition) - Number(b.pinPosition)).map((f) => f.folderId);
  async function pinnedWorld(n = 4) {
    const server = new FakeFolderServer();
    const ids = Array.from({ length: n }, (_, i) => String.fromCharCode(65 + i));
    for (const id of ids) server.other(create(id, true));
    server.other(create('X'));
    const d = await device(server);
    await d.dispatcher.run();
    server.requests.length = 0;
    return { server, d, ids };
  }
  const requests = (server: FakeFolderServer) => server.requests.map((r) => [r.what.replace(/^undo .*/, 'undo'), r.body]);

  it('2: offline, then online: delete, undo, setting; the place is the same here all the time and on the server', async () => {
    const { server, d, ids } = await pinnedWorld();
    server.online = false;
    const { undo } = await d.does({ kind: 'delete', folder: 'B' });
    await d.does(undo as FolderOp);
    expect(await pins(d)).toEqual(ids);
    await d.restart();
    server.online = true;
    const shown: string[] = [];
    server.before = () => void pins(d).then((p) => shown.push(p.join('')));
    await d.dispatcher.wake();
    expect(requests(server)).toEqual([['delete B', null], ['undo', null], ['update B', { pin_position: 2 }]]);
    expect([server.state.pins, await pins(d), await d.store.listFolderOps()]).toEqual([ids, ids, []]);
    expect(new Set(shown)).toEqual(new Set(['ABCD']));
  });

  it('a list read between the undo and the setting moves nothing', async () => {
    const { server, d, ids } = await pinnedWorld();
    const { undo } = await d.does({ kind: 'delete', folder: 'B' });
    await d.dispatcher.run();
    await d.does(undo as FolderOp);
    const send = server.updateUserFolder;
    server.updateUserFolder = () => { server.updateUserFolder = send; return Promise.reject(new TypeError('connection reset')); };
    await d.dispatcher.run();
    expect(server.state.pins).toEqual(['A', 'C', 'D', 'B']);
    await d.store.applyUserFolders((await server.listUserFolders({})).folders);
    expect(await pins(d)).toEqual(ids);
  });

  it('5: another device took the last place first: it is back without a pin, and no request for a place follows', async () => {
    const { server, d } = await pinnedWorld(8);
    const { undo } = await d.does({ kind: 'delete', folder: 'B' });
    await d.dispatcher.run();
    server.other({ kind: 'setting', folder: 'X', set: { pinned: true } });
    await d.does(undo as FolderOp);
    await d.dispatcher.run();
    expect(requests(server).map(([w]) => w)).toEqual(['delete B', 'undo']);
    expect(await d.store.listFolderOps()).toEqual([]);
    expect((await d.folder('B'))?.pinPosition).toBeNull();
    expect(d.results.filter((r) => r.type === 'refused')).toEqual([]);
  });

  it('8: a refused undo takes the place with it: one result', async () => {
    const { server, d } = await pinnedWorld();
    const { undo } = await d.does({ kind: 'delete', folder: 'B' });
    await d.dispatcher.run();
    await d.does(undo as FolderOp);
    server.failWith = [apiError(422, 'invalid_policy', 'too_many_folders')];
    await d.dispatcher.run();
    expect(requests(server).map(([w]) => w)).toEqual(['delete B', 'undo']);
    expect(d.results.filter((r) => r.type === 'refused')).toMatchObject([{ code: 'too_many_folders', op: { kind: 'undelete' } }]);
    expect([await d.store.listFolderOps(), await pins(d)]).toEqual([[], ['A', 'C', 'D']]);
  });
});

describe('the undos of the contract', () => {
  it('are most of the table', () => expect(undoable.length).toBeGreaterThan(50));

  it.each(undoable.flatMap((c) => [[c.name, 'nothing was sent', c], [c.name, 'all was sent, then no connection', c]] as const))('%s, %s', async (_, how, c) => {
    const server = new FakeFolderServer();
    // the file has mail that comes after T, and changes with later times
    server.now = '2027-12-29T09:20:00Z';
    server.state = { ...foldersOf(Object.entries(c.folders).map(([id, f], i) => {
      const pin = c.before.pinned.indexOf(id);
      return row(id, { definition: JSON.stringify(f.definition), position: i + 1, ...(f.paused_at === undefined ? {} : { paused_at: f.paused_at }), ...(pin < 0 ? {} : { pin_position: pin + 1 }) });
    })), placements: new Map(Object.entries(c.before.placed)) };
    const d = await device(server);
    await mailbox(d, Object.keys(c.messages));
    await feed(d, server, Object.keys(c.messages));
    await d.dispatcher.run();
    const undos = new Map<string, FolderOp>();
    const seen = async (): Promise<Seen> => {
      const list = await d.store.listUserFolders();
      return {
        placed: d.places(), pinned: list.filter((f) => f.pinPosition !== null).sort((a, b) => Number(a.pinPosition) - Number(b.pinPosition)).map((f) => f.folderId),
        filters: Object.fromEntries(list.map((f) => [f.folderId, JSON.parse(f.definition)])),
      };
    };
    const want = ({ placed, pinned, filters: f }: Seen) => ({ placed, pinned, filters: f });
    expect(await seen()).toEqual(want(c.before));
    for (const step of c.steps) {
      if (step.operation) {
        undos.set(step.operation.id, (await moves(d, step.operation.changes)).undo);
        if (how !== 'nothing was sent') await d.dispatcher.run();
      } else {
        server.online = false;
        const undo = undos.get(step.undo ?? '');
        if (undo) await d.does(undo);
      }
      expect(await seen()).toEqual(want(step.after));
    }
    server.online = true;
    await d.dispatcher.wake();
    expect(await seen()).toEqual(want(c.steps.at(-1)?.after as Seen));
    if (how === 'nothing was sent' && c.steps.length === 2) expect(server.requests).toEqual([]);
  });
});

describe('the table of the queue', () => {
  afterEach(() => vi.restoreAllMocks());

  it('an older store keeps what waits, as work the server may know', async () => {
    const db = await memDb();
    migrate(db, MIGRATIONS.slice(0, 26));
    db.exec("INSERT INTO pending_folder_ops (seq, op_key, op, conflict, attempts) VALUES (1, 'k', X'00', 0, 2)");
    expect(migrate(db)).toEqual({ from: 26, to: MIGRATIONS.length });
    expect(db.selectArrays('SELECT seq, op_key, attempts, state FROM pending_folder_ops')).toEqual([[1, 'k', 2, 'sending']]);
  });

  it('no address and no name of a folder is in a line of the console, in an error or readable in the file; nothing is in the outbox', async () => {
    const said: unknown[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a) => { said.push(...a); });
    const { server, d } = await world();
    await d.does({ kind: 'setting', folder: 'B', set: { name: 'Mahrem' } });
    const { undo } = await moves(d, [place('B', 'm1'), add('B', 'kanarya@ortulu.example')]);
    await d.dispatcher.run();
    await d.does(undo);
    const { id } = await moves(d, [place('B', 'm2')], true);
    server.failWith = [apiError(404, 'not_found', 'Not found')];
    await d.dispatcher.run();
    const errors = await Promise.all([
      d.store.answerFolderOp(id, [place('nowhere', 'm2'), add('nowhere', 'kanarya@ortulu.example')]), d.store.enqueueFolderOp({ ...undo, of: 'x' } as FolderOp),
    ]);
    expect(errors).toEqual([{ refused: 'folder_not_found' }, { refused: 'not_found' }]);
    expect(d.places()).toEqual({ m1: 'B' }); // the held move was refused whole
    const { code } = d.results.at(-1) as { code: string };
    expect(JSON.stringify([said.map(String), errors, code])).not.toMatch(/kanarya|ortulu|Mahrem/);
    const bytes = await fileBytes(d.db);
    for (const text of ['kanarya', 'ortulu', 'Mahrem']) expect(containsText(bytes, text), text).toBe(false);
    expect(await d.store.listActions()).toEqual([]);
  });
});

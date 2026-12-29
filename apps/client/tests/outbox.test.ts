// SPDX-License-Identifier: AGPL-3.0-only
// P6.05 acceptance: outbox and optimistic projection (blueprint §8.4, docs/architecture/sync.md#offline-commands-optimistic-state-and-conflicts).
// An action and its optimistic projection commit in one local transaction; actions are desired state (never toggles),
// sent in per-account order with one idempotency key per action; API acceptance is not provider confirmation;
// a reconciled base replaces the overlay; read/star follow the last accepted explicit intent, per field; move/delete
// conflicts resolve to provider truth and roll back visibly with a retry option. Property runs drive random actions,
// delivery faults, other-device changes, syncs and crashes against an independent oracle of the projection.
import { describe, expect, it } from 'vitest';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore, type KeyStore } from '../src/store/keyStore';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import { assertTransition, OutboxError, TRANSITIONS, type LocalAction, type LocalActionState } from '../src/store/outboxApply';
import type { LocalProfile } from '../src/store/profile';
import { SyncEngine, storeClientSyncStore } from '../src/sync/engine';
import { OutboxDispatcher, storeClientOutboxStore, type OutboxApi } from '../src/sync/outbox';
import { ApiError, type MailActionKind } from '../src/generated/api';
import { SessionUnavailableError } from '../src/sync/network';
import { memDb, wrapDb, type MemDb } from './store-support';
import { FakeBackend, int, pick, rng, serverProjection, type Projection } from './sync-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const ACC = 'acc-1';
const ACC2 = 'acc-2';
const T0 = Date.parse('2026-12-01T00:00:00Z');
const NOW = '2026-12-09T10:00:00.000Z';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

/** A store whose statements can be made to fail, and that can be reopened on the same file and keys (crash). */
async function crashable(keyStore: KeyStore = new MemoryKeyStore()) {
  const real = await memDb();
  const fault = { armed: false, after: 0, match: null as RegExp | null };
  const db = wrapDb(real, {
    exec: (sql, opts) => {
      if (fault.armed && sql !== 'ROLLBACK' && (fault.match === null || fault.match.test(sql)) && fault.after-- <= 0) {
        fault.armed = false;
        throw new Error('injected crash');
      }
      return opts ? real.exec(sql, opts) : real.exec(sql);
    },
    close: () => undefined,
  });
  const store = await LocalStore.open({ db, profile: P, keyStore });
  return { real, db, store, fault, keyStore, reopen: () => LocalStore.open({ db, profile: P, keyStore }) };
}

function seeded(seed = 11, accountId = ACC) {
  const b = new FakeBackend(accountId, rng(seed));
  if (accountId !== ACC) b.idTag = accountId;
  const inbox = b.addFolder('Gelen Kutusu', 'inbox');
  const archive = b.addFolder('Arşiv', 'archive');
  const trash = b.addFolder('Çöp Kutusu', 'trash');
  const work = b.addFolder('İş/Proje');
  const ms = [0, 1, 2, 3, 4].map((i) => b.createMessage(T0 + i * 60_000, [inbox.folder_id]));
  return { b, inbox, archive, trash, work, ms };
}

const httpError = (status: number, code: ApiError['code'], retryAfterSeconds?: number) =>
  new ApiError({ status, code, message: 'x', retryable: status !== 502 && status !== 504, requestId: undefined, retryAfterSeconds });

const idOf = (ms: readonly { message_id: string }[], i: number) => (ms[i] as { message_id: string }).message_id;

/** What the user sees: every message of the account through the store's read API (overlay applied). */
async function visible(store: LocalStore, accountId = ACC): Promise<Projection['messages']> {
  const rows = await store.listMessages({ accountId, limit: 500 });
  return rows.map((m: StoredMessage) => ({
    id: m.messageId, thread: m.threadId, received: Date.parse(m.receivedAt), size: m.size, flags: m.flags, folders: [...m.folderIds].sort(),
  })).sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The provider base as stored (only the sync engine writes it). */
function base(db: MemDb, accountId = ACC): Projection['messages'] {
  return db.selectArrays(`SELECT id, message_id, thread_id, received_at, size, seen, flagged, answered, draft
    FROM messages WHERE account_id = ? ORDER BY message_id`, [accountId]).map((r) => ({
    id: String(r[1]), thread: String(r[2]), received: Date.parse(String(r[3])), size: Number(r[4]),
    flags: { seen: r[5] === 1, flagged: r[6] === 1, answered: r[7] === 1, draft: r[8] === 1 },
    folders: db.selectArrays('SELECT folder_id FROM message_locations WHERE message = ? ORDER BY folder_id', [Number(r[0])]).map((x) => String(x[0])),
  }));
}

const ACTIVE: readonly LocalActionState[] = ['CREATED', 'QUEUED', 'IN_FLIGHT', 'RETRY_WAIT', 'ACCEPTED'];

/**
 * Independent oracle of §8.4 step 1/4: the base with every active action applied in per-account order, each touching
 * only its own field. Roles come from the stored folders; a move to a folder that no longer exists is provider truth.
 */
function oracle(db: MemDb, actions: LocalAction[], accountId = ACC): Projection['messages'] {
  const folders = db.selectArrays('SELECT folder_id, role FROM folders WHERE account_id = ?', [accountId]).map((r) => [String(r[0]), r[1]] as const);
  const inbox = folders.filter(([, r]) => r === 'inbox').map(([f]) => f);
  const archive = folders.filter(([, r]) => r === 'archive').map(([f]) => f).sort()[0];
  const trash = folders.filter(([, r]) => r === 'trash').map(([f]) => f).sort()[0];
  const junk = folders.filter(([, r]) => r === 'junk').map(([f]) => f);
  const known = new Set(folders.map(([f]) => f));
  return base(db, accountId).map((m) => {
    let { seen, flagged } = m.flags;
    let locs = [...m.folders];
    for (const a of actions.filter((x) => x.accountId === accountId && ACTIVE.includes(x.state)).sort((x, y) => x.seq - y.seq)) {
      if (!a.messageIds.includes(m.id)) continue;
      if (a.kind === 'set_read') seen = a.value === true;
      if (a.kind === 'set_flagged') flagged = a.value === true;
      if (a.kind === 'move' && a.targetFolderId !== null && known.has(a.targetFolderId)) locs = [a.targetFolderId];
      if (a.kind === 'trash') locs = trash === undefined ? [] : [trash];
      if (a.kind === 'archive') {
        // The provider moves the message out of all its folders (P24.05); archived already = nothing to do. No archive
        // folder: it refuses, and until then the message is out of the inbox and Trash.
        const archived = archive !== undefined && locs.includes(archive) && !locs.some((f) => inbox.includes(f) || f === trash || junk.includes(f));
        if (archive === undefined) locs = locs.filter((f) => !inbox.includes(f) && f !== trash);
        else if (!archived) locs = [archive];
      }
    }
    return { ...m, flags: { ...m.flags, seen, flagged }, folders: locs.sort() };
  });
}

async function setup(seed = 11, protocol: 'imap' | 'jmap' = 'imap') {
  const s = seeded(seed);
  s.b.account.protocol = protocol;
  const c = await crashable();
  let t = Date.parse(NOW);
  const clock = { now: () => new Date(t), advance: (ms: number) => { t += ms; } };
  const engine = new SyncEngine({ api: s.b, store: c.store });
  const outbox = new OutboxDispatcher({ api: s.b, store: c.store, now: clock.now, random: () => 0.5 });
  await engine.sync(ACC);
  return { ...s, ...c, engine, outbox, clock };
}

describe('outbox and optimistic projection (P6.05)', () => {
  it('commits the action and its projection in one local transaction; the UI never waits for the network', async () => {
    const { b, real, store, ms, archive, inbox } = await setup();
    const sends = b.received.length;
    const a = await store.enqueueAction({ actionId: uuid(1), accountId: ACC, kind: 'archive', messageIds: [idOf(ms, 0)] }, NOW);
    expect(a).toMatchObject({ state: 'QUEUED', seq: 1, idempotencyKey: uuid(1), baseRevisions: [1] });
    expect(b.received.length).toBe(sends); // nothing was sent
    const m = await store.getMessage(idOf(ms, 0));
    expect(m?.folderIds).toEqual([archive.folder_id]);
    expect(m?.pending).toBe(true);
    expect((await store.listMessages({ accountId: ACC, folderId: inbox.folder_id })).map((x) => x.messageId)).not.toContain(idOf(ms, 0));
    expect((await store.listMessages({ accountId: ACC, folderId: archive.folder_id })).map((x) => x.messageId)).toEqual([idOf(ms, 0)]);
    // the provider base is untouched
    expect(base(real).find((x) => x.id === idOf(ms, 0))?.folders).toEqual([inbox.folder_id]);
  });

  it('a crash in the middle of recording an action leaves neither the outbox row nor the overlay', async () => {
    const { real, store, fault, ms } = await setup();
    for (const match of [/INSERT INTO pending_action_messages/, /INSERT INTO message_overlay/]) {
      Object.assign(fault, { armed: true, after: 0, match });
      await expect(store.enqueueAction({ accountId: ACC, kind: 'set_read', value: true, messageIds: [idOf(ms, 1)] }, NOW)).rejects.toThrow('injected crash');
      expect(Number(real.selectValue('SELECT count(*) FROM pending_actions'))).toBe(0);
      expect(Number(real.selectValue('SELECT count(*) FROM message_overlay'))).toBe(0);
      expect((await store.getMessage(idOf(ms, 1)))?.flags.seen).toBe(false);
    }
  });

  it('actions are desired state, validated against the contract, and an action ID is idempotent per payload', async () => {
    const { store, ms, work } = await setup();
    const n = { actionId: uuid(2), accountId: ACC, kind: 'set_read' as const, value: true, messageIds: [idOf(ms, 0)] };
    await store.enqueueAction(n, NOW);
    await store.enqueueAction({ ...n, actionId: uuid(3) }, NOW); // set_read=true twice stays read (no toggle)
    expect((await store.getMessage(idOf(ms, 0)))?.flags.seen).toBe(true);
    expect((await store.enqueueAction(n, NOW)).seq).toBe(1); // same ID, same payload → the first action
    expect((await store.listActions(ACC)).length).toBe(2);
    await expect(store.enqueueAction({ ...n, value: false }, NOW)).rejects.toThrow('different payload');
    const bad: [string, Parameters<LocalStore['enqueueAction']>[0]][] = [
      ['needs value', { accountId: ACC, kind: 'set_flagged', messageIds: [idOf(ms, 0)] }],
      ['takes no value', { accountId: ACC, kind: 'archive', value: true, messageIds: [idOf(ms, 0)] }],
      ['needs target', { accountId: ACC, kind: 'move', messageIds: [idOf(ms, 0)] }],
      ['unknown target', { accountId: ACC, kind: 'move', targetFolderId: 'nope', messageIds: [idOf(ms, 0)] }],
      ['unknown message', { accountId: ACC, kind: 'trash', messageIds: ['m-missing'] }],
      ['other account', { accountId: ACC2, kind: 'trash', messageIds: [idOf(ms, 0)] }],
      ['duplicate', { accountId: ACC, kind: 'trash', messageIds: [idOf(ms, 0), idOf(ms, 0)] }],
      ['empty', { accountId: ACC, kind: 'trash', messageIds: [] }],
      ['too many', { accountId: ACC, kind: 'trash', messageIds: Array.from({ length: 101 }, (_, i) => `m${i}`) }],
      ['not a uuid', { actionId: 'act-1', accountId: ACC, kind: 'trash', messageIds: [idOf(ms, 0)] }],
    ];
    for (const [why, x] of bad) await expect(store.enqueueAction(x, NOW), why).rejects.toThrow(OutboxError);
    expect((await store.listActions(ACC)).length).toBe(2);
    expect(work.folder_id).toBeTruthy();
  });

  it('follows the §8.4 state machine only', () => {
    expect(() => assertTransition('QUEUED', 'ACCEPTED')).toThrow(OutboxError);
    expect(() => assertTransition('RECONCILED', 'QUEUED')).toThrow(OutboxError);
    expect(() => assertTransition('RETRY_WAIT', 'IN_FLIGHT')).toThrow(OutboxError);
    expect(TRANSITIONS.CREATED).toEqual(['QUEUED']);
    expect(TRANSITIONS.IN_FLIGHT).toEqual(['ACCEPTED', 'RETRY_WAIT', 'CONFLICT', 'FAILED', 'UNKNOWN_OUTCOME']);
    expect(TRANSITIONS.ACCEPTED).toContain('RECONCILED');
  });

  it('sends in per-account order: a waiting retry holds back its account only', async () => {
    const a = seeded(21, ACC);
    const b2 = seeded(22, ACC2);
    const { store } = await crashable();
    await new SyncEngine({ api: a.b, store }).sync(ACC);
    await new SyncEngine({ api: b2.b, store }).sync(ACC2);
    let t = Date.parse(NOW);
    const sent: string[] = [];
    let fail503 = 1;
    const api: OutboxApi = {
      createAction: async (o) => {
        sent.push(`${o.body.account_id}:${o.body.action}`);
        if (o.body.account_id === ACC && fail503-- > 0) {
          throw new (await import('../src/generated/api')).ApiError({ status: 503, code: 'provider_unavailable', message: 'x', retryable: true, requestId: undefined, retryAfterSeconds: 30 });
        }
        return (o.body.account_id === ACC ? a.b : b2.b).createAction(o);
      },
      getOperation: (o) => a.b.getOperation(o),
    };
    const outbox = new OutboxDispatcher({ api, store, now: () => new Date(t), random: () => 0.5 });
    await store.enqueueAction({ accountId: ACC, kind: 'set_read', value: true, messageIds: [idOf(a.ms, 0)] }, NOW);
    await store.enqueueAction({ accountId: ACC, kind: 'set_flagged', value: true, messageIds: [idOf(a.ms, 0)] }, NOW);
    await store.enqueueAction({ accountId: ACC2, kind: 'trash', messageIds: [idOf(b2.ms, 0)] }, NOW);
    await store.enqueueAction({ accountId: ACC2, kind: 'set_read', value: true, messageIds: [idOf(b2.ms, 1)] }, NOW);
    const r1 = await outbox.flush();
    expect(r1).toEqual({ sent: 3, accepted: 2, retrying: 1, rolledBack: 0 });
    expect(sent).toEqual([`${ACC}:set_read`, `${ACC2}:trash`, `${ACC2}:set_read`]);
    const waiting = (await store.listActions(ACC)).map((x) => [x.kind, x.state, x.notBefore]);
    // Retry-After 30 s beats the 1 s backoff
    expect(waiting).toEqual([['set_read', 'RETRY_WAIT', new Date(t + 30_000).toISOString()], ['set_flagged', 'QUEUED', null]]);
    expect((await store.getMessage(idOf(a.ms, 0)))?.flags).toMatchObject({ seen: true, flagged: true }); // still projected
    t += 10_000;
    expect((await outbox.flush()).sent).toBe(0);
    t += 30_000;
    await outbox.flush();
    expect(sent.slice(3)).toEqual([`${ACC}:set_read`, `${ACC}:set_flagged`]);
    expect(a.b.applied.map((x) => x.body.action)).toEqual(['set_read', 'set_flagged']);
  });

  it('a lost response or a crash mid-send resends with the same key and payload: applied exactly once', async () => {
    const { b, store, ms, reopen, clock } = await setup();
    await store.enqueueAction({ actionId: uuid(7), accountId: ACC, kind: 'set_flagged', value: true, messageIds: [idOf(ms, 2)] }, NOW);
    b.actionFaults = { dropAfter: 1 };
    const outbox = new OutboxDispatcher({ api: b, store, now: clock.now, random: () => 0 });
    expect((await outbox.flush()).retrying).toBe(1);
    b.actionFaults = {};
    clock.advance(60_000);
    await outbox.flush();
    expect(b.received.map((x) => x.key)).toEqual([uuid(7), uuid(7)]);
    expect(b.received[0]?.body).toEqual(b.received[1]?.body);
    expect(b.applied.length).toBe(1);
    expect(b.keyMismatches).toBe(0);

    // crash while IN_FLIGHT: the next session resends it with the same key
    await store.enqueueAction({ actionId: uuid(8), accountId: ACC, kind: 'set_read', value: true, messageIds: [idOf(ms, 3)] }, NOW);
    await store.claimNextActions(clock.now().toISOString());
    expect((await store.listActions(ACC)).find((x) => x.actionId === uuid(8))?.state).toBe('IN_FLIGHT');
    const store2 = await reopen();
    expect((await store2.listActions(ACC)).find((x) => x.actionId === uuid(8))?.state).toBe('RETRY_WAIT');
    await new OutboxDispatcher({ api: b, store: store2, now: clock.now }).flush();
    expect(b.received.filter((x) => x.key === uuid(8)).length).toBe(1);
  });

  it('an action recovered after a crash is due at once, whatever the wall clock says (P7 review r1)', async () => {
    const { b, store, ms, reopen } = await setup();
    await store.enqueueAction({ actionId: uuid(9), accountId: ACC, kind: 'set_read', value: true, messageIds: [idOf(ms, 1)] }, NOW);
    await store.claimNextActions(NOW);
    const store2 = await reopen();
    const recovered = (await store2.listActions(ACC)).find((x) => x.actionId === uuid(9));
    expect(recovered).toMatchObject({ state: 'RETRY_WAIT', notBefore: null });
    // the dispatcher clock is a day behind the wall clock used at open: the resend still goes out now
    const behind = () => new Date(Date.parse(NOW) - 86_400_000);
    await new OutboxDispatcher({ api: b, store: store2, now: behind }).flush();
    expect(b.received.filter((x) => x.key === uuid(9)).length).toBe(1);
  });

  it('API acceptance is not provider confirmation: the overlay stays until the base or the operation reconciles it', async () => {
    const { b, real, store, engine, outbox, ms } = await setup();
    b.deferApply = true;
    await store.enqueueAction({ accountId: ACC, kind: 'set_read', value: true, messageIds: [idOf(ms, 0)] }, NOW);
    await store.enqueueAction({ accountId: ACC, kind: 'set_flagged', value: true, messageIds: [idOf(ms, 1)] }, NOW);
    await outbox.flush();
    expect((await store.listActions(ACC)).map((x) => x.state)).toEqual(['ACCEPTED', 'ACCEPTED']);
    await engine.sync(ACC);
    expect((await store.getMessage(idOf(ms, 0)))).toMatchObject({ pending: true, flags: { seen: true } });
    expect(base(real).find((x) => x.id === idOf(ms, 0))?.flags.seen).toBe(false);
    expect(await outbox.poll()).toBe(0); // still accepted at the backend
    b.applyDeferred();
    await engine.sync(ACC); // the change feed shows the provider state → reconciled
    expect(await store.listActions(ACC)).toEqual([]);
    expect(await store.getMessage(idOf(ms, 0))).toMatchObject({ pending: false, flags: { seen: true } });
    expect(await visible(store)).toEqual(serverProjection(b).messages);

    // the operation poll reconciles too, before the change arrives
    await store.enqueueAction({ accountId: ACC, kind: 'set_read', value: true, messageIds: [idOf(ms, 4)] }, NOW);
    await outbox.flush();
    b.applyDeferred();
    expect(await outbox.poll()).toBe(1);
    // P22.34: confirmed, but the base does not show it: nothing jumps back, and it is not asked for again
    expect(await store.listActions(ACC)).toMatchObject([{ state: 'ACCEPTED', confirmedAt: NOW }]);
    expect((await store.getMessage(idOf(ms, 4)))?.flags.seen).toBe(true);
    expect(await outbox.poll()).toBe(0);
    await engine.sync(ACC);
    expect(await store.listActions(ACC)).toEqual([]);
    expect(await store.getMessage(idOf(ms, 4))).toMatchObject({ pending: false, flags: { seen: true } });
  });

  // P20.11 (ADR-0031): one Gmail message is in several folders. The later base is what the server syncs after the action
  // (docs/quality/live-gmail-2026-12-24.md): the projection equals it, so nothing jumps and the action settles.
  it('on Gmail an action changes only the labels it is about, and settles on the synced base', async () => {
    const b = new FakeBackend(ACC, rng(11));
    b.account.provider_preset = 'gmail';
    const f = Object.fromEntries((['inbox', 'all', 'important', 'trash', 'junk'] as const).map((r) => [r, b.addFolder(r, r).folder_id]));
    f.label = b.addFolder('İş').folder_id;
    const id = (name: string) => f[name] as string;
    const at = (...names: string[]) => names.map(id).sort();
    const four = at('inbox', 'all', 'important', 'label');
    const cases: [string, string[], Pick<LocalAction, 'kind'> & { targetFolderId?: string }, string[], string[]?][] = [
      ['archive', four, { kind: 'archive' }, at('all', 'important', 'label')],
      ['to a label', at('inbox', 'all', 'important'), { kind: 'move', targetFolderId: id('label') }, at('all', 'important', 'label')],
      ['to INBOX', at('all', 'label'), { kind: 'move', targetFolderId: id('inbox') }, at('inbox', 'all', 'label')],
      ['to All Mail', four, { kind: 'move', targetFolderId: id('all') }, at('all', 'important', 'label')],
      ['trash', four, { kind: 'trash' }, at('trash')],
      ['to Spam', four, { kind: 'move', targetFolderId: id('junk') }, at('junk')],
      // Gmail gives the labels back; until the sync they are unknown.
      ['out of Trash', at('trash'), { kind: 'move', targetFolderId: id('inbox') }, at('inbox', 'all'), at('inbox', 'all', 'label')],
      ['archive in Trash', at('trash'), { kind: 'archive' }, at('trash')],
    ];
    const ms = cases.map(([, before], i) => b.createMessage(T0 + i * 60_000, before));
    const { store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    const outbox = new OutboxDispatcher({ api: b, store, now: () => new Date(NOW), random: () => 0.5 });
    await engine.sync(ACC);
    b.deferApply = true;
    for (const [i, [name, , action, projected, later = projected]] of cases.entries()) {
      const mid = idOf(ms, i);
      await store.enqueueAction({ accountId: ACC, messageIds: [mid], ...action }, NOW);
      expect((await store.getMessage(mid))?.folderIds, name).toEqual(projected);
      await outbox.flush();
      if (later.join() !== cases[i]?.[1].join()) b.move(mid, later);
      await engine.sync(ACC);
      expect(await store.listActions(ACC), name).toEqual([]);
      expect(await store.getMessage(mid), name).toMatchObject({ folderIds: later, pending: false });
    }
  });

  // P24.05: both adapters move an archived message to the archive folder alone, so it leaves Spam and its own folder at once.
  it.each<['imap' | 'jmap', string, string[], string[]]>([
    ['imap', 'Spam', ['junk'], ['archive']],
    ['imap', 'its own folder', ['bills'], ['archive']],
    ['imap', 'Trash', ['trash'], ['archive']],
    ['jmap', 'Spam', ['junk'], ['archive']],
    ['jmap', 'the inbox and two folders', ['inbox', 'bills', 'work'], ['archive']],
    ['jmap', 'Archive and the inbox', ['archive', 'bills', 'inbox'], ['archive']],
    ['jmap', 'Archive and another folder: archived already', ['archive', 'bills'], ['archive', 'bills']],
    ['jmap', 'no folder', [], ['archive']],
  ])('on %s archive from %s: shown as the provider will have it, before and after the sync (P24.05)', async (protocol, _l, before, after) => {
    const s = await setup(11, protocol);
    const f: Record<string, string> = {
      inbox: s.inbox.folder_id, archive: s.archive.folder_id, trash: s.trash.folder_id, work: s.work.folder_id,
      junk: s.b.addFolder('Spam', 'junk').folder_id, bills: s.b.addFolder('Faturalar').folder_id,
    };
    const at = (names: string[]) => names.map((x) => f[x] as string).sort();
    const m = idOf(s.ms, 0);
    s.b.move(m, at(before));
    await s.engine.sync(ACC);
    const here = async () => (await s.store.getMessage(m))?.folderIds;
    expect(await here()).toEqual(at(before));
    s.b.deferApply = true;
    await s.store.enqueueAction({ accountId: ACC, kind: 'archive', messageIds: [m] }, NOW);
    expect(await here(), 'at once').toEqual(at(after));
    await s.outbox.flush();
    await s.engine.sync(ACC);
    expect(await here(), 'sent, not applied').toEqual(at(after));
    if (after.length === 1) {
      s.b.applyDeferred();
      await s.engine.sync(ACC);
      expect(await here(), 'synced').toEqual(at(after));
    }
    expect(await s.store.listActions(ACC)).toEqual([]);
  });

  it('on Gmail the undo of a delete goes back to INBOX, else to a label, and to All Mail only without one', async () => {
    const b = new FakeBackend(ACC, rng(12));
    b.account.provider_preset = 'google_workspace';
    const all = b.addFolder('Tüm Postalar', 'all').folder_id;
    const inbox = b.addFolder('Gelen', 'inbox').folder_id;
    const trash = b.addFolder('Çöp', 'trash').folder_id;
    const label = b.addFolder('İş').folder_id;
    const priors: [string[], string][] = [[[all, inbox, label], inbox], [[all, label], label], [[all], all]];
    const { store } = await crashable();
    const ms = priors.map((_, i) => b.createMessage(T0 + i * 60_000, [trash]));
    await new SyncEngine({ api: b, store }).sync(ACC);
    for (const [i, [folderIds, home]] of priors.entries()) {
      const prior = [{ messageId: idOf(ms, i), seen: false, flagged: false, folderIds }];
      const out = await store.undoAction({ actionId: uuid(900 + i), accountId: ACC, kind: 'trash', prior }, NOW);
      expect(out.actions.map((a) => a.targetFolderId)).toEqual([home]);
    }
  });

  // P22.33: on Gmail a move adds a label, so the undo names it. The base after it is what the server syncs then.
  it('on Gmail the undo of a move takes the label away from the messages that did not have it', async () => {
    const b = new FakeBackend(ACC, rng(14));
    b.account.provider_preset = 'gmail';
    const f = Object.fromEntries((['inbox', 'all', 'important', 'trash', 'junk'] as const).map((r) => [r, b.addFolder(r, r).folder_id]));
    f.family = b.addFolder('Aile').folder_id;
    f.work = b.addFolder('İş').folder_id;
    const id = (name: string) => f[name] as string;
    const at = (...names: string[]) => names.map(id).sort();
    // before, where the move went, where the undo goes and the label it names
    const cases: [string, string[], string, string, string | null][] = [
      ['only in All Mail', at('all'), 'family', 'all', 'family'],
      ['in the inbox', at('inbox', 'all', 'important'), 'family', 'inbox', 'family'],
      ['with another label', at('inbox', 'all', 'work'), 'family', 'inbox', 'family'],
      ['had the label already', at('inbox', 'all', 'family'), 'family', 'inbox', null],
      ['to the inbox', at('all', 'work'), 'inbox', 'work', null],
      ['to Spam', at('inbox', 'all', 'work'), 'junk', 'inbox', null],
      ['out of Trash', at('trash'), 'family', 'trash', null],
      ['to All Mail', at('inbox', 'all'), 'all', 'inbox', null],
    ];
    const ms = cases.map(([, before], i) => b.createMessage(T0 + i * 60_000, before));
    const { store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    const outbox = new OutboxDispatcher({ api: b, store, now: () => new Date(NOW), random: () => 0.5 });
    await engine.sync(ACC);
    b.deferApply = true;
    for (const [i, [name, before, to, home, label]] of cases.entries()) {
      const m = idOf(ms, i);
      await store.enqueueAction({ accountId: ACC, messageIds: [m], actionId: uuid(40 + i), kind: 'move', targetFolderId: id(to) }, NOW);
      const moved = (await store.getMessage(m))?.folderIds ?? [];
      await outbox.flush();
      b.move(m, moved);
      await engine.sync(ACC);
      expect(await store.listActions(ACC), name).toEqual([]);
      const prior = [{ messageId: m, seen: false, flagged: false, folderIds: before }];
      const out = await store.undoAction({ actionId: uuid(40 + i), accountId: ACC, kind: 'move', targetFolderId: id(to), prior }, NOW);
      expect(out.labelStays, name).toBeUndefined();
      expect(out.actions.map((a) => [a.targetFolderId, a.fromFolderId]), name).toEqual([[id(home), label === null ? null : id(label)]]);
      // Gmail gives the labels back that Spam took; until the sync they are unknown
      expect((await store.getMessage(m))?.folderIds, name).toEqual(to === 'junk' ? at('inbox', 'all') : before);
      await outbox.flush();
      expect(b.received.at(-1)?.body.from_folder_id, name).toBe(label === null ? undefined : id(label));
      expect(await store.listActions(ACC), name).toHaveLength(1); // the base still shows the label
      b.move(m, before);
      await engine.sync(ACC);
      expect(await store.listActions(ACC), name).toEqual([]);
      expect(await store.getMessage(m), name).toMatchObject({ folderIds: before, pending: false });
    }
  });

  it('a batch with one message that had the label already is undone in two actions (P22.33)', async () => {
    const b = new FakeBackend(ACC, rng(15));
    b.account.provider_preset = 'gmail';
    const [inbox, all, label] = [b.addFolder('Gelen', 'inbox'), b.addFolder('Tüm', 'all'), b.addFolder('Seyahat')].map((x) => x.folder_id) as [string, string, string];
    const priors = [[inbox, all], [inbox, all, label], [inbox, all]];
    const ms = priors.map((_, i) => b.createMessage(T0 + i * 60_000, [all, label]));
    const { store } = await crashable();
    await new SyncEngine({ api: b, store }).sync(ACC);
    const prior = priors.map((folderIds, i) => ({ messageId: idOf(ms, i), seen: false, flagged: false, folderIds }));
    const out = await store.undoAction({ actionId: uuid(60), accountId: ACC, kind: 'move', targetFolderId: label, prior }, NOW);
    expect(out.actions.map((a) => [a.messageIds, a.targetFolderId, a.fromFolderId])).toEqual([
      [[idOf(ms, 0), idOf(ms, 2)], inbox, label], [[idOf(ms, 1)], inbox, null],
    ]);
  });

  it('a label that cannot be taken away is said to stay: All Mail is hidden (P22.33)', async () => {
    const b = new FakeBackend(ACC, rng(16));
    b.account.provider_preset = 'gmail';
    const inbox = b.addFolder('Gelen', 'inbox').folder_id;
    const label = b.addFolder('Aile').folder_id;
    const m = b.createMessage(T0, [label]).message_id;
    const { store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    await engine.sync(ACC);
    const undo = (n: number) => store.undoAction({ actionId: uuid(n), accountId: ACC, kind: 'move', targetFolderId: label,
      prior: [{ messageId: m, seen: false, flagged: false, folderIds: [inbox] }] }, NOW);
    const out = await undo(61);
    expect([out.labelStays, out.actions.map((a) => [a.targetFolderId, a.fromFolderId])]).toEqual([[m], [[inbox, null]]]);
    // a label deleted since does not stay
    b.deleteFolder(label);
    await engine.sync(ACC);
    expect((await undo(62)).labelStays).toBeUndefined();
  });

  it('only a move leaves a folder, one it does not go to (P22.33)', async () => {
    const { store, ms, inbox, work, archive } = await setup();
    const at = { accountId: ACC, messageIds: [idOf(ms, 0)] };
    const target = { ...at, kind: 'move' as const, targetFolderId: inbox.folder_id };
    for (const bad of [
      { ...target, fromFolderId: 'nope' }, { ...target, fromFolderId: inbox.folder_id },
      { ...target, alsoFolderIds: [work.folder_id], fromFolderId: work.folder_id }, { ...at, kind: 'archive' as const, fromFolderId: work.folder_id },
    ]) await expect(store.enqueueAction(bad, NOW)).rejects.toThrow('folder');
    await store.enqueueAction({ ...target, actionId: uuid(63), fromFolderId: work.folder_id }, NOW);
    await expect(store.enqueueAction({ ...target, actionId: uuid(63), fromFolderId: archive.folder_id }, NOW)).rejects.toThrow('different payload');
  });

  // P20.23: an All Mail folder alone does not make folders labels. The provider holds such a message in one folder only.
  it.each([['imap', 'other'], ['jmap', 'fastmail']] as const)('with an All Mail folder outside Gmail (%s) a move shows the message only in its target', async (protocol, preset) => {
    const b = new FakeBackend(ACC, rng(13));
    b.account.protocol = protocol;
    b.account.provider_preset = preset;
    const inbox = b.addFolder('INBOX', 'inbox').folder_id;
    const all = b.addFolder('All', 'all').folder_id;
    const work = b.addFolder('Work').folder_id;
    const m = b.createMessage(T0, [inbox]).message_id;
    const copy = b.createMessage(T0 + 60_000, [all]).message_id; // the same mail in \All is a message of its own
    if (protocol === 'jmap') b.createMessage(T0 + 120_000, [all, work]); // several folders, but a move still replaces them
    const { store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    const outbox = new OutboxDispatcher({ api: b, store, now: () => new Date(NOW), random: () => 0.5 });
    await engine.sync(ACC);
    expect((await store.listMailboxFolders()).some((f) => f.labels)).toBe(false);
    b.deferApply = true;
    for (const target of [work, inbox, all]) {
      await store.enqueueAction({ accountId: ACC, messageIds: [m], kind: 'move', targetFolderId: target }, NOW);
      expect((await store.getMessage(m))?.folderIds).toEqual([target]);
      await outbox.flush();
      b.move(m, [target]);
      await engine.sync(ACC);
      expect(await store.listActions(ACC)).toEqual([]);
      expect(await store.getMessage(m)).toMatchObject({ folderIds: [target], pending: false });
    }
    expect((await store.getMessage(copy))?.folderIds).toEqual([all]);
    // archive has no target here: it is never shown as "out of INBOX, in All Mail"
    b.move(m, [inbox]);
    await engine.sync(ACC);
    await store.enqueueAction({ accountId: ACC, messageIds: [m], kind: 'archive' }, NOW);
    expect((await store.getMessage(m))?.folderIds).toEqual([]);
  });

  it('a Gmail account connected by its server address keeps its labels in a move (P20.23)', async () => {
    const b = new FakeBackend(ACC, rng(14));
    b.account.provider_preset = 'other';
    const inbox = b.addFolder('INBOX', 'inbox').folder_id;
    const all = b.addFolder('[Gmail]/Tüm Postalar', 'all').folder_id;
    const label = b.addFolder('İş').folder_id;
    const m = b.createMessage(T0, [inbox, all]).message_id;
    const { store } = await crashable();
    await new SyncEngine({ api: b, store }).sync(ACC);
    expect((await store.listMailboxFolders()).every((f) => f.labels)).toBe(true);
    await store.enqueueAction({ accountId: ACC, messageIds: [m], kind: 'move', targetFolderId: label }, NOW);
    expect((await store.getMessage(m))?.folderIds).toEqual([all, label].sort());
  });

  it('undo of a delete that failed for one message brings the others back at the provider (P20.21)', async () => {
    const { b, store, engine, outbox, ms, inbox, trash } = await setup();
    const [a, gone, c] = [idOf(ms, 0), idOf(ms, 1), idOf(ms, 2)];
    b.deferApply = true;
    await store.enqueueAction({ actionId: uuid(20), accountId: ACC, kind: 'trash', messageIds: [a, gone, c] }, NOW);
    await outbox.flush();
    // the worker finds one message gone, moves the others and fails the operation; this device has not synced that yet
    b.deleteMessage(gone);
    b.applyAction({ account_id: ACC, action: 'trash', message_ids: [a, c] });
    for (const { op } of b.deferred.splice(0)) op.status = 'failed';
    b.deferApply = false;
    await outbox.poll();
    const prior = [a, gone, c].map((messageId) => ({ messageId, seen: false, flagged: false, folderIds: [inbox.folder_id] }));
    const out = await store.undoAction({ actionId: uuid(20), accountId: ACC, kind: 'trash', prior }, NOW);
    expect(out.outcome).toBe('compensated');
    expect([a, c].map((id) => b.messages.get(id)?.folder_ids)).toEqual([[trash.folder_id], [trash.folder_id]]);
    await outbox.flush();
    expect([a, c].map((id) => b.messages.get(id)?.folder_ids)).toEqual([[inbox.folder_id], [inbox.folder_id]]);
    await engine.sync(ACC);
    expect((await store.getMessage(a))?.folderIds).toEqual([inbox.folder_id]);
    expect((await store.getMessage(c))?.folderIds).toEqual([inbox.folder_id]);
  });

  it.each(['lost answer', 'crash before the answer'])('undo of a delete after a %s moves the mail back at the provider (P20.24)', async (how) => {
    const { b, store, reopen, engine, clock, ms, inbox, trash } = await setup();
    const [m, other] = [idOf(ms, 0), idOf(ms, 1)];
    b.deferApply = true; // the backend records the action, the worker does it later
    await store.enqueueAction({ actionId: uuid(24), accountId: ACC, kind: 'trash', messageIds: [m, other] }, NOW);
    let cur = store;
    if (how === 'lost answer') {
      b.actionFaults = { dropAfter: 1 };
      await new OutboxDispatcher({ api: b, store, now: clock.now }).flush();
      b.actionFaults = {};
    } else {
      for (const { action, request } of await store.claimNextActions(NOW)) await b.createAction({ idempotencyKey: action.idempotencyKey, body: request });
      cur = await reopen();
    }
    expect((await cur.listActions(ACC)).map((a) => a.state)).toEqual(['RETRY_WAIT']);
    const prior = [m, other].map((messageId) => ({ messageId, seen: false, flagged: false, folderIds: [inbox.folder_id] }));
    const out = await cur.undoAction({ actionId: uuid(24), accountId: ACC, kind: 'trash', prior }, NOW);
    expect(out.outcome).toBe('compensated');
    b.applyDeferred();
    expect(b.messages.get(m)?.folder_ids).toEqual([trash.folder_id]);
    b.deferApply = false;
    await new OutboxDispatcher({ api: b, store: cur, now: clock.now }).flush();
    expect([m, other].map((id) => b.messages.get(id)?.folder_ids)).toEqual([[inbox.folder_id], [inbox.folder_id]]);
    await engine.sync(ACC);
    expect((await cur.getMessage(m))?.folderIds).toEqual([inbox.folder_id]);
    expect(b.received.filter((x) => x.key === uuid(24))).toHaveLength(1); // the delete itself is not sent again
  });

  it.each<[string, readonly ('429' | '429 from a proxy' | 'lost' | 'offline')[], 'cancelled' | 'compensated']>([
    ['429', ['429'], 'cancelled'],
    ['429 from a proxy', ['429 from a proxy'], 'cancelled'],
    ['no network, then 429', ['offline', '429'], 'cancelled'],
    ['a lost answer, then 429', ['lost', '429'], 'compensated'],
    ['429, then a lost answer', ['429', 'lost'], 'compensated'],
  ])('undo of an archive after %s: only a try that may have arrived is moved back (P20.25)', async (_l, tries, outcome) => {
    const { b, store, engine, clock, work, inbox } = await setup(11, 'jmap');
    // a JMAP message in two folders: the move back names both (P20.26)
    const m = b.createMessage(T0 + 600_000, [inbox.folder_id, work.folder_id]).message_id;
    await engine.sync(ACC);
    const both = [inbox.folder_id, work.folder_id].sort();
    expect((await store.getMessage(m))?.folderIds).toEqual(both);
    b.deferApply = true;
    await store.enqueueAction({ actionId: uuid(25), accountId: ACC, kind: 'archive', messageIds: [m] }, NOW);
    const left = [...tries];
    const api: OutboxApi = {
      createAction: async (o) => {
        const how = left.shift();
        if (how === '429') throw httpError(429, 'rate_limited');
        if (how === '429 from a proxy') throw httpError(429, 'unexpected_response');
        if (how === 'offline') throw new SessionUnavailableError();
        await b.createAction(o);
        throw new TypeError('Failed to fetch');
      },
      getOperation: (o) => b.getOperation(o),
    };
    const outbox = new OutboxDispatcher({ api, store, now: clock.now });
    while (left.length > 0) { await outbox.flush(); clock.advance(300_000); }
    expect((await store.listActions(ACC)).map((a) => a.state)).toEqual(['RETRY_WAIT']);
    const prior = [{ messageId: m, seen: false, flagged: false, folderIds: both }];
    expect((await store.undoAction({ actionId: uuid(25), accountId: ACC, kind: 'archive', prior }, NOW)).outcome).toBe(outcome);
    expect((await store.listActions(ACC)).map((a) => [a.kind, a.targetFolderId, a.alsoFolderIds])).toEqual(outcome === 'cancelled' ? [] : [['move', inbox.folder_id, [work.folder_id]]]);
    b.deferApply = false;
    await new OutboxDispatcher({ api: b, store, now: clock.now }).flush();
    expect(b.messages.get(m)?.folder_ids.slice().sort()).toEqual(both);
    expect((await store.getMessage(m))?.folderIds).toEqual(both);
  });

  // P20.26: on JMAP a message is in a set of folders and a move replaces it, so the undo names every folder it had.
  it.each<[string, 'archive' | 'trash' | 'move', 'applied' | 'waiting' | 'never']>([
    ['an archive that was done', 'archive', 'applied'],
    ['a delete that was done', 'trash', 'applied'],
    ['a move that was done', 'move', 'applied'],
    ['an archive in flight that the server refuses with 429', 'archive', 'never'],
    ['an archive the worker has not done yet', 'archive', 'waiting'],
  ])('on JMAP the undo of %s gives the message back every folder it had', async (_l, kind, how) => {
    const s = seeded();
    const { b, inbox, work, archive, ms } = s;
    b.account.protocol = 'jmap';
    b.account.provider_preset = 'fastmail';
    const bills = b.addFolder('Faturalar').folder_id;
    const [three, plain] = [idOf(ms, 0), idOf(ms, 1)];
    const had = [inbox.folder_id, work.folder_id, bills].sort();
    b.move(three, had);
    const { store, reopen } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    await engine.sync(ACC);
    const ids = [three, plain];
    const prior = await Promise.all(ids.map(async (messageId) => ({
      messageId, seen: false, flagged: false, folderIds: (await store.getMessage(messageId))?.folderIds ?? [],
    })));
    await store.enqueueAction({ actionId: uuid(26), accountId: ACC, kind, messageIds: ids, ...(kind === 'move' ? { targetFolderId: archive.folder_id } : {}) }, NOW);
    const [sent] = await store.claimNextActions(NOW);
    if (!sent) throw new Error('nothing was sent');
    b.deferApply = how === 'waiting';
    if (how !== 'never') {
      const operation = await b.createAction({ idempotencyKey: sent.action.idempotencyKey, body: sent.request });
      await store.settleAction(uuid(26), { type: 'operation', operation }, NOW);
    }
    const out = await store.undoAction({ actionId: uuid(26), accountId: ACC, kind, prior }, NOW);
    expect(out.outcome).toBe('compensated');
    if (how === 'never') {
      await store.settleAction(uuid(26), { type: 'failed', code: 'rate_limited' }, NOW);
      await store.dismissAction(uuid(26));
    }
    expect((await store.getMessage(three))?.folderIds, 'shown at once').toEqual(had);
    expect((await store.getMessage(plain))?.folderIds).toEqual([inbox.folder_id]);
    // the folders are kept over a restart
    const later = await reopen();
    expect((await later.listActions(ACC)).filter((a) => a.kind === 'move' && a.actionId !== uuid(26))).toEqual(out.actions);
    b.applyDeferred();
    b.deferApply = false;
    await new OutboxDispatcher({ api: b, store: later, now: () => new Date(NOW) }).flush();
    expect(b.messages.get(three)?.folder_ids.slice().sort()).toEqual(had);
    expect(b.messages.get(plain)?.folder_ids).toEqual([inbox.folder_id]);
    const moves = b.received.filter((r) => r.body.action === 'move' && r.key !== uuid(26)).map((r) => r.body);
    expect(moves).toContainEqual({ account_id: ACC, action: 'move', message_ids: [three], target_folder_id: inbox.folder_id, also_folder_ids: had.filter((f) => f !== inbox.folder_id) });
    expect(moves).toContainEqual({ account_id: ACC, action: 'move', message_ids: [plain], target_folder_id: inbox.folder_id });
    await new SyncEngine({ api: b, store: later }).sync(ACC);
    expect(await later.getMessage(three)).toMatchObject({ folderIds: had });
  });

  it('on JMAP an undo leaves out a folder that is gone, also one that goes while the undo waits (P20.26)', async () => {
    const { b, inbox, work, ms } = seeded();
    b.account.protocol = 'jmap';
    const bills = b.addFolder('Faturalar').folder_id;
    const m = idOf(ms, 0);
    b.move(m, [inbox.folder_id, work.folder_id, bills]);
    const { store } = await crashable();
    const engine = new SyncEngine({ api: b, store });
    await engine.sync(ACC);
    const prior = [{ messageId: m, seen: false, flagged: false, folderIds: [inbox.folder_id, work.folder_id, bills] }];
    b.move(m, []);
    b.deleteFolder(bills);
    await engine.sync(ACC);
    const out = await store.undoAction({ actionId: uuid(27), accountId: ACC, kind: 'archive', prior }, NOW);
    expect(out.actions.map((a) => [a.targetFolderId, a.alsoFolderIds])).toEqual([[inbox.folder_id, [work.folder_id]]]);
    b.deleteFolder(work.folder_id);
    await engine.sync(ACC);
    expect((await store.getMessage(m))?.folderIds).toEqual([inbox.folder_id]);
  });

  it('a move takes further folders only as distinct known folders besides its target, and only a move does (P20.26)', async () => {
    const { store, ms, inbox, work, archive } = await setup();
    const at = { accountId: ACC, messageIds: [idOf(ms, 0)] };
    const target = { ...at, kind: 'move' as const, targetFolderId: inbox.folder_id };
    for (const bad of [
      { ...target, alsoFolderIds: ['nope'] }, { ...target, alsoFolderIds: [inbox.folder_id] },
      { ...target, alsoFolderIds: [work.folder_id, work.folder_id] }, { ...at, kind: 'archive' as const, alsoFolderIds: [work.folder_id] },
    ]) await expect(store.enqueueAction(bad, NOW)).rejects.toThrow('folder');
    await store.enqueueAction({ ...target, actionId: uuid(28), alsoFolderIds: [work.folder_id] }, NOW);
    await expect(store.enqueueAction({ ...target, actionId: uuid(28), alsoFolderIds: [archive.folder_id] }, NOW)).rejects.toThrow('different payload');
  });

  it('two devices: read/star follow the last accepted explicit intent, per field', async () => {
    const { b, store, engine, outbox, ms, clock } = await setup();
    const m = idOf(ms, 0);
    // our intent is accepted and applied; another device then marks it unread → its later intent wins
    await store.enqueueAction({ accountId: ACC, kind: 'set_read', value: true, messageIds: [m] }, NOW);
    await outbox.flush();
    b.setFlags(m, { seen: false });
    await engine.sync(ACC);
    // the base alone cannot tell whether our intent was applied before or after the other device's: the operation says
    expect(await outbox.poll()).toBe(1);
    // a feed read that began right after the confirmation may be older than it (P22.34); one 30 s later is not
    clock.advance(29_999);
    expect(await outbox.feedRead(ACC, clock.now())).toBe(0);
    expect((await store.getMessage(m))?.flags.seen).toBe(true);
    clock.advance(1);
    expect(await outbox.feedRead(ACC, clock.now())).toBe(1);
    expect(await store.getMessage(m)).toMatchObject({ pending: false, flags: { seen: false } });

    // offline: another device flags it while our unflag + read are queued → ours are later explicit intents
    await store.enqueueAction({ accountId: ACC, kind: 'set_flagged', value: false, messageIds: [m] }, NOW);
    b.setFlags(m, { flagged: true, answered: true });
    await engine.sync(ACC);
    expect((await store.getMessage(m))?.flags).toEqual({ seen: false, flagged: false, answered: true, draft: false }); // per-field merge
    await outbox.flush();
    await engine.sync(ACC);
    expect(b.messages.get(m)?.flags).toEqual({ seen: false, flagged: false, answered: true, draft: false });
    expect(await visible(store)).toEqual(serverProjection(b).messages);
    expect(await store.listActions(ACC)).toEqual([]);
  });

  it('two devices move the same message: both show the place the server applied last (P24.04)', async () => {
    for (const ours of ['first', 'last'] as const) {
      const { b, store, engine, outbox, ms, work, trash, clock } = await setup();
      const m = idOf(ms, 0);
      // this device puts it in the folder, the other one in Trash
      await store.enqueueAction({ accountId: ACC, kind: 'move', targetFolderId: work.folder_id, messageIds: [m] }, NOW);
      if (ours === 'last') b.move(m, [trash.folder_id]);
      await outbox.flush();
      if (ours === 'first') b.move(m, [trash.folder_id]);
      const other = await crashable();
      const place = ours === 'last' ? work.folder_id : trash.folder_id;
      await engine.sync(ACC);
      await outbox.poll();
      clock.advance(30_000);
      await outbox.feedRead(ACC, clock.now());
      await engine.sync(ACC);
      await new SyncEngine({ api: b, store: other.store }).sync(ACC);
      for (const s of [store, other.store]) {
        const rows = (await visible(s)).filter((x) => x.id === m);
        expect(rows.map((x) => x.folders), ours).toEqual([[place]]);
        expect((await s.getMessage(m))?.pending).toBe(false);
      }
      expect(await store.listActions(ACC)).toEqual([]);
    }
  });

  it('an accepted action is not reconciled early while an earlier one on the same message is still open', async () => {
    const { b, store, engine, outbox, ms, clock } = await setup();
    const m = idOf(ms, 0);
    b.deferApply = true;
    await store.enqueueAction({ accountId: ACC, kind: 'set_read', value: true, messageIds: [m] }, NOW);
    await store.enqueueAction({ accountId: ACC, kind: 'set_read', value: false, messageIds: [m] }, NOW);
    await outbox.flush();
    await engine.sync(ACC);
    // the base (unread) already equals the later intent, but the earlier one is not applied yet: the latest local
    // intent (unread) stays what the user sees, and both actions stay open
    expect((await store.getMessage(m))?.flags.seen).toBe(false);
    expect((await store.listActions(ACC)).map((a) => a.state)).toEqual(['ACCEPTED', 'ACCEPTED']);
    b.applyDeferred();
    await engine.sync(ACC);
    expect((await store.getMessage(m))?.flags.seen).toBe(false);
    expect(await outbox.poll()).toBe(2); // the earlier intent's final base no longer shows it: the operation settles it
    clock.advance(30_000);
    await outbox.feedRead(ACC, clock.now());
    expect(await store.listActions(ACC)).toEqual([]);
    expect(await store.getMessage(m)).toMatchObject({ pending: false, flags: { seen: false } });
  });

  it('a reconciled snapshot replaces the base and the pending overlay is recomputed on top of it', async () => {
    const { b, store, engine, ms, work, inbox } = await setup();
    await store.enqueueAction({ accountId: ACC, kind: 'move', targetFolderId: work.folder_id, messageIds: [idOf(ms, 0), idOf(ms, 1)] }, NOW);
    b.setFlags(idOf(ms, 0), { seen: true });
    b.move(idOf(ms, 1), [inbox.folder_id, work.folder_id]);
    b.prune(b.head);
    expect((await engine.sync(ACC)).snapshots).toBe(1);
    expect(await store.getMessage(idOf(ms, 0))).toMatchObject({ folderIds: [work.folder_id], flags: { seen: true }, pending: true });
    expect((await store.listActions(ACC)).map((a) => a.state)).toEqual(['QUEUED']);
  });

  it('move/delete conflicts resolve to provider truth, roll back visibly and can be retried or dismissed', async () => {
    const { b, store, engine, outbox, ms, work, clock } = await setup();
    const gone = idOf(ms, 0);
    await store.enqueueAction({ actionId: uuid(9), accountId: ACC, kind: 'move', targetFolderId: work.folder_id, messageIds: [gone] }, NOW);
    b.deleteMessage(gone);
    await engine.sync(ACC);
    expect(await store.getMessage(gone)).toBeNull(); // not resurrected by the pending move
    await outbox.flush();
    expect((await store.listActions(ACC))[0]).toMatchObject({ state: 'CONFLICT', errorCode: 'not_found' });

    // a folder deleted at the provider: the move shows provider truth, then the backend refuses it
    const m = idOf(ms, 1);
    await store.enqueueAction({ actionId: uuid(10), accountId: ACC, kind: 'move', targetFolderId: work.folder_id, messageIds: [m] }, NOW);
    expect((await store.getMessage(m))?.folderIds).toEqual([work.folder_id]);
    b.deleteFolder(work.folder_id);
    await engine.sync(ACC);
    expect((await store.getMessage(m))?.pending).toBe(false);
    await outbox.flush();
    expect((await store.listActions(ACC)).map((a) => a.state)).toEqual(['CONFLICT', 'CONFLICT']);

    // a 409 rolls the optimistic state back visibly; the user retries with a new key at the end of the queue
    const r = idOf(ms, 2);
    const a = await store.enqueueAction({ actionId: uuid(11), accountId: ACC, kind: 'set_read', value: true, messageIds: [r] }, NOW);
    b.idempotency.set(a.idempotencyKey, { digest: 'other payload', op: { operation_id: uuid(99), status: 'accepted', provider_confirmed: false, revision: 0, request_id: 'x' } });
    await outbox.flush();
    expect((await store.listActions(ACC)).find((x) => x.actionId === uuid(11))?.state).toBe('CONFLICT');
    expect(await store.getMessage(r)).toMatchObject({ pending: false, flags: { seen: false } });
    const retried = await store.retryAction(uuid(11), clock.now().toISOString());
    expect(retried).toMatchObject({ state: 'QUEUED', idempotencyKey: `${uuid(11)}.r1`, attempts: 0 });
    expect(retried.seq).toBeGreaterThan(a.seq);
    expect((await store.getMessage(r))?.flags.seen).toBe(true);
    await outbox.flush();
    await engine.sync(ACC);
    expect(b.messages.get(r)?.flags.seen).toBe(true);
    await expect(store.retryAction(uuid(11))).rejects.toThrow(OutboxError); // reconciled: gone
    await store.dismissAction(uuid(9));
    expect((await store.listActions(ACC)).map((x) => x.actionId)).toEqual([uuid(10)]);
  });

  it('non-retryable errors and exhausted retries fail the action and roll it back', async () => {
    const { b, store, ms, clock } = await setup();
    await store.enqueueAction({ accountId: ACC, kind: 'set_flagged', value: true, messageIds: [idOf(ms, 0)] }, NOW);
    // P20.01: only an answer that proves the backend handled the action counts (500; 503 no longer does).
    const api: OutboxApi = { createAction: () => Promise.reject(httpError(500, 'internal')), getOperation: (o) => b.getOperation(o) };
    const outbox = new OutboxDispatcher({ api, store, now: clock.now, random: () => 1, maxAttempts: 3 });
    for (let i = 0; i < 3; i++) { await outbox.flush(); clock.advance(3_600_000); }
    expect((await store.listActions(ACC))[0]).toMatchObject({ state: 'FAILED', errorCode: 'retries_exhausted', attempts: 3 });
    expect((await store.getMessage(idOf(ms, 0)))?.flags.flagged).toBe(false);
  });

  it.each<[string, () => unknown]>([
    ['no answer', () => new TypeError('Failed to fetch')],
    ['no session token', () => new SessionUnavailableError()],
    ['429', () => httpError(429, 'rate_limited')],
    ['502 with HTML', () => httpError(502, 'unexpected_response')],
    ['503', () => httpError(503, 'provider_unavailable')],
    ['504 with HTML', () => httpError(504, 'unexpected_response')],
  ])('20 sends with %s never use up the attempts; then the action is applied exactly once (P20.01)', async (_l, failure) => {
    const { b, store, ms, clock } = await setup();
    const a = await store.enqueueAction({ accountId: ACC, kind: 'set_flagged', value: true, messageIds: [idOf(ms, 0)] }, NOW);
    let down = true;
    const keys: string[] = [];
    const waits: number[] = [];
    const api: OutboxApi = {
      createAction: (o) => { keys.push(o.idempotencyKey); return down ? Promise.reject(failure()) : b.createAction(o); },
      getOperation: (o) => b.getOperation(o),
    };
    const outbox = new OutboxDispatcher({ api, store, now: clock.now, random: () => 1 });
    for (let i = 0; i < 20; i++) {
      expect((await outbox.flush()).retrying).toBe(1);
      const waiting = (await store.listActions(ACC))[0];
      expect(waiting).toMatchObject({ state: 'RETRY_WAIT', attempts: 0 });
      waits.push(Date.parse(waiting?.notBefore ?? '') - clock.now().getTime());
      clock.advance(300_000);
    }
    expect(waits.slice(0, 10)).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000]);
    expect((await store.getMessage(idOf(ms, 0)))?.flags.flagged).toBe(true);
    down = false;
    expect((await outbox.flush()).accepted).toBe(1);
    expect(b.applied.map((x) => x.key)).toEqual([a.idempotencyKey]);
    expect(new Set(keys)).toEqual(new Set([a.idempotencyKey]));
  });

  it('a connection that is back makes a waiting action due at once, never one the server told to wait (P22.34)', async () => {
    const { b, store, ms, clock } = await setup();
    await store.enqueueAction({ accountId: ACC, kind: 'archive', messageIds: [idOf(ms, 0)] }, NOW);
    let failure: unknown = new TypeError('Failed to fetch');
    const api: OutboxApi = { createAction: (o) => (failure ? Promise.reject(failure) : b.createAction(o)), getOperation: (o) => b.getOperation(o) };
    const outbox = new OutboxDispatcher({ api, store, now: clock.now, random: () => 1 });
    for (let i = 0; i < 8; i++) { await outbox.flush(); clock.advance(300_000); }
    await outbox.flush();
    const pause = async () => Date.parse((await store.listActions(ACC))[0]?.notBefore ?? '') - clock.now().getTime();
    expect(await pause()).toBe(256_000);
    expect(await outbox.wake('acc-other')).toBe(0);
    expect(await outbox.wake(ACC)).toBe(1);
    failure = httpError(429, 'rate_limited');
    expect(await outbox.flush()).toMatchObject({ sent: 1, retrying: 1 });
    expect(await pause()).toBe(1000); // the backoff begins again
    expect(await outbox.wake(ACC)).toBe(0);
    expect((await outbox.flush()).sent).toBe(0);
    failure = null;
    clock.advance(1000);
    expect(await outbox.flush()).toMatchObject({ sent: 1, accepted: 1 });
    expect(b.applied).toHaveLength(1);
  });

  it.each([
    ['503', 503, 120], ['502', 502, 120], ['500 (a counted send)', 500, 120], ['429', 429, 120],
  ])('a connection that is back does not end the wait of %s with Retry-After, also after a restart (P22.39)', async (_name, status, seconds) => {
    const { b, store, ms, reopen, clock } = await setup();
    await store.enqueueAction({ accountId: ACC, kind: 'archive', messageIds: [idOf(ms, 0)] }, NOW);
    let failure: unknown = httpError(status, 'provider_unavailable', seconds);
    const api: OutboxApi = { createAction: (o) => (failure ? Promise.reject(failure) : b.createAction(o)), getOperation: (o) => b.getOperation(o) };
    const outbox = new OutboxDispatcher({ api, store, now: clock.now, random: () => 1 });
    expect(await outbox.flush()).toMatchObject({ sent: 1, retrying: 1 });
    failure = null;
    expect(await outbox.wake(ACC)).toBe(0);
    expect((await outbox.flush()).sent).toBe(0);
    const again = new OutboxDispatcher({ api, store: await reopen(), now: clock.now, random: () => 1 });
    clock.advance(seconds * 1000 - 1);
    expect(await again.wake(ACC)).toBe(0);
    expect((await again.flush()).sent).toBe(0);
    clock.advance(1);
    expect(await again.flush()).toMatchObject({ sent: 1, accepted: 1 });
    expect(b.applied).toHaveLength(1);
  });

  it('a connection that is back shortens a longer backoff to Retry-After; an answer without one, or with 0, ends it (P22.39)', async () => {
    const { b, store, ms, clock } = await setup();
    await store.enqueueAction({ accountId: ACC, kind: 'archive', messageIds: [idOf(ms, 0)] }, NOW);
    let failure: unknown = new TypeError('Failed to fetch');
    const api: OutboxApi = { createAction: (o) => (failure ? Promise.reject(failure) : b.createAction(o)), getOperation: (o) => b.getOperation(o) };
    const outbox = new OutboxDispatcher({ api, store, now: clock.now, random: () => 1 });
    const pause = async () => Date.parse((await store.listActions(ACC))[0]?.notBefore ?? '') - clock.now().getTime();
    for (let i = 0; i < 8; i++) { await outbox.flush(); clock.advance(300_000); }
    failure = httpError(503, 'provider_unavailable', 5);
    await outbox.flush();
    expect(await pause()).toBe(256_000); // the backoff is the longer one
    expect(await outbox.wake(ACC)).toBe(0); // nothing is due yet
    expect(await pause()).toBe(5000);
    expect((await outbox.flush()).sent).toBe(0);
    clock.advance(5000);
    // the pause of the answer before does not hold for this one
    for (const seconds of [undefined, 0]) {
      failure = httpError(503, 'provider_unavailable', seconds);
      expect((await outbox.flush()).retrying).toBe(1);
      expect(await pause()).toBeGreaterThan(0);
      expect(await outbox.wake(ACC)).toBe(1);
    }
    failure = null;
    expect(await outbox.flush()).toMatchObject({ sent: 1, accepted: 1 });
    expect(b.applied).toHaveLength(1);
  });

  it('an app that dies mid-send 20 times does not use up the attempts either (P20.01)', async () => {
    const { store, ms, reopen, clock } = await setup();
    await store.enqueueAction({ accountId: ACC, kind: 'set_flagged', value: true, messageIds: [idOf(ms, 0)] }, NOW);
    let cur = store;
    for (let i = 0; i < 20; i++) {
      expect(await cur.claimNextActions(clock.now().toISOString())).toHaveLength(1);
      cur = await reopen();
    }
    expect((await cur.listActions(ACC))[0]).toMatchObject({ state: 'RETRY_WAIT', attempts: 0 });
  });

  it('records actions and dispatches them through the store Worker protocol', async () => {
    const db: MemDb = await memDb();
    const handle = createStoreHost({ openDb: async () => db, deleteDb: async () => undefined, keyStore: new MemoryKeyStore(), memoryKeyStore: () => new MemoryKeyStore() });
    const ch = new MessageChannel();
    ch.port2.onmessage = async (e: MessageEvent<StoreRequest>) => ch.port2.postMessage(await handle(e.data));
    ch.port1.start();
    try {
      const client = new LocalStoreClient(ch.port1 as unknown as StorePort);
      await client.open(P, { persistent: true });
      const { b, ms } = seeded();
      const engine = new SyncEngine({ api: b, store: storeClientSyncStore(client) });
      await engine.sync(ACC);
      await client.call('enqueueAction', { accountId: ACC, kind: 'trash', messageIds: [idOf(ms, 0)] });
      expect((await client.call('getMessage', idOf(ms, 0)))?.pending).toBe(true);
      await new OutboxDispatcher({ api: b, store: storeClientOutboxStore(client) }).flush();
      await engine.sync(ACC);
      expect(await client.call('listActions', ACC)).toEqual([]);
      expect(base(db)).toEqual(serverProjection(b).messages);
    } finally {
      ch.port1.close();
      ch.port2.close();
    }
  });
});

const KINDS: readonly MailActionKind[] = ['set_read', 'set_flagged', 'archive', 'move', 'trash'];

describe('outbox properties (P6.05)', () => {
  const SEEDS = Array.from({ length: 30 }, (_, i) => 4242 + i * 104729);

  it.each(SEEDS)('projection = base + active intents; per-account order; at most once; convergence (seed %i)', async (seed) => {
    const r = rng(seed);
    const { b, real, store, fault, reopen, clock } = await setup(seed);
    let cur = store;
    const folderIds = () => [...b.folders.keys()];
    let orderViolations = 0;
    // per-account order, checked at the moment a request reaches the backend
    b.onAction = async (key) => {
      const acts = await cur.listActions(ACC);
      const me = acts.find((a) => a.idempotencyKey === key);
      if (!me) { orderViolations++; return; }
      if (acts.some((a) => a.seq < me.seq && ['QUEUED', 'IN_FLIGHT', 'RETRY_WAIT', 'CREATED'].includes(a.state))) orderViolations++;
    };
    const mkEngine = () => new SyncEngine({ api: b, store: cur });
    const mkOutbox = () => new OutboxDispatcher({ api: b, store: cur, now: clock.now, random: r, maxAttempts: 50 });
    let engine = mkEngine();
    let outbox = mkOutbox();

    for (let step = 0; step < 40; step++) {
      const op = r();
      try {
        if (op < 0.35) {
          const ids = base(real).map((m) => m.id);
          if (ids.length === 0) continue;
          const kind = pick(r, KINDS);
          const chosen = [...new Set(Array.from({ length: int(r, 1, 3) }, () => pick(r, ids)))];
          await cur.enqueueAction({
            accountId: ACC, kind, messageIds: chosen,
            ...(kind === 'set_read' || kind === 'set_flagged' ? { value: r() < 0.5 } : {}),
            ...(kind === 'move' ? { targetFolderId: pick(r, real.selectArrays('SELECT folder_id FROM folders ORDER BY folder_id').map((x) => String(x[0]))) } : {}),
          }, clock.now().toISOString());
        } else if (op < 0.55) {
          b.actionFaults = { dropBefore: r() * 0.3, dropAfter: r() * 0.3, unavailable: r() * 0.3 };
          b.deferApply = r() < 0.3;
          if (r() < 0.2) Object.assign(fault, { armed: true, after: int(r, 0, 12), match: null });
          await outbox.flush();
        } else if (op < 0.7) {
          // another device or the provider changes something
          const ids = [...b.messages.keys()];
          if (ids.length === 0) continue;
          const x = r();
          if (x < 0.5) b.setFlags(pick(r, ids), r() < 0.5 ? { seen: r() < 0.5 } : { flagged: r() < 0.5 });
          else if (x < 0.8) b.move(pick(r, ids), [pick(r, folderIds())]);
          else if (x < 0.9) b.deleteMessage(pick(r, ids));
          else b.createMessage(T0 + int(r, 0, 100) * 1000, [pick(r, folderIds())]);
        } else if (op < 0.85) {
          if (r() < 0.3) b.applyDeferred();
          if (r() < 0.1) b.prune(b.head);
          await engine.sync(ACC);
          await outbox.feedRead(ACC, clock.now());
        } else if (op < 0.92) {
          await outbox.poll();
        } else if (op < 0.96) {
          clock.advance(int(r, 0, 120_000));
        } else {
          // the app restarts (a crash leaves IN_FLIGHT actions)
          cur = await reopen();
          engine = mkEngine();
          outbox = mkOutbox();
        }
      } catch (e) {
        expect((e as Error).message).toBe('injected crash');
      }
      fault.armed = false;
      // invariant: what the user sees is the base plus every active intent in order, field by field
      expect(await visible(cur), `seed ${seed} step ${step}`).toEqual(oracle(real, await cur.listActions()));
    }

    // quiet network after a restart (a crash may have left an action IN_FLIGHT): everything converges
    cur = await reopen();
    engine = mkEngine();
    outbox = mkOutbox();
    b.actionFaults = {};
    b.deferApply = false;
    for (let i = 0; i < 6; i++) {
      clock.advance(3_600_000);
      await outbox.flush();
      b.applyDeferred();
      await engine.sync(ACC);
      await outbox.feedRead(ACC, clock.now());
      await outbox.poll();
    }
    const left = await cur.listActions(ACC);
    expect(left.filter((a) => ACTIVE.includes(a.state)), `seed ${seed}`).toEqual([]);
    expect(left.every((a) => ['CONFLICT', 'FAILED', 'UNKNOWN_OUTCOME'].includes(a.state))).toBe(true);
    expect(await visible(cur)).toEqual(serverProjection(b).messages);
    expect(base(real)).toEqual(serverProjection(b).messages);
    const keys = b.applied.map((x) => x.key);
    expect(new Set(keys).size).toBe(keys.length); // never applied twice
    expect(b.keyMismatches).toBe(0); // a key always carried the same payload
    expect(orderViolations).toBe(0);
  });
});

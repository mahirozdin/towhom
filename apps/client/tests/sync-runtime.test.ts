// SPDX-License-Identifier: AGPL-3.0-only
// P6.10 acceptance (unit layer of E04, docs/quality/acceptance-matrix.md): "pending action survives restart,
// reconciles exactly once". The runtime drives the outbox + change feed of one account over the store Worker protocol:
//   * offline, an archive commits locally (the message leaves the inbox view) and nothing reaches the backend;
//   * a run without a connection never throws, keeps the action pending and reports offline;
//   * after a restart (a new store on the same database file and keys, a new runtime) the action is still pending;
//   * back online with a lost response (the backend applied it, the client never heard), the resend carries the
//     same idempotency key, the backend replays it, and the provider applied the archive exactly once; the local
//     action reconciles and leaves the outbox, and the view equals the provider truth.
import { describe, expect, it, vi } from 'vitest';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { LocalProfile } from '../src/store/profile';
import { MailRuntime, type RuntimeStoreCaller } from '../src/sync/runtime';
import type {
  CreateActionOptions, CreateDraftOptions, Draft, GetAccountChangesOptions, GetAccountSnapshotOptions, GetDraftOptions,
  GetOperationOptions, Operation, SendDraftOptions, UpdateDraftOptions,
} from '../src/generated/api';
import { memDb, wrapDb, type MemDb } from './store-support';
import { FakeBackend, rng } from './sync-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const ACC = 'acc-1';
const T0 = Date.parse('2026-12-01T00:00:00Z');

/** The fake provider behind a switchable connection: offline, every request fails before it arrives. */
function network() {
  const b = new FakeBackend(ACC, rng(4));
  const inbox = b.addFolder('Gelen Kutusu', 'inbox');
  const archive = b.addFolder('Arşiv', 'archive');
  const ms = [0, 1, 2].map((i) => b.createMessage(T0 + i * 60_000, [inbox.folder_id]));
  const net = { online: true, loseNextResponse: false, requests: 0 };
  const gate = () => {
    net.requests++;
    if (!net.online) throw new TypeError('Failed to fetch');
  };
  // Draft and send endpoints (P8.16): drafts the backend holds, and the send requests it recorded per key.
  const drafts = new Map<string, Draft>();
  const sends: { draftId: string; key: string; revision: number }[] = [];
  const api = {
    createDraft: async (o: CreateDraftOptions): Promise<Draft> => {
      gate();
      const d: Draft = { draft_id: o.body.draft_id, account_id: o.body.account_id, revision: 1, held: false };
      drafts.set(d.draft_id, d);
      return d;
    },
    getDraft: async (o: GetDraftOptions): Promise<Draft> => {
      gate();
      const d = drafts.get(o.draftId);
      if (!d) throw new TypeError('no such draft');
      return d;
    },
    updateDraft: async (o: UpdateDraftOptions): Promise<Draft> => {
      gate();
      const d = drafts.get(o.draftId) as Draft;
      d.revision += 1;
      return d;
    },
    sendDraft: async (o: SendDraftOptions): Promise<Operation> => {
      gate();
      sends.push({ draftId: o.draftId, key: o.idempotencyKey, revision: o.body.draft_revision });
      (drafts.get(o.draftId) as Draft).held = true;
      return { operation_id: `op-${sends.length}`, status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'req-1', send_state: 'pending_undo' } as Operation;
    },
    getAccountSnapshot: async (o: GetAccountSnapshotOptions) => (gate(), b.getAccountSnapshot(o)),
    getAccountChanges: async (o: GetAccountChangesOptions) => (gate(), b.getAccountChanges(o)),
    getOperation: async (o: GetOperationOptions) => (gate(), b.getOperation(o)),
    createAction: async (o: CreateActionOptions) => {
      gate();
      const op = await b.createAction(o);
      if (net.loseNextResponse) {
        net.loseNextResponse = false;
        throw new TypeError('connection reset'); // applied at the backend, the response never arrived
      }
      return op;
    },
  };
  return { b, api, net, inbox, archive, ms, drafts, sends };
}

/** A store Worker (host ↔ client) over one in-memory database that outlives each "process". */
async function device() {
  const db: MemDb = await memDb();
  const keyStore = new MemoryKeyStore();
  const file = wrapDb(db, { close: () => undefined });
  return {
    db,
    async start(): Promise<LocalStoreClient> {
      const host = createStoreHost({ openDb: async () => file, deleteDb: async () => undefined, keyStore, memoryKeyStore: () => new MemoryKeyStore() });
      const listeners: ((e: MessageEvent) => void)[] = [];
      const port: StorePort = {
        postMessage: (req: StoreRequest) => void host(req).then((res) => listeners.forEach((l) => l({ data: res } as MessageEvent))),
        addEventListener: (_t, fn) => listeners.push(fn as (e: MessageEvent) => void),
      };
      const client = new LocalStoreClient(port);
      const opened = await client.open(P, { persistent: true });
      expect(opened.outcome === 'fresh' || opened.outcome === 'reused').toBe(true);
      return client;
    },
  };
}

function runtime(client: LocalStoreClient, api: ReturnType<typeof network>['api'], clock: { t: number }, onChange = vi.fn()) {
  const timers = { setInterval: vi.fn(() => 1), clearInterval: vi.fn() };
  const rt = new MailRuntime({
    api, store: client as unknown as RuntimeStoreCaller, accountId: ACC, onChange, timers,
    outbox: { now: () => new Date(clock.t), random: () => 0.5, baseDelayMs: 1000 },
  });
  return { rt, onChange, timers };
}

const inboxIds = async (c: LocalStoreClient, folderId: string) =>
  (await c.call('listMessages', { accountId: ACC, folderId })).map((m) => m.messageId);

describe('mail runtime: offline round trip (P6.10, E04)', () => {
  it('an offline archive survives a restart and reconciles exactly once after reconnecting', async () => {
    const { b, api, net, inbox, archive, ms } = network();
    const dev = await device();
    const clock = { t: Date.parse('2026-12-09T10:00:00Z') };
    const target = (ms[0] as { message_id: string }).message_id;

    // first start, online: the snapshot fills the local store
    let client = await dev.start();
    let r = runtime(client, api, clock);
    expect((await r.rt.start()).online).toBe(true);
    expect(r.timers.setInterval).toHaveBeenCalledTimes(1);
    expect(await inboxIds(client, inbox.folder_id)).toHaveLength(3);

    // offline: the archive commits locally and the UI is told at once; nothing reaches the backend
    net.online = false;
    await r.rt.archive([target]);
    expect(r.onChange).toHaveBeenCalled();
    const report = await r.rt.kick();
    expect(report).toMatchObject({ online: false, applied: 0 });
    expect(r.rt.status).toBe('offline');
    expect(b.received).toHaveLength(0);
    expect(await inboxIds(client, inbox.folder_id)).not.toContain(target);
    const [queued] = await client.call('listActions', ACC);
    expect(queued?.state).toBe('RETRY_WAIT');
    const key = queued?.idempotencyKey;
    r.rt.stop();
    expect(r.timers.clearInterval).toHaveBeenCalledTimes(1);

    // restart while still offline: the pending action and its projection are still there
    await client.close();
    client = await dev.start();
    r = runtime(client, api, clock);
    clock.t += 60_000;
    expect((await r.rt.start()).online).toBe(false);
    expect(await inboxIds(client, inbox.folder_id)).not.toContain(target);
    expect((await client.call('listActions', ACC)).map((a) => [a.state, a.idempotencyKey])).toEqual([['RETRY_WAIT', key]]);
    expect(b.applied).toHaveLength(0);

    // back online, first response lost: the resend replays the same key; the provider applies it exactly once
    net.online = true;
    net.loseNextResponse = true;
    clock.t += 60_000;
    await r.rt.kick();
    expect(b.applied).toHaveLength(1);
    clock.t += 60_000;
    const back = await r.rt.kick();
    expect(back.online).toBe(true);
    expect(r.rt.status).toBe('online');
    expect(b.received.map((x) => x.key)).toEqual([key, key]);
    expect(b.applied.map((x) => x.key)).toEqual([key]);
    expect(b.messages.get(target)?.folder_ids).toEqual([archive.folder_id]);
    expect(await client.call('listActions', ACC)).toEqual([]); // a reconciled action leaves the outbox
    const m = await client.call('getMessage', target);
    expect(m).toMatchObject({ folderIds: [archive.folder_id], pending: false });
    expect(await inboxIds(client, inbox.folder_id)).toHaveLength(2);
    expect(r.onChange).toHaveBeenCalled();

    // later runs send nothing again
    clock.t += 600_000;
    await r.rt.kick();
    expect(b.received).toHaveLength(2);
    expect(b.applied).toHaveLength(1);
  });

  it('runs are single-flight and an online hint starts one', async () => {
    const { api } = network();
    const dev = await device();
    const client = await dev.start();
    const clock = { t: Date.parse('2026-12-09T10:00:00Z') };
    const listeners = new Map<string, () => void>();
    const connectivity = {
      addEventListener: (t: string, fn: () => void) => void listeners.set(t, fn),
      removeEventListener: (t: string) => void listeners.delete(t),
    };
    const spy = vi.spyOn(api, 'getAccountSnapshot');
    const rt = new MailRuntime({
      api, store: client as unknown as RuntimeStoreCaller, accountId: ACC, connectivity,
      timers: { setInterval: () => 1, clearInterval: () => undefined }, outbox: { now: () => new Date(clock.t) },
    });
    const a = rt.start();
    const b = rt.kick();
    expect(b).toBe(a);
    await a;
    expect(spy).toHaveBeenCalledTimes(1);
    expect(listeners.has('online')).toBe(true);
    listeners.get('online')?.();
    await rt.kick();
    rt.stop();
    expect(listeners.has('online')).toBe(false);
  });

  it('tells the UI after a bootstrap snapshot even when the change feed is empty (P6 review r1)', async () => {
    const { api, inbox } = network();
    const dev = await device();
    const client = await dev.start();
    const clock = { t: Date.parse('2026-12-09T10:00:00Z') };
    const changes = vi.spyOn(api, 'getAccountChanges');
    const r = runtime(client, api, clock);
    const report = await r.rt.start();
    r.rt.stop();
    expect(report.online).toBe(true);
    expect(report.applied).toBe(0); // the feed after the snapshot carried no new events
    expect(changes).toHaveBeenCalled();
    expect(await inboxIds(client, inbox.folder_id)).toHaveLength(3);
    expect(r.onChange).toHaveBeenCalledTimes(1);
    expect(report.snapshotPages).toBeGreaterThanOrEqual(1);
  });

  it('a run with nothing new does not call onChange', async () => {
    const { api } = network();
    const dev = await device();
    const client = await dev.start();
    const clock = { t: Date.parse('2026-12-09T10:00:00Z') };
    const r = runtime(client, api, clock);
    await r.rt.start();
    r.onChange.mockClear();
    const again = await r.rt.kick();
    r.rt.stop();
    expect(again).toMatchObject({ online: true, applied: 0, snapshotPages: 0 });
    expect(r.onChange).not.toHaveBeenCalled();
  });

  it('a Send pressed offline is dispatched by the first run with a connection (P8 review r1)', async () => {
    const { api, net, drafts, sends } = network();
    const dev = await device();
    const client = await dev.start();
    const clock = { t: Date.parse('2026-12-09T10:00:00Z') };
    const r = runtime(client, api, clock);
    expect((await r.rt.start()).online).toBe(true);

    // Offline: the composer saves the draft and queues it (store/mailbox queueSend); nothing reaches the backend.
    net.online = false;
    const draftId = '01900000-0000-7000-8000-0000000de0a1';
    await client.call('saveDraft', { draftId, accountId: ACC, to: ['ayşe@örnek.tr'], cc: [], subject: 'Toplantı', body: 'Yarın 10:00' });
    const queued = await client.call('queueSend', draftId);
    expect(queued.status).toBe('pending_send');
    clock.t += 60_000;
    const offline = await r.rt.kick();
    expect(offline).toMatchObject({ online: false, dispatched: 0 });
    expect(drafts.size).toBe(0);
    expect(r.rt.sendResults).toEqual([{ draftId, outcome: 'retry' }]);
    expect((await client.call('getDraft', draftId))?.status).toBe('pending_send');

    // Reconnected: the runtime's next run creates the draft and sends it with the send key, once.
    net.online = true;
    r.onChange.mockClear();
    clock.t += 60_000;
    const back = await r.rt.kick();
    r.rt.stop();
    expect(back).toMatchObject({ online: true, dispatched: 1 });
    expect(drafts.get(draftId)).toMatchObject({ account_id: ACC, held: true });
    expect(sends).toEqual([{ draftId, key: queued.sendKey, revision: 1 }]);
    expect(await client.call('getDraft', draftId)).toBeNull();
    expect(r.onChange).toHaveBeenCalled();
    clock.t += 60_000;
    await r.rt.kick();
    expect(sends).toHaveLength(1);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// P6.10 acceptance (unit layer of E04, docs/quality/acceptance-matrix.md): "pending action survives restart,
// reconciles exactly once". The runtime drives the outbox + change feed of one account over the store Worker protocol:
//   * offline, an archive commits locally (the message leaves the inbox view) and nothing reaches the backend;
//   * a run without a connection never throws, keeps the action pending and reports offline;
//   * after a restart (a new store on the same database file and keys, a new runtime) the action is still pending;
//   * back online with a lost response (the backend applied it, the client never heard), the resend carries the
//     same idempotency key, the backend replays it, and the provider applied the archive exactly once; the local
//     action reconciles and leaves the outbox, and the view equals the provider truth.
// P20.05a (ADR-0032 "User work first"): the envelope fill runs in its own single-flight lane that no run awaits; a queued
// send leaves when its undo delay ends, whatever the fill or the feed read does; `stop()` aborts the fill.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenDrafts } from '../src/composer/openDrafts';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { LocalProfile } from '../src/store/profile';
import { MailRuntime, type RuntimeStoreCaller } from '../src/sync/runtime';
import { ApiError } from '../src/generated/api';
import type {
  EnvelopeList, GetMessageEnvelopesOptions,
  CreateActionOptions, CreateDraftOptions, Draft, GetAccountChangesOptions, GetAccountSnapshotOptions, GetDraftOptions,
  GetOperationOptions, Operation, SendDraftOptions, SendState, UpdateDraftOptions,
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
  /** What became of the sends the backend took (P21.06). */
  const sendState: { now: SendState } = { now: 'pending_undo' };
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
    getOperation: async (o: GetOperationOptions) => {
      gate();
      if (!/^op-\d+$/.test(o.operationId) || Number(o.operationId.slice(3)) > sends.length) return b.getOperation(o);
      return { operation_id: o.operationId, status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'req-1', send_state: sendState.now } as Operation;
    },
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
  return { b, api, net, inbox, archive, ms, drafts, sends, sendState };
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

  /** A runtime over one device, online and synced; `hint` is the browser's `online` event. */
  async function synced() {
    const n = network();
    const client = await (await device()).start();
    const clock = { t: Date.parse('2026-12-09T10:00:00Z') };
    let hint: () => void = () => undefined;
    const rt = new MailRuntime({
      api: n.api, store: client as unknown as RuntimeStoreCaller, accountId: ACC,
      connectivity: { addEventListener: (_t, fn) => { hint = fn; }, removeEventListener: () => undefined },
      timers: { setInterval: () => 1, clearInterval: () => undefined }, outbox: { now: () => new Date(clock.t), random: () => 1 },
    });
    await rt.start();
    const target = (n.ms[0] as { message_id: string }).message_id;
    const listed = async () => (await inboxIds(client, n.inbox.folder_id)).includes(target);
    return { ...n, client, clock, rt, target, listed, online: () => hint() };
  }

  it.each(['online event', 'next run'])('what waited for a retry goes at once when the connection is back: %s (P22.34)', async (how) => {
    const x = await synced();
    x.net.online = false;
    await x.rt.archive([x.target]);
    for (let i = 0; i < 9; i++) { x.clock.t += 300_000; await x.rt.kick(); }
    expect((await x.client.call('listActions', ACC))[0]).toMatchObject({ state: 'RETRY_WAIT' });
    x.net.online = true;
    if (how === 'online event') x.online();
    await x.rt.kick(); // joins the run of the event; the clock did not move
    expect(x.b.applied).toHaveLength(1);
    expect(x.b.messages.get(x.target)?.folder_ids).toEqual([x.archive.folder_id]);
    x.rt.stop();
  });

  it('"Retry now" does not wait for the pause of an earlier try (P22.34)', async () => {
    const x = await synced();
    vi.spyOn(x.api, 'createAction').mockRejectedValueOnce(new TypeError('connection reset'));
    await x.rt.archive([x.target]);
    await x.rt.kick();
    expect(x.b.applied).toHaveLength(0);
    await x.rt.kick();
    expect(x.b.applied).toHaveLength(0); // no problem was known, so the pause counts
    await x.rt.retryNow();
    expect(x.b.applied).toHaveLength(1);
    x.rt.stop();
  });

  it('a page of the feed older than the archive does not bring the message back, also when the connection drops then (P22.34)', async () => {
    const x = await synced();
    let release: () => void = () => undefined;
    const real = x.api.getAccountChanges;
    const slow = vi.spyOn(x.api, 'getAccountChanges').mockImplementationOnce(async (o) => {
      const page = await real(o); // read at the server now, here only later
      await new Promise<void>((res) => { release = res; });
      return page;
    });
    const run = x.rt.kick();
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    await x.rt.archive([x.target]);
    await vi.waitFor(async () => expect((await x.client.call('listActions', ACC))[0]?.state).toBe('ACCEPTED'));
    vi.spyOn(x.api, 'getAccountChanges').mockRejectedValue(new TypeError('Failed to fetch'));
    release();
    await run;
    expect(await x.client.call('listActions', ACC)).toMatchObject([{ state: 'ACCEPTED', confirmedAt: new Date(x.clock.t).toISOString() }]);
    expect(await x.listed()).toBe(false);
    vi.restoreAllMocks();
    await x.rt.kick();
    expect(await x.client.call('listActions', ACC)).toEqual([]);
    expect(await x.client.call('getMessage', x.target)).toMatchObject({ folderIds: [x.archive.folder_id], pending: false });
    x.rt.stop();
  });

  it('what another device did later wins over a confirmed action, 30 s after it (P22.34)', async () => {
    const x = await synced();
    // archived and moved back elsewhere before this device reads the feed: the base never shows the archive
    const real = x.api.createAction;
    vi.spyOn(x.api, 'createAction').mockImplementation(async (o) => {
      const op = await real(o);
      x.b.move(x.target, [x.inbox.folder_id]);
      return op;
    });
    await x.rt.archive([x.target]);
    await x.rt.kick();
    await x.rt.kick();
    expect(await x.client.call('listActions', ACC)).toMatchObject([{ state: 'ACCEPTED', confirmedAt: expect.any(String) as string }]);
    x.clock.t += 30_000;
    await x.rt.kick();
    expect(await x.client.call('listActions', ACC)).toEqual([]);
    expect(await x.listed()).toBe(true);
    x.rt.stop();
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
    const { api, net, drafts, sends, sendState } = network();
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
    // P21.06: it stays until the provider accepted it.
    expect(await client.call('getDraft', draftId)).toMatchObject({ status: 'sending' });
    expect(r.onChange).toHaveBeenCalled();
    clock.t += 60_000;
    r.onChange.mockClear();
    sendState.now = 'accepted';
    expect(await r.rt.kick()).toMatchObject({ dispatched: 0, settled: 1 });
    expect(await client.call('getDraft', draftId)).toBeNull();
    expect(r.onChange).toHaveBeenCalled();
    expect(sends).toHaveLength(1);
  });
});

describe('user work never waits for the envelope fill (P20.05a)', () => {
  const DRAFT = '01900000-0000-7000-8000-0000000de0a5';
  afterEach(() => vi.useRealTimers());

  /** Lets promises and the store's crypto run; real time, also while Date and setTimeout are faked. */
  const turns = async (n = 60) => {
    for (let i = 0; i < n; i++) await new Promise((res) => setImmediate(res));
  };
  const until = async (done: () => boolean | Promise<boolean>) => {
    // Bounded by the real clock (never faked here): the store's crypto takes longer on a loaded machine.
    const end = performance.now() + 4000;
    while (performance.now() < end && !(await done())) await turns(1);
    expect(await done()).toBe(true);
  };

  /** An envelope endpoint whose answers the test gives: every request stays open until then. */
  async function setup(openDrafts?: OpenDrafts) {
    const n = network();
    const client = await (await device()).start();
    const asked: { ids: string[]; signal: AbortSignal | undefined; answer(): void; fail(e: unknown): void }[] = [];
    const getMessageEnvelopes = (o: GetMessageEnvelopesOptions) => new Promise<EnvelopeList>((resolve, reject) => {
      const ids = o.body.message_ids;
      asked.push({
        ids, signal: o.signal, fail: reject,
        answer: () => resolve({
          envelopes: ids.map((id) => ({ message_id: id, subject: 'Toplantı', from: [], sender: [], to: [], cc: [], bcc: [], reply_to: [], attachments: [] })),
          missing: [],
        }),
      });
    });
    const calls: string[] = [];
    const store = { call: (...a: unknown[]) => (calls.push(String(a[0])), (client.call as (...x: unknown[]) => Promise<unknown>).apply(client, a)) };
    const onChange = vi.fn();
    const at = { t: Date.parse('2026-12-09T10:00:00Z') };
    const rt = new MailRuntime({
      api: { ...n.api, getMessageEnvelopes }, store: store as unknown as RuntimeStoreCaller, accountId: ACC, onChange, ...(openDrafts ? { openDrafts } : {}),
      timers: { setInterval: () => 1, clearInterval: () => undefined }, now: () => new Date(at.t),
    });
    const queue = async (holdMs = 0, sendAt: string | null = null) => {
      await client.call('saveDraft', { draftId: DRAFT, accountId: ACC, to: ['ayşe@örnek.tr'], cc: [], subject: 'Toplantı', body: 'Yarın' });
      return client.call('queueSend', DRAFT, new Date().toISOString(), holdMs, sendAt);
    };
    return { ...n, client, asked, calls, onChange, rt, queue, at };
  }

  it('the first run ends and shows its rows while the envelope request never answers', async () => {
    const x = await setup();
    const report = await x.rt.start();
    expect(report.online).toBe(true);
    expect(x.rt.status).toBe('online');
    expect(x.onChange).toHaveBeenCalledTimes(1);
    expect(await inboxIds(x.client, x.inbox.folder_id)).toHaveLength(3);
    await until(() => x.asked.length === 1);
    x.rt.stop();
  });

  it("a queued send waits for this device's own save of its draft (P21 review r1)", async () => {
    const open = new OpenDrafts();
    const x = await setup(open);
    await x.rt.start();
    await x.queue();
    let finish = () => {};
    const save = open.exclusive(DRAFT, () => new Promise<void>((r) => { finish = r; }));
    const run = x.rt.kick();
    await new Promise((r) => setTimeout(r, 30));
    expect(x.drafts.size).toBe(0);
    finish();
    await save;
    expect(await run).toMatchObject({ dispatched: 1 });
    expect(x.sends).toHaveLength(1);
    x.rt.stop();
  });

  it('a queued send leaves on the next kick while the fill hangs', async () => {
    const x = await setup();
    await x.rt.start();
    await until(() => x.asked.length === 1);
    const { sendKey } = await x.queue();
    expect(await x.rt.kick()).toMatchObject({ online: true, dispatched: 1 });
    expect(x.drafts.get(DRAFT)).toMatchObject({ account_id: ACC });
    expect(x.sends).toEqual([{ draftId: DRAFT, key: sendKey, revision: 1 }]);
    x.rt.stop();
  });

  it('a queued send also leaves while the feed read hangs, exactly once', async () => {
    const x = await setup();
    await x.rt.start();
    let release: () => void = () => undefined;
    const read = x.api.getAccountChanges;
    const feed = vi.fn(async (o: GetAccountChangesOptions) => {
      await new Promise<void>((res) => { release = res; });
      return read(o);
    });
    const rt = new MailRuntime({
      api: { ...x.api, getAccountChanges: feed }, store: x.client as unknown as RuntimeStoreCaller, accountId: ACC, onChange: x.onChange,
      timers: { setInterval: () => 1, clearInterval: () => undefined },
    });
    const run = rt.kick();
    await until(() => feed.mock.calls.length === 1);
    x.onChange.mockClear();
    await x.queue();
    void rt.kick();
    await until(() => x.sends.length === 1);
    await until(() => x.onChange.mock.calls.length === 1); // the sent draft left the queue: shown at once
    release();
    await until(() => feed.mock.calls.length === 2); // the kick's own run follows
    release();
    await run;
    expect(x.sends).toHaveLength(1);
    x.rt.stop();
    rt.stop();
  });

  it('a send leaves when its undo delay ends, without a kick or a tick', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.parse('2026-12-09T10:00:00Z') });
    const x = await setup();
    await x.rt.start();
    await x.queue(10_000);
    await x.rt.kick(); // the composer announces the queued send, then it is closed
    vi.advanceTimersByTime(9_999);
    await turns();
    expect(x.sends).toHaveLength(0);
    vi.advanceTimersByTime(1);
    await until(() => x.sends.length === 1);
    await until(() => vi.getTimerCount() === 1); // the run has ended and set the timer of the next question
    // P21.06: a fresh send is asked for its outcome after a few seconds, and then nothing is left to wait for.
    x.sendState.now = 'accepted';
    vi.advanceTimersByTime(5000);
    await until(async () => (await x.client.call('getDraft', DRAFT)) === null);
    await turns();
    expect(vi.getTimerCount()).toBe(0);
    expect(x.sends).toHaveLength(1);
    x.rt.stop();
  });

  it('stop() during the undo delay sets no send loose', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.parse('2026-12-09T10:00:00Z') });
    const x = await setup();
    await x.rt.start();
    await x.queue(10_000);
    await x.rt.kick();
    x.rt.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    await turns();
    expect(x.sends).toHaveLength(0);
  });

  it('a send scheduled for next year that waits for sync does not make the runtime spin', async () => {
    // setTimeout overflows after 2^31-1 ms (24.8 days) and would fire at once, again and again.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.parse('2026-12-09T10:00:00Z') });
    const x = await setup();
    const send = vi.spyOn(x.api, 'sendDraft');
    const rt = new MailRuntime({
      api: {
        ...x.api,
        sendDraft: async (o: SendDraftOptions) => {
          await send(o).catch(() => undefined);
          throw new ApiError({ status: 409, code: 'waiting_for_sync', message: 'x', retryable: true, requestId: undefined, retryAfterSeconds: undefined });
        },
      },
      store: x.client as unknown as RuntimeStoreCaller, accountId: ACC, timers: { setInterval: () => 1, clearInterval: () => undefined },
    });
    await rt.kick();
    await x.queue(0, '2027-12-09T10:00:00Z');
    await rt.kick();
    const before = send.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    await turns();
    expect(send.mock.calls.length).toBe(before);
    rt.stop();
  });

  it('stop() aborts the hanging request; an answer that arrives later writes nothing', async () => {
    const x = await setup();
    await x.rt.start();
    await until(() => x.asked.length === 1);
    x.rt.stop();
    expect(x.asked[0]?.signal?.aborted).toBe(true);
    await x.rt.fillEnded(); // settles although the request never did
    const { calls } = x;
    calls.length = 0;
    x.onChange.mockClear();
    x.asked[0]?.answer();
    await turns();
    expect(calls).toEqual([]);
    expect(x.onChange).not.toHaveBeenCalled();
    await x.client.close();
  });

  it('kicks during a fill keep one request in flight and start one more fill afterwards', async () => {
    const x = await setup();
    await x.rt.start();
    await until(() => x.asked.length === 1);
    for (let i = 0; i < 3; i++) await x.rt.kick();
    await turns();
    expect(x.asked).toHaveLength(1);
    // A message that arrived meanwhile is what the follow-up fill asks for, once.
    const late = x.b.createMessage(T0 + 600_000, [x.inbox.folder_id]).message_id;
    await x.rt.kick();
    expect(x.asked).toHaveLength(1);
    x.onChange.mockClear();
    x.asked[0]?.answer();
    await until(() => x.asked.length === 2);
    expect(x.asked[1]?.ids).toEqual([late]);
    await until(() => x.onChange.mock.calls.length === 1); // the stored answer is shown before the next one is there (P21.18: merged, so a moment later)
    expect((await x.client.call('getMessage', x.asked[0]?.ids[0] ?? ''))?.envelope?.subject).toBe('Toplantı');
    x.asked[1]?.answer();
    await until(() => x.onChange.mock.calls.length === 2);
    await turns();
    expect(x.asked).toHaveLength(2);
    x.rt.stop();
  });

  it('hints at sends and at the return of the connection, never at a run or a fill alone (P21.18)', async () => {
    const x = await setup();
    const hints: string[] = [];
    let down = false;
    const rt = new MailRuntime({
      api: { ...x.api, getAccountChanges: (o) => (down ? Promise.reject(new TypeError('Failed to fetch')) : x.api.getAccountChanges(o)) },
      store: x.client as unknown as RuntimeStoreCaller, accountId: ACC, onHint: (h) => hints.push(h),
      timers: { setInterval: () => 1, clearInterval: () => undefined },
    });
    await rt.kick();
    x.b.createMessage(T0 + 600_000, [x.inbox.folder_id]); // an old message, listed late: no new mail
    await rt.kick();
    expect(hints).toEqual([]);
    down = true;
    await rt.kick();
    await rt.kick();
    expect(hints).toEqual([]);
    down = false;
    await rt.kick();
    await rt.kick();
    expect(hints).toEqual(['online']);
    await x.queue();
    await rt.kick();
    expect(hints).toEqual(['online', 'sends']);
    rt.stop();
  });

  it('a throttled fill waits at least Retry-After; the run stays online and sends go on', async () => {
    const x = await setup();
    await x.rt.start();
    await until(() => x.asked.length === 1);
    x.asked[0]?.fail(new ApiError({ status: 429, code: 'rate_limited', message: 'x', retryable: true, requestId: undefined, retryAfterSeconds: 120 }));
    await x.rt.fillEnded();
    expect(x.rt.health).toMatchObject({ status: 'online', problem: null });
    await x.queue();
    x.at.t += 119_000;
    expect(await x.rt.kick()).toMatchObject({ online: true, dispatched: 1 });
    await turns();
    expect(x.asked).toHaveLength(1);
    x.at.t += 1_000;
    await x.rt.kick();
    await until(() => x.asked.length === 2);
    x.rt.stop();
  });

  it('shows what each run changed, not only the last of several', async () => {
    const x = await setup();
    let release: () => void = () => undefined;
    const read = x.api.getAccountChanges;
    let reads = 0;
    const rt = new MailRuntime({
      api: { ...x.api, getAccountChanges: async (o) => {
        if (++reads === 2) await new Promise<void>((res) => { release = res; });
        return read(o);
      } },
      store: x.client as unknown as RuntimeStoreCaller, accountId: ACC, onChange: x.onChange,
      timers: { setInterval: () => 1, clearInterval: () => undefined },
    });
    const run = rt.kick();
    void rt.kick();
    await until(() => reads === 2);
    expect(x.onChange).toHaveBeenCalledTimes(1);
    release();
    await run;
    rt.stop();
  });
});

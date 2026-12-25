// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P8.33 (P8 review): the shipped app drives the mail runtime. Expected behaviour (docs/architecture/sync.md "Offline
// commands", src/sync/runtime.ts): once a product session exists the app opens that session's local store (the
// organization `GET /v1/me` names, on the verified server) and runs every mailbox account found there, so
//   * a Send pressed offline (a local `pending_send` draft) creates the backend draft and sends it with the draft's
//     send key as soon as the connection returns (the `online` hint), exactly once;
//   * a bootstrap that failed for lack of a connection is retried on the next `online` hint;
//   * an account that reaches the store later (the change feed, onboarding) gets its runtime on the next hint;
//   * a fresh profile (first sign-in on a device, any sign-in after the sign-out wipe) learns its accounts from the
//     backend (`GET /v1/accounts`, P8 review r1): each listed account gets a runtime without anything pre-seeded,
//     and a backend that cannot list (offline, older server) leaves the store's own accounts running;
//   * sign-out stops it all: no listener is left and the store is wiped (P8 review r1, ADR-0002: the sign-out default
//     deletes the local cache — rows and profile keys); unmount or a session change only closes it;
//   * P8.35: a session that never learned its organization (`GET /v1/me` failed: offline after a reload) still wipes on
//     sign-out: every persistent profile this device recorded for the server (its stored keys) is opened and deleted;
//     a "public computer" session never records a profile and never wipes the persistent ones.
//   * P20.01 (ADR-0029): a refresh the server cannot answer keeps the session, the drafts and the queue; what waits goes
//     out once when the server is back. A refused refresh (401) still ends at the sign-in screen.
//   * P20.02 (ADR-0029, wipe table): `401 unauthorized` keeps the store for the same user's next sign-in and never opens
//     or deletes it for another user; `401 session_revoked` wipes it; a sign-out that would lose drafts, queued sends or
//     waiting actions asks first (Cancel changes nothing); a second sign-in finishing meanwhile never wipes; the sign-in
//     screen says why the session ended and offers to delete what was left behind.
//   * P8.36: that same sign-out also wipes every persistent profile no record names (one opened before the record
//     existed: keys dropped, file deleted); a recorded profile of another server stays.
//   * P8.38: an unrecorded profile of the signing-out server is wiped even when it holds a queued Send (the sign-out
//     default; every profile carries its server's stamp), and so is one from before the stamp (owner decision KR45);
//     an unrecorded profile of another server holding a queued Send stays (P8 review r1).
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { type MailRuntimeApi, type MailRuntimeStore, startMailRuntimes, wipeDevice } from '../src/app/mailRuntimes';
import { API_VERSION } from '../src/generated/api';
import type { AccountSummary, CreateDraftOptions, Draft, Me, Operation, SendDraftOptions } from '../src/generated/api';
import { apiMinor, type ServerIdentity } from '../src/session/handshake';
import { ServerAddressStore, endpointFor, parseServerAddress } from '../src/session/serverAddress';
import { beginSignIn } from '../src/session/signIn';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import { type LocalProfile, profileDbFile, profileKey, SERVER_STAMP_SETTING } from '../src/store/profile';
import { knownProfiles } from '../src/store/knownProfiles';
import type { ConnectivityEvents } from '../src/sync/runtime';
import { SyncEngine, storeClientSyncStore } from '../src/sync/engine';
import { ways } from './app-support';
import { account, memDb, wrapDb } from './store-support';
import { FakeBackend, rng } from './sync-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'https://app.towhom.example';
const SERVER = 'https://mail.example.org';
const ORG = '01900000-0000-7000-8000-00000000a001';
const ACC = '01900000-0000-7000-8000-00000000acc1';
const ACC2 = '01900000-0000-7000-8000-00000000acc2';
const DRAFT = '01900000-0000-7000-8000-0000000de0a1';
const DRAFT2 = '01900000-0000-7000-8000-0000000de0a2';

/** A store Worker (host ↔ client) over in-memory databases, one per profile file; records every open and close. */
async function storeDevice() {
  // jsdom swaps the global typed-array constructors, so the store's byte values (Node's TextEncoder and WebCrypto)
  // fail SQLite WASM's bind type check; re-wrap them in the current realm's Uint8Array (test plumbing only, as in
  // sync-health-ui.test.tsx).
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  const fresh = async () => {
    const db = await memDb();
    return wrapDb(db, {
      close: () => undefined,
      exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? db.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : db.exec(sql))) as never,
    });
  };
  const keys = new MemoryKeyStore();
  const deleted: string[] = [];
  /** Deletes that fail from now on (P20.18). */
  const broken = { deletes: 0 };
  // Persistent files survive close until deleted (a fake OPFS, P8.36 lists them).
  const files = new Map<string, Awaited<ReturnType<typeof fresh>>>();
  const host = createStoreHost({
    openDb: async (f, persistent) => {
      if (!persistent) return fresh();
      let db = files.get(f);
      if (!db) files.set(f, (db = await fresh()));
      return db;
    },
    deleteDb: async (f) => {
      if (broken.deletes > 0) {
        broken.deletes--;
        throw new Error('the file is in use');
      }
      files.delete(f);
      deleted.push(f);
    },
    listDbs: async () => [...files.keys()],
    keyStore: keys,
    memoryKeyStore: () => new MemoryKeyStore(),
  });
  const listeners: ((e: MessageEvent) => void)[] = [];
  const port: StorePort = {
    postMessage: (req: StoreRequest) => void host(req).then((res) => listeners.forEach((l) => l({ data: res } as MessageEvent))),
    addEventListener: (_t, fn) => listeners.push(fn as (e: MessageEvent) => void),
  };
  const client = new LocalStoreClient(port);
  const log: string[] = [];
  const store = {
    call: (...args: unknown[]) => (client.call as (...a: unknown[]) => Promise<unknown>)(...args),
    open: (p: LocalProfile, o: { persistent: boolean }) => {
      log.push(`open ${p.instanceId} ${p.organizationId} ${o.persistent ? 'persistent' : 'memory'}`);
      return client.open(p, o);
    },
    close: () => {
      log.push('close');
      return client.close();
    },
    signOut: (mode?: 'delete' | 'keep_locked_archive') => {
      log.push(`signOut ${mode ?? 'delete'}`);
      return client.signOut(mode);
    },
    wipeProfiles: (keep: string[], instanceId?: string) => client.wipeProfiles(keep, instanceId),
  } as unknown as MailRuntimeStore;
  return { client, store, log, keys, deleted, files, broken };
}

/** Queues a Send offline the way the composer does (store/mailbox saveDraft + queueSend). */
async function queueSend(client: LocalStoreClient, draftId: string, accountId: string) {
  await client.call('upsertAccount', account(accountId));
  await client.call('saveDraft', { draftId, accountId, to: ['ayşe@örnek.tr'], cc: [], subject: 'Toplantı', body: 'Yarın 10:00' });
  const queued = await client.call('queueSend', draftId);
  expect(queued.status).toBe('pending_send');
  return queued.sendKey;
}

/** Connectivity hints as `window` delivers them. */
function connectivity() {
  const fns = new Set<() => void>();
  const events: ConnectivityEvents = {
    addEventListener: (_t, fn) => void fns.add(fn),
    removeEventListener: (_t, fn) => void fns.delete(fn),
  };
  return { events, fns, online: () => [...fns].forEach((f) => f()) };
}

/** The backend behind a switchable connection; only what the dispatcher and the bootstrap need. */
function api() {
  const net = { online: true };
  const gate = () => {
    if (!net.online) throw new TypeError('Failed to fetch');
  };
  const drafts = new Map<string, Draft>();
  const sends: { draftId: string; key: string; org: string | undefined }[] = [];
  // The server lists the account whose drafts it takes: one it does not list is no mailbox of this user (P20.05).
  const listed: { accounts: AccountSummary[] | null; orgs: (string | undefined)[] } = { accounts: [account(ACC)], orgs: [] };
  const client = {
    listAccounts: async (o?: { organizationId?: string }) => {
      gate();
      listed.orgs.push(o?.organizationId);
      if (listed.accounts === null) throw new TypeError('404 not_found');
      return { accounts: listed.accounts };
    },
    getMe: async (): Promise<Me> => (gate(), { user_id: 'u-1', locale: 'tr', organization_id: ORG, organizations: [] }),
    createDraft: async (o: CreateDraftOptions): Promise<Draft> => {
      gate();
      const d: Draft = { draft_id: o.body.draft_id, account_id: o.body.account_id, revision: 1, held: false };
      drafts.set(d.draft_id, d);
      return d;
    },
    getDraft: async () => { throw new TypeError('not used'); },
    updateDraft: async () => { throw new TypeError('not used'); },
    sendDraft: async (o: SendDraftOptions): Promise<Operation> => {
      gate();
      sends.push({ draftId: o.draftId, key: o.idempotencyKey, org: o.organizationId });
      return { operation_id: `op-${sends.length}`, status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r', send_state: 'pending_undo' } as Operation;
    },
    // The change feed is not part of this test: every sync read fails after the sends went out.
    getAccountSnapshot: async () => { throw new TypeError('Failed to fetch'); },
    getAccountChanges: async () => { throw new TypeError('Failed to fetch'); },
    getOperation: async () => { throw new TypeError('Failed to fetch'); },
    createAction: async () => { throw new TypeError('Failed to fetch'); },
  } as unknown as MailRuntimeApi;
  return { client, net, drafts, sends, listed };
}

const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((res) => setTimeout(res, 0));
};

const SERVER_ID = { instanceId: SERVER, name: 'Example Mail' } as unknown as ServerIdentity;
const noTimers = { setInterval: vi.fn(() => 1), clearInterval: vi.fn() };

describe('mail runtimes of the shipped app (P8.33)', () => {
  it('a Send queued while offline leaves once the connection returns, exactly once', async () => {
    const dev = await storeDevice();
    const b = api();
    const c = connectivity();
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, connectivity: c.events, timers: noTimers });
    await running.ready;
    expect(dev.log).toEqual([`open ${SERVER} ${ORG} persistent`]);

    // Offline: the Send is queued locally; a hint without a connection sends nothing and keeps it queued.
    b.net.online = false;
    const key = await queueSend(dev.client, DRAFT, ACC);
    c.online();
    await settle();
    expect(b.drafts.size).toBe(0);
    expect((await dev.client.call('getDraft', DRAFT))?.status).toBe('pending_send');

    // The connection returns: the `online` hint creates the backend draft and sends it with the send key.
    b.net.online = true;
    c.online();
    await settle();
    expect(b.drafts.get(DRAFT)).toMatchObject({ account_id: ACC });
    expect(b.sends).toEqual([{ draftId: DRAFT, key, org: ORG }]);
    expect(await dev.client.call('getDraft', DRAFT)).toMatchObject({ status: 'sending' });
    c.online();
    await settle();
    expect(b.sends).toHaveLength(1);

    // Stop: no listener left, the store is closed.
    running.stop();
    await running.closed;
    expect(c.fns.size).toBe(0);
    expect(dev.log.at(-1)).toBe('close');
  });

  it('stop("signOut") wipes the session store: rows and profile keys are gone, the file is deleted (ADR-0002)', async () => {
    const dev = await storeDevice();
    const b = api();
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, timers: noTimers });
    await running.ready;
    b.net.online = false;
    await queueSend(dev.client, DRAFT, ACC);
    const profile = { instanceId: SERVER, organizationId: ORG };
    expect(await dev.keys.load(await profileKey(profile))).not.toBeNull();

    running.stop('signOut');
    await running.closed;
    expect(dev.log).toEqual([`open ${SERVER} ${ORG} persistent`, 'signOut delete']);
    expect(dev.deleted).toHaveLength(1);
    expect(await dev.keys.load(await profileKey(profile))).toBeNull();
    // The next sign-in of the same profile finds nothing of the first one's mail.
    await dev.client.open(profile, { persistent: true });
    expect(await dev.client.call('listAccounts')).toEqual([]);
    expect(await dev.client.call('getDraft', DRAFT)).toBeNull();
  });

  it('plain stop() (unmount, another session) keeps the cache: it only closes the store', async () => {
    const dev = await storeDevice();
    const b = api();
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, timers: noTimers });
    await running.ready;
    b.net.online = false;
    await queueSend(dev.client, DRAFT, ACC);
    running.stop();
    await running.closed;
    expect(dev.log.at(-1)).toBe('close');
    expect(dev.deleted).toEqual([]);
    await dev.client.open({ instanceId: SERVER, organizationId: ORG }, { persistent: true });
    expect((await dev.client.call('getDraft', DRAFT))?.status).toBe('pending_send');
  });

  it('a fresh profile starts the accounts the backend lists; a failed listing keeps the stored ones running', async () => {
    const dev = await storeDevice();
    const b = api();
    b.listed.accounts = [account(ACC), account(ACC2, 3)];
    const c = connectivity();
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, connectivity: c.events, timers: noTimers });
    await running.ready;
    expect(b.listed.orgs).toEqual([ORG]);
    expect(running.runtimes.map((r) => r.health.accountId)).toEqual([ACC, ACC2]);
    expect((await dev.client.call('listAccounts')).map((a) => a.accountId)).toEqual([ACC, ACC2]);

    // A Send queued offline for a listed account leaves once the connection returns.
    b.net.online = false;
    await dev.client.call('saveDraft', { draftId: DRAFT, accountId: ACC2, to: ['ayşe@örnek.tr'], cc: [], subject: 'Toplantı', body: 'Yarın 10:00' });
    const { sendKey } = await dev.client.call('queueSend', DRAFT);
    b.net.online = true;
    b.listed.accounts = null; // the listing now fails: the pass goes on with the store's accounts
    c.online();
    await settle();
    expect(b.sends).toEqual([{ draftId: DRAFT, key: sendKey, org: ORG }]);
    expect(running.runtimes).toHaveLength(2);
    running.stop();
    await running.closed;
  });

  it('a push wake-up reconciles every account through the change feed, once per event ID (P10.13, E07)', async () => {
    // Expected (docs/architecture/client.md "Push wake-up", ADR-0013): a push is a hint; the page runs a delta pass
    // of every account on each new event ID, ignores a repeated ID and anything that is not a wake-up, and stops
    // listening on stop().
    const dev = await storeDevice();
    const b = api();
    b.listed.accounts = [account(ACC), account(ACC2, 3)];
    const reads: string[] = [];
    const feed = b.client as unknown as Record<string, (o: { accountId: string }) => Promise<never>>;
    for (const name of ['getAccountSnapshot', 'getAccountChanges']) {
      feed[name] = async (o) => {
        reads.push(o.accountId);
        throw new TypeError('Failed to fetch');
      };
    }
    const listeners = new Set<(payload: unknown) => void>();
    const wakeUps = { onPushWakeUp: (fn: (payload: unknown) => void) => (listeners.add(fn), () => void listeners.delete(fn)) };
    const push = (payload: unknown) => [...listeners].forEach((fn) => fn(payload));
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, wakeUps, timers: noTimers });
    await running.ready;
    await settle();
    const before = reads.length;
    expect(new Set(reads)).toEqual(new Set([ACC, ACC2]));

    push({ v: 1, e: 'AAAAAAAAAAAAAAAAAAAAAA', t: 'mail' });
    await settle();
    const afterFirst = reads.length;
    expect(reads.slice(before).sort()).toEqual([ACC, ACC2]);

    // The same event again (another delivery of the same push), junk, an unknown kind: nothing more.
    push({ v: 1, e: 'AAAAAAAAAAAAAAAAAAAAAA', t: 'mail' });
    push('not a wake-up');
    push({ v: 1, e: 'BBBBBBBBBBBBBBBBBBBBBB', t: 'calendar' });
    push({ v: 2, e: 'CCCCCCCCCCCCCCCCCCCCCC', t: 'mail' });
    await settle();
    expect(reads.length).toBe(afterFirst);

    // A new event reconciles again.
    push({ v: 1, e: 'DDDDDDDDDDDDDDDDDDDDDD', t: 'mail', p: { f: 'Ayşe', s: 'Toplantı' } });
    await settle();
    expect(reads.slice(afterFirst).sort()).toEqual([ACC, ACC2]);

    running.stop();
    await running.closed;
    expect(listeners.size).toBe(0);
  });

  it('retries a bootstrap that failed offline and starts an account that appears later', async () => {
    const dev = await storeDevice();
    await dev.client.open({ instanceId: SERVER, organizationId: ORG }, { persistent: true });
    const key = await queueSend(dev.client, DRAFT, ACC);
    await dev.client.close();

    const b = api();
    b.listed.accounts = [];
    b.net.online = false;
    const c = connectivity();
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: true, connectivity: c.events, timers: noTimers });
    await settle();
    expect(dev.log).toEqual([]); // no organization without a connection: nothing opened, nothing sent
    expect(b.sends).toHaveLength(0);

    b.net.online = true;
    c.online();
    await running.ready;
    await settle();
    expect(dev.log).toEqual([`open ${SERVER} ${ORG} memory`]);
    expect(running.runtimes).toHaveLength(0); // a "public computer" store starts empty: the old draft is not there

    // An account reaches the store later and a Send is queued for it: the next hint starts its runtime and it sends.
    b.listed.accounts = [account(ACC2)];
    const key2 = await queueSend(dev.client, DRAFT2, ACC2);
    c.online();
    await settle();
    expect(running.runtimes.map((r) => r.health.accountId)).toEqual([ACC2]);
    expect(b.sends).toEqual([{ draftId: DRAFT2, key: key2, org: ORG }]);
    expect(key2).not.toBe(key);
    running.stop();
    await running.closed;
    expect(c.fns.size).toBe(0);
  });

  it('kick() sends a queued mail although the account list hangs; it never rejects, also after stop (P20.05)', async () => {
    const dev = await storeDevice();
    const b = api();
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, timers: noTimers });
    await running.ready;
    await settle();
    let release: () => void = () => undefined;
    (b.client as unknown as { listAccounts: () => Promise<unknown> }).listAccounts = () => new Promise((_res, rej) => { release = () => rej(new TypeError('Failed to fetch')); });
    const key = await queueSend(dev.client, DRAFT, ACC);
    const kicked = running.kick();
    await settle();
    expect(b.sends).toEqual([{ draftId: DRAFT, key, org: ORG }]);
    release();
    await kicked;
    running.stop();
    await running.closed;
    await running.kick();
  });

  it.each(['close', 'signOut'] as const)('stop(%s) ends a hanging envelope fill, then the store; a late answer writes nothing (P20.05)', async (mode) => {
    const dev = await storeDevice();
    const b = api();
    const fake = new FakeBackend(ACC, rng(3));
    const inbox = fake.addFolder('Gelen Kutusu', 'inbox');
    const id = fake.createMessage(Date.now() - 60_000, [inbox.folder_id]).message_id;
    let answer: ((v: unknown) => void) | null = null;
    let signal: AbortSignal | undefined;
    Object.assign(b.client, {
      getAccountSnapshot: fake.getAccountSnapshot.bind(fake),
      getAccountChanges: fake.getAccountChanges.bind(fake),
      getMessageEnvelopes: (o: { signal?: AbortSignal }) => {
        signal = o.signal;
        return new Promise((res) => { answer = res; });
      },
    });
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, timers: noTimers });
    await running.ready;
    await vi.waitFor(() => expect(answer).not.toBeNull());
    const calls: string[] = [];
    const call = dev.store.call.bind(dev.store) as (...a: unknown[]) => Promise<unknown>;
    (dev.store as unknown as { call: typeof call }).call = (...a) => (calls.push(String(a[0])), call(...a));
    running.stop(mode);
    await running.closed;
    expect(signal?.aborted).toBe(true);
    expect(dev.log.at(-1)).toBe(mode === 'close' ? 'close' : 'signOut delete');
    (answer as unknown as (v: unknown) => void)({ envelopes: [{ message_id: id, from: [], sender: [], to: [], cc: [], bcc: [], reply_to: [] }], missing: [] });
    await settle();
    expect(calls).toEqual([]);
  });
});

describe('sign-out of a session that never learned its organization (P8.35)', () => {
  /** An earlier online session on this device left ORG's persistent store (a queued draft) and recorded it. */
  async function earlierSession(dev: Awaited<ReturnType<typeof storeDevice>>, profiles = knownProfiles(localStorage)) {
    const b = api();
    const first = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles, timers: noTimers });
    await first.ready;
    await queueSend(dev.client, DRAFT, ACC);
    first.stop();
    await first.closed;
    dev.log.length = 0;
    return profiles;
  }

  beforeEach(() => localStorage.clear());

  it('wipes the recorded profile by its stored key: rows, keys and file are gone, the record is dropped', async () => {
    const dev = await storeDevice();
    const profiles = await earlierSession(dev);
    expect(profiles.organizations(SERVER)).toEqual([ORG]);
    const profile = { instanceId: SERVER, organizationId: ORG };
    expect(await dev.keys.load(await profileKey(profile))).not.toBeNull();

    // Reload offline: GET /v1/me fails, the session never learns its organization, then the user signs out.
    const b = api();
    b.net.online = false;
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles, timers: noTimers });
    await settle();
    expect(running.organizationId).toBeNull();
    expect(dev.log).toEqual([]);
    running.stop('signOut');
    await running.closed;

    expect(dev.log).toEqual([`open ${SERVER} ${ORG} persistent`, 'signOut delete']);
    expect(dev.deleted).toHaveLength(1);
    expect(await dev.keys.load(await profileKey(profile))).toBeNull();
    expect(profiles.organizations(SERVER)).toEqual([]);
    await dev.client.open(profile, { persistent: true });
    expect(await dev.client.call('getDraft', DRAFT)).toBeNull();
    expect(await dev.client.call('listAccounts')).toEqual([]);
  });

  it('a session ended from another device before it learned its organization wipes no other profile (P20.02)', async () => {
    const dev = await storeDevice();
    const profiles = await earlierSession(dev);
    const b = api();
    b.net.online = false;
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles, timers: noTimers });
    await settle();
    running.stop('signOut', { everyProfile: false });
    await running.closed;
    expect(dev.log).toEqual([]);
    expect(dev.deleted).toEqual([]);
    expect(profiles.organizations(SERVER)).toEqual([ORG]);
  });

  it('removing the data of this device covers every recorded server and unrecorded profiles; a failure stays recorded (P20.02)', async () => {
    const dev = await storeDevice();
    const profiles = await earlierSession(dev);
    const other: LocalProfile = { instanceId: 'https://other.example.net', organizationId: ORG };
    const unrecorded: LocalProfile = { instanceId: SERVER, organizationId: '01900000-0000-7000-8000-00000000a003' };
    for (const p of [other, unrecorded]) {
      await dev.client.open(p, { persistent: true });
      await queueSend(dev.client, DRAFT, ACC);
      await dev.client.close();
    }
    profiles.remember(other);
    const open = dev.store.open.bind(dev.store);
    let broken = true;
    dev.store.open = (p, o) => (broken && p.instanceId === other.instanceId ? Promise.reject(new Error('locked')) : open(p, o));
    expect(await wipeDevice(dev.store, profiles)).toBe(false);
    expect(profiles.all()).toEqual([other]);
    expect([...dev.files.keys()]).toEqual([profileDbFile(await profileKey(other))]);
    broken = false;
    expect(await wipeDevice(dev.store, profiles)).toBe(true);
    expect(profiles.all()).toEqual([]);
    expect(dev.files.size).toBe(0);
  });

  it('wipes every profile recorded for this server, none of another server', async () => {
    const dev = await storeDevice();
    const profiles = knownProfiles(localStorage);
    const ORG2 = '01900000-0000-7000-8000-00000000a002';
    const OTHER = 'https://other.example.net';
    profiles.remember({ instanceId: SERVER, organizationId: ORG });
    profiles.remember({ instanceId: SERVER, organizationId: ORG2 });
    profiles.remember({ instanceId: OTHER, organizationId: ORG });
    const b = api();
    b.net.online = false;
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles, timers: noTimers });
    await settle();
    running.stop('signOut');
    await running.closed;
    expect(dev.log).toEqual([
      `open ${SERVER} ${ORG} persistent`, 'signOut delete',
      `open ${SERVER} ${ORG2} persistent`, 'signOut delete',
    ]);
    expect(profiles.organizations(SERVER)).toEqual([]);
    expect(profiles.organizations(OTHER)).toEqual([ORG]);
  });

  it('a session whose organization is known wipes only its own profile and drops only its record', async () => {
    const dev = await storeDevice();
    const profiles = knownProfiles(localStorage);
    const ORG2 = '01900000-0000-7000-8000-00000000a002';
    profiles.remember({ instanceId: SERVER, organizationId: ORG2 });
    const running = startMailRuntimes({ api: api().client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles, timers: noTimers });
    await running.ready;
    expect(profiles.organizations(SERVER)).toEqual([ORG2, ORG]);
    running.stop('signOut');
    await running.closed;
    expect(dev.log).toEqual([`open ${SERVER} ${ORG} persistent`, 'signOut delete']);
    expect(profiles.organizations(SERVER)).toEqual([ORG2]);
  });

  it('a "public computer" session records nothing and leaves the persistent profiles alone', async () => {
    const dev = await storeDevice();
    const profiles = await earlierSession(dev);
    const shared = startMailRuntimes({ api: api().client, store: dev.store, server: SERVER_ID, publicComputer: true, profiles, timers: noTimers });
    await shared.ready;
    shared.stop('signOut');
    await shared.closed;
    expect(profiles.organizations(SERVER)).toEqual([ORG]);

    dev.log.length = 0;
    const b = api();
    b.net.online = false;
    const offline = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: true, profiles, timers: noTimers });
    await settle();
    offline.stop('signOut');
    await offline.closed;
    expect(dev.log).toEqual([]);
    expect(profiles.organizations(SERVER)).toEqual([ORG]);
    expect(await dev.keys.load(await profileKey({ instanceId: SERVER, organizationId: ORG }))).not.toBeNull();
  });

  it('a wipe mark stays until the profile is forgotten; opening another profile leaves it (P20.18)', () => {
    const profiles = knownProfiles(localStorage);
    const a: LocalProfile = { instanceId: SERVER, organizationId: ORG };
    const b: LocalProfile = { instanceId: 'https://other.example.net', organizationId: ORG };
    profiles.remember(a);
    expect(profiles.marked()).toEqual([]);
    profiles.mark(a);
    profiles.mark(a);
    profiles.remember(a);
    profiles.remember(b);
    expect(knownProfiles(localStorage).all()).toEqual([a, b]);
    expect(knownProfiles(localStorage).marked()).toEqual([a]);
    profiles.mark(b);
    profiles.forget(a);
    expect(profiles.marked()).toEqual([b]);
    // Only a real mark counts.
    localStorage.setItem('towhom.localProfiles', JSON.stringify([{ ...a, wipe: 'true' }, { ...b, wipe: null }]));
    expect(profiles.all()).toEqual([a, b]);
    expect(profiles.marked()).toEqual([]);
  });

  it('the record survives broken or foreign storage contents and holds no duplicates', () => {
    for (const junk of ['{not json', '42', '{"a":1}', '[1,"x",{"instanceId":5}]', 'null']) {
      localStorage.clear();
      localStorage.setItem('towhom.localProfiles', junk);
      const profiles = knownProfiles(localStorage);
      expect(profiles.organizations(SERVER)).toEqual([]);
      profiles.remember({ instanceId: SERVER, organizationId: ORG });
      profiles.remember({ instanceId: SERVER, organizationId: ORG });
      expect(profiles.organizations(SERVER)).toEqual([ORG]);
    }
    // No storage at all (blocked localStorage): nothing is recorded, nothing throws.
    const none = knownProfiles(undefined);
    none.remember({ instanceId: SERVER, organizationId: ORG });
    expect(none.organizations(SERVER)).toEqual([]);
    const throwing = knownProfiles({
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => undefined,
    });
    throwing.remember({ instanceId: SERVER, organizationId: ORG });
    expect(throwing.organizations(SERVER)).toEqual([]);
  });
});

describe('offline sign-out and profiles opened before the record existed (P8.36)', () => {
  const OTHER: LocalProfile = { instanceId: 'https://other.example.net', organizationId: ORG };
  const PRE: LocalProfile = { instanceId: SERVER, organizationId: ORG };

  /**
   * A build without the record (before P8.35) opened PRE and cached mail; nothing names it in the record. With
   * `queued`, it also queued a Send that never left the device (P8 review r1: such a profile is kept, it may be another
   * server's and the draft exists nowhere else).
   */
  async function preRecordProfile(dev: Awaited<ReturnType<typeof storeDevice>>, queued = false, p: LocalProfile = PRE) {
    await dev.client.open(p, { persistent: true });
    await dev.client.call('upsertAccount', account(ACC));
    if (queued) await queueSend(dev.client, DRAFT, ACC);
    await dev.client.close();
    dev.log.length = 0;
  }

  beforeEach(() => localStorage.clear());

  it('wipes the unrecorded profile by its file: keys dropped, file deleted; a recorded profile of another server stays', async () => {
    const dev = await storeDevice();
    await preRecordProfile(dev);
    const profiles = knownProfiles(localStorage);
    profiles.remember(OTHER);
    await dev.client.open(OTHER, { persistent: true });
    await dev.client.close();
    expect(profiles.organizations(SERVER)).toEqual([]);

    const b = api();
    b.net.online = false;
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles, timers: noTimers });
    await settle();
    expect(running.organizationId).toBeNull();
    running.stop('signOut');
    await running.closed;

    const [pre, other] = [await profileKey(PRE), await profileKey(OTHER)];
    expect(dev.deleted).toEqual([profileDbFile(pre)]);
    expect(await dev.keys.load(pre)).toBeNull();
    expect(await dev.keys.load(other)).not.toBeNull();
    expect(profiles.organizations(OTHER.instanceId)).toEqual([ORG]);
  });

  it('a recorded profile of this server is wiped as before and the unrecorded one too, each once', async () => {
    const dev = await storeDevice();
    await preRecordProfile(dev);
    const ORG2 = '01900000-0000-7000-8000-00000000a002';
    const REC: LocalProfile = { instanceId: SERVER, organizationId: ORG2 };
    const profiles = knownProfiles(localStorage);
    profiles.remember(REC);
    await dev.client.open(REC, { persistent: true });
    await dev.client.close();
    dev.log.length = 0;

    const b = api();
    b.net.online = false;
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles, timers: noTimers });
    await settle();
    running.stop('signOut');
    await running.closed;
    expect(dev.log).toEqual([`open ${SERVER} ${ORG2} persistent`, 'signOut delete']);
    expect([...dev.deleted].sort()).toEqual([profileDbFile(await profileKey(REC)), profileDbFile(await profileKey(PRE))].sort());
    expect(await dev.keys.load(await profileKey(PRE))).toBeNull();
    expect(await dev.keys.load(await profileKey(REC))).toBeNull();
    expect(profiles.organizations(SERVER)).toEqual([]);
  });

  /** Signs out offline (the organization never learned) on SERVER with the device's record. */
  async function offlineSignOut(dev: Awaited<ReturnType<typeof storeDevice>>) {
    const b = api();
    b.net.online = false;
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles: knownProfiles(localStorage), timers: noTimers });
    await settle();
    expect(running.organizationId).toBeNull();
    running.stop('signOut');
    await running.closed;
  }

  it('wipes an unrecorded profile of this server even when its queued Send has not left the device (P8.38)', async () => {
    const dev = await storeDevice();
    await preRecordProfile(dev, true);
    await offlineSignOut(dev);

    const pre = await profileKey(PRE);
    expect(dev.deleted).toEqual([profileDbFile(pre)]);
    expect(await dev.keys.load(pre)).toBeNull();
    expect((await dev.client.open(PRE, { persistent: true })).outcome).toBe('fresh');
    expect(await dev.client.call('getDraft', DRAFT)).toBeNull();
  });

  it('keeps an unrecorded profile of another server whose queued Send has not left the device (P8 review r1)', async () => {
    const dev = await storeDevice();
    const OTHER: LocalProfile = { instanceId: 'https://other.example.net', organizationId: ORG };
    await preRecordProfile(dev, true, OTHER);
    await offlineSignOut(dev);

    const other = await profileKey(OTHER);
    expect(dev.deleted).toEqual([]);
    expect(await dev.keys.load(other)).not.toBeNull();
    expect((await dev.client.open(OTHER, { persistent: true })).outcome).toBe('reused');
    expect(await dev.client.call('getDraft', DRAFT)).toMatchObject({ status: 'pending_send' });
  });

  it('wipes a profile from before the server stamp even with a queued Send (KR45: sign-out wipe wins)', async () => {
    const dev = await storeDevice();
    const OTHER: LocalProfile = { instanceId: 'https://other.example.net', organizationId: ORG };
    await preRecordProfile(dev, true, OTHER);
    const other = await profileKey(OTHER);
    dev.files.get(profileDbFile(other))?.exec(`DELETE FROM settings WHERE k = '${SERVER_STAMP_SETTING}'`);
    await offlineSignOut(dev);

    expect(dev.deleted).toEqual([profileDbFile(other)]);
    expect(await dev.keys.load(other)).toBeNull();
  });

  it('a "public computer" offline sign-out leaves the unrecorded persistent profile alone', async () => {
    const dev = await storeDevice();
    await preRecordProfile(dev);
    const b = api();
    b.net.online = false;
    const running = startMailRuntimes({ api: b.client, store: dev.store, server: SERVER_ID, publicComputer: true, profiles: knownProfiles(localStorage), timers: noTimers });
    await settle();
    running.stop('signOut');
    await running.closed;
    expect(dev.deleted).toEqual([]);
    expect(await dev.keys.load(await profileKey(PRE))).not.toBeNull();
  });
});

// ---- The App wiring: a completed product sign-in starts the runtimes over the session's backend client. ----

interface Seen {
  url: string;
  method: string;
  body: string | undefined;
}

function backend(seen: Seen[], net: { online: boolean; org?: string }, accounts: AccountSummary[] = [account(ACC)]): typeof fetch {
  const caps = {
    instance: { name: 'Example Mail', official: false },
    api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
    features: [],
    push: { web_push: false, mobile: 'none' },
  };
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const path = url.slice(SERVER.length);
    if (url === `${SERVER}/v1/capabilities`) return json(caps);
    if (url === `${SERVER}/health`) return new Response('{"status":"ok","provider":"fake"}', { status: 200 });
    if (url === `${SERVER}/v1/auth/token`) {
      return json({ access_token: 'twa_access', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_refresh', refresh_expires_in: 2_592_000 });
    }
    if (!net.online) throw new TypeError('Failed to fetch');
    seen.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
    if (path === '/v1/me') return json({ user_id: 'u-1', locale: 'tr', organization_id: net.org ?? ORG, organizations: [] });
    if (path === '/v1/accounts' && method === 'GET') return json({ accounts });
    if (path === '/v1/drafts' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { draft_id: string; account_id: string };
      return json({ draft_id: body.draft_id, account_id: body.account_id, revision: 1, held: false });
    }
    if ((path === `/v1/drafts/${DRAFT}/send` && method === 'POST') || path === '/v1/operations/op-1') {
      // The provider has accepted it by the time a run asks (P21.06).
      return json({ operation_id: 'op-1', status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r', send_state: method === 'POST' ? 'pending_undo' : 'accepted' });
    }
    if (path === '/v1/sessions/current' && method === 'DELETE') return json({ session_id: 's', revoked: true });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

function surface(path: string) {
  const assigned: string[] = [];
  const scope: WebScope = {
    location: { origin: PAGE, href: `${PAGE}${path}`, pathname: new URL(`${PAGE}${path}`).pathname, assign: (u) => assigned.push(u) },
    history: { replaceState: () => undefined },
  };
  return { adapter: createWebAdapter(scope), assigned };
}

let host: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

async function mount(app: React.ReactElement) {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => r.render(<StrictMode>{app}</StrictMode>));
  const el = host;
  const click = (text: string) => act(async () => {
    const b = [...el.querySelectorAll('button')].find((x) => x.textContent === text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
    b.click();
  });
  return { el, click, ...ways(el), settle: () => act(settle) };
}

describe('the shipped app runs the mail runtimes (P8.33)', () => {
  it('after sign-in, a Send queued offline leaves on the online event; sign-out stops the runtimes', async () => {
    const dev = await storeDevice();
    await dev.client.open({ instanceId: SERVER, organizationId: ORG }, { persistent: true });
    const key = await queueSend(dev.client, DRAFT, ACC);
    await dev.client.close();
    dev.log.length = 0;

    const seen: Seen[] = [];
    const net = { online: true };
    const c = connectivity();
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={backend(seen, net)} localStore={() => dev.store} connectivity={c.events} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    // The browser comes back while the connection is down: signed in, but nothing reaches the backend yet.
    net.online = false;
    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    const b = await mount(<App adapter={back.adapter} fetch={backend(seen, net)} localStore={() => dev.store} connectivity={c.events} />);
    await b.settle();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(seen).toHaveLength(0);
    expect(c.fns.size).toBeGreaterThan(0);

    // The connection returns: the session's store opens and the queued Send is created and sent with its key.
    net.online = true;
    await act(async () => c.online());
    await b.settle();
    await act(async () => c.online());
    await b.settle();
    expect(dev.log[0]).toBe(`open ${SERVER} ${ORG} persistent`);
    const draftCreate = seen.find((s) => s.url === `${SERVER}/v1/drafts` && s.method === 'POST');
    expect(JSON.parse(draftCreate?.body ?? '{}')).toMatchObject({ draft_id: DRAFT, account_id: ACC });
    const sends = seen.filter((s) => s.url === `${SERVER}/v1/drafts/${DRAFT}/send`);
    expect(sends).toHaveLength(1);
    expect(await dev.client.call('getDraft', DRAFT)).toBeNull();
    expect(key).toBeTruthy();

    // Sign-out: the runtimes stop listening and the store is wiped (ADR-0002 default), not merely closed.
    await b.signOut();
    await b.settle();
    expect(c.fns.size).toBe(0);
    expect(dev.log.at(-1)).toBe('signOut delete');
    expect(dev.log).not.toContain('close');
    expect(dev.deleted).toHaveLength(1);
    expect(await dev.keys.load(await profileKey({ instanceId: SERVER, organizationId: ORG }))).toBeNull();
  });

  it('sign-out of a session that came back offline wipes the profile an earlier session left (P8.35)', async () => {
    const dev = await storeDevice();
    const earlier = startMailRuntimes({ api: api().client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles: knownProfiles(localStorage), timers: noTimers });
    await earlier.ready;
    await queueSend(dev.client, DRAFT, ACC);
    earlier.stop();
    await earlier.closed;
    dev.log.length = 0;

    const seen: Seen[] = [];
    const net = { online: true };
    const c = connectivity();
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={backend(seen, net)} localStore={() => dev.store} connectivity={c.events} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    net.online = false;
    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    const b = await mount(<App adapter={back.adapter} fetch={backend(seen, net)} localStore={() => dev.store} connectivity={c.events} />);
    await b.settle();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(dev.log).toEqual([]);

    // P20.02: the store was never opened, so what waits there cannot be counted: it asks without numbers.
    await b.signOut();
    await b.settle();
    expect(b.el.querySelector('[role="alertdialog"]')?.textContent).toContain('could not check');
    expect(b.el.querySelector('[data-unsent]')).toBeNull();
    expect(dev.log).toEqual([]);
    await b.click('Sign out and delete');
    await b.settle();
    expect(dev.log).toEqual([`open ${SERVER} ${ORG} persistent`, 'signOut delete']);
    expect(dev.deleted).toHaveLength(1);
    expect(await dev.keys.load(await profileKey({ instanceId: SERVER, organizationId: ORG }))).toBeNull();
    expect(knownProfiles(localStorage).organizations(SERVER)).toEqual([]);
  }, 30_000); // the way out comes after 10 s: the app cannot open

  /**
   * Signs in over the real App with a 600 s access token and a mailbox holding a draft, a queued send and a waiting
   * action, then lets the access token expire. `refresh` answers the refreshes; `down` stops every resource.
   */
  async function expiredSession(refresh: () => Response) {
    const dev = await storeDevice();
    const mail = new FakeBackend(ACC);
    const inbox = mail.addFolder('Gelen Kutusu', 'inbox');
    const m = mail.createMessage(Date.parse('2026-12-24T08:00:00Z'), [inbox.folder_id]);
    await dev.client.open({ instanceId: SERVER, organizationId: ORG }, { persistent: true });
    await dev.client.call('upsertAccount', account(ACC));
    await new SyncEngine({ api: mail, store: storeClientSyncStore(dev.client) }).sync(ACC);
    await dev.client.close();
    dev.log.length = 0;

    const seen: Seen[] = [];
    const net: { online: boolean; org?: string } = { online: true };
    const c = connectivity();
    const refreshes: { token: unknown; key: string | null }[] = [];
    const unauthenticated: string[] = [];
    const inner = backend(seen, net);
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === `${SERVER}/v1/auth/token`) {
        const body = JSON.parse(String(init?.body)) as { grant_type: string; refresh_token?: string };
        if (body.grant_type === 'refresh_token') {
          refreshes.push({ token: body.refresh_token, key: headers.get('Idempotency-Key') });
          return refresh();
        }
      } else if (url.startsWith(`${SERVER}/v1/`) && url !== `${SERVER}/v1/capabilities` && !headers.has('Authorization')) {
        unauthenticated.push(url);
      }
      if (url === `${SERVER}/v1/actions`) {
        seen.push({ url, method: 'POST', body: String(init?.body) });
        return new Response(JSON.stringify({ operation_id: 'op-a', status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r' }), { status: 200 });
      }
      return inner(input, init);
    }) as typeof fetch;
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={fetchFn} localStore={() => dev.store} connectivity={c.events} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;
    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    // The app stays open; later redirects reach its live listener (Electron, mobile deep links).
    const listeners = new Set<(url: string) => void>();
    const adapter = {
      ...back.adapter,
      onAuthCallback: (l: (url: string) => void) => {
        listeners.add(l);
        const stop = back.adapter.onAuthCallback(l);
        return () => {
          listeners.delete(l);
          stop();
        };
      },
    };
    const deliver = (url: string) => act(async () => {
      for (const l of listeners) l(url);
      await settle();
    });
    const b = await mount(<App adapter={adapter} fetch={fetchFn} localStore={() => dev.store} connectivity={c.events} />);
    await b.settle();
    expect(dev.log).toEqual([`open ${SERVER} ${ORG} persistent`]);
    /** Signs in from the sign-in screen of the still open app. */
    const signIn = async () => {
      await b.click('Connect');
      await b.settle();
      await b.click('Continue in your browser');
      await b.settle();
      const again = new URL(back.assigned.at(-1) ?? '').searchParams.get('state') ?? '';
      await deliver(`${PAGE}/auth/callback?code=twc_again&state=${encodeURIComponent(again)}`);
      await b.settle();
    };

    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 700_000);
    await dev.client.call('saveDraft', { draftId: DRAFT2, accountId: ACC, to: [], cc: [], subject: 'Taslak', body: 'yarım' });
    await dev.client.call('enqueueAction', { accountId: ACC, kind: 'set_read', value: true, messageIds: [m.message_id] });
    await queueSend(dev.client, DRAFT, ACC);
    seen.length = 0;
    return { dev, c, b, seen, net, refreshes, unauthenticated, signIn, deliver };
  }
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const error = (status: number, code: string) => answer(status, { error: { code, message: 'x', retryable: status === 503, request_id: 'req_1' } });

  it('a refresh answered 503 keeps session, draft, queued send and action; they leave once when it answers (P20.01)', async () => {
    let up = false;
    const x = await expiredSession(() => (up
      ? answer(200, { access_token: 'twa_2', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_2', refresh_expires_in: 2_592_000 })
      : error(503, 'provider_unavailable')));
    await act(async () => x.c.online());
    await x.b.settle();
    expect(x.refreshes.length).toBeGreaterThan(0);
    expect(x.b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(x.dev.log).toEqual([`open ${SERVER} ${ORG} persistent`]);
    expect((await x.dev.client.call('getDraft', DRAFT))?.status).toBe('pending_send');
    expect(await x.dev.client.call('getDraft', DRAFT2)).toMatchObject({ subject: 'Taslak' });
    expect(await x.dev.client.call('listActions', ACC)).toMatchObject([{ attempts: 0 }]);
    expect(x.seen).toEqual([]);

    up = true;
    await new Promise((res) => setTimeout(res, 1100)); // the action's first pause (1 s at most) is over
    await act(async () => x.c.online());
    await x.b.settle();
    await act(async () => x.c.online());
    await x.b.settle();
    expect(x.seen.filter((s) => s.url === `${SERVER}/v1/drafts/${DRAFT}/send`)).toHaveLength(1);
    expect(x.seen.filter((s) => s.url === `${SERVER}/v1/actions`)).toHaveLength(1);
    expect(await x.dev.client.call('getDraft', DRAFT)).toBeNull();
    expect(await x.dev.client.call('getDraft', DRAFT2)).toMatchObject({ subject: 'Taslak' });
    expect(new Set(x.refreshes.map((r) => `${String(r.token)} ${r.key}`)).size).toBe(1);
    expect(x.unauthenticated).toEqual([]);
    expect(x.dev.log).toEqual([`open ${SERVER} ${ORG} persistent`]);
  });

  const OPEN = `open ${SERVER} ${ORG} persistent`;
  const PROFILE: LocalProfile = { instanceId: SERVER, organizationId: ORG };
  const rotated = () => answer(200, { access_token: 'twa_2', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_2', refresh_expires_in: 2_592_000 });
  const sendsOf = (seen: Seen[]) => seen.filter((s) => s.url === `${SERVER}/v1/drafts/${DRAFT}/send`);
  const revokes = (seen: Seen[]) => seen.filter((s) => s.method === 'DELETE' && s.url === `${SERVER}/v1/sessions/current`);
  const kept = async (dev: Awaited<ReturnType<typeof storeDevice>>) => {
    expect(dev.log).not.toContain('signOut delete');
    expect(dev.deleted).toEqual([]);
    expect(await dev.keys.load(await profileKey(PROFILE))).not.toBeNull();
  };
  const wiped = async (dev: Awaited<ReturnType<typeof storeDevice>>) => {
    expect(dev.log.at(-1)).toBe('signOut delete');
    expect(dev.deleted).toEqual([profileDbFile(await profileKey(PROFILE))]);
    expect(await dev.keys.load(await profileKey(PROFILE))).toBeNull();
    expect(knownProfiles(localStorage).all()).toEqual([]);
  };

  it('a refresh answered 401 unauthorized keeps the store; the same user signs in again and the send leaves once (P20.02)', async () => {
    const x = await expiredSession(() => error(401, 'unauthorized'));
    await act(async () => x.c.online());
    await x.b.settle();
    expect(x.b.el.querySelector('[data-session="signed-in"]')).toBeNull();
    expect(x.b.el.querySelector('[data-session-ended]')?.textContent).toContain('Your drafts are still on this device');
    expect(x.refreshes).toHaveLength(1);
    expect(x.dev.log).toEqual([OPEN, 'close']);
    await kept(x.dev);
    expect(sendsOf(x.seen)).toEqual([]);

    await x.signIn();
    await act(async () => x.c.online());
    await x.b.settle();
    expect(x.b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(x.dev.log).toEqual([OPEN, 'close', OPEN]);
    expect(await x.dev.client.call('getDraft', DRAFT2)).toMatchObject({ subject: 'Taslak', status: 'draft' });
    expect(sendsOf(x.seen)).toHaveLength(1);
    await kept(x.dev);
  });

  it('a refresh answered 401 session_revoked wipes rows, keys and file and says so (P20.02)', async () => {
    const x = await expiredSession(() => error(401, 'session_revoked'));
    await act(async () => x.c.online());
    await x.b.settle();
    expect(x.b.el.querySelector('[data-session="signed-in"]')).toBeNull();
    expect(x.b.el.querySelector('[role="alertdialog"]')).toBeNull();
    expect(x.b.el.querySelector('[data-session-ended]')?.textContent).toContain('signed out from another device');
    expect(x.b.el.querySelector('[data-left-behind]')).toBeNull();
    await wiped(x.dev);
    await x.dev.client.open(PROFILE, { persistent: true });
    expect(await x.dev.client.call('listDrafts')).toEqual([]);
    expect(await x.dev.client.call('listActions')).toEqual([]);
    expect(x.c.fns.size).toBe(0);
  });

  const startAgain = async (dev: Awaited<ReturnType<typeof storeDevice>>) => {
    await act(async () => root?.unmount());
    root = undefined;
    dev.log.length = 0;
    const again = await mount(<App adapter={surface('/').adapter} fetch={backend([], { online: true })} localStore={() => dev.store} />);
    await again.settle();
    return again;
  };
  const endedText = (el: HTMLElement) => el.querySelector('[data-session-ended]')?.textContent ?? '';

  it('a wipe that fails is never called done; the next start finishes it (P20.18)', async () => {
    const x = await expiredSession(() => error(401, 'session_revoked'));
    x.dev.broken.deletes = 1;
    await act(async () => x.c.online());
    await x.b.settle();
    expect(x.dev.deleted).toEqual([]);
    expect(endedText(x.b.el)).toContain('signed out from another device');
    expect(endedText(x.b.el)).not.toContain('was removed');
    expect(endedText(x.b.el)).toContain('Remove data from this device');
    expect(x.b.el.querySelector('[data-action="local-data-remove"]')).not.toBeNull();
    expect(knownProfiles(localStorage).all()).toEqual([PROFILE]);
    expect(knownProfiles(localStorage).marked()).toEqual([PROFILE]);

    const again = await startAgain(x.dev);
    await wiped(x.dev);
    expect(again.el.querySelector('[data-left-behind]')).toBeNull();
  });

  it('a sign-out whose wipe fails says so; the profile is wiped before the next sign-in opens it (P20.18)', async () => {
    const x = await expiredSession(rotated);
    x.dev.broken.deletes = 1;
    await x.b.signOut();
    await x.b.settle();
    await x.b.click('Sign out and delete');
    await x.b.settle();
    expect(endedText(x.b.el)).toContain('could not be removed');
    expect(knownProfiles(localStorage).marked()).toEqual([PROFILE]);
    await x.signIn();
    expect(x.b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(x.dev.log).toEqual([OPEN, 'signOut delete', OPEN, 'signOut delete', OPEN]);
    expect(x.dev.deleted).toHaveLength(1);
    expect(await x.dev.client.call('listDrafts')).toEqual([]);
    expect(knownProfiles(localStorage).all()).toEqual([PROFILE]);
    expect(knownProfiles(localStorage).marked()).toEqual([]);
  });

  it('while the wipe still fails a marked profile is not opened for mail (P20.18)', async () => {
    const x = await expiredSession(() => error(401, 'session_revoked'));
    x.dev.broken.deletes = 2;
    await act(async () => x.c.online());
    await x.b.settle();
    const again = await startAgain(x.dev);
    expect(x.dev.deleted).toEqual([]);
    expect(knownProfiles(localStorage).marked()).toEqual([PROFILE]);
    expect(again.el.querySelector('[data-left-behind]')).not.toBeNull();
    await startAgain(x.dev);
    await wiped(x.dev);
  });

  it('an ending that keeps the store never marks it: the next start wipes nothing (P20.18)', async () => {
    const x = await expiredSession(() => error(401, 'unauthorized'));
    const written = vi.spyOn(Storage.prototype, 'setItem');
    await act(async () => x.c.online());
    await x.b.settle();
    expect(written.mock.calls.filter(([, v]) => v.includes('wipe'))).toEqual([]);
    const again = await startAgain(x.dev);
    expect(again.el.querySelector('[data-left-behind]')).not.toBeNull();
    expect(x.dev.log).toEqual([]);
    await kept(x.dev);
  });

  it('a session that ends before the runtimes module loaded is wiped once it has (P20.18)', async () => {
    const dev = await storeDevice();
    const earlier = startMailRuntimes({ api: api().client, store: dev.store, server: SERVER_ID, publicComputer: false, profiles: knownProfiles(localStorage), timers: noTimers });
    await earlier.ready;
    await queueSend(dev.client, DRAFT, ACC);
    earlier.stop();
    await earlier.closed;
    dev.log.length = 0;
    let load: () => void = () => undefined;
    const gate = new Promise<void>((res) => { load = res; });
    const real = await vi.importActual<typeof import('../src/app/mailRuntimes')>('../src/app/mailRuntimes');
    vi.resetModules();
    vi.doMock('../src/app/mailRuntimes', async () => {
      await gate;
      return { ...real };
    });
    try {
      const { App: SlowApp } = await import('../src/app/App');
      const fetchFn = backend([], { online: true });
      const start = surface('/');
      const a = await mount(<SlowApp adapter={start.adapter} fetch={fetchFn} localStore={() => dev.store} />);
      await a.click('Connect');
      await a.settle();
      await a.click('Continue in your browser');
      await a.settle();
      const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
      await act(async () => root?.unmount());
      root = undefined;
      const b = await mount(<SlowApp adapter={surface(`/auth/callback?code=twc_1&state=${encodeURIComponent(state)}`).adapter} fetch={fetchFn} localStore={() => dev.store} />);
      await b.settle();
      expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
      await b.signOut();
      await b.settle();
      await b.click('Sign out and delete');
      await b.settle();
      expect(b.el.querySelector('section.signin')).not.toBeNull();
      expect(dev.log).toEqual([]);
      expect(knownProfiles(localStorage).marked()).toEqual([PROFILE]);
      load();
      await b.settle();
      await wiped(dev);
      expect(endedText(b.el)).toBe('');
    } finally {
      load();
      vi.doUnmock('../src/app/mailRuntimes');
      vi.resetModules();
    }
  }, 30_000); // the way out comes after 10 s: the app cannot open

  it("another user signing in after an expired session neither opens nor deletes the first user's profile (P20.02)", async () => {
    const ORG_B = '01900000-0000-7000-8000-00000000b001';
    const x = await expiredSession(() => error(401, 'unauthorized'));
    await act(async () => x.c.online());
    await x.b.settle();
    x.net.org = ORG_B;
    await x.signIn();
    expect(x.dev.log).toEqual([OPEN, 'close', `open ${SERVER} ${ORG_B} persistent`]);
    expect(await x.dev.client.call('listDrafts')).toEqual([]);
    // Nothing of the second user's is unsent: no question, and only the second profile goes.
    await x.b.signOut();
    await x.b.settle();
    expect(x.b.el.querySelector('[data-session="signed-in"]')).toBeNull();
    expect(x.dev.deleted).toEqual([profileDbFile(await profileKey({ instanceId: SERVER, organizationId: ORG_B }))]);
    expect(sendsOf(x.seen)).toEqual([]);
    expect(knownProfiles(localStorage).all()).toEqual([PROFILE]);
    await x.dev.client.open(PROFILE, { persistent: true });
    expect((await x.dev.client.call('listDrafts')).map((d) => d.draftId).sort()).toEqual([DRAFT, DRAFT2]);
  });

  it('a sign-out that would lose unsent work asks first: Cancel changes nothing, Confirm wipes (P20.02)', async () => {
    const x = await expiredSession(rotated);
    const dialog = () => x.b.el.querySelector('[role="alertdialog"]');
    await x.b.signOut();
    await x.b.settle();
    expect([...(dialog()?.querySelectorAll('[data-unsent]') ?? [])].map((li) => li.textContent)).toEqual([
      'Drafts: 1', 'Mails not known to be sent: 1', 'Mail actions not done yet: 1',
    ]);
    expect(document.activeElement?.textContent).toBe('Stay signed in');
    await x.b.click('Stay signed in');
    await x.b.settle();
    expect(dialog()).toBeNull();
    expect(x.b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(revokes(x.seen)).toEqual([]);
    expect(x.dev.log).toEqual([OPEN]);
    expect((await x.dev.client.call('listDrafts')).map((d) => d.status).sort()).toEqual(['draft', 'pending_send']);

    // Escape is Cancel too.
    await x.b.signOut();
    await x.b.settle();
    await act(async () => void dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await x.b.settle();
    expect(dialog()).toBeNull();
    expect(revokes(x.seen)).toEqual([]);

    await x.b.signOut();
    await x.b.settle();
    await x.b.click('Sign out and delete');
    await x.b.settle();
    expect(x.b.el.querySelector('[data-session="signed-in"]')).toBeNull();
    expect(x.b.el.querySelector('[data-session-ended]')).toBeNull();
    expect(revokes(x.seen)).toHaveLength(1);
    await wiped(x.dev);
  });

  it('a session that expires while the question is open ends as expired: nothing is wiped (P20.02)', async () => {
    // Settings, where the way out is, asks for its lists too: they must not end the session before the question is there
    let refuse = () => error(503, 'provider_unavailable');
    const x = await expiredSession(() => refuse());
    await x.b.signOut();
    await x.b.settle();
    expect(x.b.el.querySelector('[role="alertdialog"]')).not.toBeNull();
    refuse = () => error(401, 'unauthorized');
    await act(async () => x.c.online());
    await x.b.settle();
    expect(x.b.el.querySelector('[role="alertdialog"]')).toBeNull();
    expect(x.b.el.querySelector('section.signin')).not.toBeNull();
    await kept(x.dev);
  });

  it('a second sign-in finishing while signed in never wipes: the profile opens again, the send leaves once (P20.02)', async () => {
    const x = await expiredSession(rotated);
    const address = parseServerAddress(SERVER);
    const server = { instanceId: SERVER, address, endpoint: endpointFor(address, PAGE) } as unknown as ServerIdentity;
    let authorize = '';
    await beginSignIn(server, {
      pending: sessionStorage, openSystemBrowser: async (u) => void (authorize = u),
      redirectUri: `${PAGE}/auth/callback`, device: { id: 'dev-1', platform: 'web' },
    });
    const state = new URL(authorize).searchParams.get('state') ?? '';
    await x.deliver(`${PAGE}/auth/callback?code=twc_second&state=${encodeURIComponent(state)}`);
    await act(async () => x.c.online());
    await x.b.settle();
    expect(x.b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(x.dev.log).toEqual([OPEN, 'close', OPEN]);
    await kept(x.dev);
    expect(await x.dev.client.call('getDraft', DRAFT2)).toMatchObject({ subject: 'Taslak' });
    expect(sendsOf(x.seen)).toHaveLength(1);
  });

  it('the sign-in screen removes the data an ended session left behind, after a question (P20.02)', async () => {
    const x = await expiredSession(() => error(401, 'unauthorized'));
    await act(async () => x.c.online());
    await x.b.settle();
    await x.b.click('Remove data from this device');
    await x.b.click('Keep it');
    await x.b.settle();
    await kept(x.dev);
    await x.b.click('Remove data from this device');
    await x.b.click('Remove data');
    await x.b.settle();
    await wiped(x.dev);
    expect(x.b.el.querySelector('[data-left-behind="done"]')?.textContent).toContain('was removed');
    expect(x.b.el.querySelector('[data-session-ended]')).toBeNull();
  });

  it('offers nothing to remove on a device without a stored profile (P20.02)', async () => {
    const dev = await storeDevice();
    const a = await mount(<App adapter={surface('/').adapter} fetch={backend([], { online: true })} localStore={() => dev.store} />);
    await a.settle();
    expect(a.el.querySelector('section.signin')).not.toBeNull();
    expect(a.el.querySelector('[data-left-behind]')).toBeNull();
  });

  it('a first sign-in on a fresh device seeds the store from GET /v1/accounts and syncs the listed account', async () => {
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const net = { online: true };
    const c = connectivity();
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={backend(seen, net, [account(ACC2)])} localStore={() => dev.store} connectivity={c.events} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    const b = await mount(<App adapter={back.adapter} fetch={backend(seen, net, [account(ACC2)])} localStore={() => dev.store} connectivity={c.events} />);
    await b.settle();
    await act(async () => c.online());
    await b.settle();
    expect(dev.log[0]).toBe(`open ${SERVER} ${ORG} persistent`);
    expect(seen.some((s) => s.url === `${SERVER}/v1/accounts` && s.method === 'GET')).toBe(true);
    expect((await dev.client.call('listAccounts')).map((x) => x.accountId)).toEqual([ACC2]);
    // Its runtime runs: the change feed of the listed account is asked for.
    expect(seen.some((s) => s.url.startsWith(`${SERVER}/v1/accounts/${ACC2}/`))).toBe(true);
  });
});

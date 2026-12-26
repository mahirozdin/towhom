// SPDX-License-Identifier: AGPL-3.0-only
// Test support for the persisted session (P20.03): one device — an in-memory IndexedDB, database files and Web Locks
// that outlive an App — with any number of tabs, each with its own surface and store Worker double, and a backend whose
// refresh tokens rotate (every token names its generation, so a test sees which one was presented).
import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from '../src/app/App';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import { API_VERSION, type AccountSummary } from '../src/generated/api';
import { type WebScope, createWebAdapter } from '../src/platform/web';
import { apiMinor } from '../src/session/handshake';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { type StoreRequest, createStoreHost } from '../src/store/host';
import { IndexedDbKeyStore, MemoryKeyStore } from '../src/store/keyStore';
import type { LocalProfile } from '../src/store/profile';
import type { ConnectivityEvents } from '../src/sync/runtime';
import { SyncEngine, storeClientSyncStore } from '../src/sync/engine';
import { FakeBackend } from './sync-support';
import { type Step, busyElsewhere, cleanUpStep, counted, endSteps, endedElsewhere, startSteps, step } from './act-support';
import { ways } from './app-support';
import { account, memDb, wrapDb } from './store-support';

export const PAGE = 'https://app.towhom.example';
export const SERVER = 'https://mail.example.org';
export const ORG = '01900000-0000-7000-8000-00000000a001';
export const ACC = '01900000-0000-7000-8000-00000000acc1';
export const PROFILE: LocalProfile = { instanceId: SERVER, organizationId: ORG };
export const SUBJECT = 'Toplantı notları — çğış';

// ---------------------------------------------------------------------------------------------------- IndexedDB

type Rows = Map<string, unknown>;

/** The slice of IndexedDB the client uses; values are kept by reference (CryptoKey objects stay what they are). */
export class FakeIndexedDb {
  readonly dbs = new Map<string, Map<string, Rows>>();
  /** Database names whose open fails ('*' = every one). */
  readonly broken = new Set<string>();

  open(name: string): IDBOpenDBRequest {
    activity++;
    const req = {} as Record<string, unknown> & { onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void };
    setTimeout(() => {
      if (this.broken.has(name) || this.broken.has('*')) {
        req['error'] = new Error('IndexedDB is not available');
        req.onerror?.();
        return;
      }
      let db = this.dbs.get(name);
      const fresh = !db;
      if (!db) this.dbs.set(name, (db = new Map()));
      req['result'] = this.database(db);
      if (fresh) req.onupgradeneeded?.();
      req.onsuccess?.();
    }, 0);
    return req as unknown as IDBOpenDBRequest;
  }

  private database(db: Map<string, Rows>) {
    return {
      createObjectStore: (store: string) => void db.set(store, new Map()),
      close: () => undefined,
      transaction: (store: string) => {
        const rows = db.get(store) as Rows;
        const t: { oncomplete?: () => void; objectStore: () => unknown } = {
          objectStore: () => {
            const done = (result?: unknown) => ({ result });
            return {
              get: (k: string) => done(rows.get(k)),
              put: (v: unknown, k: string) => done(void rows.set(k, v)),
              delete: (k: string) => done(void rows.delete(k)),
              clear: () => done(rows.clear()),
              getAllKeys: () => done([...rows.keys()]),
            };
          },
        };
        setTimeout(() => t.oncomplete?.(), 0);
        return t;
      },
    };
  }

  rows(name: string): Rows {
    return new Map([...(this.dbs.get(name)?.values() ?? [])].flatMap((r) => [...r]));
  }

  /** Every value of every database, as text (bytes read as Latin-1, so plaintext would show). */
  text(): string {
    const show = (v: unknown): string => {
      if (ArrayBuffer.isView(v)) return String.fromCharCode(...new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}=${show(x)}`).join(';');
      return String(v);
    };
    return [...this.dbs].flatMap(([n, s]) => [...s.values()].flatMap((r) => [...r].map(([k, v]) => `${n}/${k}: ${show(v)}`))).join('\n');
  }
}

// ---------------------------------------------------------------------------------------------- Web Locks, channels

interface Waiting {
  cb: () => Promise<void>;
  resolve(): void;
  reject(e: unknown): void;
}

/** An exclusive lock manager with queueing, abort and steal, as the Web Locks API defines them. */
export class FakeLocks {
  private held: { reject(e: unknown): void } | null = null;
  private queue: Waiting[] = [];

  get holding(): boolean {
    return this.held !== null;
  }

  request(_name: string, o: { signal?: AbortSignal; steal?: boolean }, cb: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const w: Waiting = { cb, resolve, reject };
      if (o.steal) {
        const old = this.held;
        this.held = null;
        old?.reject(new DOMException('stolen', 'AbortError'));
        this.grant(w);
        return;
      }
      o.signal?.addEventListener('abort', () => {
        if (!this.queue.includes(w)) return;
        this.queue = this.queue.filter((x) => x !== w);
        reject(new DOMException('aborted', 'AbortError'));
      });
      this.queue.push(w);
      this.next();
    });
  }

  private next(): void {
    if (this.held) return;
    const w = this.queue.shift();
    if (w) this.grant(w);
  }

  private grant(w: Waiting): void {
    const mine = { reject: w.reject };
    this.held = mine;
    void Promise.resolve().then(() => w.cb()).then(() => {
      if (this.held !== mine) return;
      this.held = null;
      w.resolve();
      this.next();
    });
  }
}

/** BroadcastChannels of one origin; a muted one neither hears nor answers (a hung tab). */
export class FakeChannels {
  private readonly all = new Set<{ fn: ((e: { data: unknown }) => void) | null; muted: boolean }>();
  /** Messages on their way, in order; null = they arrive at once. */
  private held: (() => void)[] | null = null;

  /** From now on messages stay on their way until `flow`. */
  hold(): void {
    this.held ??= [];
  }
  flow(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const send of held) send();
  }

  factory() {
    const all = this.all;
    const send = (deliver: () => void) => (this.held ? void this.held.push(deliver) : deliver());
    const opened: { muted: boolean }[] = [];
    class Channel {
      private readonly me = { fn: null as ((e: { data: unknown }) => void) | null, muted: false };
      constructor() {
        all.add(this.me);
        opened.push(this.me);
      }
      addEventListener(_t: 'message', fn: (e: { data: unknown }) => void) {
        this.me.fn = fn;
      }
      postMessage(data: unknown) {
        if (this.me.muted) return;
        send(() => {
          for (const c of all) if (c !== this.me && !c.muted) void Promise.resolve().then(() => c.fn?.({ data }));
        });
      }
      close() {
        all.delete(this.me);
      }
    }
    return { Channel, mute: () => opened.forEach((c) => { c.muted = true; }) };
  }
}

// ------------------------------------------------------------------------------------------------------- backend

export interface Call {
  url: string;
  method: string;
  auth: string | null;
  key: string | null;
  body: string;
}

export class Backend {
  readonly calls: Call[] = [];
  online = true;
  org = ORG;
  generation = 0;
  /** Replaces the answer to a refresh; `null` = a lost answer (the server rotated). */
  refresh: (() => Response | null) | null = null;
  exchange: (() => Response) | null = null;
  private readonly answered = new Map<string, unknown>();

  constructor(readonly server = SERVER, readonly accounts: AccountSummary[] = [account(ACC)]) {}

  get refreshes(): { token: string; key: string | null }[] {
    return this.calls.filter((c) => c.url.endsWith('/v1/auth/token') && c.body.includes('refresh_token'))
      .map((c) => ({ token: (JSON.parse(c.body) as { refresh_token: string }).refresh_token, key: c.key }));
  }

  private tokens() {
    const n = ++this.generation;
    return { access_token: `twa_${n}`, token_type: 'Bearer', expires_in: 600, refresh_token: `twr_${n}`, refresh_expires_in: 2_592_000 };
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    const key = headers.get('Idempotency-Key');
    activity++;
    this.calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('Authorization'), key, body });
    if (!this.online) throw new TypeError('Failed to fetch');
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    const path = url.slice(url.indexOf('/v1/') < 0 ? url.lastIndexOf('/') : url.indexOf('/v1/'));
    if (path === '/health') return json({ status: 'ok', provider: 'fake' });
    if (path === '/v1/capabilities') {
      return json({
        instance: { name: 'Example Mail', official: false },
        api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
        features: [], push: { web_push: false, mobile: 'none' },
      });
    }
    if (path === '/v1/auth/token') {
      if (body.includes('authorization_code')) return this.exchange?.() ?? json(this.tokens());
      const replayed = this.answered.get(key ?? '');
      if (replayed) return json(replayed);
      const given = this.refresh?.();
      if (given) return given;
      const t = this.tokens();
      this.answered.set(key ?? '', t);
      if (given === null) throw new TypeError('connection reset');
      return json(t);
    }
    if (path === '/v1/me') return json({ user_id: 'u-1', locale: 'tr', organization_id: this.org, organizations: [] });
    if (path === '/v1/accounts') return json({ accounts: this.accounts });
    if (path === '/v1/sessions') return json({ sessions: [] });
    if (path === '/v1/sessions/current') return json({ session_id: 's', revoked: true });
    return json({}, 404);
  }) as typeof fetch;
}

export const refusal = (status: number, code: string) =>
  new Response(JSON.stringify({ error: { code, message: 'x', retryable: false, request_id: 'r' } }), { status });

// --------------------------------------------------------------------------------------------------- device, tabs

export interface Tab {
  el: HTMLDivElement;
  assigned: string[];
  client: LocalStoreClient;
  /** Store opens and closes of this tab. */
  log: string[];
  mute(): void;
  text(): string;
  has(selector: string): boolean;
  click(text: string): Promise<void>;
  openSettings(page?: string): Promise<void>;
  signOut(): Promise<void>;
  type(selector: string, value: string): Promise<void>;
  submit(selector: string): Promise<void>;
  online(): Promise<void>;
  /** The page goes away (reload, close). */
  unmount(): Promise<void>;
}

/** The clock of the machine, also while a test fakes the timers. */
const realTimeout = globalThis.setTimeout;
/** Lets work on its way go on. */
export const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise((res) => realTimeout(res, 1));
};
/** Counts what the app does: storage, store and backend calls. */
let activity = 0;
const done = () => activity + endedElsewhere();
/** With nothing on another thread, what is left runs in turns of the event loop: these many without anything new = quiet. */
const IDLE_TURNS = 8;
const quiet = async () => {
  for (let idle = 0, seen = done(); idle < IDLE_TURNS; idle++) {
    await turns(1);
    if (!busyElsewhere() && seen === done()) continue;
    seen = done();
    idle = 0;
  }
};

/** Until the app did nothing for a while. React renders when an act ends, so a round that did something needs another. */
const settled = async (by: Step) => {
  for (let seen = -1; seen !== done();) {
    seen = done();
    await by(quiet);
  }
  await by(quiet);
};
export const settle = () => settled(step);
/** The app's own chunks, loaded before a test so that a slow first import is not taken for quiet and not part of a test's time. */
export const loadChunks = () => Promise.all([
  import('../src/app/mailArea'), import('../src/app/mailRuntimes'), import('../src/composer/lexicalEditor'),
]);

export class Device {
  readonly idb = new FakeIndexedDb();
  readonly locks = new FakeLocks();
  readonly channels = new FakeChannels();
  readonly files = new Map<string, Awaited<ReturnType<typeof memDb>>>();
  private readonly tabs: { leave(by: Step): Promise<void> }[] = [];

  /** The global IndexedDB is this device's. */
  install(): void {
    startSteps();
    (globalThis as { indexedDB?: unknown }).indexedDB = this.idb;
  }

  storeClient(): LocalStoreClient {
    // jsdom swaps the typed-array constructors: re-wrap byte values for SQLite WASM (as in app-mail-runtimes.test.tsx).
    const fix = (bind: unknown) => (Array.isArray(bind)
      ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
    const fresh = async () => {
      const db = await counted(memDb());
      return wrapDb(db, {
        close: () => undefined,
        exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? db.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : db.exec(sql))) as never,
      });
    };
    const host = createStoreHost({
      openDb: async (f, persistent) => {
        if (!persistent) return fresh();
        let db = this.files.get(f);
        if (!db) this.files.set(f, (db = await fresh()));
        return db;
      },
      deleteDb: async (f) => void this.files.delete(f),
      listDbs: async () => [...this.files.keys()],
      keyStore: new IndexedDbKeyStore(),
      memoryKeyStore: () => new MemoryKeyStore(),
    });
    const listeners: ((e: MessageEvent) => void)[] = [];
    return new LocalStoreClient({
      postMessage: (req: StoreRequest) => {
        activity++;
        void host(req).then((res) => {
          activity++;
          listeners.forEach((l) => l({ data: res } as MessageEvent));
        });
      },
      addEventListener: (_t, fn) => listeners.push(fn as (e: MessageEvent) => void),
    } as StorePort);
  }

  /** Mail an earlier session left in the profile's encrypted cache: one message in the inbox. */
  async seedMail(profile: LocalProfile = PROFILE): Promise<void> {
    const client = this.storeClient();
    const mail = new FakeBackend(ACC);
    const inbox = mail.addFolder('Gelen Kutusu', 'inbox');
    const m = mail.createMessage(Date.parse('2026-12-24T08:00:00Z'), [inbox.folder_id]);
    await client.open(profile, { persistent: true });
    await client.call('upsertAccount', account(ACC));
    await new SyncEngine({ api: mail, store: storeClientSyncStore(client) }).sync(ACC);
    await client.call('putEnvelope', m.message_id, { sender: 'Ayşe <ayse@example.com>', subject: SUBJECT, snippet: '' });
    await client.call('applyClassifications', ACC, [
      { messageId: m.message_id, decision: 'important', reasons: ['reply_expected'], score: 0.9, modelVersion: 'test', revision: m.revision },
    ]);
    await client.close();
  }

  async drafts(profile: LocalProfile = PROFILE) {
    const client = this.storeClient();
    await client.open(profile, { persistent: true });
    const list = await client.call('listDrafts');
    await client.close();
    return list;
  }

  /** Loads the app at `path` in a tab. `secure: false` = a surface that cannot keep keys. */
  async open(backend: Backend, o: { path?: string; secure?: boolean; locks?: boolean; settle?: boolean } = {}): Promise<Tab> {
    const path = o.path ?? '/';
    const assigned: string[] = [];
    const channel = this.channels.factory();
    const scope: WebScope = {
      location: { origin: PAGE, href: `${PAGE}${path}`, pathname: new URL(`${PAGE}${path}`).pathname, assign: (u) => assigned.push(u) },
      history: { replaceState: () => undefined },
      ...(o.secure === false ? {} : { indexedDB: this.idb as unknown as IDBFactory, crypto: globalThis.crypto }),
      ...(o.locks === false ? {} : { navigator: { locks: this.locks } as never, BroadcastChannel: channel.Channel as never }),
    };
    const client = this.storeClient();
    const log: string[] = [];
    const store = {
      call: (...a: unknown[]) => (client.call as (...x: unknown[]) => Promise<unknown>)(...a),
      open: (p: LocalProfile, x: { persistent: boolean }) => (log.push(`open ${p.organizationId}${x.persistent ? '' : ' memory'}`), client.open(p, x)),
      close: () => (log.push('close'), client.close()),
      signOut: (m?: 'delete') => (log.push('wipe'), client.signOut(m)),
      wipeProfiles: (keep: string[], id?: string) => client.wipeProfiles(keep, id),
    } as unknown as MailRuntimeStore;
    const fns = new Set<() => void>();
    const connectivity: ConnectivityEvents = {
      addEventListener: (_t, fn) => void fns.add(fn), removeEventListener: (_t, fn) => void fns.delete(fn),
    };
    const el = document.createElement('div');
    document.body.append(el);
    let root: Root | null = createRoot(el);
    const adapter = createWebAdapter(scope);
    await step(async () => root?.render(
      <StrictMode><App adapter={adapter} fetch={backend.fetch} localStore={() => store} connectivity={connectivity} appShell={false} /></StrictMode>,
    ));
    const find = <T extends Element>(selector: string): T => {
      const x = el.querySelector<T>(selector);
      if (!x) throw new Error(`no ${selector} in ${el.innerHTML}`);
      return x;
    };
    const leave = async (by: Step) => {
      const r = root;
      root = null;
      if (r) await by(async () => r.unmount());
      el.remove();
      await settled(by);
    };
    const tab: Tab = {
      el, assigned, client, log,
      mute: channel.mute,
      text: () => el.textContent ?? '',
      has: (s) => el.querySelector(s) !== null,
      click: (text) => step(async () => {
        const b = [...el.querySelectorAll('button')].find((x) => x.textContent === text);
        if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
        b.click();
      }),
      ...ways(el),
      type: (selector, value) => step(async () => {
        const input = find<HTMLInputElement | HTMLTextAreaElement>(selector);
        const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }),
      submit: (selector) => step(async () => find<HTMLFormElement>(selector).requestSubmit()),
      online: () => step(async () => fns.forEach((f) => f())),
      unmount: () => leave(step),
    };
    this.tabs.push({ leave });
    if (o.settle !== false) await settle();
    return tab;
  }

  /** Signs in over the real screens: the page leaves for the browser sign-in and comes back on the callback. */
  async signIn(backend: Backend, o: { publicComputer?: boolean; secure?: boolean } = {}): Promise<Tab> {
    const surface = o.secure === undefined ? {} : { secure: o.secure };
    const start = await this.open(backend, surface);
    const state = await this.leaveToSignIn(start, o.publicComputer);
    return this.open(backend, { ...surface, path: `/auth/callback?code=twc_1&state=${encodeURIComponent(state)}` });
  }

  /** From the sign-in form, once it is there, to the authorization page; returns the login's state. */
  async leaveToSignIn(start: Tab, publicComputer = false): Promise<string> {
    // As long as it takes: the time-out of the test is the limit.
    while (!start.has('[data-action="signin-continue"]')) await step(() => turns(5));
    if (publicComputer) {
      await step(async () => (start.el.querySelector('input[data-signin="public-computer"]') as HTMLInputElement).click());
    }
    await start.click('Continue in your browser');
    await settle();
    await start.unmount();
    return new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
  }

  async dispose(): Promise<void> {
    await endSteps();
    for (const t of this.tabs) await t.leave(cleanUpStep);
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  }
}

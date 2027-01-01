// SPDX-License-Identifier: AGPL-3.0-only
// Test support for the real app (P21.01): <App/> signed in through the browser round trip against a fake backend, over
// one in-memory store device. A test adds routes to `net.routes` (they win over the built-in ones), reads `seen` (every
// request that carried the session: method, path, headers, JSON body) and puts mail behind the sync endpoints with
// `mailbox()`. Nothing here hands a prop to a component below <App/>: what a test sees is what the app wires itself.
// The test file sets `// @vitest-environment jsdom` and calls `cleanUpApps()` once.
import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import { App } from '../src/app/App';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import { API_VERSION, ApiError, type AccountSummary, type AttachmentPart, type FolderMeta, type MailActionRequest, type MessageEnvelope, type MessageMeta } from '../src/generated/api';
import type { PlatformAdapter } from '../src/platform/adapter';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { apiMinor } from '../src/session/handshake';
import { ServerAddressStore, parseServerAddress } from '../src/session/serverAddress';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { WebSocketCtor } from '../src/sync/network';
import type { ConnectivityEvents } from '../src/sync/runtime';
import { account, memDb, message, wrapDb } from './store-support';
import { type Step, cleanUpStep, endSteps, idleTurns, startSteps, step } from './act-support';
import { FakeBackend } from './sync-support';

// The panel after a move and the settled notices leave after 10 s of real time. Here they stay until they are closed: otherwise a test passes
// or fails with the time the machine takes for its steps. A test about the leaving itself asks for the time (`leavingOnTime`).
const leaves = vi.hoisted(() => ({ onTime: false }));
vi.mock('../src/features/shell/useLeaveAfter', async (original) => {
  const { useLeaveAfter } = await original<typeof import('../src/features/shell/useLeaveAfter')>();
  return { useLeaveAfter: ((card, ms, ...rest) => useLeaveAfter(card, leaves.onTime ? ms : null, ...rest)) as typeof useLeaveAfter };
});
/** What leaves by itself does so after its time, in this test. */
export const leavingOnTime = () => { leaves.onTime = true; };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export const PAGE = 'https://app.towhom.example';
export const SERVER = 'https://mail.example.org';
export const ORG = '01900000-0000-7000-8000-00000000a0b2';
export const ACC = '01900000-0000-7000-8000-00000000acb1';
export const ACC2 = '01900000-0000-7000-8000-00000000acb2';
export const ACC3 = '01900000-0000-7000-8000-00000000acb3';

/** A store Worker (host ↔ client) over one in-memory database (as in app-mail-runtimes.test.tsx). */
export async function storeDevice() {
  const db = await memDb();
  // jsdom swaps the global typed-array constructors; re-wrap bind values in the current realm (test plumbing only).
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  const file = wrapDb(db, {
    close: () => undefined,
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? db.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : db.exec(sql))) as never,
  });
  const host = createStoreHost({ openDb: async () => file, deleteDb: async () => undefined, keyStore: new MemoryKeyStore(), memoryKeyStore: () => new MemoryKeyStore() });
  const listeners: ((e: MessageEvent) => void)[] = [];
  const port: StorePort = {
    postMessage: (req: StoreRequest) => void host(req).then((res) => listeners.forEach((l) => l({ data: res } as MessageEvent))),
    addEventListener: (_t, fn) => listeners.push(fn as (e: MessageEvent) => void),
  };
  return new LocalStoreClient(port) as unknown as MailRuntimeStore;
}

export function connectivity() {
  const fns = new Set<() => void>();
  const events: ConnectivityEvents = {
    addEventListener: (_t, fn) => void fns.add(fn),
    removeEventListener: (_t, fn) => void fns.delete(fn),
  };
  return { events, online: () => [...fns].forEach((f) => f()) };
}

/** One request that carried the session, as the server saw it. */
export interface Seen {
  /** Path with its query. */
  path: string;
  method: string;
  org: string | null;
  headers: Headers;
  /** The JSON body; undefined when there is none (or it is not JSON). */
  body: unknown;
}

/** One answer of the fake server. A string path is compared without the query. */
export interface Route {
  method: string;
  path: string | RegExp;
  /** A `Response`, or a value sent as JSON with status 200. */
  answer(request: Seen): unknown;
}

/** The switchable parts of the fake server; `accounts: null` = the account list fails. */
export interface Net {
  online: boolean;
  accounts?: string[] | null;
  /** What the account list says about the message limit of an account (`message_limit_bytes`). */
  limits?: Record<string, number>;
  /** The `features` list of the capabilities answer (default: empty; null = the answer has none). */
  features?: string[] | null;
  /** The `push` block of the capabilities answer (default: no push). */
  push?: Record<string, unknown>;
  /** Asked in order before the built-in answers. */
  routes?: Route[];
  /** Answers a refresh of the session (null = no answer); default: a new token, also while `online` is false. */
  refresh?: () => Response | null;
  /** The mailboxes of `mailbox()` by account ID: a mail action is applied to the one it names. */
  feeds?: Map<string, FakeBackend>;
}

/** An account summary with the message limit the test gave it. */
const limited = (net: Net, a: AccountSummary): AccountSummary => {
  const bytes = net.limits?.[a.account_id];
  return bytes === undefined ? a : { ...a, message_limit_bytes: bytes };
};
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
/** The answer of a fake mailbox, or its refusal as the server words it. */
const answered = (run: Promise<unknown>): Promise<Response> => run.then(json, (e: unknown) => {
  if (!(e instanceof ApiError)) throw e;
  return new Response(JSON.stringify({ error: { code: e.code, message: e.message, retryable: e.retryable, request_id: 'req_fake' } }), { status: e.status });
});
const bare = (path: string) => path.split('?')[0] ?? path;

function jsonBody(body: unknown): unknown {
  if (typeof body !== 'string') return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

export function backend(seen: Seen[], net: Net): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const path = url.slice(SERVER.length);
    if (url === `${SERVER}/v1/capabilities`) {
      return json({
        instance: { name: 'Example Mail', official: false },
        api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
        ...(net.features === null ? {} : { features: net.features ?? [] }),
        push: net.push ?? { web_push: false, mobile: 'none' },
      });
    }
    if (url === `${SERVER}/health`) return new Response('{"status":"ok","provider":"fake"}', { status: 200 });
    if (url === `${SERVER}/v1/auth/token`) {
      if (net.refresh && String(init?.body).includes('"refresh_token"')) {
        const answer = net.refresh();
        if (answer === null) throw new TypeError('Failed to fetch');
        if (!answer.ok) return answer;
      }
      return json({ access_token: 'twa_access', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_refresh', refresh_expires_in: 2_592_000 });
    }
    if (!net.online) throw new TypeError('Failed to fetch');
    const headers = new Headers(init?.headers);
    const request: Seen = { path, method, org: headers.get('X-Organization-Id'), headers, body: jsonBody(init?.body) };
    seen.push(request);
    const route = net.routes?.find((r) => r.method === method && (typeof r.path === 'string' ? r.path === bare(path) : r.path.test(path)));
    if (route) {
      const answer = await route.answer(request);
      return answer instanceof Response ? answer : json(answer);
    }
    if (path === '/v1/me') return json({ user_id: 'u-1', locale: 'en', organization_id: ORG, organizations: [] });
    if (path === '/v1/accounts' && method === 'GET') {
      if (net.accounts === null) return new Response('{}', { status: 503 });
      return json({ accounts: (net.accounts ?? [ACC]).map((id) => limited(net, account(id))) });
    }
    if (path === '/v1/accounts' && method === 'POST') {
      net.accounts = [...(net.accounts ?? []), ACC2];
      return json({ account: { ...account(ACC2), provider_preset: 'gmail', connection_state: 'pending' }, next: 'none' });
    }
    if (path === `/v1/accounts/${ACC}` && method === 'DELETE') {
      net.accounts = (net.accounts ?? []).filter((id) => id !== ACC);
      return json({ account_id: ACC });
    }
    if (path === '/v1/actions' && method === 'POST') {
      const action = request.body as MailActionRequest;
      const feed = net.feeds?.get(action.account_id);
      if (feed) return answered(feed.createAction({ idempotencyKey: headers.get('Idempotency-Key') ?? '', body: action }));
    }
    const operationId = /^\/v1\/operations\/([^/]+)$/.exec(path)?.[1];
    if (operationId !== undefined && method === 'GET') {
      for (const feed of net.feeds?.values() ?? []) {
        const known = await feed.getOperation({ operationId }).catch(() => null);
        if (known) return json(known);
      }
    }
    if (path === '/v1/smart-boxes' && method === 'GET') return json({ boxes: [] });
    if (path === '/v1/reminders' && method === 'GET') return json({ reminders: [] });
    if (path === '/v1/sends/scheduled' && method === 'GET') return json({ sends: [] });
    if (path === '/v1/me/working-hours' && method === 'GET') return json({ enabled: false, days: [], inside_now: true, revision: 0 });
    if (path === '/v1/sessions/current' && method === 'DELETE') return json({ session_id: 's', revoked: true });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

/** One message of a fake mailbox: what the change feed says about it and what its envelope answer holds. */
export interface Mail {
  id: string;
  /** RFC 3339 UTC. */
  receivedAt: string;
  folders: string[];
  from: { name: string; address: string };
  /** To (default: the mailbox itself); `cc` alone is mail without To. */
  to?: { name: string; address: string }[];
  cc?: { name: string; address: string }[];
  subject: string;
  snippet?: string;
  attachments?: AttachmentPart[];
  /** The backend never answers its snippet and attachments (a message over the size bound). */
  headersOnly?: boolean;
  /** A draft at the provider. */
  draft?: boolean;
  /** Already read at the provider (default: unread). */
  seen?: boolean;
  /** The conversation it is in (default: one of its own). */
  thread?: string;
  classification?: MessageMeta['classification'];
}

function envelopeOf(m: Mail, parts: string): MessageEnvelope {
  const full = parts !== 'headers' && !m.headersOnly;
  return {
    message_id: m.id, subject: m.subject, sent_at: m.receivedAt,
    from: [m.from], sender: [], to: m.to ?? [{ name: '', address: 'me@example.org' }], cc: m.cc ?? [], bcc: [], reply_to: [],
    ...(full ? { snippet: m.snippet ?? '', attachments: m.attachments ?? [] } : {}),
  };
}

/** Puts one account's folders and messages behind the snapshot, changes, envelope and mail action endpoints. */
export function mailbox(net: Net, accountId: string, content: { folders: FolderMeta[]; mails: Mail[] }) {
  const feed = new FakeBackend(accountId);
  (net.feeds ??= new Map()).set(accountId, feed);
  const mails = new Map<string, Mail>();
  const put = (m: Mail): MessageMeta => {
    const meta = message(m.id, m.receivedAt, m.folders, {
      flags: { seen: m.seen ?? false, flagged: false, answered: false, draft: m.draft ?? false },
      ...(m.thread === undefined ? {} : { thread_id: m.thread }),
      ...(m.classification ? { classification: m.classification } : {}),
    });
    mails.set(m.id, m);
    feed.messages.set(m.id, meta);
    return meta;
  };
  for (const f of content.folders) feed.folders.set(f.folder_id, f);
  for (const m of content.mails) put(m);
  const base = `/v1/accounts/${accountId}`;
  const query = (s: Seen) => new URL(s.path, SERVER).searchParams;
  const envelopes = (s: Seen) => {
    const { message_ids: ids, parts } = s.body as { message_ids: string[]; parts: string };
    const known = ids.flatMap((id) => mails.get(id) ?? []);
    return { envelopes: known.map((m) => envelopeOf(m, parts)), missing: ids.filter((id) => !mails.has(id)) };
  };
  (net.routes ??= []).push(
    { method: 'GET', path: `${base}/snapshot`, answer: async (s) => {
      const pageToken = query(s).get('page_token');
      const page = await feed.getAccountSnapshot({ accountId, ...(pageToken === null ? {} : { pageToken }) });
      return { ...page, account: limited(net, page.account) };
    } },
    { method: 'GET', path: `${base}/changes`, answer: (s) => feed.getAccountChanges({ accountId, cursor: query(s).get('cursor') ?? '' }) },
    { method: 'POST', path: `${base}/envelopes`, answer: envelopes },
  );
  return {
    /** The mailbox at the provider: its messages, what was asked of it, and faults. */
    feed,
    envelopes,
    /** New mail: the next run of the account reads it from the change feed (which carries no classification). */
    deliver(...arrived: Mail[]) {
      for (const m of arrived) feed.emit('message.created', m.id, 1, FakeBackend.fullFields(put(m)));
    },
  };
}

/**
 * Three mailboxes known by their address (P24.04), with one message each in the inbox (`a1`, `g1`, `j1`, newest first): ACC is IMAP
 * with an Archive folder, ACC2 Gmail, ACC3 JMAP. All have "Faturalar" and Spam, only ACC has "Vergi" and "Işık". `more` is further
 * mail by the ID of its folder: the letter before the dash says whose it is.
 */
export function threeMailboxes(net: Net, more: readonly Mail[] = []) {
  const at = (id: string, path: string[], role?: FolderMeta['role']): FolderMeta =>
    ({ folder_id: id, name: path.join('/'), path, revision: 1, ...(role === undefined ? {} : { role }) });
  const mail = (id: string, minute: number, folders: string[]): Mail =>
    ({ id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${id}`, seen: true });
  const of = [
    { summary: account(ACC), address: 'deniz@kuzeyatolye.example', mail: mail('a1', 50, ['a-in']),
      folders: [at('a-in', ['INBOX'], 'inbox'), at('a-ar', ['Archive'], 'archive'), at('a-ju', ['Junk'], 'junk'), at('a-tr', ['Trash'], 'trash'), at('a-fa', ['Faturalar']), at('a-ve', ['Vergi']), at('a-is', ['Işık'])] },
    { summary: { ...account(ACC2), provider_preset: 'gmail' }, address: 'deniz.aksoy@posta.example', mail: mail('g1', 40, ['g-in', 'g-all']),
      folders: [at('g-in', ['INBOX'], 'inbox'), at('g-all', ['[Gmail]', 'All Mail'], 'all'), at('g-ju', ['[Gmail]', 'Spam'], 'junk'), at('g-tr', ['[Gmail]', 'Trash'], 'trash'), at('g-fa', ['FATURALAR'])] },
    { summary: { ...account(ACC3), protocol: 'jmap' as const, provider_preset: 'fastmail' }, address: 'iletisim@kiyidernegi.example', mail: mail('j1', 30, ['j-in']),
      folders: [at('j-in', ['Inbox'], 'inbox'), at('j-ar', ['Archive'], 'archive'), at('j-ju', ['Junk'], 'junk'), at('j-tr', ['Trash'], 'trash'), at('j-fa', ['faturalar'])] },
  ];
  const feeds = of.map((x) => {
    const { feed } = mailbox(net, x.summary.account_id, { folders: x.folders, mails: [x.mail, ...more.filter((m) => m.folders[0]?.startsWith(`${x.mail.id[0]}-`))] });
    feed.account = x.summary;
    feed.idTag = x.mail.id;
    return feed;
  });
  net.accounts = of.map((x) => x.summary.account_id);
  net.routes?.push(
    { method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: of.map((x) => x.summary) }) },
    { method: 'GET', path: /^\/v1\/accounts\/[^/]+\/sender-addresses/, answer: (s) => ({
      declarable: true, addresses: [{ address: of.find((x) => s.path.includes(x.summary.account_id))?.address, source: 'account', status: 'verified', usable: true }],
    }) },
  );
  /** Where the messages are at their providers. */
  return { places: () => feeds.map((f, i) => f.messages.get(of[i]?.mail.id ?? '')?.folder_ids) };
}

export function surface(path: string, over: Partial<PlatformAdapter> = {}) {
  const assigned: string[] = [];
  const scope: WebScope = {
    location: { origin: PAGE, href: `${PAGE}${path}`, pathname: new URL(`${PAGE}${path}`).pathname, assign: (u) => assigned.push(u) },
    history: { replaceState: () => undefined },
  };
  return { adapter: { ...createWebAdapter(scope), ...over }, assigned };
}

/** A notification a page showed. */
export interface Shown { title: string; body?: string; tag?: string; onclick: (() => void) | null }

/** The parts of a surface that shows notifications: the web adapter over a fake `Notification`. */
export function notifications(permission: string, answer = 'granted') {
  const shown: Shown[] = [];
  const state = { permission, asked: 0, focus: 0 };
  class FakeNotification implements Shown {
    static get permission() { return state.permission; }
    static async requestPermission() {
      state.asked++;
      state.permission = answer;
      return answer;
    }
    body?: string;
    tag?: string;
    onclick: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(readonly title: string, o: { body?: string; tag?: string } = {}) {
      Object.assign(this, o);
      shown.push(this);
    }
    close() {
      this.onclose?.();
    }
  }
  const web = createWebAdapter({ Notification: FakeNotification, focus: () => void state.focus++ } as unknown as WebScope);
  return { shown, state, adapter: { capabilities: { ...surface('/').adapter.capabilities, notifications: true }, notify: web.notify, notificationsDenied: () => state.permission === 'denied' } };
}

export const settle = () => idleTurns(50);

/** The longest wait for something that comes in the end: several times what a machine that shares its processors took. */
const WAIT_MS = 15_000;

let host: HTMLDivElement | undefined;
let root: Root | undefined;

/** Closes the app (the page goes away). */
export async function unmount(by: Step = step) {
  if (root) await by(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
}

/** Registers the hooks every test over the app needs: a remembered server before it, no app left after it. */
export function cleanUpApps() {
  beforeEach(() => {
    startSteps();
    leaves.onTime = false;
    localStorage.clear();
    sessionStorage.clear();
    new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  });
  afterEach(async () => {
    await endSteps();
    await unmount(cleanUpStep);
  });
  // what the last app still reads answers before the page of the file is gone: React then asks for `window`
  afterAll(settle);
}

/** How the user gets from one screen to another (P22.02). */
export function ways(el: HTMLElement) {
  const press = (selector: string) => step(async () => {
    const x = el.querySelector<HTMLElement>(selector);
    if (!x) throw new Error(`no ${selector} in ${el.innerHTML.slice(0, 600)}`);
    x.click();
  });
  const appears = async (selector: string, ms = WAIT_MS) => {
    for (const end = Date.now() + ms; Date.now() < end && !el.querySelector(selector);) await step(() => new Promise((res) => setTimeout(res, 50)));
  };
  /** Settings, at its first page or at the one asked for (P22.07). */
  const openSettings = async (page?: string) => {
    await appears('[data-action="settings"]');
    await press('[data-action="settings"]');
    await appears('.settings');
    if (page !== undefined) await press(`[data-settings-page="${page}"]`);
  };
  return {
    openSettings,
    /** The search in place of the list head (P22.03). */
    openSearch: () => press('[data-action="search-open"]'),
    /** An action on the ticked rows, in the bulk bar or in its More menu (P22.03). */
    async onTicked(action: string) {
      const at = `.mail-list .mail-actions [data-action="${action}"]`;
      if (!el.querySelector(at)) await press('.mail-list .mail-actions [data-action="more"]');
      await press(at);
    },
    /** An action on the open message: in the bar over it, or in its More menu (P22.04). */
    async onOpen(action: string) {
      const at = `.reader-bar [data-action="${action}"]`;
      if (!el.querySelector(at)) await press('.reader-bar [data-action="more"]');
      await press(at);
    },
    /** One mailbox in Settings › Accounts (P22.07). */
    async manageAccount(id: string) {
      const way = `[data-account-id="${id}"] [data-action="account-manage"]`;
      if (!el.querySelector('.settings')) await openSettings();
      await appears(way);
      await press(way);
    },
    backToMail: () => press('[data-action="settings-back"]'),
    /** Onboarding for one more mailbox. */
    async addAccount() {
      await openSettings();
      await appears('[data-action="add-account"]'); // once the mailboxes were read
      await press('[data-action="add-account"]');
      await appears('.onboarding');
    },
    /** In the head of onboarding, in Settings, or after 10 s while the app cannot open. */
    async signOut() {
      const out = '[data-action="sign-out"]';
      await appears(`${out}, [data-action="settings"]`, 12_000);
      if (!el.querySelector(out)) await openSettings();
      await press(out);
    },
  };
}

export async function mount(app: React.ReactElement) {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await step(async () => r.render(<StrictMode>{app}</StrictMode>));
  const el = host;
  /** A button by its text; the card of a provider by the provider's name. */
  const button = (text: string) => [...el.querySelectorAll('button')].find((x) => (x.querySelector('.preset-text b') ?? x).textContent?.trim() === text);
  const click = (text: string) => step(async () => {
    const b = button(text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
    b.click();
  });
  /** Lets the app run until `done` holds (at most WAIT_MS): the lazily loaded mail chunk takes real time. */
  const until = async (done: () => boolean) => {
    for (const end = performance.now() + WAIT_MS; performance.now() < end && !done();) await step(() => new Promise((res) => setTimeout(res, 50)));
  };
  const type = (selector: string, value: string) => step(async () => {
    const input = el.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const submit = (selector: string) => step(async () => (el.querySelector(selector) as HTMLInputElement).form?.requestSubmit());
  const press = (selector: string) => step(async () => {
    const x = el.querySelector<HTMLElement>(selector);
    if (!x) throw new Error(`no ${selector}`);
    x.click();
  });
  return { el, button, click, until, type, submit, press, ...ways(el), settle: () => step(settle) };
}

export interface SignInOptions {
  /** Another build of the app (a test double below it). */
  app?: typeof App;
  /** Signs in as on a public computer: the store is in memory only. */
  publicComputer?: boolean;
  /** Replaced parts of the surface. */
  adapter?: Partial<PlatformAdapter>;
  /** The browser's language once the app is signed in (default: English); undone by `vi.restoreAllMocks()`. */
  language?: string;
  /** The live channel (P21.09); without one the app polls. */
  webSocket?: WebSocketCtor;
  /** Wraps the device's store (a fault, a late answer). */
  store?(store: MailRuntimeStore): MailRuntimeStore;
}

/** Signs in through the browser round trip and returns the app mounted on the callback. */
export async function signedIn(store: MailRuntimeStore, seen: Seen[], net: Net, c: ReturnType<typeof connectivity>, o: SignInOptions = {}) {
  const Shown = o.app ?? App;
  const live = o.webSocket ? { webSocket: o.webSocket } : {};
  const start = surface('/', o.adapter);
  const a = await mount(<Shown adapter={start.adapter} fetch={backend(seen, net)} localStore={() => store} connectivity={c.events} {...live} />);
  if (o.publicComputer) await a.press('input[data-signin="public-computer"]');
  await a.click('Continue in your browser');
  await a.settle();
  const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
  await unmount();
  if (o.language !== undefined) vi.spyOn(globalThis.navigator, 'languages', 'get').mockReturnValue([o.language]);
  const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`, o.adapter);
  return mount(<Shown adapter={back.adapter} fetch={backend(seen, net)} localStore={() => store} connectivity={c.events} {...live} />);
}

/** A screen of the signed-in app is there: the mail with its workspace, or onboarding. */
export const SCREEN = '[data-screen="mail"] .workspace, [data-screen="onboarding"] .onboarding';

/** Signs in on a fresh device and waits for its first screen. */
export async function openApp(net: Net, o: SignInOptions = {}) {
  const device = await storeDevice();
  const store = o.store ? o.store(device) : device;
  const seen: Seen[] = [];
  const c = connectivity();
  const b = await signedIn(store, seen, net, c, o);
  await b.until(() => b.el.querySelector(SCREEN) !== null);
  /** The accounts of the mail tree, in order. */
  const tree = () => [...b.el.querySelectorAll('[data-section="accounts"] [data-account]')].map((x) => x.getAttribute('data-account'));
  return { ...b, store, seen, net, c, tree };
}

export type MountedApp = Awaited<ReturnType<typeof openApp>>;

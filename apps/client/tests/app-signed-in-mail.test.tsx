// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P10.14 (P10 review r1, P10-R1-3): Smart Boxes, the Screener and the P10.07 action views have a shipped entry point.
// Expected behaviour (TODO P10.14, docs/product/ux.md UX-07/UX-08/UX-10): after a product sign-in, once the session's
// local store is open (the mail runtimes, P8.33), the signed-in app shows a "Mail sections" switch:
//   * Mail: the mail workspace with the Screener switch and the Action Required / Awaiting Reply / Possibly missed
//     views in the sidebar;
//   * Custom boxes: the smart boxes screen, whose requests go to the session's server in the organization the store
//     was opened for (`X-Organization-Id` from `GET /v1/me`);
//   * before the store is open (no connection yet) there is no mail area, and sign-out removes it;
//   * P12.10: the mail workspace has the reminders panel over the session's server (same organization), and says
//     whether this device can be notified (here: the server offers no Web Push).
// P20.05b (ADR-0032): the mail tree follows the server's account list by itself: a mailbox connected in onboarding is
// there after one account request, one that vanishes from the list goes while the others stay, one disconnected in
// Settings goes, and a failed list changes nothing until the next pass. Pressing Send reaches the runtime at once.
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import { API_VERSION } from '../src/generated/api';
import { apiMinor } from '../src/session/handshake';
import { ServerAddressStore, parseServerAddress } from '../src/session/serverAddress';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { ConnectivityEvents } from '../src/sync/runtime';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'https://app.towhom.example';
const SERVER = 'https://mail.example.org';
const ORG = '01900000-0000-7000-8000-00000000a0b2';
const ACC = '01900000-0000-7000-8000-00000000acb1';
const ACC2 = '01900000-0000-7000-8000-00000000acb2';

/** A store Worker (host ↔ client) over one in-memory database (as in app-mail-runtimes.test.tsx). */
async function storeDevice() {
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

function connectivity() {
  const fns = new Set<() => void>();
  const events: ConnectivityEvents = {
    addEventListener: (_t, fn) => void fns.add(fn),
    removeEventListener: (_t, fn) => void fns.delete(fn),
  };
  return { events, online: () => [...fns].forEach((f) => f()) };
}

interface Seen { path: string; method: string; org: string | null }

/** The switchable parts of the fake server; `accounts: null` = the account list fails. */
interface Net { online: boolean; accounts?: string[] | null }

function backend(seen: Seen[], net: Net): typeof fetch {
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
    seen.push({ path, method, org: new Headers(init?.headers).get('X-Organization-Id') });
    if (path === '/v1/me') return json({ user_id: 'u-1', locale: 'en', organization_id: ORG, organizations: [] });
    if (path === '/v1/accounts' && method === 'GET') {
      if (net.accounts === null) return new Response('{}', { status: 503 });
      return json({ accounts: (net.accounts ?? [ACC]).map((id) => account(id)) });
    }
    if (path === '/v1/accounts' && method === 'POST') {
      net.accounts = [...(net.accounts ?? []), ACC2];
      return json({ account: { ...account(ACC2), provider_preset: 'gmail', connection_state: 'pending' }, next: 'none' });
    }
    if (path === `/v1/accounts/${ACC}` && method === 'DELETE') {
      net.accounts = (net.accounts ?? []).filter((id) => id !== ACC);
      return json({ account_id: ACC });
    }
    if (path === '/v1/smart-boxes' && method === 'GET') return json({ boxes: [] });
    if (path === '/v1/reminders' && method === 'GET') return json({ reminders: [] });
    if (path === '/v1/sends/scheduled' && method === 'GET') return json({ sends: [] });
    if (path === '/v1/me/working-hours' && method === 'GET') return json({ enabled: false, days: [], inside_now: true, revision: 0 });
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

const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((res) => setTimeout(res, 0));
};

let host: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
});

afterEach(async () => {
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
  const button = (text: string) => [...el.querySelectorAll('button')].find((x) => x.textContent?.trim() === text);
  const click = (text: string) => act(async () => {
    const b = button(text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
    b.click();
  });
  /** Lets the app run until `done` holds (at most 3 s): the lazily loaded mail chunk takes real time. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 60 && !done(); i++) await act(() => new Promise((res) => setTimeout(res, 50)));
  };
  return { el, button, click, until, settle: () => act(settle) };
}

/** Signs in through the browser round trip and returns the app mounted on the callback. */
async function signedIn(store: MailRuntimeStore, seen: Seen[], net: Net, c: ReturnType<typeof connectivity>) {
  const start = surface('/');
  const a = await mount(<App adapter={start.adapter} fetch={backend(seen, net)} localStore={() => store} connectivity={c.events} />);
  await a.click('Connect');
  await a.settle();
  await a.click('Continue in your browser');
  await a.settle();
  const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
  await act(async () => root?.unmount());
  root = undefined;
  const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
  return mount(<App adapter={back.adapter} fetch={backend(seen, net)} localStore={() => store} connectivity={c.events} />);
}

describe('the signed-in app reaches Smart Boxes, the Screener and the action views (P10.14)', () => {
  it('shows the mail area once the store is open; custom boxes act in the store organization; sign-out removes it', async () => {
    const store = await storeDevice();
    const seen: Seen[] = [];
    const net = { online: false };
    const c = connectivity();
    const b = await signedIn(store, seen, net, c);
    await b.settle();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    // No connection yet: the store is not open, so there is no mail area.
    expect(b.el.querySelector('nav[aria-label="Mail sections"]')).toBeNull();

    net.online = true;
    await act(async () => c.online());
    await b.settle();
    await b.settle();
    // The mail area is its own chunk: wait for it to load (bounded).
    await b.until(() => b.el.querySelector('nav[aria-label="Mail sections"]') !== null && (b.el.textContent ?? '').includes('Action Required'));
    const nav = b.el.querySelector('nav[aria-label="Mail sections"]');
    expect(nav).not.toBeNull();
    expect(b.button('Mail')?.getAttribute('aria-pressed')).toBe('true');

    // Mail: the workspace with the Screener switch and the action views in the sidebar.
    const text = b.el.textContent ?? '';
    expect(text).toContain('Screener: first-time senders wait for my decision');
    expect(text).toContain('Action Required');
    expect(text).toContain('Awaiting Reply');
    expect(text).toContain('Possibly missed');

    // P12.10: the reminders panel is mounted with the production source in the store's organization; this server
    // offers no Web Push, so the Snoozed tab says items only reappear in the list.
    await b.until(() => b.el.querySelector('section.reminders[data-reminders="ready"]') !== null);
    expect(b.el.querySelector('section.reminders')?.getAttribute('data-reminders')).toBe('ready');
    for (const p of ['/v1/reminders', '/v1/sends/scheduled', '/v1/me/working-hours']) {
      const hits = seen.filter((s) => s.path === p && s.method === 'GET');
      expect(hits.length, p).toBeGreaterThan(0);
      expect(hits.every((s) => s.org === ORG), p).toBe(true);
    }
    expect(b.el.querySelector('[data-capability="push"]')?.textContent).toContain('This server cannot notify this device');

    // Custom boxes: the smart boxes screen, asking the session's server in the store's organization.
    expect(seen.some((s) => s.path === '/v1/smart-boxes')).toBe(false);
    await b.click('Custom boxes');
    await b.until(() => (b.el.textContent ?? '').includes('You have no custom boxes yet.'));
    expect(b.button('Custom boxes')?.getAttribute('aria-pressed')).toBe('true');
    expect(b.el.querySelector('#smart-boxes-title')).not.toBeNull();
    expect(b.el.textContent).toContain('You have no custom boxes yet.');
    const lists = seen.filter((s) => s.path === '/v1/smart-boxes' && s.method === 'GET');
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every((s) => s.org === ORG)).toBe(true);

    // Back to Mail; P10.11: the tree's Library group opens Custom boxes too.
    await b.click('Mail');
    await b.settle();
    expect(b.el.textContent).toContain('Action Required');
    await b.until(() => b.el.querySelector('[data-section="library"] [data-library="boxes"]') !== null);
    await act(async () => (b.el.querySelector('[data-library="boxes"]') as HTMLButtonElement).click());
    await b.until(() => b.el.querySelector('#smart-boxes-title') !== null);
    expect(b.el.querySelector('.signed-in-mail')?.getAttribute('data-mail-section')).toBe('boxes');

    // Back to Mail, then sign-out: the mail area goes away with the session.
    await b.click('Mail');
    await b.settle();
    expect(b.el.textContent).toContain('Action Required');
    await b.click('Sign out');
    await b.settle();
    expect(b.el.querySelector('nav[aria-label="Mail sections"]')).toBeNull();
  });
});

describe('the mail tree follows the account list by itself (P20.05b)', () => {
  // No test here waits for the 30 s tick, and none switches the section before it looks at the tree.
  const NONE = 'No active mailbox yet';

  async function open(accounts: string[]) {
    const store = await storeDevice();
    const seen: Seen[] = [];
    const net: Net = { online: true, accounts };
    const c = connectivity();
    const b = await signedIn(store, seen, net, c);
    await b.until(() => b.el.querySelector('nav[aria-label="Mail sections"]') !== null);
    const tree = () => [...b.el.querySelectorAll('[data-section="mailbox"]')].map((x) => x.getAttribute('data-account'));
    const type = (selector: string, value: string) => act(async () => {
      const input = b.el.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = (selector: string) => act(async () => (b.el.querySelector(selector) as HTMLInputElement).form?.requestSubmit());
    const press = (selector: string) => act(async () => {
      const x = b.el.querySelector<HTMLElement>(selector);
      if (!x) throw new Error(`no ${selector}`);
      x.click();
    });
    return { ...b, store, seen, net, c, tree, type, submit, press };
  }

  it('a mailbox connected in onboarding appears without a section switch or a tick', async () => {
    const b = await open([]);
    await b.until(() => (b.el.textContent ?? '').includes(NONE));
    expect(b.el.textContent).toContain(NONE);

    await b.click('Gmail');
    await b.type('#gmail-email', 'ayse@gmail.com');
    await b.submit('#gmail-email');
    await b.click('No');
    await b.click('Yes, it is on');
    await b.click('I copied the app password');
    await b.click('I understand, continue');
    await b.type('#gmail-secret', 'abcd efgh ijkl mnop');
    const before = b.seen.filter((s) => s.path === '/v1/accounts' && s.method === 'GET').length;
    await b.submit('#gmail-secret');
    await b.until(() => b.tree().includes(ACC2));
    expect(b.el.textContent).toContain('Step 4 of 6');
    expect(b.tree()).toEqual([ACC2]);
    expect(b.el.textContent).not.toContain(NONE);
    expect(b.seen.filter((s) => s.path === '/v1/accounts' && s.method === 'GET').length).toBe(before + 1);
  });

  it('an account that vanishes from the list goes, the others stay; a failed list changes nothing and is repaired', async () => {
    const b = await open([ACC, ACC2]);
    await b.until(() => b.tree().length === 2);
    expect(b.tree()).toEqual([ACC, ACC2]);

    b.net.accounts = null;
    await act(async () => b.c.online());
    await b.settle();
    expect(b.tree()).toEqual([ACC, ACC2]);

    b.net.accounts = [ACC2];
    await act(async () => b.c.online());
    await b.until(() => b.tree().length === 1);
    expect(b.tree()).toEqual([ACC2]);
    // Its runtime stopped: nothing asks the server for that account any more.
    b.seen.length = 0;
    await act(async () => b.c.online());
    await b.settle();
    expect(b.seen.some((s) => s.path.startsWith(`/v1/accounts/${ACC2}/`))).toBe(true);
    expect(b.seen.some((s) => s.path.startsWith(`/v1/accounts/${ACC}/`))).toBe(false);

    // Listed again (the same revision): it is back.
    b.net.accounts = [ACC, ACC2];
    await act(async () => b.c.online());
    await b.until(() => b.tree().length === 2);
    expect(b.tree()).toEqual([ACC, ACC2]);
  });

  it('a mailbox disconnected in Settings asks for the account list at once', async () => {
    const b = await open([ACC, ACC2]);
    await b.until(() => b.tree().length === 2);
    await b.click('Settings');
    await b.until(() => b.el.querySelector(`[data-account-id="${ACC}"]`) !== null);
    await b.press(`[data-account-id="${ACC}"] [data-action="mailbox-disconnect"]`);
    b.seen.length = 0;
    await b.press(`[data-account-id="${ACC}"] [data-action="mailbox-disconnect-confirm"]`);
    await b.until(() => b.seen.some((s) => s.path === '/v1/accounts' && s.method === 'GET'));
    expect(b.seen.some((s) => s.path === '/v1/accounts' && s.method === 'GET')).toBe(true);
    await b.settle();
    await b.click('Mail');
    await b.until(() => b.tree().length === 1);
    expect(b.tree()).toEqual([ACC2]);
  });

  it('pressing Send starts a run of the mailbox at once, so the undo delay ends without the composer', async () => {
    const b = await open([ACC]);
    await b.until(() => b.tree().length === 1);
    await b.settle();
    await b.press('[data-action="compose"]');
    await b.type('#composer-to', 'can@acme.com.tr');
    await b.type('#composer-body', 'Toplantı 15:00');
    await b.settle();
    b.seen.length = 0;
    await b.press('.composer button[type="submit"]');
    await b.until(() => b.el.querySelector('.composer')?.getAttribute('data-composer') === 'holding');
    await b.until(() => b.seen.some((s) => s.path.startsWith(`/v1/accounts/${ACC}/`)));
    expect(b.el.querySelector('.composer')?.getAttribute('data-composer')).toBe('holding');
    expect(b.seen.some((s) => s.path.startsWith(`/v1/accounts/${ACC}/`))).toBe(true);
  });
});

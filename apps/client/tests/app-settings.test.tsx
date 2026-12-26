// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.13 acceptance — Settings mounted in the signed-in app shell (ADR-0020, ADR-0022). Expected behaviour (TODO
// P12.13, docs/product/ux.md UX-12, contracts/openapi.yaml):
//   * once the session's store is open, the foot of the sidebar opens the Settings
//     screen with its nine pages (P22.07); every section is on one of them, and every
//     source asks the session's server when its page opens, in the organization the store was opened for (`X-Organization-Id`);
//   * agent access works end to end through the app: a token issued from Settings is `POST /v1/agent-grants` with an
//     Idempotency-Key, shown once, and revoking it (confirmed) is `DELETE /v1/agent-grants/{id}`;
//   * an account deletion requested in Settings (`DELETE /v1/me`) signs this device out and wipes its store;
//   * the server switch verifies the address without remembering it; switching remembers it, signs out here and
//     starts sign-in at the new server;
//   * the store opens through openSessionStore: a "public computer" sign-in opens it with `persistent: false`, a
//     normal one with `persistent: true`.
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import { API_VERSION } from '../src/generated/api';
import { apiMinor } from '../src/session/handshake';
import { ServerAddressStore, addressText, parseServerAddress } from '../src/session/serverAddress';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import { SETTINGS_PAGES, type SettingsPage } from '../src/features/settings/Settings';
import type { LocalProfile } from '../src/store/profile';
import { ways } from './app-support';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'https://app.towhom.example';
const SERVER = 'https://mail.example.org';
const OTHER = 'https://other.example.net';
const ORG = '01900000-0000-7000-8000-00000000a0b2';
const ACC = '01900000-0000-7000-8000-00000000acb1';
const GRANT = '01900000-0000-7000-8000-0000000a0001';

/** A store Worker (host ↔ client) over one in-memory database; `opened` records every open's options. */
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
  const client = new LocalStoreClient(port);
  const opened: { persistent: boolean }[] = [];
  const log: string[] = [];
  const store = {
    open: (p: LocalProfile, o: { persistent: boolean }) => {
      opened.push(o);
      return client.open(p, o);
    },
    call: (method: string, ...args: unknown[]) => (client.call as (m: string, ...a: unknown[]) => Promise<unknown>)(method, ...args),
    close: () => {
      log.push('close');
      return client.close();
    },
    signOut: (mode?: Parameters<LocalStoreClient['signOut']>[0]) => {
      log.push(`signOut ${mode ?? 'delete'}`);
      return client.signOut(mode);
    },
  } as unknown as MailRuntimeStore;
  return { store, opened, log };
}

interface Seen { path: string; method: string; org: string | null; key: string | null; body: unknown }

function backend(seen: Seen[]): typeof fetch {
  const caps = (name: string) => ({
    instance: { name, official: false },
    api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
    features: ['classification', 'ai'],
    push: { web_push: false, mobile: 'none' },
  });
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  const grant = { grant_id: GRANT, principal_id: 'Satış ajanı', audience: 'mcp', scopes: ['mail:search'], account_ids: [ACC], created_at: '2026-12-17T10:00:00.000Z', revision: 1 };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (url === `${OTHER}/v1/capabilities`) return json(caps('Other Mail'));
    if (!url.startsWith(SERVER)) return new Response('{}', { status: 404 });
    const path = url.slice(SERVER.length);
    if (path === '/v1/capabilities') return json(caps('Example Mail'));
    if (path === '/health') return new Response('{"status":"ok","provider":"fake"}', { status: 200 });
    if (path === '/v1/auth/token') {
      return json({ access_token: 'twa_access', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_refresh', refresh_expires_in: 2_592_000 });
    }
    const headers = new Headers(init?.headers);
    seen.push({
      path, method, org: headers.get('X-Organization-Id'), key: headers.get('Idempotency-Key'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined,
    });
    if (path === '/v1/me' && method === 'GET') return json({ user_id: 'u-1', locale: 'en', organization_id: ORG, organizations: [] });
    if (path === '/v1/me' && method === 'DELETE') {
      return json({ deletion_id: 'd-1', state: 'requested', requested_at: '2026-12-17T10:00:00.000Z', complete_by: '2027-01-16T10:00:00.000Z', sessions_revoked: 1 }, 202);
    }
    if (path === '/v1/accounts' && method === 'GET') return json({ accounts: [account(ACC)] });
    if (path === '/v1/smart-boxes') return json({ boxes: [] });
    if (path === '/v1/reminders') return json({ reminders: [] });
    if (path === '/v1/sends/scheduled') return json({ sends: [] });
    if (path === '/v1/me/working-hours') return json({ enabled: false, days: [], inside_now: true, revision: 0 });
    if (path === '/v1/me/notification-previews') return json({ granted: false, allowed_by_policy: true, version: 'v1' });
    if (path === '/v1/ai/consent') return json({ granted: false, version: 'v1' });
    if (path === '/v1/models') return json({ revision: 1, models: [] });
    if (path === '/v1/ai/byok-keys') return json({ keys: [] });
    if (path === '/v1/webhooks') return json({ webhooks: [] });
    if (path === `/v1/accounts/${ACC}/sender-addresses` && method === 'GET') {
      return json({ declarable: true, addresses: [{ address: 'me@example.org', source: 'account', status: 'verified', usable: true }] });
    }
    if (path === '/v1/agent-grants' && method === 'GET') return json({ grants: [] });
    if (path === '/v1/agent-grants' && method === 'POST') return json({ grant, token: 'tw_agent_once_123' }, 201);
    if (path === `/v1/agent-grants/${GRANT}` && method === 'DELETE') return json({ ...grant, revoked_at: '2026-12-17T10:05:00.000Z', revision: 2 });
    if (path === '/v1/entitlements') {
      return json({
        organization_id: ORG, plan: 'free', status: 'active', source: 'default', config_version: 1, provisional: true,
        classification: true, mailboxes: { unlimited: false, max: 2 }, custom_smart_boxes: { unlimited: false, max: 3 },
        byok_ai: true, managed_ai_credits: false, api_tier: 'low',
      });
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
  const q = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = el) => {
    const x = scope.querySelector<T>(sel);
    if (!x) throw new Error(`no ${sel} in ${el.innerHTML.slice(0, 600)}`);
    return x;
  };
  const button = (text: string) => [...el.querySelectorAll('button')].find((x) => x.textContent?.trim() === text);
  const click = (text: string) => act(async () => {
    const b = button(text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML.slice(0, 600)}`);
    b.click();
  });
  const press = async (sel: string, scope?: ParentNode) => {
    const b = q<HTMLElement>(sel, scope);
    await act(async () => b.click());
    await act(settle);
  };
  const type = async (sel: string, value: string) => {
    const input = q<HTMLInputElement>(sel);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const submit = async (sel: string) => {
    const f = q<HTMLFormElement>(sel);
    await act(async () => f.requestSubmit());
    await act(settle);
  };
  /** Lets the app run until `done` holds (at most 3 s): the lazily loaded mail chunk takes real time. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 60 && !done(); i++) await act(() => new Promise((res) => setTimeout(res, 50)));
  };
  return { el, q, button, click, press, type, submit, until, ...ways(el), settle: () => act(settle) };
}

/** Signs in through the browser round trip (optionally as a public computer) and returns the app on the callback. */
async function signedIn(
  store: MailRuntimeStore, seen: Seen[], opts: { publicComputer?: boolean; rememberBackend?: (origin: string | null) => Promise<void> } = {},
) {
  const start = surface('/');
  const a = await mount(<App adapter={start.adapter} fetch={backend(seen)} localStore={() => store} />);
  if (opts.publicComputer) await a.press('[data-signin="public-computer"]');
  await a.click('Continue in your browser');
  await a.settle();
  const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
  await act(async () => root?.unmount());
  root = undefined;
  const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
  const adapter = opts.rememberBackend ? { ...back.adapter, rememberBackend: opts.rememberBackend } : back.adapter;
  const b = await mount(<App adapter={adapter} fetch={backend(seen)} localStore={() => store} />);
  return { ...b, assigned: back.assigned };
}

/** Signs in, waits for the mail area and opens a page of Settings. */
async function openSettings(store: MailRuntimeStore, seen: Seen[], opts: Parameters<typeof signedIn>[2] & { page?: SettingsPage } = {}) {
  const b = await signedIn(store, seen, opts);
  await b.openSettings(opts.page);
  await b.settle();
  return b;
}

/** Every section there is, by its page (P22.07). A section that is new or moved is a change of this table. */
const PAGES: Record<SettingsPage, readonly string[]> = {
  accounts: ['mailboxes'],
  appearance: ['appearance'],
  reading: ['reading'],
  signature: ['signature'],
  notifications: ['notifications', 'hours'],
  privacy: ['privacy', 'ai', 'data'],
  devices: ['devices'],
  agents: ['approvals', 'developer'],
  server: ['server'],
};
/** What each page asks the server for when it opens; `senders` and `offline` are on the page of one mailbox. */
const ASKS: Partial<Record<SettingsPage, readonly string[]>> = {
  notifications: ['/v1/me/notification-previews', '/v1/me/working-hours'],
  privacy: ['/v1/ai/consent', '/v1/models', '/v1/ai/byok-keys'],
  agents: ['/v1/agent-grants', '/v1/webhooks'],
  server: ['/v1/entitlements'],
};

describe('the signed-in app opens Settings with the production sources (P12.13)', { timeout: 30_000 }, () => {
  it('every page holds its sections and asks the session server, in the store organization, when it opens', async () => {
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const b = await openSettings(dev.store, seen);
    expect([...b.el.querySelectorAll('[data-screen]')].map((x) => x.getAttribute('data-screen'))).toEqual(['settings']);
    expect(b.el.querySelector('.signed-in-mail')?.getAttribute('data-mail-section')).toBe('settings');
    expect(b.q('#settings-title').textContent).toBe('Accounts');
    const ways = [...b.el.querySelectorAll<HTMLElement>('nav [data-settings-page]')];
    expect(ways.map((x) => x.dataset['settingsPage'])).toEqual([...SETTINGS_PAGES]);
    for (const page of SETTINGS_PAGES) {
      seen.length = 0;
      await b.press(`[data-settings-page="${page}"]`);
      await b.until(() => (ASKS[page] ?? []).every((p) => seen.some((s) => s.path === p)));
      expect([...b.el.querySelectorAll('.settings [data-section]')].map((s) => s.getAttribute('data-section')), page).toEqual(PAGES[page]);
      expect(b.q('#settings-title').textContent).toBe(b.q(`[data-settings-page="${page}"] .tree-name`).textContent);
      for (const p of ASKS[page] ?? []) {
        const hits = seen.filter((s) => s.path === p && s.method === 'GET');
        expect(hits.length, p).toBeGreaterThan(0);
        expect(hits.every((s) => s.org === ORG), p).toBe(true);
      }
    }
    // The server in use, and the plan on the same page.
    expect(b.q('[data-current-server="custom"]').textContent).toContain('Example Mail');
    await b.until(() => b.el.querySelector('#plan-panel-title') !== null);
    expect(b.q('#plan-panel-title').textContent).toBe('Plan and credits');

    seen.length = 0;
    await b.press('[data-settings-page="accounts"]');
    expect(b.q('[data-section="mailboxes"]').querySelectorAll('li')).toHaveLength(1);
    await b.manageAccount(ACC);
    await b.settle();
    expect([...b.el.querySelectorAll('.settings [data-section]')].map((s) => s.getAttribute('data-section'))).toEqual(['mailboxes', 'offline', 'senders']);
    expect(b.q('[data-action="mailbox-disconnect"]').textContent).toBe('Disconnect');
    expect(seen.some((s) => s.path === `/v1/accounts/${ACC}/sender-addresses` && s.org === ORG)).toBe(true);
    // Back to Mail: the workspace is still there. The page stays chosen while the app is open.
    await b.press('[data-settings-page="reading"]');
    await b.backToMail();
    await b.until(() => (b.el.textContent ?? '').includes('Action Required'));
    expect(b.el.querySelector('.settings')).toBeNull();
    await b.openSettings();
    expect(b.q('#settings-title').textContent).toBe('Reading and writing');
  });

  it('issues an agent token from Settings (shown once) and revokes it after confirmation', async () => {
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const b = await openSettings(dev.store, seen, { page: 'agents' });
    await b.press('[data-action="grant-new"]');
    await b.type('#developer-grant-name', 'Satış ajanı');
    await b.press('[data-scope="mail:search"] input');
    await b.press(`input[name="grant-account"][value="${ACC}"]`);
    await b.submit('[data-developer="grant-form"]');
    const issued = seen.filter((s) => s.path === '/v1/agent-grants' && s.method === 'POST');
    expect(issued).toHaveLength(1);
    expect(issued[0]?.org).toBe(ORG);
    expect(issued[0]?.key).toBeTruthy();
    expect(issued[0]?.body).toMatchObject({ principal_id: 'Satış ajanı', audience: 'mcp', scopes: ['mail:search'], account_ids: [ACC] });
    expect(b.q<HTMLInputElement>('[data-developer="token"] input').value).toBe('tw_agent_once_123');
    await b.press('[data-action="token-done"]');
    expect(b.el.innerHTML).not.toContain('tw_agent_once_123');

    const row = () => b.q(`[data-grant-id="${GRANT}"]`);
    await b.press('[data-action="grant-revoke"]', row());
    await b.press('[data-action="grant-revoke-confirm"]', row());
    const revoked = seen.filter((s) => s.path === `/v1/agent-grants/${GRANT}` && s.method === 'DELETE');
    expect(revoked).toHaveLength(1);
    expect(revoked[0]?.org).toBe(ORG);
    expect(revoked[0]?.key).toBeTruthy();
    expect(row().getAttribute('data-state')).toBe('revoked');
  });

  it('an account deletion requested in Settings signs this device out and wipes its store', async () => {
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const b = await openSettings(dev.store, seen, { page: 'privacy' });
    await b.press('[data-action="data-delete"]');
    await b.press('input[name="delete-understood"]');
    await b.press('[data-action="data-delete-confirm"]');
    await b.settle();
    const del = seen.filter((s) => s.path === '/v1/me' && s.method === 'DELETE');
    expect(del).toHaveLength(1);
    expect(del[0]?.org).toBe(ORG);
    expect(b.el.querySelector('[data-session="signed-in"]')).toBeNull();
    expect(b.el.querySelector('.settings')).toBeNull();
    expect(b.button('Continue in your browser')).toBeDefined();
    await b.until(() => dev.log.includes('signOut delete'));
    expect(dev.log).toContain('signOut delete');
  });

  it('checks another server without remembering it; switching remembers it, signs out and signs in there', async () => {
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const b = await openSettings(dev.store, seen, { page: 'server' });
    const addresses = new ServerAddressStore(localStorage);
    await b.type('#settings-server-address', OTHER);
    await b.submit('form.settings-server');
    await b.until(() => b.el.querySelector('[data-action="server-switch"]') !== null);
    expect(b.q('[data-checked-server="custom"]').textContent).toContain('Other Mail');
    // Only verified: the saved address is still the current server.
    expect(addressText(addresses.load())).toBe(SERVER);

    await b.press('[data-action="server-switch"]');
    expect(addressText(addresses.load())).toBe(OTHER);
    expect(b.el.querySelector('[data-session="signed-in"]')).toBeNull();
    expect(seen.some((s) => s.path === '/v1/sessions/current' && s.method === 'DELETE')).toBe(true);
    // Sign-in starts at the new server.
    const authorize = b.assigned.find((u) => u.startsWith(`${OTHER}/v1/auth/authorize`));
    expect(authorize, b.assigned.join(', ')).toBeDefined();
  });

  it('P20.02: a switch that would lose a draft asks first; Cancel keeps the server, the session and the draft', async () => {
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const b = await openSettings(dev.store, seen, { page: 'server' });
    await (dev.store.call as (m: string, ...a: unknown[]) => Promise<unknown>)('saveDraft', {
      draftId: '01900000-0000-7000-8000-0000000de0b1', accountId: ACC, to: [], cc: [], subject: 'Taslak', body: 'yarım',
    });
    const addresses = new ServerAddressStore(localStorage);
    const revoked = () => seen.some((s) => s.path === '/v1/sessions/current' && s.method === 'DELETE');
    await b.type('#settings-server-address', OTHER);
    await b.submit('form.settings-server');
    await b.until(() => b.el.querySelector('[data-action="server-switch"]') !== null);
    await b.press('[data-action="server-switch"]');
    expect(b.q('[data-question="sign-out"]').textContent).toContain('Drafts: 1');
    await b.press('[data-action="sign-out-cancel"]');
    expect(addressText(addresses.load())).toBe(SERVER);
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(revoked()).toBe(false);
    expect(dev.log).toEqual([]);

    await b.press('[data-action="server-switch"]');
    await b.press('[data-action="sign-out-confirm"]');
    expect(addressText(addresses.load())).toBe(OTHER);
    expect(revoked()).toBe(true);
    await b.until(() => dev.log.includes('signOut delete'));
    expect(dev.log).toEqual(['signOut delete']);
  });

  it('P16.28: a switch the surface cannot keep is reported, keeps the current server and stays signed in', async () => {
    // Expected: the surface (Electron: server-origin.json) could not remember the new server, so after a restart the
    // page could not reach it: the switch fails on the screen, nothing is saved, nobody is signed out.
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const told: (string | null)[] = [];
    const b = await openSettings(dev.store, seen, { page: 'server',
      rememberBackend: async (origin) => {
        told.push(origin);
        throw new Error('EPERM: server-origin.json is locked');
      },
    });
    const addresses = new ServerAddressStore(localStorage);
    await b.type('#settings-server-address', OTHER);
    await b.submit('form.settings-server');
    await b.until(() => b.el.querySelector('[data-action="server-switch"]') !== null);
    await b.press('[data-action="server-switch"]');
    expect(told).toEqual([new URL(OTHER).origin]);
    expect(b.q('.settings [role="alert"]').textContent).toBe(
      'This app could not keep this server on this device, so it was not saved. Try again.',
    );
    expect(addressText(addresses.load())).toBe(SERVER);
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(seen.some((s) => s.path === '/v1/sessions/current' && s.method === 'DELETE')).toBe(false);
    expect(b.assigned.some((u) => u.startsWith(`${OTHER}/v1/auth/authorize`))).toBe(false);
  });
});

describe('the app shell opens the session store through openSessionStore (ADR-0022)', { timeout: 30_000 }, () => {
  it('a public computer sign-in opens the store in memory only', async () => {
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const b = await signedIn(dev.store, seen, { publicComputer: true });
    await b.until(() => dev.opened.length > 0);
    expect(dev.opened).toEqual([{ persistent: false }]);
  });

  it('a normal sign-in opens the persistent store', async () => {
    const dev = await storeDevice();
    const seen: Seen[] = [];
    const b = await signedIn(dev.store, seen);
    await b.until(() => dev.opened.length > 0);
    expect(dev.opened).toEqual([{ persistent: true }]);
  });
});

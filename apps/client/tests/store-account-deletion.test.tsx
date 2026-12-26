// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P16.13 acceptance — in-app account deletion in the store builds (store checklist S-04: App Store 5.1.1(v), Play's
// account-deletion requirement incl. a web link; docs/self-hosting/distribution.md#mobile-store-builds). Expected
// behaviour (TODO P16.13, P12.11):
//   * in the official iOS and Android apps (the Capacitor adapter, sign-in through the system browser view and the
//     towhom:// redirect) Settings has the "Your data" section; deleting the account there is `DELETE /v1/me` in the
//     store organization, and the app signs out and wipes its store;
//   * the web client answers the public deletion link (ACCOUNT_DELETION_PATH, the URL given in the Play listing)
//     without a session: what deleting does (the ADR-0015 retention rule, mail stays at the provider), the steps
//     (sign in, Settings, Privacy and data, Delete my account) and the sign-in right below it; other paths do not show it.
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import { ACCOUNT_DELETION_PATH, DELETION_DEADLINE_DAYS, isAccountDeletionPath } from '../src/features/settings/accountData';
import { API_VERSION } from '../src/generated/api';
import {
  CAPACITOR_AUTH_REDIRECT_URI, type CapacitorPlugins, type MobilePlatform, createCapacitorAdapter,
} from '../src/platform/capacitor';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { apiMinor } from '../src/session/handshake';
import { ServerAddressStore, parseServerAddress } from '../src/session/serverAddress';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { LocalProfile } from '../src/store/profile';
import { ways } from './app-support';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SERVER = 'https://mail.example.org';
const ORG = '01900000-0000-7000-8000-00000000d0b2';
const ACC = '01900000-0000-7000-8000-00000000dcb1';

/** A store Worker (host ↔ client) over one in-memory database; `log` records closes and sign-out wipes. */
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
  const log: string[] = [];
  const store = {
    open: (p: LocalProfile, o: { persistent: boolean }) => client.open(p, o),
    call: (method: string, ...args: unknown[]) => (client.call as (m: string, ...a: unknown[]) => Promise<unknown>)(method, ...args),
    close: () => client.close(),
    signOut: (mode?: Parameters<LocalStoreClient['signOut']>[0]) => {
      log.push(`signOut ${mode ?? 'delete'}`);
      return client.signOut(mode);
    },
  } as unknown as MailRuntimeStore;
  return { store, log };
}

interface Seen { path: string; method: string; org: string | null; key: string | null }

function backend(seen: Seen[]): typeof fetch {
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (!url.startsWith(SERVER)) return new Response('{}', { status: 404 });
    const path = url.slice(SERVER.length);
    if (path === '/v1/capabilities') {
      return json({
        instance: { name: 'Example Mail', official: false },
        api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
        features: [],
        push: { web_push: false, mobile: 'none' },
      });
    }
    if (path === '/health') return new Response('{"status":"ok","provider":"fake"}', { status: 200 });
    if (path === '/v1/auth/token') {
      return json({ access_token: 'twa_access', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_refresh', refresh_expires_in: 2_592_000 });
    }
    const headers = new Headers(init?.headers);
    seen.push({ path, method, org: headers.get('X-Organization-Id'), key: headers.get('Idempotency-Key') });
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
    if (path === '/v1/agent-grants' && method === 'GET') return json({ grants: [] });
    if (path === '/v1/sessions/current' && method === 'DELETE') return json({ session_id: 's', revoked: true });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

/** The official mobile app: the Capacitor adapter over fake shell plugins (system browser view, towhom:// opens). */
function mobile(platform: MobilePlatform) {
  const listeners = new Set<(e: { url: string }) => void>();
  const opened: string[] = [];
  const handle = (fn: (e: { url: string }) => void) => ({ remove: vi.fn(async () => void listeners.delete(fn)) });
  const notFound = () => Promise.reject(new Error('Item with given key does not exist'));
  const plugins: CapacitorPlugins = {
    secureStorage: { get: vi.fn(notFound), set: vi.fn(async () => ({ value: true })), remove: vi.fn(notFound), keys: vi.fn(async () => ({ value: [] })) },
    push: {
      checkPermissions: vi.fn(async () => ({ receive: 'denied' })), requestPermissions: vi.fn(async () => ({ receive: 'denied' })),
      register: vi.fn(async () => undefined), unregister: vi.fn(async () => undefined),
      addListener: vi.fn(async () => ({ remove: async () => undefined })) as never,
    },
    app: {
      getLaunchUrl: vi.fn(async () => undefined),
      addListener: vi.fn(async (_event: string, fn: (e: { url: string }) => void) => (listeners.add(fn), handle(fn))) as never,
    },
    browser: { open: vi.fn(async ({ url }: { url: string }) => void opened.push(url)), close: vi.fn(async () => undefined) },
  };
  const scope: WebScope = {
    crypto: globalThis.crypto,
    navigator: { storage: { persist: async () => true, persisted: async () => true } },
    location: { origin: 'https://localhost', href: 'https://localhost/', pathname: '/', assign: () => undefined },
  } as WebScope;
  const runtime = { isNativePlatform: () => true, getPlatform: () => platform, isPluginAvailable: () => true, platform };
  const adapter = createCapacitorAdapter(runtime, async () => plugins, scope);
  const openUrl = (url: string) => listeners.forEach((fn) => fn({ url }));
  return { adapter, opened, openUrl };
}

function web(path: string) {
  const scope: WebScope = {
    location: { origin: 'https://app.towhom.example', href: `https://app.towhom.example${path}`, pathname: path, assign: () => undefined },
    history: { replaceState: () => undefined },
  };
  return createWebAdapter(scope);
}

const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((res) => setTimeout(res, 0));
};

let host: HTMLDivElement | undefined;
let root: Root | undefined;
const pathname = globalThis.location.pathname;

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
  globalThis.history.replaceState(null, '', pathname);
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
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML.slice(0, 600)}`);
    b.click();
  });
  const press = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`no ${sel} in ${el.innerHTML.slice(0, 600)}`);
    await act(async () => b.click());
    await act(settle);
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 60 && !done(); i++) await act(() => new Promise((res) => setTimeout(res, 50)));
  };
  return { el, button, click, press, until, ...ways(el), settle: () => act(settle) };
}

describe('the official mobile apps reach account deletion in Settings (S-04)', { timeout: 30_000 }, () => {
  for (const platform of ['ios', 'android'] as const) {
    it(`${platform}: signs in through the system browser, deletes the account in Settings → Your data, signs out`, async () => {
      const dev = await storeDevice();
      const seen: Seen[] = [];
      const m = mobile(platform);
      const a = await mount(<App adapter={m.adapter} fetch={backend(seen)} localStore={() => dev.store} />);
      await a.click('Continue in your browser');
      await a.settle();
      const authorize = new URL(m.opened[0] ?? '');
      expect(authorize.searchParams.get('redirect_uri')).toBe(CAPACITOR_AUTH_REDIRECT_URI);
      const state = authorize.searchParams.get('state') ?? '';
      await act(async () => m.openUrl(`${CAPACITOR_AUTH_REDIRECT_URI}?code=twc_one-time&state=${encodeURIComponent(state)}`));
      await a.openSettings('privacy');
      await a.until(() => a.el.querySelector('.settings [data-section="data"] [data-action="data-delete"]') !== null);
      const data = a.el.querySelector('.settings [data-section="data"]');
      expect(data?.textContent).toContain('Delete your account');
      expect(data?.textContent).toContain(`within ${DELETION_DEADLINE_DAYS} days`);

      await a.press('[data-action="data-delete"]');
      await a.press('input[name="delete-understood"]');
      await a.press('[data-action="data-delete-confirm"]');
      await a.settle();
      const del = seen.filter((s) => s.path === '/v1/me' && s.method === 'DELETE');
      expect(del).toHaveLength(1);
      expect(del[0]?.org).toBe(ORG);
      expect(del[0]?.key).toBeTruthy();
      expect(a.el.querySelector('[data-session="signed-in"]')).toBeNull();
      expect(a.button('Continue in your browser')).toBeDefined();
      await a.until(() => dev.log.includes('signOut delete'));
      expect(dev.log).toContain('signOut delete');
    });
  }
});

describe('the public web deletion link for the Play listing (S-04)', () => {
  it('is a fixed path of the web client; only that path (with or without a trailing slash) matches', () => {
    expect(ACCOUNT_DELETION_PATH).toBe('/delete-account');
    expect(isAccountDeletionPath('/delete-account')).toBe(true);
    expect(isAccountDeletionPath('/delete-account/')).toBe(true);
    for (const p of ['/', '', undefined, '/delete-account/x', '/delete-accounts', '/DELETE-ACCOUNT', '/auth/callback']) {
      expect(isAccountDeletionPath(p), String(p)).toBe(false);
    }
  });

  it('answers without a session: what deleting does, the steps, and the sign-in right below', async () => {
    globalThis.history.replaceState(null, '', ACCOUNT_DELETION_PATH);
    const a = await mount(<App adapter={web(ACCOUNT_DELETION_PATH)} fetch={backend([])} />);
    await a.settle();
    const page = a.el.querySelector('[data-account-deletion="web"]');
    expect(page, a.el.innerHTML.slice(0, 600)).not.toBeNull();
    expect(page?.querySelector('h2')?.textContent).toBe('Delete your ToWhom account');
    expect(page?.textContent).toContain(`within ${DELETION_DEADLINE_DAYS} days`);
    expect(page?.textContent).toContain('billing records');
    expect(page?.textContent).toContain('nothing is deleted there');
    const steps = [...(page?.querySelectorAll('ol li') ?? [])].map((li) => li.textContent);
    expect(steps).toHaveLength(3);
    expect(steps[1]).toContain('Privacy and data'); // the page of Settings that has it (P22.07)
    expect(steps[2]).toContain('Delete my account');
    // The sign-in follows on the same page.
    expect(a.button('Continue in your browser')).toBeDefined();
  });

  it('is not shown on the app root', async () => {
    globalThis.history.replaceState(null, '', '/');
    const a = await mount(<App adapter={web('/')} fetch={backend([])} />);
    await a.settle();
    expect(a.el.querySelector('[data-account-deletion]')).toBeNull();
    expect(a.button('Continue in your browser')).toBeDefined();
  });
});

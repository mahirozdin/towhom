// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P16 review r1 (P16.04 "fresh self-host works with official apps", ADR-0013, I-03): the shipped desktop app reaches
// a server address the user enters. Its page CSP names only the build's backend, so before the capability handshake
// the client asks the surface to admit the chosen origin (Electron: the shell adds exactly that origin to connect-src
// of the page it serves, apps/shell-electron/src/serverOrigin.cjs). Expected behaviour:
//
// * connectToServer asks the surface first, with the custom server's origin (the official backend: null); 'reload'
//   means the loaded page cannot reach it yet: nothing is fetched and nothing is remembered;
// * the app then keeps the typed address for this tab, reloads once and, on the reloaded page, checks it again by
//   itself (the address is in the field, the instance identity is shown); a second 'reload' for the same address is
//   an error on the screen, never a reload loop;
// * the Electron adapter passes the origin to the shell bridge ('' = official); surfaces whose page already reaches
//   the address answer 'ready'; a browser page whose policy does not name it answers 'elsewhere' (P22.19).
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, CONNECT_RESUME_KEY } from '../src/app/App';
import { errorMessage } from '../src/features/signin/SignInScreen';
import { API_VERSION } from '../src/generated/api';
import type { PlatformAdapter } from '../src/platform/adapter';
import { createElectronAdapter, electronBridge, type ShellBridge } from '../src/platform/electron';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { PageReloadRequired, ServerNotRemembered, connectToServer } from '../src/session/connect';
import { apiMinor } from '../src/session/handshake';
import { SERVER_ADDRESS_KEY, ServerAddressStore } from '../src/session/serverAddress';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'app://towhom';
const SERVER = 'https://mail.selfhost.example:8443';
const OFFICIAL_ORIGIN = 'https://official.towhom.example';
const OFFICIAL = `${OFFICIAL_ORIGIN}/api`;
const caps = {
  instance: { name: 'Selfhost Mail', official: false },
  api: { current: API_VERSION, supported: [apiMinor(API_VERSION) ?? ''] },
  features: [],
  push: { web_push: false, mobile: 'none' },
};

function recordingFetch() {
  const seen: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push(url);
    if (url.endsWith('/v1/capabilities')) return new Response(JSON.stringify(caps), { status: 200 });
    if (url.endsWith('/health')) return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { seen, fetchFn };
}

class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

describe('connectToServer admits the chosen origin before the handshake', () => {
  it("'reload': no request and nothing remembered; 'ready': the handshake runs", async () => {
    const storage = new MemoryStorage();
    const store = new ServerAddressStore(storage);
    const { seen, fetchFn } = recordingFetch();
    const admit = vi.fn(async (): Promise<'ready' | 'reload'> => 'reload');
    const remembered = vi.fn(async () => undefined);
    const deps = { store, pageOrigin: PAGE, official: 'https://official.example', fetch: fetchFn, admit, remembered };
    await expect(connectToServer(`${SERVER}/api`, deps)).rejects.toBeInstanceOf(PageReloadRequired);
    expect(admit).toHaveBeenCalledWith(SERVER);
    expect(seen).toEqual([]);
    expect(storage.getItem(SERVER_ADDRESS_KEY)).toBeNull();
    expect(remembered).not.toHaveBeenCalled();

    // P16 review r2: a failed handshake is never reported as remembered (the surface keeps the saved server)
    admit.mockResolvedValue('ready');
    const failing = (async () => new Response('nope', { status: 503 })) as typeof fetch;
    await expect(connectToServer(`${SERVER}/api`, { ...deps, fetch: failing })).rejects.toThrow();
    expect(remembered).not.toHaveBeenCalled();

    const server = await connectToServer(`${SERVER}/api`, deps);
    expect(server.name).toBe('Selfhost Mail');
    expect(seen).toEqual([`${SERVER}/api/v1/capabilities`]);
    expect(storage.getItem(SERVER_ADDRESS_KEY)).toBe(`${SERVER}/api`);
    expect(remembered).toHaveBeenCalledWith(SERVER);
    // a check that only verifies (remember: false) reports nothing either
    remembered.mockClear();
    await connectToServer(`${SERVER}/api`, { ...deps, remember: false });
    expect(remembered).not.toHaveBeenCalled();

    // the official backend is in the build's own policy: the surface is told so (null), never given its origin
    admit.mockClear();
    await connectToServer('', { ...deps, fetch: (async () => new Response(JSON.stringify({ ...caps, instance: { name: 'ToWhom', official: true } }))) as typeof fetch });
    expect(admit).toHaveBeenCalledWith(null);
  });
});

describe('P16.28: the surface could not keep the chosen server', () => {
  // Expected: when the surface cannot remember the origin (Electron: server-origin.json cannot be replaced, e.g. a
  // locked file on Windows), the check fails with ServerNotRemembered and the address is not saved: after a restart
  // the page CSP admits the previously saved server, so the saved address must still be that one.
  it('fails the check and keeps the previously saved address', async () => {
    const storage = new MemoryStorage();
    const store = new ServerAddressStore(storage);
    const { fetchFn } = recordingFetch();
    const admit = async (): Promise<'ready' | 'reload'> => 'ready';
    const ok = { store, pageOrigin: PAGE, official: 'https://official.example', fetch: fetchFn, admit, remembered: async () => undefined };
    await connectToServer('https://a.selfhost.example/api', ok);
    expect(storage.getItem(SERVER_ADDRESS_KEY)).toBe('https://a.selfhost.example/api');

    const remembered = vi.fn(async () => {
      throw new Error('EPERM: operation not permitted, rename server-origin.json.tmp -> server-origin.json');
    });
    await expect(connectToServer(`${SERVER}/api`, { ...ok, remembered })).rejects.toBeInstanceOf(ServerNotRemembered);
    expect(remembered).toHaveBeenCalledWith(SERVER);
    expect(storage.getItem(SERVER_ADDRESS_KEY)).toBe('https://a.selfhost.example/api');
  });
});

describe('surfaces', () => {
  const scope: WebScope = { crypto: globalThis.crypto };
  function bridge(answer: 'ready' | 'reload' = 'reload'): ShellBridge {
    return {
      kind: 'electron',
      versions: { electron: '45', chrome: '1' },
      vault: { status: vi.fn(), load: vi.fn(), create: vi.fn(), drop: vi.fn() },
      openExternal: vi.fn(),
      openSystemBrowser: vi.fn(),
      takeAuthCallback: vi.fn(async () => null),
      onAuthCallback: vi.fn(() => () => undefined),
      admitServer: vi.fn(async () => answer),
      commitServer: vi.fn(async () => undefined),
    } as unknown as ShellBridge;
  }

  it('Electron asks the shell (official = empty); a bridge without the call is not the ToWhom shell', async () => {
    const b = bridge();
    const a = createElectronAdapter(b, scope);
    expect(await a.admitBackend(SERVER)).toBe('reload');
    expect(b.admitServer).toHaveBeenCalledWith(SERVER);
    await a.admitBackend(null);
    expect(b.admitServer).toHaveBeenLastCalledWith('');
    expect(electronBridge({ towhomShell: { ...b, admitServer: undefined } })).toBeNull();
    // P16 review r2: the remembered server is handed to the shell ('' = official)
    await a.rememberBackend(SERVER);
    expect(b.commitServer).toHaveBeenCalledWith(SERVER);
    await a.rememberBackend(null);
    expect(b.commitServer).toHaveBeenLastCalledWith('');
    expect(electronBridge({ towhomShell: { ...b, commitServer: undefined } })).toBeNull();
  });

  it('a web page reaches what its policy names; without a policy nothing holds it back (P22.19)', async () => {
    const web = (policy: string | null) => createWebAdapter({
      ...scope, location: { origin: PAGE, assign: () => undefined },
      document: { createElement: () => { throw new Error('unused'); }, querySelector: () => (policy === null ? null : { getAttribute: () => policy }) },
    });
    expect(await createWebAdapter(scope).admitBackend(SERVER)).toBe('ready');
    expect(await web(null).admitBackend(SERVER)).toBe('ready');
    expect(await web("default-src 'self'; connect-src 'self'").admitBackend(SERVER)).toBe('elsewhere');
    expect(await web("default-src 'self'; connect-src 'self'").admitBackend(null)).toBe('ready');
    expect(await web("default-src 'self'; connect-src 'self'").admitBackend(PAGE)).toBe('ready');
    expect(await web(`connect-src 'self' ${SERVER} ${SERVER.replace('https', 'wss')}`).admitBackend(SERVER)).toBe('ready');
    expect(await web(`connect-src 'self' ${SERVER}`).admitBackend(`${SERVER}.evil.example`)).toBe('elsewhere');
  });

  it('a server the web page cannot reach is not blamed for its address, and nothing is sent or remembered (P22.19)', async () => {
    const fetchFn = vi.fn();
    const store = new ServerAddressStore(localStorage);
    const refused = await connectToServer(SERVER, { store, pageOrigin: PAGE, admit: async () => 'elsewhere', fetch: fetchFn }).catch((e: unknown) => e);
    expect(errorMessage(refused)).toBe('signin.error.elsewhere');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(store.load().kind).toBe('official');
  });
});

let host: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

/** A desktop-like surface: the page reaches `admitted` only after a reload, as the Electron shell serves it. */
function desktop(state: { loaded: string | null; admitted: string | null; remembered?: string | null }): PlatformAdapter {
  const web = createWebAdapter({ crypto: globalThis.crypto, location: { origin: PAGE, href: `${PAGE}/index.html`, pathname: '/index.html', assign: () => undefined }, history: { replaceState: () => undefined } });
  return {
    ...web,
    async admitBackend(origin) {
      state.admitted = origin;
      return origin === null || origin === state.loaded ? 'ready' : 'reload';
    },
    async rememberBackend(origin) {
      state.remembered = origin;
    },
  };
}

async function mount(adapter: PlatformAdapter, fetchFn: typeof fetch, reload: () => void) {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => r.render(<StrictMode><App adapter={adapter} fetch={fetchFn} reload={reload} /></StrictMode>));
  const el = host;
  const settle = () => act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((res) => setTimeout(res, 0));
  });
  const type = async (value: string) => {
    await act(async () => el.querySelector<HTMLElement>('[data-action="server-change"]')?.click());
    await act(async () => {
    const input = el.querySelector('#signin-server-address') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const click = (text: string) => act(async () => {
    const b = [...el.querySelectorAll('button')].find((x) => x.textContent === text);
    if (!b) throw new Error(`no button "${text}"`);
    b.click();
  });
  return { el, settle, type, click };
}

async function unmount() {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
}

describe('the desktop app on a server address the user enters', () => {
  it('admits it, reloads once and continues the check on the reloaded page', async () => {
    const state = { loaded: null as string | null, admitted: null as string | null, remembered: null as string | null };
    const { seen, fetchFn } = recordingFetch();
    const reload = vi.fn();
    const a = await mount(desktop(state), fetchFn, reload);
    await a.settle();
    seen.splice(0);
    await a.type(`${SERVER}/api`);
    await a.click('Connect');
    await a.settle();
    expect(state.admitted).toBe(SERVER);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(seen.filter((u) => u.startsWith(SERVER))).toEqual([]);
    expect(sessionStorage.getItem(CONNECT_RESUME_KEY)).toBe(`${SERVER}/api`);
    expect(localStorage.getItem(SERVER_ADDRESS_KEY)).toBeNull();
    await unmount();

    // the reloaded page carries the admitted origin
    state.loaded = state.admitted;
    const b = await mount(desktop(state), fetchFn, reload);
    await b.settle();
    expect(b.el.querySelector('.signin-server')?.textContent).toContain(new URL(SERVER).host);
    expect(b.el.querySelector('#signin-server-address')).toBeNull();
    expect(b.el.textContent).toContain('Selfhost Mail');
    expect(b.el.querySelector('[data-instance-official="false"]')).not.toBeNull();
    expect(seen).toContain(`${SERVER}/api/v1/capabilities`);
    expect(localStorage.getItem(SERVER_ADDRESS_KEY)).toBe(`${SERVER}/api`);
    expect(sessionStorage.getItem(CONNECT_RESUME_KEY)).toBeNull();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(state.remembered).toBe(SERVER); // P16 review r2: the shell keeps the saved server's origin
  });

  it('a build with an official https backend: the reloaded page never asks it (I-12), it probes the chosen server', async () => {
    vi.stubEnv('VITE_TOWHOM_BACKEND', OFFICIAL);
    try {
      const state = { loaded: null as string | null, admitted: null as string | null };
      const { seen, fetchFn } = recordingFetch();
      const reload = vi.fn();
      const a = await mount(desktop(state), fetchFn, reload);
      await a.settle();
      expect(localStorage.getItem(SERVER_ADDRESS_KEY)).toBeNull(); // nothing chosen yet: the official one is asked
      seen.splice(0);
      await a.type(`${SERVER}/api`);
      await a.click('Connect');
      await a.settle();
      expect(reload).toHaveBeenCalledTimes(1);
      expect(seen.filter((u) => u.startsWith(OFFICIAL_ORIGIN))).toEqual([]);
      await unmount();

      state.loaded = state.admitted;
      const b = await mount(desktop(state), fetchFn, reload);
      await b.settle();
      expect(seen.filter((u) => u.startsWith(OFFICIAL_ORIGIN))).toEqual([]);
      expect(seen).toContain(`${SERVER}/api/health`);
      expect(b.el.querySelector('#app-root')?.getAttribute('data-backend')).toBe('ok');
      expect(localStorage.getItem(SERVER_ADDRESS_KEY)).toBe(`${SERVER}/api`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a denied sign-in on the reloaded page keeps its error: the resumed check runs once (P16.26)', async () => {
    // Expected: the reloaded page checks the address it was reloaded for once. A denied sign-in arriving later by deep
    // link remounts the sign-in form with the error; the form must not check the server again and hide the error.
    const state = { loaded: SERVER as string | null, admitted: null as string | null };
    const { seen, fetchFn } = recordingFetch();
    const reload = vi.fn();
    const opened: string[] = [];
    const listeners = new Set<(url: string) => void>();
    const adapter: PlatformAdapter = {
      ...desktop(state),
      async openSystemBrowser(url: string) {
        opened.push(url);
      },
      onAuthCallback(listener: (url: string) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    sessionStorage.setItem(CONNECT_RESUME_KEY, `${SERVER}/api`);
    const a = await mount(adapter, fetchFn, reload);
    await a.settle();
    expect(a.el.textContent).toContain('Selfhost Mail');
    await a.click('Continue in your browser');
    await a.settle();
    expect(opened).toHaveLength(1);
    const st = new URL(opened[0] ?? '').searchParams.get('state') ?? '';
    const checks = seen.filter((u) => u === `${SERVER}/api/v1/capabilities`).length;
    await act(async () => {
      for (const l of listeners) l(`${PAGE}/auth/callback?error=access_denied&state=${encodeURIComponent(st)}`);
    });
    await a.settle();
    expect(a.el.querySelector('[role="alert"]')?.textContent).toBe("Sign-in was cancelled or refused on your server's page. Try again.");
    // finishing the sign-in verifies the server once (productSession.finishSignIn); the form never checks again
    expect(seen.filter((u) => u === `${SERVER}/api/v1/capabilities`).length).toBe(checks + 1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('P16.28: a server the shell cannot keep is reported on the screen and never shown as verified or saved', async () => {
    const state = { loaded: SERVER as string | null, admitted: null as string | null };
    const { fetchFn } = recordingFetch();
    const adapter: PlatformAdapter = {
      ...desktop(state),
      async rememberBackend() {
        throw new Error('EPERM: server-origin.json is locked');
      },
    };
    sessionStorage.setItem(CONNECT_RESUME_KEY, `${SERVER}/api`);
    const a = await mount(adapter, fetchFn, vi.fn());
    await a.settle();
    expect(a.el.querySelector('[role="alert"]')?.textContent).toBe(
      'This app could not keep this server on this device, so it was not saved. Try again.',
    );
    expect(a.el.querySelector('[data-instance-official]')).toBeNull();
    expect(a.el.textContent).not.toContain('Continue in your browser');
    expect(localStorage.getItem(SERVER_ADDRESS_KEY)).toBeNull();
  });

  it('a page that still cannot reach the address after the reload shows an error, never reloads again', async () => {
    const state = { loaded: null as string | null, admitted: null as string | null };
    const { fetchFn } = recordingFetch();
    const reload = vi.fn();
    sessionStorage.setItem(CONNECT_RESUME_KEY, `${SERVER}/api`);
    const a = await mount(desktop(state), fetchFn, reload);
    await a.settle();
    expect(reload).not.toHaveBeenCalled();
    expect(a.el.querySelector('[role="alert"]')).not.toBeNull();
    expect(localStorage.getItem(SERVER_ADDRESS_KEY)).toBeNull();
  });
});

// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P16.12 — the web app-shell cache in the P10.13 service worker. Expected behaviour comes from
// docs/self-hosting/distribution.md "Web" (hashed, immutable /assets/*, index.html no-cache, a new release takes
// effect on the next load; one service worker per scope serves the app-shell cache and Web Push) and
// docs/architecture/client.md "Push wake-up" / "Local storage and offline" (the worker never stores mail data; I-03):
//   * the build's precache list is every emitted file of the app build except source maps, index.html as "/", and its
//     version changes exactly when a file's content changes;
//   * the Vite plugin hands that manifest to the separate sw.js build; a dev server worker has none;
//   * install precaches the list into this version's cache and activates at once; activate drops the caches of
//     earlier versions only (never another cache) and takes over open pages;
//   * a precached asset is served from the cache; a page load goes to the network first (a new release takes effect)
//     and falls back to the cached shell only when the network fails or the server errors (offline start);
//   * the backend (/api), other origins, non-GET requests and files outside the build are never answered or stored;
//   * without a manifest (dev) the worker installs no cache or fetch handling, and push still works;
//   * the web app registers the worker on start in a production build, not otherwise.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { InlineConfig } from 'vite';
import { App } from '../src/app/App';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import {
  APP_SHELL_CACHE_PREFIX, type AppShellManifest, type AppShellScopeLike, appShellCacheName, appShellManifest,
  handleAppShell,
} from '../src/sync/appShellWorker';
import { serviceWorkerEntry } from '../vite.config';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = 'https://mail.example.org';
const enc = (s: string) => new TextEncoder().encode(s);

describe('precache manifest', () => {
  const files = [
    { fileName: 'index.html', content: '<html>v1</html>' },
    { fileName: 'assets/index-AAAA1111.js', content: 'console.log(1)' },
    { fileName: 'assets/index-AAAA1111.js.map', content: '{}' },
    { fileName: 'assets/sqlite3-k2cTanUO.wasm', content: enc('\0asm') },
    { fileName: 'assets/MailScreen-BBBB2222.js', content: 'export {}' },
  ];

  it('lists every built file except source maps, index.html as the root, sorted', () => {
    expect(appShellManifest(files).urls).toEqual([
      '/',
      '/assets/MailScreen-BBBB2222.js',
      '/assets/index-AAAA1111.js',
      '/assets/sqlite3-k2cTanUO.wasm',
    ]);
  });

  it('the version follows the content: same build same version, any changed file a new one', () => {
    const v = appShellManifest(files).version;
    expect(v).toMatch(/^[0-9a-f]{16}$/);
    expect(appShellManifest([...files].reverse()).version).toBe(v);
    const changed = files.map((f) => (f.fileName === 'index.html' ? { ...f, content: '<html>v2</html>' } : f));
    expect(appShellManifest(changed).version).not.toBe(v);
    // a source map alone does not make a new release of the shell
    const mapOnly = files.map((f) => (f.fileName.endsWith('.map') ? { ...f, content: '{"x":1}' } : f));
    expect(appShellManifest(mapOnly).version).toBe(v);
  });

  it('an empty build has nothing to precache', () => {
    expect(appShellManifest([]).urls).toEqual([]);
  });
});

describe('vite plugin', () => {
  it('passes the app build manifest to the separate sw.js build', async () => {
    const builds: InlineConfig[] = [];
    const plugin = serviceWorkerEntry({ build: async (c) => void builds.push(c) });
    const hook = <T,>(h: T) => (typeof h === 'function' ? h : (h as { handler: T }).handler) as unknown as (...a: unknown[]) => unknown;
    hook(plugin.configResolved)({ root: '/app', command: 'build', build: { outDir: 'dist', sourcemap: true, ssr: false, lib: false } });
    hook(plugin.writeBundle)({}, {
      'index.html': { type: 'asset', fileName: 'index.html', source: '<html></html>' },
      'assets/index-AAAA1111.js': { type: 'chunk', fileName: 'assets/index-AAAA1111.js', code: 'x' },
      'assets/index-AAAA1111.js.map': { type: 'asset', fileName: 'assets/index-AAAA1111.js.map', source: '{}' },
    });
    await hook(plugin.closeBundle)();
    expect(builds).toHaveLength(1);
    const define = builds[0]?.define ?? {};
    const manifest = JSON.parse(String(define['__TOWHOM_APP_SHELL__'])) as AppShellManifest;
    expect(manifest.urls).toEqual(['/', '/assets/index-AAAA1111.js']);
    expect(manifest.version).toMatch(/^[0-9a-f]{16}$/);
    expect(builds[0]?.build?.emptyOutDir).toBe(false);
  });

  it('builds no worker outside an app build', async () => {
    const builds: InlineConfig[] = [];
    const plugin = serviceWorkerEntry({ build: async (c) => void builds.push(c) });
    const hook = <T,>(h: T) => (typeof h === 'function' ? h : (h as { handler: T }).handler) as unknown as (...a: unknown[]) => unknown;
    hook(plugin.configResolved)({ root: '/app', command: 'serve', build: { outDir: 'dist', sourcemap: false, ssr: false, lib: false } });
    await hook(plugin.closeBundle)();
    expect(builds).toEqual([]);
  });

  it('the worker reads the manifest the build defines and has none on the dev server', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'sw.ts'), 'utf8');
    expect(src).toMatch(/typeof __TOWHOM_APP_SHELL__ === 'undefined' \? null : __TOWHOM_APP_SHELL__/);
    expect(src).toMatch(/handleAppShell\(self,/);
  });
});

// ---- the worker against a fake ServiceWorkerGlobalScope --------------------------------------------------------

type Handler = (e: never) => void;

function fakeCaches(initial: Record<string, Map<string, Response>> = {}) {
  const store = new Map<string, Map<string, Response>>(Object.entries(initial));
  const key = (r: string | Request) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href;
  return {
    store,
    api: {
      open: async (name: string) => {
        const c = store.get(name) ?? new Map<string, Response>();
        store.set(name, c);
        return {
          addAll: async (urls: readonly string[]) => {
            for (const u of urls) c.set(key(u), new Response(`cached ${u}`));
          },
          match: async (r: string | Request) => c.get(key(r))?.clone(),
        };
      },
      keys: async () => [...store.keys()],
      delete: async (name: string) => store.delete(name),
    },
  };
}

function worker(manifest: AppShellManifest | null, network: (r: Request) => Promise<Response>, initial?: Record<string, Map<string, Response>>) {
  const handlers = new Map<string, Handler>();
  const caches = fakeCaches(initial);
  const fetched: string[] = [];
  const scope = {
    location: { origin: ORIGIN },
    caches: caches.api,
    skipWaiting: vi.fn(async () => undefined),
    clients: { claim: vi.fn(async () => undefined) },
    fetch: (r: Request) => {
      fetched.push(`${r.method} ${r.url}`);
      return network(r);
    },
    addEventListener: (type: string, fn: Handler) => void handlers.set(type, fn),
  };
  handleAppShell(scope as unknown as AppShellScopeLike, manifest);
  const lifecycle = async (type: 'install' | 'activate') => {
    const waits: Promise<unknown>[] = [];
    handlers.get(type)?.({ waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never);
    await Promise.all(waits);
  };
  /** Dispatches a fetch event: the response the worker gave, or 'browser' when it left the request alone. */
  const request = async (url: string, init: { method?: string; mode?: RequestMode } = {}) => {
    const req = new Request(new URL(url, ORIGIN), init.method ? { method: init.method } : {});
    // Node's Request cannot be created with mode "navigate"; the worker reads only these fields.
    const like = { url: req.url, method: req.method, mode: init.mode ?? 'cors', clone: () => req.clone() } as unknown as Request;
    let answer: Promise<Response> | undefined;
    handlers.get('fetch')?.({ request: like, respondWith: (p: Promise<Response>) => void (answer = p) } as never);
    return answer ? await answer : 'browser';
  };
  return { handlers, caches, fetched, scope, lifecycle, request };
}

const MANIFEST: AppShellManifest = { version: 'aaaaaaaaaaaaaaaa', urls: ['/', '/assets/index-AAAA1111.js', '/assets/sqlite3-k2cTanUO.wasm'] };
const online = async (r: Request) => new Response(`network ${new URL(r.url).pathname}`);
const offline = async () => {
  throw new TypeError('Failed to fetch');
};

describe('app-shell worker', () => {
  it('install precaches the build into this version and activates at once', async () => {
    const w = worker(MANIFEST, online);
    await w.lifecycle('install');
    const cache = w.caches.store.get(appShellCacheName(MANIFEST.version));
    expect([...(cache?.keys() ?? [])].sort()).toEqual([
      `${ORIGIN}/`, `${ORIGIN}/assets/index-AAAA1111.js`, `${ORIGIN}/assets/sqlite3-k2cTanUO.wasm`,
    ]);
    expect(appShellCacheName(MANIFEST.version)).toBe(`${APP_SHELL_CACHE_PREFIX}${MANIFEST.version}`);
    expect(w.scope.skipWaiting).toHaveBeenCalledOnce();
  });

  it('activate drops earlier shell versions only and takes over open pages', async () => {
    const w = worker(MANIFEST, online, {
      [`${APP_SHELL_CACHE_PREFIX}0000000000000000`]: new Map(),
      'someone-else': new Map(),
    });
    await w.lifecycle('install');
    await w.lifecycle('activate');
    expect([...w.caches.store.keys()].sort()).toEqual([appShellCacheName(MANIFEST.version), 'someone-else'].sort());
    expect(w.scope.clients.claim).toHaveBeenCalledOnce();
  });

  it('serves a precached asset from the cache without the network, even offline', async () => {
    const w = worker(MANIFEST, offline);
    await w.lifecycle('install');
    const res = await w.request('/assets/index-AAAA1111.js');
    expect(res).not.toBe('browser');
    expect(await (res as Response).text()).toBe('cached /assets/index-AAAA1111.js');
    expect(w.fetched).toEqual([]);
  });

  it('an uncached precache entry falls back to the network', async () => {
    const w = worker(MANIFEST, online);
    const res = await w.request('/assets/index-AAAA1111.js');
    expect(await (res as Response).text()).toBe('network /assets/index-AAAA1111.js');
  });

  it('a page load goes to the network first so a new release takes effect', async () => {
    const w = worker(MANIFEST, online);
    await w.lifecycle('install');
    const res = await w.request('/inbox?x=1', { mode: 'navigate' });
    expect(await (res as Response).text()).toBe('network /inbox');
    expect(w.fetched).toEqual([`GET ${ORIGIN}/inbox?x=1`]);
  });

  it('offline or with a failing server a page load starts from the cached shell', async () => {
    const off = worker(MANIFEST, offline);
    await off.lifecycle('install');
    expect(await ((await off.request('/inbox', { mode: 'navigate' })) as Response).text()).toBe('cached /');
    const down = worker(MANIFEST, async () => new Response('bad gateway', { status: 502 }));
    await down.lifecycle('install');
    expect(await ((await down.request('/', { mode: 'navigate' })) as Response).text()).toBe('cached /');
    // a client error is the server's real answer, not an outage
    const missing = worker(MANIFEST, async () => new Response('nope', { status: 404 }));
    await missing.lifecycle('install');
    expect(((await missing.request('/x', { mode: 'navigate' })) as Response).status).toBe(404);
  });

  it('offline before anything was cached a page load is a network error', async () => {
    const w = worker(MANIFEST, offline);
    const res = (await w.request('/', { mode: 'navigate' })) as Response;
    expect(res.type).toBe('error');
  });

  it('never answers or stores the backend, other origins, writes or files outside the build', async () => {
    const w = worker(MANIFEST, online);
    await w.lifecycle('install');
    expect(await w.request('/api/v1/messages')).toBe('browser');
    expect(await w.request('/api/v1/session', { mode: 'navigate' })).toBe('browser');
    expect(await w.request('https://other.example/assets/index-AAAA1111.js')).toBe('browser');
    expect(await w.request('/assets/index-AAAA1111.js', { method: 'POST' })).toBe('browser');
    expect(await w.request('/assets/other-CCCC3333.js')).toBe('browser');
    expect(w.fetched).toEqual([]);
    expect([...w.caches.store.keys()]).toEqual([appShellCacheName(MANIFEST.version)]);
    expect(w.caches.store.get(appShellCacheName(MANIFEST.version))?.size).toBe(MANIFEST.urls.length);
  });

  // P16.15: the backend's whole API surface (backend web.rs `is_api_path`), not only /api, passes through, so a
  // navigation to it shows the server's real error instead of the cached shell.
  it('passes every backend path through, also as a page load that fails or errors', async () => {
    for (const network of [offline, async () => new Response('bad gateway', { status: 502 })]) {
      const w = worker(MANIFEST, network);
      await w.lifecycle('install');
      for (const path of [
        '/v1', '/v1/messages', '/mcp', '/mcp/sse', '/api', '/api/x', '/health', '/.well-known/oauth-authorization-server',
        // P16.18: the MCP OAuth endpoints (consent page navigation included) are backend routes too.
        '/oauth', '/oauth/authorize', '/oauth/authorize?response_type=code', '/oauth/token', '/oauth/register',
      ]) {
        expect(await w.request(path, { mode: 'navigate' }), path).toBe('browser');
        expect(await w.request(path), path).toBe('browser');
      }
      expect(w.fetched).toEqual([]);
    }
  });

  it('client routes that only share a prefix with a backend path still get the shell', async () => {
    const w = worker(MANIFEST, offline);
    await w.lifecycle('install');
    for (const path of ['/v1x', '/mcpanel', '/healthy', '/health/x', '/apis', '/.well-known', '/oauthx', '/oauth-help']) {
      expect(await ((await w.request(path, { mode: 'navigate' })) as Response).text(), path).toBe('cached /');
    }
  });

  it('without a manifest (dev server) installs no cache or fetch handling', () => {
    const w = worker(null, online);
    expect([...w.handlers.keys()]).toEqual([]);
    const empty = worker({ version: 'x', urls: [] }, online);
    expect([...empty.handlers.keys()]).toEqual([]);
  });
});

// ---- registration on start ---------------------------------------------------------------------------------------

async function mountApp(appShell: boolean | undefined) {
  const register = vi.fn(async () => ({}));
  const scope = {
    location: { origin: ORIGIN, href: `${ORIGIN}/`, pathname: '/', assign: () => undefined },
    history: { replaceState: () => undefined },
    navigator: { serviceWorker: { register, getRegistration: async () => undefined } },
  } as unknown as WebScope;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const fetchFn = (async () => {
    throw new TypeError('offline');
  }) as unknown as typeof fetch;
  await act(async () => root.render(<App adapter={createWebAdapter(scope)} fetch={fetchFn} {...(appShell === undefined ? {} : { appShell })} />));
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
  await act(async () => root.unmount());
  host.remove();
  return register;
}

describe('registration', () => {
  it('a production web app registers the worker on start for the whole app', async () => {
    const register = await mountApp(true);
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/', type: 'module' });
  });

  it('a development build (the default under test) does not', async () => {
    expect(await mountApp(false)).not.toHaveBeenCalled();
    expect(await mountApp(undefined)).not.toHaveBeenCalled();
  });
});

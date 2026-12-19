// SPDX-License-Identifier: AGPL-3.0-only
// Service-worker side of the web app-shell cache (P16.12; docs/self-hosting/distribution.md "Web"). The build hands
// the worker the list of its own hashed files (`appShellManifest`, computed by the Vite plugin in vite.config.ts);
// src/sw.ts wires `handleAppShell` to the real worker scope, tests to a fake one.
//   * install precaches the list into this version's cache and activates at once; activate drops earlier versions;
//   * a precached file is served from the cache (hashed names are immutable);
//   * a page load goes to the network first, so a new release takes effect on the next load (index.html is
//     `no-cache`), and starts from the cached shell only when the network fails or the server errors;
//   * the backend (/v1, /mcp, /oauth, /api, /health, /.well-known/), other origins, writes and anything outside the
//     build pass through untouched: the cache only ever holds the build, never mail data or an API response (I-03, I-06),
//     and a page load of a backend path shows the server's real error, never the shell (P16.15;
//     /oauth, the MCP OAuth endpoints and consent page, P16.18).
// Without a manifest (the dev server's worker) nothing is installed.

export interface AppShellManifest {
  /** Content hash of the precached files: changes exactly when one of them changes. */
  readonly version: string;
  /** Same-origin paths to precache; `/` is index.html. */
  readonly urls: readonly string[];
}

export const APP_SHELL_CACHE_PREFIX = 'towhom-shell-';
export const appShellCacheName = (version: string) => `${APP_SHELL_CACHE_PREFIX}${version}`;

/** Path prefixes of the backend's API surface (backend web.rs `is_api_path`), each itself or followed by `/`. */
const BACKEND_PREFIXES = ['/v1', '/mcp', '/oauth', '/api'] as const;

/** Whether `path` belongs to the backend (never answered or cached by the worker; P16.15). */
export function isBackendPath(path: string): boolean {
  return BACKEND_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))
    || path === '/health'
    || path.startsWith('/.well-known/');
}

export interface BuiltFile {
  readonly fileName: string;
  readonly content: string | Uint8Array;
}

/** 64-bit FNV-1a over bytes, as 16 hex digits (a cache key, not a security property). */
function fnv1a64(parts: readonly Uint8Array[]): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const bytes of parts) {
    for (const b of bytes) h = ((h ^ BigInt(b)) * prime) & mask;
  }
  return h.toString(16).padStart(16, '0');
}

/** The precache manifest of an app build: every emitted file except source maps, index.html as `/`. */
export function appShellManifest(files: readonly BuiltFile[]): AppShellManifest {
  const kept = files
    .filter((f) => !f.fileName.endsWith('.map'))
    .map((f) => ({ url: f.fileName === 'index.html' ? '/' : `/${f.fileName.replace(/^\/+/, '')}`, content: f.content }))
    .sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const f of kept) {
    parts.push(enc.encode(`${f.url}\n${f.content.length}\n`));
    parts.push(typeof f.content === 'string' ? enc.encode(f.content) : f.content);
  }
  return { version: fnv1a64(parts), urls: kept.map((f) => f.url) };
}

interface ExtendableEventLike {
  waitUntil(p: Promise<unknown>): void;
}
export interface FetchEventLike {
  readonly request: Request;
  respondWith(r: Promise<Response>): void;
}
interface CacheLike {
  addAll(urls: readonly string[]): Promise<void>;
  match(request: string | Request): Promise<Response | undefined>;
}

/** The subset of `ServiceWorkerGlobalScope` the app-shell cache uses. */
export interface AppShellScopeLike {
  readonly location: { readonly origin: string };
  readonly caches: {
    open(name: string): Promise<CacheLike>;
    keys(): Promise<readonly string[]>;
    delete(name: string): Promise<boolean>;
  };
  readonly clients: { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  fetch(request: Request): Promise<Response>;
  addEventListener(type: 'install' | 'activate', fn: (e: ExtendableEventLike) => void): void;
  addEventListener(type: 'fetch', fn: (e: FetchEventLike) => void): void;
}

/** Installs the app-shell `install`, `activate` and `fetch` handlers on `scope`; nothing without a manifest. */
export function handleAppShell(scope: AppShellScopeLike, manifest: AppShellManifest | null): void {
  if (!manifest || manifest.urls.length === 0) return;
  const name = appShellCacheName(manifest.version);
  const precached = new Set(manifest.urls);

  scope.addEventListener('install', (e) => {
    e.waitUntil(scope.caches.open(name).then((c) => c.addAll(manifest.urls)).then(() => scope.skipWaiting()));
  });
  scope.addEventListener('activate', (e) => {
    e.waitUntil(scope.caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith(APP_SHELL_CACHE_PREFIX) && k !== name)
        .map((k) => scope.caches.delete(k))))
      .then(() => scope.clients.claim()));
  });

  const cached = async (path: string) => (await scope.caches.open(name)).match(path);
  scope.addEventListener('fetch', (e) => {
    const req = e.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== scope.location.origin || isBackendPath(url.pathname)) return;
    if (req.mode === 'navigate') {
      e.respondWith((async () => {
        try {
          const res = await scope.fetch(req);
          if (res.status < 500) return res;
          return (await cached('/')) ?? res;
        } catch {
          return (await cached('/')) ?? Response.error();
        }
      })());
      return;
    }
    if (!precached.has(url.pathname) || url.pathname === '/') return;
    e.respondWith((async () => (await cached(url.pathname)) ?? scope.fetch(req))());
  });
}

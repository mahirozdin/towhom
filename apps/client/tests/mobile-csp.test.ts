// SPDX-License-Identifier: AGPL-3.0-only
// P16.21 acceptance: a shipped mobile build reaches the custom server the user chose without opening connect-src to
// any other host (I-03, ADR-0013). The mobile build's first <head> element is a boot script that writes the build's
// CSP plus at most the remembered and the checked server origin (exact https origins, plain http only on loopback,
// over https + wss); the Capacitor adapter admits an origin for the next load and remembers it after the handshake.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { APPEARANCE_BOOT_PATH } from '../src/design/boot';
import { appearanceBoot, backendCsp } from '../vite.config';
import { createCapacitorAdapter, type CapacitorRuntime, type CapacitorScope } from '../src/platform/capacitor';
import {
  ADMIT_TRIAL_KEY,
  ADMITTED_SERVER_KEY,
  CSP_BOOT_PATH,
  admissibleServerOrigin,
  contentSecurityPolicy,
  cspBackendFromOrigin,
  cspBootScript,
  pageConnectSources,
} from '../src/sync/csp';

const OFFICIAL = 'https://api.towhom.example';
const SERVER = 'https://mail.example.org';

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(k: string) {
    return this.items.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.items.set(k, String(v));
  }
  removeItem(k: string) {
    this.items.delete(k);
  }
}

interface FakeMeta {
  attrs: Map<string, string>;
  setAttribute(n: string, v: string): void;
  getAttribute(n: string): string | null;
}

/** A page whose <head> holds only what the boot script inserts; querySelector finds the CSP meta. */
function page(local: Pick<Storage, 'getItem'> | undefined, session: Pick<Storage, 'getItem'> | undefined) {
  const head: FakeMeta[] = [];
  const document = {
    head: { firstChild: null, insertBefore: (el: FakeMeta) => void head.unshift(el) },
    createElement: (tag: string): FakeMeta => {
      expect(tag).toBe('meta');
      const attrs = new Map<string, string>();
      return { attrs, setAttribute: (n, v) => void attrs.set(n, v), getAttribute: (n) => attrs.get(n) ?? null };
    },
    querySelector: (sel: string) => {
      expect(sel).toBe('meta[http-equiv="Content-Security-Policy"]');
      return head.find((m) => m.getAttribute('http-equiv') === 'Content-Security-Policy') ?? null;
    },
  };
  return { document, head, window: { localStorage: local, sessionStorage: session } };
}

/** Runs the boot script source on a fake page, as the WebView does before the app bundle. */
function boot(source: string, local?: Pick<Storage, 'getItem'>, session?: Pick<Storage, 'getItem'>) {
  const p = page(local, session);
  new Function('window', 'document', 'URL', source)(p.window, p.document, URL);
  expect(p.head).toHaveLength(1);
  return { ...p, policy: p.head[0]?.getAttribute('content') ?? '', connect: pageConnectSources(p.document) };
}

const official = cspBackendFromOrigin(OFFICIAL);
const source = cspBootScript({ backend: official });
const BASE = ["'self'", OFFICIAL, 'wss://api.towhom.example'];

const storeWith = (entries: Record<string, string>) => {
  const s = new MemoryStorage();
  for (const [k, v] of Object.entries(entries)) s.setItem(k, v);
  return s;
};

const ADMISSIBLE: [string, string[]][] = [
  ['https://mail.example.org', ['https://mail.example.org', 'wss://mail.example.org']],
  ['https://mail.example.org:8443', ['https://mail.example.org:8443', 'wss://mail.example.org:8443']],
  ['https://xn--mll-rla.example', ['https://xn--mll-rla.example', 'wss://xn--mll-rla.example']],
  ['https://[2001:db8::1]', ['https://[2001:db8::1]', 'wss://[2001:db8::1]']],
  ['http://localhost:8080', ['http://localhost:8080', 'ws://localhost:8080']],
  ['http://127.0.0.1:8080', ['http://127.0.0.1:8080', 'ws://127.0.0.1:8080']],
];
const REFUSED = [
  '',
  'http://mail.example.org',
  'https://mail.example.org/',
  'https://mail.example.org/api',
  'https://mail.example.org?x=1',
  'https://u:p@mail.example.org',
  'https://MAIL.example.org',
  'https://mail.example.org:443',
  'https://*.example.org',
  'https://mail.example.org https://evil.test',
  "https://mail.example.org 'unsafe-inline'",
  'https://mail.example.org;script-src *',
  'wss://mail.example.org',
  'ftp://mail.example.org',
  'not a url',
  'https://' + 'a'.repeat(2050) + '.org',
];

describe('admitted server origin (P16.21)', () => {
  it.each(ADMISSIBLE)('admits %s over its http and socket scheme only', (origin, sources) => {
    expect(admissibleServerOrigin(origin)).toBe(origin);
    // the boot script's own check agrees with admissibleServerOrigin
    const { connect } = boot(source, storeWith({ [ADMITTED_SERVER_KEY]: origin }));
    expect(connect).toEqual([...BASE, ...sources]);
  });

  it.each(REFUSED)('refuses %j: the page keeps the build policy', (value) => {
    expect(admissibleServerOrigin(value)).toBeNull();
    const { policy } = boot(source, storeWith({ [ADMITTED_SERVER_KEY]: value }), storeWith({ [ADMIT_TRIAL_KEY]: value }));
    expect(policy).toBe(contentSecurityPolicy({ backend: official }));
  });
});

describe('mobile boot script (P16.21)', () => {
  it('no admitted origin: exactly the build policy, first in <head>', () => {
    const { policy, connect } = boot(source, new MemoryStorage(), new MemoryStorage());
    expect(policy).toBe(contentSecurityPolicy({ backend: official }));
    expect(connect).toEqual(BASE);
  });

  it('adds the remembered and the checked origin, nothing else; other directives unchanged', () => {
    const other = 'https://other.example.net';
    const { policy, connect } = boot(source, storeWith({ [ADMITTED_SERVER_KEY]: SERVER }), storeWith({ [ADMIT_TRIAL_KEY]: other }));
    expect(connect).toEqual([...BASE, SERVER, 'wss://mail.example.org', other, 'wss://other.example.net']);
    expect(connect.some((s) => s.includes('*') || s === 'https:' || s === 'wss:')).toBe(false);
    const rest = (p: string) => p.split('; ').filter((d) => !d.startsWith('connect-src '));
    expect(rest(policy)).toEqual(rest(contentSecurityPolicy({ backend: official })));
    expect(policy.split('; ').find((d) => d.startsWith('script-src '))).not.toContain("'unsafe-inline'");
  });

  it('the same origin in both storages is listed once', () => {
    const { connect } = boot(source, storeWith({ [ADMITTED_SERVER_KEY]: SERVER }), storeWith({ [ADMIT_TRIAL_KEY]: SERVER }));
    expect(connect).toEqual([...BASE, SERVER, 'wss://mail.example.org']);
  });

  it('storage that throws or is missing still writes the build policy (fail closed)', () => {
    const throwing = { getItem: () => { throw new Error('SecurityError'); } };
    expect(boot(source, throwing, throwing).policy).toBe(contentSecurityPolicy({ backend: official }));
    expect(boot(source, undefined, undefined).policy).toBe(contentSecurityPolicy({ backend: official }));
  });

  it('same-origin build: connect-src starts from self only', () => {
    const { connect } = boot(cspBootScript(), storeWith({ [ADMITTED_SERVER_KEY]: SERVER }));
    expect(connect).toEqual(["'self'", SERVER, 'wss://mail.example.org']);
  });
});

describe('Vite plugin, TOWHOM_SURFACE=mobile (P16.21)', () => {
  type Tag = { tag: string; attrs: Record<string, string>; injectTo: string };
  const html = (plugin: ReturnType<typeof backendCsp>, command: 'build' | 'serve') => {
    (plugin.configResolved as unknown as (c: unknown) => void)({ command, isProduction: command === 'build' });
    return (plugin.transformIndexHtml as unknown as () => Tag[])();
  };

  it('a mobile build loads the boot script first, carries no static meta and emits the script', () => {
    const plugin = backendCsp(OFFICIAL, 'mobile');
    expect(html(plugin, 'build')).toEqual([{ tag: 'script', attrs: { src: CSP_BOOT_PATH }, injectTo: 'head-prepend' }]);
    const emitted: { type: string; fileName: string; source: string }[] = [];
    (plugin.generateBundle as unknown as (this: unknown) => void).call({ emitFile: (f: never) => emitted.push(f) });
    expect(emitted).toEqual([{ type: 'asset', fileName: 'csp-boot.js', source }]);
    expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only\n')).toBe(true);
  });

  it('the policy script stays the first <head> element, before the appearance script (P22.01)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'towhom-mobile-head-'));
    try {
      writeFileSync(join(root, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>x</title></head><body></body></html>');
      await build({ configFile: false, root, logLevel: 'silent', plugins: [backendCsp(OFFICIAL, 'mobile'), appearanceBoot()] });
      const head = /<head>([\s\S]*)<\/head>/.exec(readFileSync(join(root, 'dist/index.html'), 'utf8'))?.[1] ?? '';
      expect(head.trim().startsWith(`<script src="${CSP_BOOT_PATH}"></script>`)).toBe(true);
      expect(head.indexOf(APPEARANCE_BOOT_PATH)).toBeGreaterThan(head.indexOf(CSP_BOOT_PATH));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('web and desktop builds keep the static meta and emit no script; unknown surfaces fail the build', () => {
    for (const surface of [undefined, '']) {
      const plugin = backendCsp(OFFICIAL, surface);
      const tags = html(plugin, 'build');
      expect(tags.map((t) => t.attrs['http-equiv'])).toEqual(['Content-Security-Policy']);
      const emitted: unknown[] = [];
      (plugin.generateBundle as unknown as (this: unknown) => void).call({ emitFile: (f: unknown) => emitted.push(f) });
      expect(emitted).toEqual([]);
    }
    // the dev server keeps the meta (React Refresh preamble) even for a mobile surface
    expect(html(backendCsp(OFFICIAL, 'mobile'), 'serve')[0]?.tag).toBe('meta');
    expect(() => backendCsp(OFFICIAL, 'desktop')).toThrow(/TOWHOM_SURFACE/);
  });
});

describe('Capacitor adapter admits the chosen server (P16.21)', () => {
  const runtime: CapacitorRuntime & { platform: 'android' } = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    isPluginAvailable: () => false,
    platform: 'android',
  };
  /** One app run: the page as the boot script wrote it from the storages the adapter writes. */
  function run(local: MemoryStorage, session: MemoryStorage) {
    const loaded = boot(source, local, session);
    const scope: CapacitorScope = { crypto: globalThis.crypto, document: loaded.document as never, localStorage: local, sessionStorage: session };
    const adapter = createCapacitorAdapter(runtime, async () => { throw new Error('no plugins in this test'); }, scope);
    return { adapter, connect: loaded.connect };
  }

  it('custom server: reload once, then the page reaches it; remembered across restarts; official drops it', async () => {
    const local = new MemoryStorage();
    let session = new MemoryStorage();
    const first = run(local, session);
    expect(first.connect).toEqual(BASE);
    await expect(first.adapter.admitBackend(SERVER)).resolves.toBe('reload');
    expect(session.getItem(ADMIT_TRIAL_KEY)).toBe(SERVER);
    expect(local.getItem(ADMITTED_SERVER_KEY)).toBeNull(); // nothing remembered before the handshake passed

    const reloaded = run(local, session);
    expect(reloaded.connect).toEqual([...BASE, SERVER, 'wss://mail.example.org']);
    await expect(reloaded.adapter.admitBackend(SERVER)).resolves.toBe('ready');
    await reloaded.adapter.rememberBackend(SERVER);
    expect(local.getItem(ADMITTED_SERVER_KEY)).toBe(SERVER);

    session = new MemoryStorage(); // app restart: the session storage is gone
    const restarted = run(local, session);
    expect(restarted.connect).toEqual([...BASE, SERVER, 'wss://mail.example.org']);
    await expect(restarted.adapter.admitBackend(SERVER)).resolves.toBe('ready');

    await expect(restarted.adapter.admitBackend(null)).resolves.toBe('ready');
    await restarted.adapter.rememberBackend(null);
    expect(run(local, new MemoryStorage()).connect).toEqual(BASE);
  });

  it('a failed check of another server never displaces the remembered one', async () => {
    const local = storeWith({ [ADMITTED_SERVER_KEY]: SERVER });
    const session = new MemoryStorage();
    const page = run(local, session);
    await expect(page.adapter.admitBackend('https://other.example.net')).resolves.toBe('reload');
    // the handshake against the other server fails: nothing remembered; after a restart only SERVER stays
    expect(run(local, new MemoryStorage()).connect).toEqual([...BASE, SERVER, 'wss://mail.example.org']);
  });

  it.each(REFUSED.filter((v) => v !== ''))('refuses to admit %j and stores nothing', async (value) => {
    const local = new MemoryStorage();
    const session = new MemoryStorage();
    const { adapter } = run(local, session);
    await expect(adapter.admitBackend(value)).rejects.toThrow();
    await adapter.rememberBackend(value);
    expect(session.items.size + local.items.size).toBe(0);
  });

  it('a page without a CSP meta restricts nothing: ready, nothing stored; a refused origin still throws', async () => {
    const session = new MemoryStorage();
    const scope: CapacitorScope = { crypto: globalThis.crypto, sessionStorage: session, localStorage: new MemoryStorage() };
    const adapter = createCapacitorAdapter(runtime, async () => { throw new Error('no plugins in this test'); }, scope);
    await expect(adapter.admitBackend(SERVER)).resolves.toBe('ready');
    expect(session.items.size).toBe(0);
    await expect(adapter.admitBackend('https://*.example.org')).rejects.toThrow();
  });

  it('the build backend itself needs no admission', async () => {
    const session = new MemoryStorage();
    const { adapter } = run(new MemoryStorage(), session);
    await expect(adapter.admitBackend(OFFICIAL)).resolves.toBe('ready');
    expect(session.items.size).toBe(0);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// P6.08 acceptance (client side of the Electron shell): the Electron PlatformAdapter is chosen only when the shell's
// bridge is present, offers only what the shell really provides, keeps profile keys in the safeStorage vault (key
// material made in the main process, imported here non-extractable) with the IndexedDB baseline when the OS offers no
// protection, and the store Worker's LocalStore reaches that vault over its message channel (keyChannel.ts).
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectPlatform, installPlatform, platform, resetPlatform } from '../src/platform';
import {
  createElectronAdapter,
  electronBridge,
  ELECTRON_AUTH_REDIRECT_URI,
  ShellKeyStore,
  type ShellBridge,
} from '../src/platform/electron';
import { type WebScope, createWebAdapter } from '../src/platform/web';
import { seal, unseal } from '../src/store/crypto';
import { RemoteKeyStore, serveKeyStore, type KeyPort } from '../src/store/keyChannel';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import { memDb, wrapDb } from './store-support';

const PROFILE = 'p-' + 'ab'.repeat(16);

function fakeVault(available = true) {
  const files = new Map<string, Uint8Array>();
  const vault = {
    status: vi.fn(async () => ({ available, backend: available ? 'gnome_libsecret' : 'basic_text' })),
    load: vi.fn(async (p: string) => {
      const m = files.get(p);
      return m ? new Uint8Array(m) : null;
    }),
    create: vi.fn(async (p: string) => {
      const m = crypto.getRandomValues(new Uint8Array(64));
      files.set(p, new Uint8Array(m));
      return m;
    }),
    drop: vi.fn(async (p: string) => void files.delete(p)),
  };
  return { vault, files };
}

function fakeBridge(available = true) {
  const { vault, files } = fakeVault(available);
  const listeners = new Set<(u: string) => void>();
  let pending: string | null = null;
  const bridge: ShellBridge = {
    kind: 'electron',
    versions: { electron: '45.6.1', chrome: '1' },
    vault,
    openExternal: vi.fn(async () => true),
    openSystemBrowser: vi.fn(async () => undefined),
    takeAuthCallback: vi.fn(async () => {
      const p = pending;
      pending = null;
      return p;
    }),
    onAuthCallback: vi.fn((l: (u: string) => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    }),
    admitServer: vi.fn(async () => 'ready' as const),
    commitServer: vi.fn(async () => undefined),
  };
  return {
    bridge,
    vault,
    files,
    setPending: (u: string) => (pending = u),
    emit: (u: string) => listeners.forEach((l) => l(u)),
  };
}

const scopeWith = (bridge?: unknown): WebScope & { towhomShell?: unknown } => ({
  crypto: globalThis.crypto,
  navigator: { storage: { persist: async () => true, persisted: async () => true } },
  ...(bridge !== undefined && { towhomShell: bridge }),
});

async function roundTrip(a: { enc: CryptoKey }, b: { enc: CryptoKey }) {
  return unseal(b as never, 'messages:1', await seal(a as never, 'messages:1', 'hello'));
}

afterEach(() => resetPlatform());

describe('detection', () => {
  it('picks the Electron adapter only for a well-formed shell bridge', () => {
    const { bridge } = fakeBridge();
    expect(electronBridge(scopeWith(bridge))).toBe(bridge);
    expect(detectPlatform(scopeWith(bridge)).authRedirectUri()).toBe(ELECTRON_AUTH_REDIRECT_URI);
    for (const bad of [undefined, null, {}, { ...bridge, kind: 'capacitor' }, { ...bridge, openExternal: 'x' },
      { ...bridge, vault: { ...bridge.vault, create: undefined } }]) {
      expect(electronBridge(scopeWith(bad))).toBeNull();
    }
    const web = detectPlatform({ ...scopeWith(), location: { origin: 'https://app.example', assign: () => undefined } });
    expect(web.authRedirectUri()).toBe('https://app.example/auth/callback');
  });

  it('platform() keeps an installed adapter', () => {
    const adapter = createElectronAdapter(fakeBridge().bridge, scopeWith());
    installPlatform(adapter);
    expect(platform()).toBe(adapter);
  });
});

describe('capabilities and services', () => {
  it('offers only what the shell really provides', async () => {
    const a = createElectronAdapter(fakeBridge().bridge, scopeWith());
    expect(a.capabilities).toMatchObject({
      serviceWorker: false, webPush: false, nativePush: false, secureKeyStorage: true, tray: false, autoUpdate: false,
      deepLinks: true, persistentStorage: true, shareSheet: false, biometrics: false, haptics: false,
    });
    expect(Object.isFrozen(a.capabilities)).toBe(true);
    expect(await a.registerServiceWorker('/sw.js')).toBe('unsupported');
    expect(await a.subscribePush(new Uint8Array(65))).toBeNull();
    expect(createElectronAdapter(fakeBridge().bridge, { ...scopeWith(), crypto: undefined }).capabilities.secureKeyStorage).toBe(false);
  });

  it('sign-in opens only http(s) in the system browser; mail links only http(s)/mailto through the OS', async () => {
    const { bridge } = fakeBridge();
    const a = createElectronAdapter(bridge, scopeWith());
    await a.openSystemBrowser('https://id.example/v1/auth/authorize?x=1');
    expect(bridge.openSystemBrowser).toHaveBeenCalledWith('https://id.example/v1/auth/authorize?x=1');
    await expect(a.openSystemBrowser('javascript:alert(1)')).rejects.toThrow(/http\(s\)/);
    await expect(a.openSystemBrowser('file:///etc/passwd')).rejects.toThrow(/http\(s\)/);
    expect(bridge.openSystemBrowser).toHaveBeenCalledTimes(1);
    expect(await a.openExternalLink(' mailto:a@b.test ')).toBe(true);
    expect(await a.openExternalLink('https://example.com/x')).toBe(true);
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'app://towhom/index.html', 'not a url']) {
      expect(await a.openExternalLink(bad)).toBe(false);
    }
    expect(bridge.openExternal).toHaveBeenCalledTimes(2);
  });

  it('sign-in callbacks: the one waiting from start-up, then live ones, until unsubscribed', async () => {
    const f = fakeBridge();
    f.setPending('towhom://auth/callback?code=first');
    const a = createElectronAdapter(f.bridge, scopeWith());
    const got: string[] = [];
    const stop = a.onAuthCallback((u) => got.push(u));
    await vi.waitFor(() => expect(got).toEqual(['towhom://auth/callback?code=first']));
    f.emit('towhom://auth/callback?code=second');
    stop();
    f.emit('towhom://auth/callback?code=third');
    expect(got).toEqual(['towhom://auth/callback?code=first', 'towhom://auth/callback?code=second']);
  });
});

describe('ShellKeyStore (safeStorage vault, ADR-0002)', () => {
  it('OS-protected: material comes from the vault and is imported non-extractable; the same keys come back', async () => {
    const { bridge, vault, files } = fakeBridge(true);
    const ks = createElectronAdapter(bridge, scopeWith()).keyStore();
    expect(await ks.protection()).toBe('os');
    expect(await ks.load(PROFILE)).toBeNull();
    const keys = await ks.create(PROFILE);
    expect(bridge.vault.create).toHaveBeenCalledWith(PROFILE);
    expect(keys.enc.extractable).toBe(false);
    expect(keys.mac.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', keys.enc)).rejects.toThrow();
    const again = await ks.load(PROFILE);
    if (!again) throw new Error('keys did not come back');
    expect(await roundTrip(keys, again)).toBe('hello');
    // The page never keeps the material: what the vault handed over is zeroed after import.
    const handed = (await vault.create.mock.results[0]?.value) as Uint8Array;
    expect(handed.every((b: number) => b === 0)).toBe(true);
    await expect(ks.save(PROFILE, keys)).rejects.toThrow(/created by the shell/);
    await ks.drop(PROFILE);
    expect(files.has(PROFILE)).toBe(false);
    expect(await ks.load(PROFILE)).toBeNull();
  });

  it('no OS protection: the IndexedDB baseline is used and the store says so', async () => {
    const { vault } = fakeVault(false);
    const baseline = new MemoryKeyStore();
    const ks = new ShellKeyStore(vault, baseline, crypto.subtle);
    expect(await ks.protection()).toBe('baseline');
    const keys = await ks.create(PROFILE);
    expect(await baseline.load(PROFILE)).toBe(keys);
    expect(await ks.load(PROFILE)).toBe(keys);
    await ks.drop(PROFILE);
    expect(await baseline.load(PROFILE)).toBeNull();
    expect(vault.create).not.toHaveBeenCalled();
    expect(vault.load).not.toHaveBeenCalled();
    const broken = new ShellKeyStore({ ...vault, status: async () => Promise.reject(new Error('ipc down')) }, baseline, crypto.subtle);
    expect(await broken.protection()).toBe('baseline');
  });

  it('refuses malformed key material', async () => {
    const { vault } = fakeVault(true);
    vault.load.mockResolvedValueOnce(new Uint8Array(10));
    const ks = new ShellKeyStore(vault, new MemoryKeyStore(), crypto.subtle);
    await expect(ks.load(PROFILE)).rejects.toThrow(/bad key material/);
  });
});

describe('the store Worker uses the surface key store over its channel', () => {
  it('LocalStore in the Worker gets its keys from the vault, and reopens with them', async () => {
    const { port1, port2 } = new MessageChannel();
    const asPort = (p: typeof port1): KeyPort => ({
      postMessage: (m) => p.postMessage(m),
      addEventListener: (_t, fn) => p.on('message', (data) => fn({ data } as MessageEvent)),
    });
    try {
      const { bridge } = fakeBridge(true);
      serveKeyStore(asPort(port1), createElectronAdapter(bridge, scopeWith()).keyStore());
      const remote = new RemoteKeyStore(asPort(port2));
      const profile = { instanceId: 'inst-1', organizationId: 'org-1' };
      const real = await memDb();
      const db = wrapDb(real, { close: () => undefined });
      const first = await LocalStore.open({ db, profile, keyStore: remote });
      expect(first.outcome).toBe('fresh');
      expect(bridge.vault.create).toHaveBeenCalledTimes(1);
      await first.close();
      const second = await LocalStore.open({ db, profile, keyStore: remote });
      expect(second.outcome).toBe('reused');
      expect(bridge.vault.create).toHaveBeenCalledTimes(1);
      await second.signOut('delete');
      expect(bridge.vault.drop).toHaveBeenCalledTimes(1);
      await expect(remote.save('p-x', null as never)).rejects.toThrow(/save without keys/);
      real.close();
    } finally {
      port1.close();
      port2.close();
    }
  });
});

describe('copyText (P22.06)', () => {
  it('writes to the clipboard of the page; without one, or when it is refused, says so', async () => {
    const written: string[] = [];
    const web = (navigator: WebScope['navigator']) => createWebAdapter({ navigator });
    expect(await web({ clipboard: { writeText: async (t) => void written.push(t) } }).copyText('Merhaba')).toBe(true);
    expect(written).toEqual(['Merhaba']);
    expect(await web({ clipboard: { writeText: () => Promise.reject(new Error('denied')) } }).copyText('x')).toBe(false);
    expect(await web({}).copyText('x')).toBe(false);
    expect(await createWebAdapter({}).copyText('x')).toBe(false);
  });
});

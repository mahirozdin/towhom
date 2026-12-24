// SPDX-License-Identifier: AGPL-3.0-only
// P6.02 acceptance: the web PlatformAdapter derives its capability flags from what the browser really offers and
// wraps Service Worker, Web Push, WebCrypto key storage, File System Access, notifications and persistent storage
// with an honest fallback when one is missing (never pretend a capability exists). Browser globals are injected,
// so the same adapter runs here under Node with fakes.
import { describe, expect, it, vi } from 'vitest';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { installPlatform, platform, resetPlatform } from '../src/platform';
import { IndexedDbKeyStore, MemoryKeyStore } from '../src/store/keyStore';

const NATIVE_ONLY = ['nativePush', 'shareSheet', 'biometrics', 'haptics', 'tray', 'autoUpdate'] as const;

function fakePush() {
  const unsubscribe = vi.fn(async () => true);
  const sub = {
    endpoint: 'https://push.example.test/abc',
    toJSON: () => ({ endpoint: 'https://push.example.test/abc', keys: { p256dh: 'P', auth: 'A' } }),
    unsubscribe,
  };
  let current: typeof sub | null = null;
  const subscribe = vi.fn(async () => (current = sub));
  return {
    unsubscribe,
    subscribe,
    pushManager: { subscribe, getSubscription: async () => current },
  };
}

function fullScope() {
  const push = fakePush();
  const registration = { pushManager: push.pushManager, scope: '/' };
  const register = vi.fn(async () => registration);
  const shown: { title: string; options: unknown }[] = [];
  class FakeNotification {
    static permission = 'default';
    static requestPermission = vi.fn(async () => (FakeNotification.permission = 'granted'));
    readonly title: string;
    constructor(title: string, options: unknown) {
      this.title = title;
      shown.push({ title, options });
    }
  }
  const written: unknown[] = [];
  const showSaveFilePicker = vi.fn(async () => ({
    createWritable: async () => ({ write: async (d: unknown) => void written.push(d), close: async () => undefined }),
  }));
  const picked = new File(['a'], 'a.txt');
  const showOpenFilePicker = vi.fn(async () => [{ getFile: async () => picked }]);
  const persist = vi.fn(async () => true);
  const scope: WebScope = {
    navigator: {
      serviceWorker: { register, getRegistration: async () => registration },
      storage: { persist, persisted: async () => false, estimate: async () => ({ quota: 1000, usage: 10 }) },
    },
    PushManager: function PushManager() {},
    Notification: FakeNotification as unknown as WebScope['Notification'],
    crypto: { subtle: {} } as Crypto,
    indexedDB: {} as IDBFactory,
    showSaveFilePicker,
    showOpenFilePicker,
  };
  return { scope, push, register, shown, written, showSaveFilePicker, showOpenFilePicker, picked, persist, FakeNotification };
}

describe('web PlatformAdapter capability flags (P6.02)', () => {
  it('reports every web capability when the browser offers it, and no native-only capability', () => {
    const { capabilities } = createWebAdapter(fullScope().scope);
    expect(capabilities).toMatchObject({
      serviceWorker: true,
      webPush: true,
      notifications: true,
      secureKeyStorage: true,
      fileSystemAccess: true,
      persistentStorage: true,
      deepLinks: true,
    });
    for (const flag of NATIVE_ONLY) expect(capabilities[flag]).toBe(false);
    expect(Object.isFrozen(capabilities)).toBe(true);
  });

  it('reports false (never pretends) when the browser lacks an API', () => {
    const { capabilities } = createWebAdapter({ navigator: {} });
    expect(capabilities).toMatchObject({
      serviceWorker: false,
      webPush: false,
      notifications: false,
      secureKeyStorage: false,
      fileSystemAccess: false,
      persistentStorage: false,
    });
  });

  it('needs a service worker for Web Push: PushManager alone is not enough', () => {
    const s = fullScope().scope;
    const { capabilities } = createWebAdapter({ ...s, navigator: { ...s.navigator, serviceWorker: undefined } });
    expect(capabilities.webPush).toBe(false);
  });
});

describe('web PlatformAdapter services (P6.02)', () => {
  it('registers the service worker and reports unsupported without one', async () => {
    const f = fullScope();
    await expect(createWebAdapter(f.scope).registerServiceWorker('/sw.js')).resolves.toBe('registered');
    expect(f.register).toHaveBeenCalledWith('/sw.js', { scope: '/', type: 'module' });
    await expect(createWebAdapter({ navigator: {} }).registerServiceWorker('/sw.js')).resolves.toBe('unsupported');
  });

  it('subscribes to Web Push with the VAPID key, user-visible only, and unsubscribes', async () => {
    const f = fullScope();
    const web = createWebAdapter(f.scope);
    const key = new Uint8Array([4, 1, 2, 3]);
    const sub = await web.subscribePush(key);
    expect(f.push.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: key });
    expect(sub).toEqual({ endpoint: 'https://push.example.test/abc', keys: { p256dh: 'P', auth: 'A' } });
    await expect(web.unsubscribePush()).resolves.toBe(true);
    expect(f.push.unsubscribe).toHaveBeenCalledOnce();
  });

  it('returns no push subscription without push support or without a registered worker', async () => {
    await expect(createWebAdapter({ navigator: {} }).subscribePush(new Uint8Array([4]))).resolves.toBeNull();
    const f = fullScope();
    const sw = { register: f.register, getRegistration: async () => undefined };
    const web = createWebAdapter({ ...f.scope, navigator: { ...f.scope.navigator, serviceWorker: sw } });
    await expect(web.subscribePush(new Uint8Array([4]))).resolves.toBeNull();
    await expect(web.unsubscribePush()).resolves.toBe(false);
  });

  it('asks notification permission once and shows nothing when denied', async () => {
    const f = fullScope();
    const web = createWebAdapter(f.scope);
    await expect(web.notify({ title: 'New mail', tag: 'evt-1' })).resolves.toBe(true);
    expect(f.FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(f.shown).toEqual([{ title: 'New mail', options: { tag: 'evt-1' } }]);
    f.FakeNotification.permission = 'denied';
    await expect(web.notify({ title: 'x' })).resolves.toBe(false);
    expect(f.shown).toHaveLength(1);
    await expect(createWebAdapter({ navigator: {} }).notify({ title: 'x' })).resolves.toBe(false);
  });

  it('keeps profile keys as non-extractable WebCrypto keys in IndexedDB, memory-only without them', () => {
    expect(createWebAdapter(fullScope().scope).keyStore()).toBeInstanceOf(IndexedDbKeyStore);
    expect(createWebAdapter({ navigator: {} }).keyStore()).toBeInstanceOf(MemoryKeyStore);
  });

  it('saves through the File System Access picker; a cancelled picker is not an error', async () => {
    const f = fullScope();
    const web = createWebAdapter(f.scope);
    const blob = new Blob(['hello']);
    await expect(web.saveFile('a.txt', blob)).resolves.toBe('saved');
    expect(f.showSaveFilePicker).toHaveBeenCalledWith({ suggestedName: 'a.txt' });
    expect(f.written).toEqual([blob]);
    f.showSaveFilePicker.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AbortError' }));
    await expect(web.saveFile('a.txt', blob)).resolves.toBe('cancelled');
    f.showSaveFilePicker.mockRejectedValueOnce(Object.assign(new Error('boom'), { name: 'SecurityError' }));
    await expect(web.saveFile('a.txt', blob)).rejects.toThrow('boom');
  });

  it('falls back to a download link when File System Access is missing', async () => {
    const clicks: { href: string; download: string }[] = [];
    const revoked: string[] = [];
    const scope: WebScope = {
      navigator: {},
      document: {
        createElement: () => {
          const a = { href: '', download: '', click: () => void clicks.push({ href: a.href, download: a.download }) };
          return a as unknown as HTMLAnchorElement;
        },
      },
      URL: { createObjectURL: () => 'blob:1', revokeObjectURL: (u: string) => void revoked.push(u) },
    };
    await expect(createWebAdapter(scope).saveFile('b.eml', new Blob(['x']))).resolves.toBe('downloaded');
    expect(clicks).toEqual([{ href: 'blob:1', download: 'b.eml' }]);
    expect(revoked).toEqual(['blob:1']);
    await expect(createWebAdapter({ navigator: {} }).saveFile('b.eml', new Blob(['x']))).resolves.toBe('unsupported');
  });

  it('opens files through the picker and returns none when cancelled', async () => {
    const f = fullScope();
    const web = createWebAdapter(f.scope);
    await expect(web.openFiles({ multiple: true })).resolves.toEqual([f.picked]);
    expect(f.showOpenFilePicker).toHaveBeenCalledWith({ multiple: true });
    f.showOpenFilePicker.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AbortError' }));
    await expect(web.openFiles()).resolves.toEqual([]);
  });

  it('requests persistent storage and reports the real quota', async () => {
    const f = fullScope();
    await expect(createWebAdapter(f.scope).requestPersistentStorage()).resolves.toEqual({
      persisted: true,
      quota: 1000,
      usage: 10,
    });
    expect(f.persist).toHaveBeenCalledOnce();
    await expect(createWebAdapter({ navigator: {} }).requestPersistentStorage()).resolves.toEqual({ persisted: false });
  });

  it('reads the storage status without asking for persistence (P21.02)', async () => {
    const f = fullScope();
    const web = createWebAdapter(f.scope);
    await expect(web.storageStatus()).resolves.toEqual({ persisted: false, quota: 1000, usage: 10 });
    expect(f.persist).not.toHaveBeenCalled();
    await expect(createWebAdapter({ navigator: {} }).storageStatus()).resolves.toEqual({ persisted: false });
  });
});

describe('platform registry (P6.02)', () => {
  it('defaults to the web adapter and lets a shell install its own', () => {
    resetPlatform();
    expect(platform().capabilities.tray).toBe(false);
    const shell = { ...createWebAdapter({ navigator: {} }), capabilities: Object.freeze({ ...platform().capabilities, tray: true }) };
    installPlatform(shell);
    expect(platform()).toBe(shell);
    resetPlatform();
    expect(platform()).not.toBe(shell);
  });
});

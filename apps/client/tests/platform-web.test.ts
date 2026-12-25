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

  it('never asks for the permission from the background (P21.09)', async () => {
    const f = fullScope();
    const web = createWebAdapter(f.scope);
    await expect(web.notify({ title: 'New mail', background: true })).resolves.toBe(false);
    expect(f.FakeNotification.requestPermission).not.toHaveBeenCalled();
    f.FakeNotification.permission = 'granted';
    await expect(web.notify({ title: 'New mail', background: true })).resolves.toBe(true);
    expect(f.shown).toHaveLength(1);
  });

  it('shows it through the service worker where a page may not (Chrome on Android), or says it was not shown (P21.09)', async () => {
    const f = fullScope();
    const Refused = Object.assign(function Refused() {
      throw new TypeError('Illegal constructor');
    }, { permission: 'granted', requestPermission: async () => 'granted' });
    const showNotification = vi.fn(async () => undefined);
    const withWorker = (registration: object | undefined) => createWebAdapter({
      ...f.scope, Notification: Refused as unknown as WebScope['Notification'],
      navigator: { serviceWorker: { register: f.register, getRegistration: async () => registration } },
    } as WebScope);
    await expect(withWorker({ showNotification }).notify({ title: 'New mail', tag: 'm-1' })).resolves.toBe(true);
    expect(showNotification).toHaveBeenCalledWith('New mail', { tag: 'm-1' });
    await expect(withWorker(undefined).notify({ title: 'New mail' })).resolves.toBe(false);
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
  });

  it('uses the download link when the browser refuses the save dialog (P21.04)', async () => {
    const f = fullScope();
    const clicks: string[] = [];
    const web = createWebAdapter({
      ...f.scope,
      document: { createElement: () => {
        const a = { href: '', download: '', click: () => void clicks.push(`${a.download} ${a.href}`) };
        return a as unknown as HTMLAnchorElement;
      } },
      URL: { createObjectURL: () => 'blob:late', revokeObjectURL: () => undefined },
    });
    // the click is too old for a dialog; a name the dialog does not take
    f.showSaveFilePicker.mockRejectedValueOnce(Object.assign(new Error('no user activation'), { name: 'SecurityError' }));
    await expect(web.saveFile('a.txt', new Blob(['x']))).resolves.toBe('downloaded');
    f.showSaveFilePicker.mockRejectedValueOnce(new TypeError('name not allowed'));
    await expect(web.saveFile('b.txt', new Blob(['x']))).resolves.toBe('downloaded');
    expect(clicks).toEqual(['a.txt blob:late', 'b.txt blob:late']);
    // a write that failed after the user chose a file is a failure, whatever its name: not a cancel, not a second copy
    for (const name of ['QuotaExceededError', 'AbortError']) {
      f.showSaveFilePicker.mockResolvedValueOnce({
        createWritable: async () => ({ write: async () => { throw Object.assign(new Error('write failed'), { name }); }, close: async () => undefined }),
      });
      await expect(web.saveFile('c.txt', new Blob(['x']))).rejects.toThrow('write failed');
    }
    expect(clicks).toHaveLength(2);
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
    vi.useFakeTimers();
    try {
      await expect(createWebAdapter(scope).saveFile('b.eml', new Blob(['x']))).resolves.toBe('downloaded');
      expect(clicks).toEqual([{ href: 'blob:1', download: 'b.eml' }]);
      // the browser reads the URL after the click: it must outlive this turn (P21.04)
      vi.advanceTimersByTime(29_000);
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(1_000);
      expect(revoked).toEqual(['blob:1']);
    } finally {
      vi.useRealTimers();
    }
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

describe('the keyboard of a browser (P21.10)', () => {
  it.each([['MacIntel', true], ['iPhone', true], ['iPad', true], ['Win32', false], ['Linux x86_64', false], ['', false]])('%s: Cmd = %s', (name, apple) => {
    expect(createWebAdapter({ navigator: { platform: name } }).appleBrowser?.()).toBe(apple);
  });

  it('a browser that says nothing has no Cmd', () => {
    expect(createWebAdapter({}).appleBrowser?.()).toBe(false);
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

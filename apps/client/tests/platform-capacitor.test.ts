// SPDX-License-Identifier: AGPL-3.0-only
// P6.09 acceptance (client side of the Capacitor shell): the Capacitor PlatformAdapter is chosen only inside the
// native shell on iOS/Android, offers only what the shell's plugins provide, keeps profile keys in the
// Keychain/Keystore plugin (material made here, stored there, imported non-extractable, zeroed) with the IndexedDB
// baseline when the plugin is missing, registers the APNs/FCM device token as a wake-up address, opens sign-in and
// web links only in the system browser view, and receives the sign-in redirect as a towhom:// URL open.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectPlatform, resetPlatform } from '../src/platform';
import {
  CAPACITOR_AUTH_REDIRECT_URI,
  capacitorRuntime,
  createCapacitorAdapter,
  KEY_ITEM_PREFIX,
  MobileKeyStore,
  type CapacitorPlugins,
  type CapacitorRuntime,
  type MobilePlatform,
} from '../src/platform/capacitor';
import type { WebScope } from '../src/platform/web';
import { seal, unseal } from '../src/store/crypto';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import { memDb, wrapDb } from './store-support';

const PROFILE = 'p-' + 'cd'.repeat(16);
const ALL = ['SecureStoragePlugin', 'PushNotifications', 'App', 'Browser'];

function runtime(platform: string = 'android', native = true, plugins: string[] = ALL): CapacitorRuntime {
  return {
    isNativePlatform: () => native,
    getPlatform: () => platform,
    isPluginAvailable: (n: string) => plugins.includes(n),
  };
}

function fakePlugins(opts: { permission?: string; token?: string | null; launchUrl?: string } = {}) {
  const items = new Map<string, string>();
  const listeners = new Map<string, Set<(e: never) => void>>();
  const on = (event: string, fn: (e: never) => void) => {
    const set = listeners.get(event) ?? new Set<(e: never) => void>();
    listeners.set(event, set);
    set.add(fn);
    return Promise.resolve({ remove: vi.fn(async () => void set.delete(fn)) });
  };
  const emit = (event: string, e: unknown) => listeners.get(event)?.forEach((fn) => fn(e as never));
  const notFound = () => Promise.reject(new Error('Item with given key does not exist'));
  const plugins: CapacitorPlugins = {
    secureStorage: {
      get: vi.fn(async ({ key }) => {
        const value = items.get(key);
        return value === undefined ? notFound() : { value };
      }),
      set: vi.fn(async ({ key, value }) => (items.set(key, value), { value: true })),
      remove: vi.fn(async ({ key }) => (items.delete(key) ? { value: true } : notFound())),
      keys: vi.fn(async () => ({ value: [...items.keys()] })),
    },
    push: {
      checkPermissions: vi.fn(async () => ({ receive: opts.permission ?? 'prompt' })),
      requestPermissions: vi.fn(async () => ({ receive: opts.permission === 'denied' ? 'denied' : 'granted' })),
      register: vi.fn(async () => {
        queueMicrotask(() => {
          if (opts.token === null) emit('registrationError', { error: 'no FCM config' });
          else emit('registration', { value: opts.token ?? 'tok-123' });
        });
      }),
      unregister: vi.fn(async () => undefined),
      addListener: vi.fn(on) as never,
    },
    app: {
      getLaunchUrl: vi.fn(async () => (opts.launchUrl ? { url: opts.launchUrl } : undefined)),
      addListener: vi.fn(on) as never,
    },
    browser: { open: vi.fn(async () => undefined), close: vi.fn(async () => undefined) },
  };
  return { plugins, items, emit, listeners };
}

const scope = (cap?: unknown): WebScope & { Capacitor?: unknown } => ({
  crypto: globalThis.crypto,
  navigator: { storage: { persist: async () => true, persisted: async () => true } },
  ...(cap !== undefined && { Capacitor: cap }),
});

function adapter(platform: MobilePlatform = 'android', f = fakePlugins(), plugins: string[] = ALL) {
  const rt = capacitorRuntime(scope(runtime(platform, true, plugins)));
  if (!rt) throw new Error('runtime not detected');
  const load = vi.fn(async () => f.plugins);
  return { a: createCapacitorAdapter(rt, load, scope()), f, load };
}

afterEach(() => resetPlatform());

describe('saving a file (P21.04)', () => {
  it.each(['ios', 'android'] as const)('%s says it cannot: the native WebView drops a download link without a word', async (platform) => {
    const click = vi.fn();
    const web: WebScope = {
      ...scope(),
      document: { createElement: () => ({ href: '', download: '', click }) as unknown as HTMLAnchorElement },
      URL: { createObjectURL: () => 'blob:1', revokeObjectURL: () => undefined },
    };
    const rt = capacitorRuntime({ Capacitor: runtime(platform) });
    if (!rt) throw new Error('no runtime');
    const a = createCapacitorAdapter(rt, async () => fakePlugins().plugins, web);
    await expect(a.saveFile('rapor.pdf', new Blob(['x']))).resolves.toBe('unsupported');
    expect(click).not.toHaveBeenCalled();
  });
});

describe('detection', () => {
  it('picks the Capacitor adapter only inside the native shell on iOS or Android', () => {
    for (const p of ['ios', 'android']) {
      expect(capacitorRuntime(scope(runtime(p)))?.platform).toBe(p);
      expect(detectPlatform(scope(runtime(p))).authRedirectUri()).toBe(CAPACITOR_AUTH_REDIRECT_URI);
    }
    // Capacitor's web runtime (core imported in a browser), other platforms and malformed globals stay on the web.
    for (const bad of [runtime('web', false), runtime('electron'), runtime('android', false), {}, null, 'x',
      { ...runtime(), isPluginAvailable: undefined }, { ...runtime(), getPlatform: () => { throw new Error('x'); } }]) {
      expect(capacitorRuntime(scope(bad))).toBeNull();
    }
    const web = detectPlatform({ ...scope(runtime('web', false)), location: { origin: 'https://app.example', assign: () => undefined } });
    expect(web.authRedirectUri()).toBe('https://app.example/auth/callback');
  });

  it('never loads the plugins just to detect the platform', () => {
    const { load } = adapter();
    expect(load).not.toHaveBeenCalled();
  });
});

describe('capabilities', () => {
  it('offers only what the shell plugins provide', async () => {
    const { a } = adapter('ios');
    expect(a.mobilePlatform).toBe('ios');
    expect(a.capabilities).toMatchObject({
      serviceWorker: false, webPush: false, nativePush: true, notifications: false, secureKeyStorage: true,
      fileSystemAccess: false, shareSheet: false, biometrics: false, haptics: false, tray: false, autoUpdate: false,
      deepLinks: true,
    });
    expect(Object.isFrozen(a.capabilities)).toBe(true);
    expect(await a.registerServiceWorker('/sw.js')).toBe('unsupported');
    expect(await a.notify({ title: 'x' })).toBe(false);
    const bare = adapter('android', fakePlugins(), []).a;
    expect(bare.capabilities.nativePush).toBe(false);
    expect(bare.capabilities.deepLinks).toBe(false);
    expect(await bare.subscribePush(new Uint8Array(65))).toBeNull();
  });
});

describe('push (APNs / FCM wake-up address)', () => {
  it('asks permission, registers and returns the device token; unsubscribe unregisters', async () => {
    const { a, f } = adapter('android');
    const sub = await a.subscribePush(new Uint8Array(65));
    expect(sub).toEqual({ endpoint: 'fcm:device', keys: { token: 'tok-123', platform: 'android' } });
    expect(f.plugins.push.requestPermissions).toHaveBeenCalledTimes(1);
    // Listeners are removed once the token arrived.
    expect([...(f.listeners.get('registration') ?? [])]).toHaveLength(0);
    expect(await a.unsubscribePush()).toBe(true);
    expect(f.plugins.push.unregister).toHaveBeenCalledTimes(1);
    expect(await a.unsubscribePush()).toBe(false);
    const ios = await adapter('ios').a.subscribePush(new Uint8Array(65));
    expect(ios?.endpoint).toBe('apns:device');
  });

  it('refused permission or a registration error = no subscription', async () => {
    const denied = adapter('android', fakePlugins({ permission: 'denied' }));
    expect(await denied.a.subscribePush(new Uint8Array(65))).toBeNull();
    expect(denied.f.plugins.push.register).not.toHaveBeenCalled();
    const failed = adapter('android', fakePlugins({ permission: 'granted', token: null }));
    expect(await failed.a.subscribePush(new Uint8Array(65))).toBeNull();
    expect(await failed.a.unsubscribePush()).toBe(false);
  });
});

describe('links and sign-in', () => {
  it('sign-in and web links open only in the system browser view; other schemes never leave', async () => {
    const { a, f } = adapter();
    await a.openSystemBrowser('https://id.example/v1/auth/authorize?x=1');
    expect(f.plugins.browser.open).toHaveBeenCalledWith({ url: 'https://id.example/v1/auth/authorize?x=1' });
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'towhom://auth/callback']) {
      await expect(a.openSystemBrowser(bad)).rejects.toThrow(/http\(s\)/);
    }
    expect(await a.openExternalLink(' https://example.com/x ')).toBe(true);
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'capacitor://localhost/', 'mailto:a@b.test', 'nope']) {
      expect(await a.openExternalLink(bad)).toBe(false);
    }
    expect(f.plugins.browser.open).toHaveBeenCalledTimes(2);
  });

  it('delivers the launch URL once, then live towhom://auth/callback opens, until unsubscribed', async () => {
    const f = fakePlugins({ launchUrl: 'towhom://auth/callback?code=first' });
    const { a } = adapter('ios', f);
    const got: string[] = [];
    const stop = a.onAuthCallback((u) => got.push(u));
    await vi.waitFor(() => expect(got).toEqual(['towhom://auth/callback?code=first']));
    f.emit('appUrlOpen', { url: 'towhom://auth/callback?code=first' }); // the same launch URL again
    f.emit('appUrlOpen', { url: 'towhom://auth/callbackX?code=evil' });
    f.emit('appUrlOpen', { url: 'https://evil.example/auth/callback?code=x' });
    f.emit('appUrlOpen', { url: 'towhom://auth/callback?code=second' });
    expect(f.plugins.browser.close).toHaveBeenCalled();
    stop();
    f.emit('appUrlOpen', { url: 'towhom://auth/callback?code=third' });
    expect(got).toEqual(['towhom://auth/callback?code=first', 'towhom://auth/callback?code=second']);
  });
});

describe('MobileKeyStore (Keychain / Keystore, ADR-0002)', () => {
  it('OS-protected: material is stored in the plugin, imported non-extractable and zeroed; same keys come back', async () => {
    const { a, f } = adapter();
    const ks = a.keyStore();
    expect(await ks.protection()).toBe('os');
    expect(await ks.load(PROFILE)).toBeNull();
    expect(f.plugins.secureStorage.get).not.toHaveBeenCalled(); // absence is asked, not read from a rejection
    const random = vi.spyOn(globalThis.crypto, 'getRandomValues');
    const keys = await ks.create(PROFILE);
    const material = random.mock.results[0]?.value as Uint8Array;
    random.mockRestore();
    expect(material).toHaveLength(64);
    expect(material.every((b) => b === 0)).toBe(true);
    expect([...f.items.keys()]).toEqual([KEY_ITEM_PREFIX + PROFILE]);
    expect(keys.enc.extractable).toBe(false);
    expect(keys.mac.extractable).toBe(false);
    const again = await ks.load(PROFILE);
    if (!again) throw new Error('keys did not come back');
    expect(await unseal(again, 'messages:1', await seal(keys, 'messages:1', 'hello'))).toBe('hello');
    await expect(ks.save(PROFILE, keys)).rejects.toThrow(/created by the shell vault/);
    await ks.drop(PROFILE);
    expect(f.items.size).toBe(0);
    expect(await ks.load(PROFILE)).toBeNull();
    await ks.drop(PROFILE); // dropping twice is not an error
  });

  it('works with Capacitor plugin proxies, which answer every property (then included) with a native call', async () => {
    // registerPlugin() returns a Proxy: `then` is a plugin method too, so resolving a promise *with* the proxy calls
    // "SecureStoragePlugin.then()" natively, which rejects ("not implemented on android") and the await never settles
    // (P12.14: found by the Android journey on an emulator).
    const f = fakePlugins();
    const real = f.plugins.secureStorage;
    f.plugins.secureStorage = new Proxy(real, {
      get: (t, prop) =>
        prop in t
          ? t[prop as keyof typeof t]
          : () => Promise.reject(new Error(`"SecureStoragePlugin.${String(prop)}()" is not implemented on android`)),
    });
    const { a } = adapter('android', f);
    const ks = a.keyStore();
    const settle = <T,>(p: Promise<T>) =>
      Promise.race([p, new Promise<never>((_, bad) => setTimeout(() => bad(new Error('never settled')), 1_000))]);
    expect(await settle(ks.load(PROFILE))).toBeNull();
    await settle(ks.create(PROFILE));
    expect(await settle(ks.load(PROFILE))).not.toBeNull();
    await settle(ks.drop(PROFILE));
    expect(f.items.size).toBe(0);
  });

  it('corrupt or truncated material reads as lost keys; a Keychain failure is an error, not "no keys"', async () => {
    const { a, f } = adapter();
    const ks = a.keyStore();
    f.items.set(KEY_ITEM_PREFIX + PROFILE, '%%%not-base64');
    expect(await ks.load(PROFILE)).toBeNull();
    f.items.set(KEY_ITEM_PREFIX + PROFILE, btoa('short'));
    expect(await ks.load(PROFILE)).toBeNull();
    vi.mocked(f.plugins.secureStorage.keys).mockRejectedValueOnce(new Error('Keychain error -25308'));
    await expect(ks.load(PROFILE)).rejects.toThrow(/Keychain error/);
    await expect(ks.load('../etc/passwd')).rejects.toThrow(/bad profile name/);
  });

  it('without the plugin the IndexedDB baseline is used and the store says so', async () => {
    const baseline = new MemoryKeyStore();
    const ks = new MobileKeyStore(null, baseline, crypto.subtle, (b: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(b));
    expect(await ks.protection()).toBe('baseline');
    const keys = await ks.create(PROFILE);
    expect(await baseline.load(PROFILE)).toBe(keys);
    expect(await ks.load(PROFILE)).toBe(keys);
    await ks.drop(PROFILE);
    expect(await baseline.load(PROFILE)).toBeNull();
    const { a, f } = adapter('android', fakePlugins(), ['PushNotifications', 'App', 'Browser']);
    expect(await a.keyStore().protection()).toBe('baseline');
    await a.keyStore().create(PROFILE);
    expect(f.plugins.secureStorage.set).not.toHaveBeenCalled();
  });

  it('LocalStore opens with Keychain keys, reopens with the same ones and crypto-erases on sign-out', async () => {
    const { a, f } = adapter();
    const keyStore = a.keyStore();
    const profile = { instanceId: 'inst-1', organizationId: 'org-1' };
    const real = await memDb();
    const db = wrapDb(real, { close: () => undefined });
    const first = await LocalStore.open({ db, profile, keyStore });
    expect(first.outcome).toBe('fresh');
    expect(f.plugins.secureStorage.set).toHaveBeenCalledTimes(1);
    await first.close();
    const second = await LocalStore.open({ db, profile, keyStore });
    expect(second.outcome).toBe('reused');
    expect(f.plugins.secureStorage.set).toHaveBeenCalledTimes(1);
    await second.signOut('delete');
    expect(f.plugins.secureStorage.remove).toHaveBeenCalledTimes(1);
    real.close();
  });
});

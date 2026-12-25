// SPDX-License-Identifier: AGPL-3.0-only
// Capacitor PlatformAdapter (P6.09, iOS + Android). The page is the bundled client build inside the native WebView
// (apps/shell-capacitor); the native bridge injects `window.Capacitor` before the page runs. Only the shell's four
// maintained plugins are used, reached by their registered names through @capacitor/core's `registerPlugin` (loaded on
// demand, so the web bundle never pulls Capacitor in):
//   - SecureStoragePlugin (capacitor-secure-storage-plugin): iOS Keychain / Android Keystore. The profile key
//     material (ADR-0002) is generated here, stored there, and imported as non-extractable WebCrypto keys; without the
//     plugin the IndexedDB baseline is used and `keyStore().protection()` says so;
//   - PushNotifications (@capacitor/push-notifications): APNs / FCM device token, a wake-up hint only (ADR-0013);
//   - App (@capacitor/app): the sign-in redirect towhom://auth/callback (RFC 8252 §7.1) delivered as a URL open;
//   - Browser (@capacitor/browser): sign-in and mail links in SFSafariViewController / Custom Tabs, never in the app's
//     WebView (whose navigation the shell locks to the bundled app).
// No service worker or Web Push (the app updates through the store), no tray or auto-update.
// P16.21: a custom server address is admitted into the page CSP for the next load (src/sync/csp.ts boot script).
import { ADMIT_TRIAL_KEY, ADMITTED_SERVER_KEY, admissibleServerOrigin, pageConnectSources, pagePolicy } from '../sync/csp';
import type { LocalKeys } from '../store/crypto';
import { createKeys, type KeyStore } from '../store/keyStore';
import type { PlatformAdapter, PlatformCapabilities, PushSubscriptionInfo } from './adapter';
import { createWebAdapter, webCapabilities, type WebScope } from './web';

/** Registered names of the native plugins the client uses (checked against the shell's packages by its tests). */
export const CAPACITOR_PLUGINS = {
  secureStorage: 'SecureStoragePlugin',
  push: 'PushNotifications',
  app: 'App',
  browser: 'Browser',
} as const;

export const CAPACITOR_AUTH_REDIRECT_URI = 'towhom://auth/callback';
/** Keychain / Keystore item name prefix of a profile's key material. */
export const KEY_ITEM_PREFIX = 'towhom.local-keys.';
const MATERIAL_BYTES = 64;
const PUSH_REGISTRATION_TIMEOUT_MS = 15_000;

/** What the native bridge puts on `window.Capacitor` (subset). */
export interface CapacitorRuntime {
  isNativePlatform(): boolean;
  getPlatform(): string;
  isPluginAvailable(name: string): boolean;
}

export type MobilePlatform = 'ios' | 'android';

interface ListenerHandle {
  remove(): Promise<void>;
}

export interface SecureStoragePlugin {
  get(o: { key: string }): Promise<{ value: string }>;
  set(o: { key: string; value: string }): Promise<{ value: boolean }>;
  remove(o: { key: string }): Promise<{ value: boolean }>;
  keys(): Promise<{ value: string[] }>;
}

export interface PushPlugin {
  checkPermissions(): Promise<{ receive: string }>;
  requestPermissions(): Promise<{ receive: string }>;
  register(): Promise<void>;
  unregister(): Promise<void>;
  addListener(event: 'registration', fn: (t: { value: string }) => void): Promise<ListenerHandle>;
  addListener(event: 'registrationError', fn: (e: { error: string }) => void): Promise<ListenerHandle>;
}

export interface AppPlugin {
  getLaunchUrl(): Promise<{ url: string } | undefined>;
  addListener(event: 'appUrlOpen', fn: (e: { url: string }) => void): Promise<ListenerHandle>;
}

export interface BrowserPlugin {
  open(o: { url: string }): Promise<void>;
  close(): Promise<void>;
}

export interface CapacitorPlugins {
  secureStorage: SecureStoragePlugin;
  push: PushPlugin;
  app: AppPlugin;
  browser: BrowserPlugin;
}

/** The native runtime, when this page runs inside the ToWhom Capacitor shell on iOS or Android. */
export function capacitorRuntime(scope: unknown): (CapacitorRuntime & { platform: MobilePlatform }) | null {
  const c = (scope as { Capacitor?: Partial<CapacitorRuntime> } | null | undefined)?.Capacitor;
  if (!c || typeof c.isNativePlatform !== 'function' || typeof c.getPlatform !== 'function') return null;
  if (typeof c.isPluginAvailable !== 'function') return null;
  let native: boolean;
  let name: string;
  try {
    native = c.isNativePlatform() === true;
    name = c.getPlatform();
  } catch {
    return null;
  }
  if (!native || (name !== 'ios' && name !== 'android')) return null;
  return Object.assign(c as CapacitorRuntime, { platform: name as MobilePlatform });
}

/** Production plugin proxies: @capacitor/core is imported only here, on demand. */
export async function loadCapacitorPlugins(): Promise<CapacitorPlugins> {
  const { registerPlugin } = await import('@capacitor/core');
  return {
    secureStorage: registerPlugin<SecureStoragePlugin>(CAPACITOR_PLUGINS.secureStorage),
    push: registerPlugin<PushPlugin>(CAPACITOR_PLUGINS.push),
    app: registerPlugin<AppPlugin>(CAPACITOR_PLUGINS.app),
    browser: registerPlugin<BrowserPlugin>(CAPACITOR_PLUGINS.browser),
  };
}

const toBase64 = (b: Uint8Array) => {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
};

function fromBase64(s: string): Uint8Array | null {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importMaterial(subtle: SubtleCrypto, material: Uint8Array): Promise<LocalKeys> {
  try {
    if (material.length !== MATERIAL_BYTES) throw new Error('key vault: bad key material');
    const enc = await subtle.importKey('raw', material.slice(0, 32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const mac = await subtle.importKey('raw', material.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return { enc, mac };
  } finally {
    material.fill(0);
  }
}

export type KeyProtection = 'os' | 'baseline';

/**
 * KeyStore over the Keychain / Keystore plugin, falling back to `baseline` (IndexedDB) when the plugin is missing.
 * The decision is made once per session so one profile never mixes the two.
 */
export class MobileKeyStore implements KeyStore {
  /**
   * `storage` resolves to a holder, never to the plugin itself: a Capacitor plugin is a Proxy that answers `then` with
   * a native call, so a promise resolved with it never settles (P12.14).
   */
  constructor(
    private readonly storage: (() => Promise<Pick<CapacitorPlugins, 'secureStorage'>>) | null,
    private readonly baseline: KeyStore,
    private readonly subtle: SubtleCrypto,
    private readonly random: (b: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>,
  ) {}

  /** 'os' when keys live in the Keychain / Keystore; 'baseline' when the IndexedDB fallback is used. */
  async protection(): Promise<KeyProtection> {
    return this.storage ? 'os' : 'baseline';
  }

  private item(profile: string): string {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(profile)) throw new Error('key vault: bad profile name');
    return KEY_ITEM_PREFIX + profile;
  }

  async load(profile: string): Promise<LocalKeys | null> {
    if (!this.storage) return this.baseline.load(profile);
    const key = this.item(profile);
    const s = (await this.storage()).secureStorage;
    // A missing item rejects on both platforms; ask first so a real Keychain/Keystore failure is not read as "none".
    if (!(await s.keys()).value.includes(key)) return null;
    const material = fromBase64((await s.get({ key })).value);
    // Unreadable material = lost keys: LocalStore wipes the cache and creates new ones (ADR-0002).
    if (!material || material.length !== MATERIAL_BYTES) return null;
    return importMaterial(this.subtle, material);
  }

  async create(profile: string): Promise<LocalKeys> {
    if (!this.storage) return createKeys(this.baseline, profile);
    const key = this.item(profile);
    const material = this.random(new Uint8Array(MATERIAL_BYTES));
    const s = (await this.storage()).secureStorage;
    await s.set({ key, value: toBase64(material) });
    return importMaterial(this.subtle, material);
  }

  async save(profile: string, keys: LocalKeys): Promise<void> {
    // Non-extractable keys cannot be written to the Keychain / Keystore: OS-protected keys are only made by create().
    if (this.storage) throw new Error('key vault: keys are created by the shell vault (use create)');
    await this.baseline.save(profile, keys);
  }

  async drop(profile: string): Promise<void> {
    if (!this.storage) return this.baseline.drop(profile);
    const key = this.item(profile);
    const s = (await this.storage()).secureStorage;
    if ((await s.keys()).value.includes(key)) await s.remove({ key });
  }
}

export function capacitorCapabilities(scope: WebScope, runtime: CapacitorRuntime): PlatformCapabilities {
  const has = (n: string) => runtime.isPluginAvailable(n) === true;
  return Object.freeze({
    ...webCapabilities(scope),
    serviceWorker: false,
    webPush: false,
    nativePush: has(CAPACITOR_PLUGINS.push),
    // Local notifications need a plugin the shell does not ship; push notifications are shown by the OS.
    notifications: false,
    secureKeyStorage: scope.crypto?.subtle !== undefined,
    fileSystemAccess: false,
    shareSheet: false,
    biometrics: false,
    haptics: false,
    tray: false,
    autoUpdate: false,
    deepLinks: has(CAPACITOR_PLUGINS.app),
  });
}

export interface CapacitorAdapter extends PlatformAdapter {
  readonly mobilePlatform: MobilePlatform;
  keyStore(): MobileKeyStore;
  /** Sign-in callbacks the OS delivered (the launch URL first, then live ones); returns unsubscribe. */
  onAuthCallback(listener: (url: string) => void): () => void;
}

const isAuthCallback = (u: unknown): u is string =>
  typeof u === 'string' && (u === CAPACITOR_AUTH_REDIRECT_URI || u.startsWith(CAPACITOR_AUTH_REDIRECT_URI + '?'));

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** What the mobile page offers for admitting a server origin (P16.21): its storages and its CSP meta. */
export interface CapacitorScope extends Omit<WebScope, 'document'> {
  document?: (NonNullable<WebScope['document']> & {
    querySelector?(selector: string): { getAttribute(n: string): string | null } | null;
  }) | undefined;
  localStorage?: KeyValueStore | undefined;
  sessionStorage?: KeyValueStore | undefined;
}

export function createCapacitorAdapter(
  runtime: CapacitorRuntime & { platform: MobilePlatform },
  load: () => Promise<CapacitorPlugins> = loadCapacitorPlugins,
  scope: CapacitorScope = globalThis as unknown as CapacitorScope,
): CapacitorAdapter {
  const web = createWebAdapter(scope);
  const capabilities = capacitorCapabilities(scope, runtime);
  const subtle = scope.crypto?.subtle;
  let plugins: Promise<CapacitorPlugins> | null = null;
  const get = () => (plugins ??= load());
  let keys: MobileKeyStore | null = null;
  let token: string | null = null;

  const openHttp = async (url: string): Promise<void> => {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('browser takes http(s) URLs only');
    await (await get()).browser.open({ url: parsed.href });
  };

  return {
    ...web,
    capabilities,
    mobilePlatform: runtime.platform,

    async registerServiceWorker() {
      return 'unsupported';
    },

    // P21.04: the native WebViews ignore a download link and the shell ships no file plugin, so the web adapter's link
    // would report a file that was never written.
    async saveFile() {
      return 'unsupported';
    },

    async subscribePush(): Promise<PushSubscriptionInfo | null> {
      if (!capabilities.nativePush) return null;
      const { push } = await get();
      try {
        let perm = (await push.checkPermissions()).receive;
        if (perm === 'prompt' || perm === 'prompt-with-rationale') perm = (await push.requestPermissions()).receive;
        if (perm !== 'granted') return null;
        const handles: ListenerHandle[] = [];
        const value = await new Promise<string | null>((resolve) => {
          const timer = setTimeout(() => resolve(null), PUSH_REGISTRATION_TIMEOUT_MS);
          const done = (v: string | null) => {
            clearTimeout(timer);
            resolve(v);
          };
          void Promise.all([
            push.addListener('registration', (t) => done(typeof t?.value === 'string' && t.value ? t.value : null)),
            push.addListener('registrationError', () => done(null)),
          ]).then((h) => {
            handles.push(...h);
            return push.register();
          }).catch(() => done(null));
        });
        await Promise.all(handles.map((h) => h.remove().catch(() => undefined)));
        if (!value) return null;
        token = value;
        // The device token goes to the backend as an opaque wake-up address (ADR-0013); APNs on iOS, FCM on Android.
        const service = runtime.platform === 'ios' ? 'apns' : 'fcm';
        return { endpoint: `${service}:device`, keys: { token: value, platform: runtime.platform } };
      } catch {
        return null;
      }
    },

    async unsubscribePush() {
      if (!capabilities.nativePush || token === null) return false;
      try {
        await (await get()).push.unregister();
        token = null;
        return true;
      } catch {
        return false;
      }
    },

    async notify() {
      return false;
    },

    // P16.21 (I-03, ADR-0013): the boot script of the mobile build adds the remembered origin (localStorage) and the
    // one being checked (sessionStorage) to connect-src when the page loads; a CSP cannot widen in a loaded page, so
    // an origin the page does not carry yet needs one reload. null = the build's own backend: nothing to admit.
    async admitBackend(origin) {
      if (origin === null) {
        scope.sessionStorage?.removeItem(ADMIT_TRIAL_KEY);
        return 'ready';
      }
      const admitted = admissibleServerOrigin(origin);
      if (admitted === null) throw new Error('server origin cannot be admitted');
      // a page without a CSP meta restricts nothing; one that already lists the origin reaches it now
      if (pagePolicy(scope.document) === null || pageConnectSources(scope.document).includes(admitted)) return 'ready';
      if (!scope.sessionStorage) throw new Error('no session storage to admit a server origin');
      scope.sessionStorage.setItem(ADMIT_TRIAL_KEY, admitted);
      return 'reload';
    },

    async rememberBackend(origin) {
      const local = scope.localStorage;
      if (!local) return;
      if (origin === null) {
        local.removeItem(ADMITTED_SERVER_KEY);
        return;
      }
      const admitted = admissibleServerOrigin(origin);
      if (admitted !== null) local.setItem(ADMITTED_SERVER_KEY, admitted);
    },

    keyStore(): MobileKeyStore {
      if (!subtle) throw new Error('no WebCrypto on this surface');
      const rng = scope.crypto as Partial<Pick<Crypto, 'getRandomValues'>> | undefined;
      const random = (b: Uint8Array<ArrayBuffer>) => {
        if (typeof rng?.getRandomValues !== 'function') throw new Error('no secure random source');
        return rng.getRandomValues(b);
      };
      const storage = runtime.isPluginAvailable(CAPACITOR_PLUGINS.secureStorage)
        ? get
        : null;
      return (keys ??= new MobileKeyStore(storage, web.keyStore(), subtle as SubtleCrypto, random));
    },

    async openSystemBrowser(url) {
      await openHttp(url);
    },

    async openExternalLink(url) {
      let parsed: URL;
      try {
        parsed = new URL(url.trim());
      } catch {
        return false;
      }
      // mailto stays in the app (the composer handles it, P12); only web links leave, through the system browser view.
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      try {
        await openHttp(parsed.href);
        return true;
      } catch {
        return false;
      }
    },

    authRedirectUri() {
      return CAPACITOR_AUTH_REDIRECT_URI;
    },

    devicePlatform() {
      return runtime.platform;
    },

    onPushWakeUp() {
      // No Web Push on this shell (desktop: the tray keeps the live connection; mobile: APNs/FCM wait for M07/M08).
      return () => undefined;
    },

    onAuthCallback(listener) {
      let live = true;
      let handle: ListenerHandle | null = null;
      const seen = new Set<string>();
      const deliver = (u: unknown) => {
        // The launch URL can also arrive as an appUrlOpen event: each callback is delivered once.
        if (!live || !isAuthCallback(u) || seen.has(u)) return;
        seen.add(u);
        // The sign-in page was shown in the in-app browser view; close it once the code is back.
        void get().then((p) => p.browser.close()).catch(() => undefined);
        listener(u);
      };
      void get().then(async ({ app }) => {
        const h = await app.addListener('appUrlOpen', (e) => deliver(e?.url));
        if (!live) await h.remove();
        else handle = h;
        deliver((await app.getLaunchUrl())?.url);
      }).catch(() => undefined);
      return () => {
        live = false;
        void handle?.remove().catch(() => undefined);
      };
    },
  };
}

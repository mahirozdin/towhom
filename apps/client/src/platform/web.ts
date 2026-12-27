// SPDX-License-Identifier: AGPL-3.0-only
// Web PlatformAdapter (browser and installable PWA): Service Worker, Web Push (VAPID), WebCrypto keys in IndexedDB,
// File System Access with download/file-input fallbacks, notifications and persistent storage. Capabilities are
// detected once from the injected scope (globalThis by default), so tests run the same code with fakes. The service
// worker script itself (versioned offline assets) is registered by URL; this module only wraps the browser APIs.
import { IndexedDbKeyStore, MemoryKeyStore, type KeyStore } from '../store/keyStore';
import { ActiveTab, type ChannelLike, type LocksLike } from './activeTab';
import type {
  DevicePlatform,
  OpenFileOptions,
  PlatformAdapter,
  PlatformCapabilities,
  PushSubscriptionInfo,
  SaveOutcome,
  StorageStatus,
} from './adapter';
import { pageConnectSources, pagePolicy } from '../sync/csp';
import { WAKE_UP_MESSAGE } from './wakeUpMessage';

interface PushSubLike {
  toJSON(): { endpoint?: string | null; keys?: Record<string, string> };
  unsubscribe(): Promise<boolean>;
}
interface PushManagerLike {
  subscribe(o: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }): Promise<PushSubLike>;
  getSubscription(): Promise<PushSubLike | null>;
}
interface RegistrationLike {
  pushManager?: PushManagerLike;
  showNotification?(title: string, options?: { body?: string; tag?: string }): Promise<void>;
}
interface WritableLike {
  write(data: Blob): Promise<void>;
  close(): Promise<void>;
}
interface ShownNotification {
  onclick?: (() => void) | null;
  onclose?: (() => void) | null;
  close?(): void;
}
interface PickerTypes {
  types?: { accept: Record<string, string[]> }[];
}

/** The subset of the browser global scope this adapter uses; every member may be missing. */
export interface WebScope {
  navigator?: {
    platform?: string;
    serviceWorker?: {
      register(url: string, o: { scope: string; type: 'module' }): Promise<unknown>;
      getRegistration(): Promise<RegistrationLike | undefined>;
      addEventListener?(type: 'message', fn: (e: { data: unknown }) => void): void;
      removeEventListener?(type: 'message', fn: (e: { data: unknown }) => void): void;
    } | undefined;
    storage?: {
      persist?(): Promise<boolean>;
      persisted?(): Promise<boolean>;
      estimate?(): Promise<{ quota?: number; usage?: number }>;
    } | undefined;
    locks?: LocksLike | undefined;
    clipboard?: { writeText(text: string): Promise<void> } | undefined;
  } | undefined;
  PushManager?: unknown;
  Notification?: {
    permission: string;
    requestPermission(): Promise<string>;
    new (title: string, options?: { body?: string; tag?: string }): ShownNotification;
  } | undefined;
  crypto?: Pick<Crypto, 'subtle'> | undefined;
  indexedDB?: IDBFactory | undefined;
  showSaveFilePicker?(o: { suggestedName: string } & PickerTypes): Promise<{ createWritable(): Promise<WritableLike> }>;
  showOpenFilePicker?(o: { multiple?: boolean } & PickerTypes): Promise<{ getFile(): Promise<File> }[]>;
  document?: { createElement(tag: string): HTMLElement; querySelector?(selector: string): { getAttribute(name: string): string | null } | null } | undefined;
  URL?: { createObjectURL(b: Blob): string; revokeObjectURL(u: string): void } | undefined;
  location?: { origin: string; assign(url: string): void; pathname?: string; href?: string } | undefined;
  history?: { replaceState(data: unknown, unused: string, url?: string): void } | undefined;
  open?(url: string, target: string, features: string): unknown;
  focus?(): void;
  BroadcastChannel?: (new (name: string) => ChannelLike) | undefined;
}

/** Path of the web sign-in redirect URI (registered exactly on the backend). */
export const WEB_AUTH_CALLBACK_PATH = '/auth/callback';

/** How long a download link stays readable: the browser fetches it after the click (P21.04). */
const DOWNLOAD_URL_MS = 30_000;

const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError';

export function webCapabilities(scope: WebScope): PlatformCapabilities {
  const nav = scope.navigator ?? {};
  const serviceWorker = typeof nav.serviceWorker?.register === 'function';
  return Object.freeze({
    serviceWorker,
    webPush: serviceWorker && scope.PushManager !== undefined,
    nativePush: false,
    notifications: typeof scope.Notification?.requestPermission === 'function',
    secureKeyStorage: scope.indexedDB !== undefined && scope.crypto?.subtle !== undefined,
    fileSystemAccess: typeof scope.showSaveFilePicker === 'function' && typeof scope.showOpenFilePicker === 'function',
    persistentStorage: typeof nav.storage?.persist === 'function',
    shareSheet: false,
    biometrics: false,
    haptics: false,
    tray: false,
    autoUpdate: false,
    deepLinks: true,
  });
}

export function createWebAdapter(scope: WebScope = globalThis as unknown as WebScope): PlatformAdapter {
  const capabilities = webCapabilities(scope);
  const nav = scope.navigator ?? {};
  const storageSpace = async (): Promise<Omit<StorageStatus, 'persisted'>> => {
    const est = await nav.storage?.estimate?.();
    return {
      ...(est?.quota !== undefined && { quota: est.quota }),
      ...(est?.usage !== undefined && { usage: est.usage }),
    };
  };
  // The sign-in redirect lands on the callback path with the one-time code in the query: keep the URL for the
  // first listener, and take the code out of the address bar and history right away (P6 review r1).
  let authCallback: string | null = null;
  if (scope.location?.pathname === WEB_AUTH_CALLBACK_PATH && scope.location.href) {
    authCallback = scope.location.href;
    try {
      scope.history?.replaceState(null, '', '/');
    } catch {
      // No history API on this surface: the URL stays, the code is still single use.
    }
  }

  const { locks } = nav;
  const Channel = scope.BroadcastChannel;

  /** Notifications whose click is still waited for: a browser may collect one that nothing holds, and its handler. */
  const clickable = new Set<ShownNotification>();

  const pushManager = async (): Promise<PushManagerLike | null> => {
    if (!capabilities.webPush) return null;
    const reg = await nav.serviceWorker?.getRegistration();
    return reg?.pushManager ?? null;
  };

  const accept = (o?: OpenFileOptions): PickerTypes => (o?.accept ? { types: [{ accept: o.accept }] } : {});

  return {
    capabilities,

    activeTab: typeof locks?.request === 'function'
      ? (handlers) => new ActiveTab(locks, Channel ? (name) => new Channel(name) : null, handlers)
      : null,

    async registerServiceWorker(url) {
      if (!capabilities.serviceWorker || !nav.serviceWorker) return 'unsupported';
      await nav.serviceWorker.register(url, { scope: '/', type: 'module' });
      return 'registered';
    },

    async subscribePush(applicationServerKey): Promise<PushSubscriptionInfo | null> {
      const pm = await pushManager();
      if (!pm) return null;
      try {
        const json = (await pm.subscribe({ userVisibleOnly: true, applicationServerKey })).toJSON();
        return json.endpoint ? { endpoint: json.endpoint, keys: { ...json.keys } } : null;
      } catch (e) {
        // NotAllowedError = the user refused permission: no subscription, not a failure of the app.
        if (e instanceof Error && e.name === 'NotAllowedError') return null;
        throw e;
      }
    },

    async unsubscribePush() {
      const sub = await (await pushManager())?.getSubscription();
      return sub ? sub.unsubscribe() : false;
    },

    pushSubscribed: async () => ((await (await pushManager())?.getSubscription()) ?? null) !== null,

    notificationsDenied: () => scope.Notification?.permission === 'denied',

    async notify({ title, body, tag, background, onClick }) {
      const N = scope.Notification;
      if (!capabilities.notifications || !N) return false;
      if (N.permission === 'default' && !background) await N.requestPermission();
      if (N.permission !== 'granted') return false;
      const options = { ...(body !== undefined && { body }), ...(tag !== undefined && { tag }) };
      let shown: ShownNotification;
      try {
        shown = new N(title, options);
      } catch {
        // Chrome on Android shows them only through a service worker; its click brings the app forward (sw.ts).
        const reg = await nav.serviceWorker?.getRegistration();
        if (!reg?.showNotification) return false;
        await reg.showNotification(title, options);
        return true;
      }
      if (onClick) {
        clickable.add(shown);
        shown.onclose = () => clickable.delete(shown);
        shown.onclick = () => {
          clickable.delete(shown);
          shown.close?.();
          scope.focus?.();
          onClick();
        };
      }
      return true;
    },

    keyStore(): KeyStore {
      // Without IndexedDB/WebCrypto (e.g. some private modes) keys live for the session only: the cache is rebuilt.
      return capabilities.secureKeyStorage ? new IndexedDbKeyStore() : new MemoryKeyStore();
    },

    async saveFile(suggestedName, data): Promise<SaveOutcome> {
      if (capabilities.fileSystemAccess && scope.showSaveFilePicker) {
        // The dialog opens after the bytes arrived, so the browser may refuse it (the click is too old, a name it does
        // not take): the download link below needs neither. Only the user's own cancel ends here (P21.04).
        const handle = await scope.showSaveFilePicker({ suggestedName }).catch((e: unknown) => (isAbort(e) ? 'cancelled' : 'refused'));
        if (handle === 'cancelled') return 'cancelled';
        if (typeof handle !== 'string') {
          const w = await handle.createWritable();
          await w.write(data);
          await w.close();
          return 'saved';
        }
      }
      if (!scope.document || !scope.URL) return 'unsupported';
      const { URL: urls } = scope;
      const url = urls.createObjectURL(data);
      try {
        const a = scope.document.createElement('a') as HTMLAnchorElement;
        a.href = url;
        a.download = suggestedName;
        a.click();
      } finally {
        setTimeout(() => urls.revokeObjectURL(url), DOWNLOAD_URL_MS);
      }
      return 'downloaded';
    },

    async openFiles(options): Promise<File[]> {
      if (capabilities.fileSystemAccess && scope.showOpenFilePicker) {
        try {
          const handles = await scope.showOpenFilePicker({ multiple: options?.multiple ?? false, ...accept(options) });
          return await Promise.all(handles.map((h) => h.getFile()));
        } catch (e) {
          if (isAbort(e)) return [];
          throw e;
        }
      }
      const doc = scope.document;
      if (!doc) return [];
      const input = doc.createElement('input') as HTMLInputElement;
      input.type = 'file';
      input.multiple = options?.multiple ?? false;
      if (options?.accept) input.accept = Object.entries(options.accept).flatMap(([m, ext]) => [m, ...ext]).join(',');
      return new Promise((resolve) => {
        input.addEventListener('change', () => resolve(Array.from(input.files ?? [])), { once: true });
        input.addEventListener('cancel', () => resolve([]), { once: true });
        input.click();
      });
    },

    async requestPersistentStorage(): Promise<StorageStatus> {
      const storage = nav.storage;
      if (!capabilities.persistentStorage || !storage?.persist) return { persisted: false };
      const persisted = (await storage.persisted?.()) || (await storage.persist());
      return { persisted, ...(await storageSpace()) };
    },

    async storageStatus(): Promise<StorageStatus> {
      return { persisted: (await nav.storage?.persisted?.()) ?? false, ...(await storageSpace()) };
    },

    async admitBackend(origin) {
      const page = scope.document;
      if (origin === null || origin === scope.location?.origin || pagePolicy(page) === null) return 'ready';
      return pageConnectSources(page).includes(origin) ? 'ready' : 'elsewhere';
    },

    async rememberBackend() {
      // admitBackend let through only what this page reaches at every load: nothing to remember (P16 review r2)
    },

    async openSystemBrowser(url) {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('system browser takes http(s) URLs only');
      if (!scope.location) throw new Error('no browser location on this surface');
      scope.location.assign(parsed.href);
    },

    async openExternalLink(url) {
      let parsed: URL;
      try {
        parsed = new URL(url.trim());
      } catch {
        return false;
      }
      if (!['https:', 'http:', 'mailto:'].includes(parsed.protocol) || !scope.open) return false;
      scope.open(parsed.href, '_blank', 'noopener,noreferrer');
      return true;
    },

    async copyText(text) {
      try {
        if (!scope.navigator?.clipboard) return false;
        await scope.navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },

    authRedirectUri() {
      if (!scope.location) throw new Error('no browser location on this surface');
      return `${scope.location.origin}${WEB_AUTH_CALLBACK_PATH}`;
    },

    onAuthCallback(listener) {
      let live = true;
      // Delivered after the caller's effect returns, so an immediate unsubscribe (React StrictMode) keeps it.
      void Promise.resolve().then(() => {
        if (!live || authCallback === null) return;
        const url = authCallback;
        authCallback = null;
        listener(url);
      });
      return () => {
        live = false;
      };
    },

    devicePlatform(): DevicePlatform {
      return 'web';
    },

    appleBrowser: () => /^(Mac|iPhone|iPad|iPod)/.test(nav.platform ?? ''),

    onPushWakeUp(listener) {
      // The service worker (src/sw.ts) posts `{type: WAKE_UP_MESSAGE, payload}` for every push it received.
      const sw = nav.serviceWorker;
      if (!capabilities.webPush || typeof sw?.addEventListener !== 'function') return () => undefined;
      const onMessage = (e: { data: unknown }) => {
        const d = e.data as { type?: unknown; payload?: unknown } | null;
        if (d && typeof d === 'object' && d.type === WAKE_UP_MESSAGE) listener(d.payload);
      };
      sw.addEventListener('message', onMessage);
      return () => sw.removeEventListener?.('message', onMessage);
    },
  };
}

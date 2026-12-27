// SPDX-License-Identifier: AGPL-3.0-only
// The PlatformAdapter (ADR-0001, I-01): together with LocalStore the only place where surfaces differ. Feature code
// branches on platform only through these capability flags — never on a user agent, a shell global or a shell
// package; the client lint rejects that outside src/platform and src/store (tests/platform-lint.test.ts). One
// adapter per surface: web (web.ts, P6.02), Electron (P6.08), Capacitor (P6.09). A flag is true only when the
// surface really offers the capability; the UI never pretends an unavailable one exists.
import type { KeyStore } from '../store/keyStore';
import type { ActiveTab, ActiveTabHandlers } from './activeTab';

export interface PlatformCapabilities {
  /** Service worker for versioned offline assets. */
  readonly serviceWorker: boolean;
  /** Web Push (VAPID) through the service worker. */
  readonly webPush: boolean;
  /** APNs / FCM through a native plugin. */
  readonly nativePush: boolean;
  /** Local OS notifications. */
  readonly notifications: boolean;
  /** Profile keys survive restarts in the surface's secret storage (WebCrypto+IndexedDB, safeStorage, Keychain). */
  readonly secureKeyStorage: boolean;
  /** Native save/open dialogs (File System Access on the web); otherwise download link / file input. */
  readonly fileSystemAccess: boolean;
  /** The surface can be asked not to evict the local cache, and reports quota. */
  readonly persistentStorage: boolean;
  readonly shareSheet: boolean;
  readonly biometrics: boolean;
  readonly haptics: boolean;
  /** Background tray process (desktop). */
  readonly tray: boolean;
  /** Signed in-app auto-update (desktop); the web updates through its service worker. */
  readonly autoUpdate: boolean;
  /** The app can be opened from a link (URL on the web, custom scheme in the shells). */
  readonly deepLinks: boolean;
}

export type CapabilityFlag = keyof PlatformCapabilities;

/** The device platform a product session is recorded with (the backend's `platform`, P6.11). */
export type DevicePlatform = 'web' | 'windows' | 'macos' | 'linux' | 'ios' | 'android';

/** A push subscription to register with the backend (Web Push: endpoint + keys; native: device token). */
export interface PushSubscriptionInfo {
  endpoint: string;
  keys: Record<string, string>;
}

/** Notification content: an opaque event hint by default; sender and subject only when the user opted in. */
export interface NotifyOptions {
  title: string;
  body?: string;
  tag?: string;
  /** P21.09: not from a user action, so the permission is never asked for; without one nothing is shown. */
  background?: boolean;
  /** P21.09: called when the user clicks it, with the window brought to the front. */
  onClick?(): void;
}

export type SaveOutcome = 'saved' | 'downloaded' | 'cancelled' | 'unsupported';

export interface OpenFileOptions {
  multiple?: boolean;
  /** MIME type → extensions, e.g. { 'message/rfc822': ['.eml'] }. */
  accept?: Record<string, string[]>;
}

export interface StorageStatus {
  persisted: boolean;
  quota?: number;
  usage?: number;
}

/** Whether the page reaches a backend: now, after one reload, or only a page that this backend serves itself. */
export type BackendAdmission = 'ready' | 'reload' | 'elsewhere';

export interface PlatformAdapter {
  readonly capabilities: PlatformCapabilities;
  registerServiceWorker(url: string): Promise<'registered' | 'unsupported'>;
  /** Subscribes to push; null when the surface cannot (no support, no worker, permission refused). */
  subscribePush(applicationServerKey: Uint8Array): Promise<PushSubscriptionInfo | null>;
  unsubscribePush(): Promise<boolean>;
  /** Whether this surface holds a push subscription now (P22.07); omitted = it has no such thing. */
  pushSubscribed?(): Promise<boolean>;
  /** Shows a local notification, asking permission first (unless `background`); false when not shown. */
  notify(options: NotifyOptions): Promise<boolean>;
  /** The user or the system forbade notifications here, so nobody should ask for them (P22.02); omitted = not known. */
  notificationsDenied?(): boolean;
  /** Where LocalStore keeps profile key pairs on this surface (ADR-0002). */
  keyStore(): KeyStore;
  saveFile(suggestedName: string, data: Blob): Promise<SaveOutcome>;
  /** Files the user picked; empty when cancelled or unsupported. */
  openFiles(options?: OpenFileOptions): Promise<File[]>;
  /** Asks the surface to keep the storage (the browser may ask the user). */
  requestPersistentStorage(): Promise<StorageStatus>;
  /** Reads the same status and asks for nothing (P21.02). */
  storageStatus(): Promise<StorageStatus>;
  /**
   * Opens a URL in the system browser (product sign-in, P6.06): never an embedded credential view. On the web the
   * browser itself is the system browser, so the page navigates there and returns on the redirect URI.
   */
  openSystemBrowser(url: string): Promise<void>;
  /**
   * Opens a link from mail (http(s) or mailto) outside the app after an explicit click (P6.07, ADR-0003): web opens a
   * new browsing context without opener or referrer, so the app page never navigates away; shells use the OS handler.
   * Returns false when nothing was opened (blocked scheme, popup refused).
   */
  openExternalLink(url: string): Promise<boolean>;
  /** Puts a plain text on the clipboard, after a click (P22.06); false = it could not, so the text is selected instead. */
  copyText(text: string): Promise<boolean>;
  /** Exact redirect URI this surface receives the sign-in code on (web: the page origin's /auth/callback). */
  authRedirectUri(): string;
  /**
   * Sign-in redirects this surface received, each delivered once (P6 review r1): web — the page was loaded on its
   * callback path (the code is removed from the address bar at once); shells — the OS delivered the custom-scheme
   * URL. Returns unsubscribe; a callback not yet delivered stays for the next listener.
   */
  onAuthCallback(listener: (url: string) => void): () => void;
  /** The platform this device's sessions are recorded with. */
  devicePlatform(): DevicePlatform;
  /** A browser on an Apple device: its keyboard uses Cmd (P21.10). The shells say it with `devicePlatform()`. */
  appleBrowser?(): boolean;
  /**
   * Lets the page reach the backend the user chose (P16 review r1, ADR-0013, I-03): `origin` is a custom server's
   * origin, null the build's official backend. 'ready' = the loaded page reaches it now; 'reload' = it does after one
   * reload (Electron: the shell adds exactly that origin to connect-src of the page it serves). Web: the policy
   * of the page is fixed, so a server it does not name is 'elsewhere': this page never reaches it (P22.19).
   */
  admitBackend(origin: string | null): Promise<BackendAdmission>;
  /**
   * The backend the user chose passed its handshake and is now this device's saved server (P16 review r2): `origin`
   * as in admitBackend. Electron keeps exactly that origin in the page CSP across restarts, so a later check of
   * another server that fails never displaces it. Surfaces that admit nothing ignore it.
   */
  rememberBackend(origin: string | null): Promise<void>;
  /**
   * Push wake-ups this surface received (P10.13): on the web the service worker forwards each push to open pages;
   * surfaces without Web Push never call the listener. Each wake-up is undecoded JSON (src/sync/push.ts decodes and
   * dedupes it). Returns unsubscribe.
   */
  onPushWakeUp(listener: (payload: unknown) => void): () => void;
  /**
   * One active tab per origin (P20.03b, ADR-0029): makes this page's handle on the origin's lock. Null where the surface
   * has no Web Locks; the app then runs as a single window.
   */
  readonly activeTab: ((handlers: ActiveTabHandlers) => ActiveTab) | null;
}

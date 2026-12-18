// SPDX-License-Identifier: AGPL-3.0-only
// Electron PlatformAdapter (P6.08). The page runs sandboxed with context isolation and no Node; the only way out is
// the `window.towhomShell` bridge that apps/shell-electron/src/preload.cjs exposes over the main process's IPC
// allowlist. Everything a Chromium page can do itself (notifications, file pickers, persistent storage) comes from the
// web adapter; the shell adds:
//   - keys: the profile key material is generated in the main process and wrapped with safeStorage (ADR-0002); this
//     side imports it as non-extractable WebCrypto keys. Without OS protection (safeStorage unavailable, Linux
//     `basic_text`) the IndexedDB baseline is used and `keyProtection()` says so;
//   - sign-in and mail links open in the OS browser / handler (never inside the app window);
//   - the sign-in redirect is the private-use scheme towhom://auth/callback (RFC 8252 §7.1), delivered by the shell;
//   - the server address the user chose is admitted into the page CSP by the shell (one reload, P16 review r1).
// No service worker (the app is bundled and updated with the app), no Web Push; tray and auto-update come with
// packaging (P16.07) and stay false until then.
import type { LocalKeys } from '../store/crypto';
import { createKeys, type KeyStore } from '../store/keyStore';
import type { DevicePlatform, PlatformAdapter, PlatformCapabilities } from './adapter';
import { createWebAdapter, webCapabilities, type WebScope } from './web';

/** The bridge preload.cjs exposes (contextBridge copies: functions return promises). */
export interface ShellBridge {
  kind: 'electron';
  versions: { electron: string; chrome: string };
  vault: {
    status(): Promise<{ available: boolean; backend: string }>;
    load(profile: string): Promise<Uint8Array | null>;
    create(profile: string): Promise<Uint8Array>;
    drop(profile: string): Promise<void>;
  };
  openExternal(url: string): Promise<boolean>;
  openSystemBrowser(url: string): Promise<void>;
  takeAuthCallback(): Promise<string | null>;
  onAuthCallback(listener: (url: string) => void): () => void;
  /** Admits the chosen server origin into the page CSP ('' = the official backend; P16 review r1). */
  admitServer(origin: string): Promise<'ready' | 'reload'>;
  /** Remembers the server the client saved after its handshake passed ('' = official; P16 review r2). */
  commitServer(origin: string): Promise<void>;
}

export const ELECTRON_AUTH_REDIRECT_URI = 'towhom://auth/callback';
const MATERIAL_BYTES = 64;

/** The bridge, when this page runs inside the ToWhom Electron shell and the bridge has the expected shape. */
export function electronBridge(scope: unknown): ShellBridge | null {
  const s = (scope as { towhomShell?: Partial<ShellBridge> } | null | undefined)?.towhomShell;
  if (!s || s.kind !== 'electron' || !s.vault) return null;
  const fns = [s.vault.status, s.vault.load, s.vault.create, s.vault.drop, s.openExternal, s.openSystemBrowser,
    s.takeAuthCallback, s.onAuthCallback, s.admitServer, s.commitServer];
  return fns.every((f) => typeof f === 'function') ? (s as ShellBridge) : null;
}

async function importMaterial(subtle: SubtleCrypto, material: Uint8Array): Promise<LocalKeys> {
  if (!(material instanceof Uint8Array) || material.length !== MATERIAL_BYTES) throw new Error('key vault: bad key material');
  const bytes = new Uint8Array(material);
  try {
    const enc = await subtle.importKey('raw', bytes.slice(0, 32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const mac = await subtle.importKey('raw', bytes.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return { enc, mac };
  } finally {
    bytes.fill(0);
    material.fill(0);
  }
}

export type KeyProtection = 'os' | 'baseline';

/**
 * KeyStore over the shell vault, falling back to `baseline` (IndexedDB) when the OS offers no protection. The
 * decision is made once, on first use, and kept for the session so one profile never mixes the two.
 */
export class ShellKeyStore implements KeyStore {
  private mode: Promise<KeyProtection> | null = null;

  constructor(
    private readonly vault: ShellBridge['vault'],
    private readonly baseline: KeyStore,
    private readonly subtle: SubtleCrypto,
  ) {}

  /** 'os' when keys are wrapped by Keychain / DPAPI / libsecret; 'baseline' when the IndexedDB fallback is used. */
  protection(): Promise<KeyProtection> {
    return (this.mode ??= this.vault.status().then(
      (s) => (s.available ? 'os' : 'baseline'),
      () => 'baseline' as const,
    ));
  }

  async load(profile: string): Promise<LocalKeys | null> {
    if ((await this.protection()) === 'baseline') return this.baseline.load(profile);
    const material = await this.vault.load(profile);
    return material ? importMaterial(this.subtle, material) : null;
  }

  async create(profile: string): Promise<LocalKeys> {
    if ((await this.protection()) === 'baseline') return createKeys(this.baseline, profile);
    return importMaterial(this.subtle, await this.vault.create(profile));
  }

  async save(profile: string, keys: LocalKeys): Promise<void> {
    // Non-extractable keys cannot be wrapped by the OS: OS-protected keys are only made by create().
    if ((await this.protection()) === 'os') throw new Error('key vault: keys are created by the shell (use create)');
    await this.baseline.save(profile, keys);
  }

  async drop(profile: string): Promise<void> {
    if ((await this.protection()) === 'baseline') return this.baseline.drop(profile);
    await this.vault.drop(profile);
  }
}

/** The desktop OS the shell runs on, as Chromium reports it (Electron runs only on Windows, macOS and Linux). */
export function desktopPlatform(scope: WebScope): DevicePlatform {
  const nav = scope.navigator as { userAgentData?: { platform?: string }; platform?: string } | undefined;
  const name = (nav?.userAgentData?.platform || nav?.platform || '').toLowerCase();
  if (name.startsWith('win')) return 'windows';
  if (name.startsWith('mac')) return 'macos';
  return 'linux';
}

export function electronCapabilities(scope: WebScope): PlatformCapabilities {
  return Object.freeze({
    ...webCapabilities(scope),
    serviceWorker: false,
    webPush: false,
    nativePush: false,
    secureKeyStorage: scope.crypto?.subtle !== undefined,
    shareSheet: false,
    biometrics: false,
    haptics: false,
    tray: false,
    autoUpdate: false,
    deepLinks: true,
  });
}

export interface ElectronAdapter extends PlatformAdapter {
  keyStore(): ShellKeyStore;
  /** Sign-in callbacks the OS delivered (one waiting from start-up first, then live ones); returns unsubscribe. */
  onAuthCallback(listener: (url: string) => void): () => void;
}

export function createElectronAdapter(
  bridge: ShellBridge,
  scope: WebScope = globalThis as unknown as WebScope,
): ElectronAdapter {
  const web = createWebAdapter(scope);
  const capabilities = electronCapabilities(scope);
  const subtle = scope.crypto?.subtle;
  let keys: ShellKeyStore | null = null;

  return {
    ...web,
    capabilities,

    async registerServiceWorker() {
      return 'unsupported';
    },
    async subscribePush() {
      return null;
    },
    async unsubscribePush() {
      return false;
    },

    keyStore(): ShellKeyStore {
      if (!subtle) throw new Error('no WebCrypto on this surface');
      return (keys ??= new ShellKeyStore(bridge.vault, web.keyStore(), subtle as SubtleCrypto));
    },

    async openSystemBrowser(url) {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('system browser takes http(s) URLs only');
      await bridge.openSystemBrowser(parsed.href);
    },

    async openExternalLink(url) {
      let parsed: URL;
      try {
        parsed = new URL(url.trim());
      } catch {
        return false;
      }
      if (!['https:', 'http:', 'mailto:'].includes(parsed.protocol)) return false;
      return (await bridge.openExternal(parsed.href)) === true;
    },

    authRedirectUri() {
      return ELECTRON_AUTH_REDIRECT_URI;
    },

    async admitBackend(origin) {
      return (await bridge.admitServer(origin ?? '')) === 'ready' ? 'ready' : 'reload';
    },

    async rememberBackend(origin) {
      await bridge.commitServer(origin ?? '');
    },

    devicePlatform(): DevicePlatform {
      return desktopPlatform(scope);
    },

    onPushWakeUp() {
      // No Web Push on this shell (desktop: the tray keeps the live connection; mobile: APNs/FCM wait for M07/M08).
      return () => undefined;
    },

    onAuthCallback(listener) {
      let live = true;
      const unsubscribe = bridge.onAuthCallback((u) => {
        if (live) listener(u);
      });
      void bridge.takeAuthCallback().then((u) => {
        if (live && u) listener(u);
      }, () => undefined);
      return () => {
        live = false;
        unsubscribe();
      };
    },
  };
}

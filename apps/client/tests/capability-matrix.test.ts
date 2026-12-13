// SPDX-License-Identifier: AGPL-3.0-only
// P12.09 — the published capability matrix (docs/product/capability-matrix.md; blueprint §15.4 "published capability
// matrix where a surface differs", P4 exit gate). Expected:
//   * every PlatformAdapter flag has exactly one row, with a yes/no for each of the six surfaces;
//   * the iOS and Android columns are what the Capacitor adapter reports in the shipped shell: the plugins of
//     apps/shell-capacitor/package.json available, a WebView with WebCrypto, IndexedDB and navigator.storage.persist —
//     native push and deep links yes; service worker, Web Push, local notifications, file dialogs no;
//   * the Electron column is what electronCapabilities reports in a Chromium renderer (the journeys measure it in the
//     real shell too); a desktop shell never claims a service worker or Web Push;
//   * a malformed table (unknown cell, missing column, repeated flag) is refused, not read as "no".
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MATRIX_COLUMNS, parseMatrix, publishedMatrix } from '../e2e/capability-matrix';
import type { PlatformCapabilities } from '../src/platform/adapter';
import { CAPACITOR_PLUGINS, capacitorCapabilities } from '../src/platform/capacitor';
import { electronCapabilities } from '../src/platform/electron';
import { webCapabilities, type WebScope } from '../src/platform/web';

const FLAGS = Object.keys(webCapabilities({})).sort();

/** A WebView / Chromium renderer: WebCrypto, IndexedDB and persistent storage present. */
const webView: WebScope = {
  crypto: { subtle: {} as SubtleCrypto },
  indexedDB: {} as IDBFactory,
  navigator: { storage: { persist: async () => true, persisted: async () => true } },
};

const shippedPlugins = (): Set<string> => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'shell-capacitor', 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
  const byPackage: Record<string, string> = {
    'capacitor-secure-storage-plugin': CAPACITOR_PLUGINS.secureStorage,
    '@capacitor/push-notifications': CAPACITOR_PLUGINS.push,
    '@capacitor/app': CAPACITOR_PLUGINS.app,
    '@capacitor/browser': CAPACITOR_PLUGINS.browser,
  };
  return new Set(Object.keys(pkg.dependencies).flatMap((d) => (byPackage[d] ? [byPackage[d]] : [])));
};

const plain = (c: PlatformCapabilities) => ({ ...c }) as Record<string, boolean>;

describe('published capability matrix (P12.09)', () => {
  const matrix = publishedMatrix();

  it('lists every adapter flag once, for all six surfaces', () => {
    for (const col of MATRIX_COLUMNS) expect(Object.keys(matrix[col]).sort()).toEqual(FLAGS);
  });

  it('iOS and Android columns are what the Capacitor adapter reports with the shipped plugins', () => {
    const plugins = shippedPlugins();
    expect([...plugins].sort()).toEqual(Object.values(CAPACITOR_PLUGINS).sort());
    for (const platform of ['ios', 'android'] as const) {
      const caps = capacitorCapabilities(webView, { isNativePlatform: () => true, getPlatform: () => platform, isPluginAvailable: (n) => plugins.has(n) });
      expect(plain(caps)).toEqual(matrix[platform]);
    }
    expect(matrix.ios).toMatchObject({ nativePush: true, deepLinks: true, serviceWorker: false, webPush: false, notifications: false, fileSystemAccess: false });
    expect(matrix.android).toEqual(matrix.ios);
  });

  it('the Electron column is what the desktop adapter reports in a Chromium renderer', () => {
    const chromium: WebScope = {
      ...webView,
      navigator: { ...webView.navigator, serviceWorker: { register: async () => undefined, getRegistration: async () => undefined } },
      PushManager: {},
      Notification: { permission: 'default', requestPermission: async () => 'granted' } as unknown as WebScope['Notification'],
      showSaveFilePicker: async () => { throw new Error('unused'); },
      showOpenFilePicker: async () => [],
    };
    expect(plain(electronCapabilities(chromium))).toEqual(matrix.electron);
    expect(matrix.electron).toMatchObject({ serviceWorker: false, webPush: false, nativePush: false });
  });

  it('refuses a malformed table', () => {
    const head = '| Capability | Chromium | Firefox | WebKit | Electron | iOS | Android |\n|---|---|---|---|---|---|---|\n';
    expect(() => parseMatrix(`${head}| \`tray\` | no | no | no | no | no | maybe |\n`)).toThrow('tray / android is "maybe"');
    expect(() => parseMatrix(`${head}| \`tray\` | no | no | no | no | no |\n`)).toThrow('tray has 5 columns');
    expect(() => parseMatrix(`${head}| \`tray\` | no | no | no | no | no | no |\n| \`tray\` | no | no | no | no | no | no |\n`)).toThrow('tray listed twice');
    expect(parseMatrix(`${head}| \`tray\` | yes | no | no | no | no | no |\n`).chromium).toEqual({ tray: true });
  });
});

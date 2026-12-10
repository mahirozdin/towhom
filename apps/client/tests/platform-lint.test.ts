// SPDX-License-Identifier: AGPL-3.0-only
// P6.02 acceptance (I-01, ADR-0001): code outside the PlatformAdapter (src/platform) and LocalStore (src/store)
// never branches on platform — no user-agent/platform sniffing, no shell globals or shell packages, no direct
// Service Worker / Push / Notification / File System Access use. The client lint (`eslint --max-warnings 0`, run
// by verify:batch) really rejects each planted violation and accepts the same code inside src/platform.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const clientRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: clientRoot });

async function messages(code: string, file: string) {
  const [result] = await eslint.lintText(code, { filePath: join(clientRoot, file) });
  if (!result) throw new Error('eslint returned no result');
  return result.messages;
}

const PLANTED: [string, string][] = [
  ['user-agent sniffing', "export const mac = navigator.userAgent.includes('Mac');\n"],
  ['navigator.platform', "export const win = navigator.platform === 'Win32';\n"],
  ['userAgentData', 'export const ua = navigator.userAgentData;\n'],
  ['process.platform', "export const darwin = process.platform === 'darwin';\n"],
  ['window.Capacitor', 'export const native = Boolean(window.Capacitor);\n'],
  ['globalThis.electron', 'export const shell = globalThis.electron;\n'],
  ['Capacitor global', 'export const ios = Capacitor.getPlatform();\n'],
  ['feature probe with in', "export const sw = 'serviceWorker' in navigator;\n"],
  ['window probe with in', "export const cap = 'Capacitor' in window;\n"],
  ['direct service worker', "export const r = () => navigator.serviceWorker.register('/sw.js');\n"],
  ['direct Notification', "export const n = () => new Notification('hi');\n"],
  ['direct PushManager', 'export const p = typeof PushManager;\n'],
  ['direct File System Access', 'export const s = () => showSaveFilePicker();\n'],
  ['electron package', "import { ipcRenderer } from 'electron';\nexport const i = ipcRenderer;\n"],
  ['capacitor package', "import { Capacitor } from '@capacitor/core';\nexport const c = Capacitor;\n"],
];

describe('lint: features never branch on platform (P6.02)', { timeout: 30_000 }, () => {
  for (const [name, code] of PLANTED) {
    it(`rejects ${name} in feature code`, async () => {
      const ms = await messages(code, 'src/features/inbox/planted.ts');
      expect(ms.filter((m) => m.severity === 2).length, JSON.stringify(ms)).toBeGreaterThan(0);
      expect(ms.some((m) => /PlatformAdapter/.test(m.message))).toBe(true);
    });
  }

  it('rejects platform branching in .tsx components too, alongside the I-14 literal rule', async () => {
    const code = "export function X() {\n  return navigator.platform ? null : null;\n}\n";
    const ms = await messages(code, 'src/app/Planted.tsx');
    expect(ms.some((m) => /PlatformAdapter/.test(m.message))).toBe(true);
    const literal = await messages('export function Y() {\n  return <p>Hello</p>;\n}\n', 'src/app/Planted.tsx');
    expect(literal.some((m) => /I-14/.test(m.message))).toBe(true);
  });

  it('accepts capability-flag branching through the adapter', async () => {
    const code =
      "import { platform } from '../../platform';\n" +
      "export const canSave = (): boolean => platform().capabilities.fileSystemAccess;\n";
    expect(await messages(code, 'src/features/inbox/ok.ts')).toEqual([]);
  });

  it('allows the browser APIs inside src/platform (the adapter is where surfaces differ)', async () => {
    const code =
      "export const sw = (): boolean => 'serviceWorker' in navigator;\n" +
      "export const reg = () => navigator.serviceWorker.register('/sw.js');\n";
    expect(await messages(code, 'src/platform/planted.ts')).toEqual([]);
  });
});

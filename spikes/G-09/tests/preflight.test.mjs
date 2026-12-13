// SPDX-License-Identifier: AGPL-3.0-only
// Store-review preflight: the release-blocking settings a reviewer or the shell rules reject in a web-view app
// (debuggable WebView, debug logging, remote-loaded code, cleartext/mixed content, Electron hardening off).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preflightCapacitor, preflightElectron, preflightApp } from '../lib/preflight.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const G01 = path.resolve(HERE, '../../G-01');
const ids = (fs) => fs.filter((f) => f.severity === 'blocker').map((f) => f.id).sort();

const clean = { appId: 'app.towhom.client', appName: 'ToWhom', webDir: 'dist', loggingBehavior: 'none',
  android: { allowMixedContent: false, webContentsDebuggingEnabled: false } };

test('a release-ready Capacitor config has no blocker', () => {
  assert.deepEqual(ids(preflightCapacitor(clean)), []);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, loggingBehavior: 'none', android: {} })), []);
  // Capacitor: "debug" (the default) logs only in debuggable builds, so a release build logs nothing.
  assert.deepEqual(ids(preflightCapacitor({ ...clean, loggingBehavior: 'debug' })), []);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, loggingBehavior: undefined })), []);
});

test('Capacitor blockers: debuggable WebView, debug logging, remote server URL, cleartext, mixed content', () => {
  assert.deepEqual(ids(preflightCapacitor({ ...clean, android: { webContentsDebuggingEnabled: true } })), ['cap-webview-debuggable']);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, ios: { webContentsDebuggingEnabled: true } })), ['cap-webview-debuggable']);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, loggingBehavior: 'production' })), ['cap-debug-logging']);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, server: { url: 'https://app.towhom.example' } })), ['cap-remote-code']);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, server: { cleartext: true } })), ['cap-cleartext']);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, android: { allowMixedContent: true } })), ['cap-mixed-content']);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, webDir: undefined })), ['cap-no-bundle']);
});

test('release logging is judged per platform: the platform value overrides the top-level one', () => {
  // "production" logs in release builds: a blocker wherever it is the effective value.
  assert.deepEqual(ids(preflightCapacitor({ ...clean, android: { loggingBehavior: 'production' } })), ['cap-debug-logging']);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, ios: { loggingBehavior: 'production' } })), ['cap-debug-logging']);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, loggingBehavior: 'production', ios: { loggingBehavior: 'production' } })), ['cap-debug-logging'], 'reported once');
  assert.deepEqual(ids(preflightCapacitor({ ...clean, loggingBehavior: 'production', ios: { loggingBehavior: 'none' } })), ['cap-debug-logging'], 'android inherits production');
  assert.deepEqual(ids(preflightCapacitor({ ...clean, loggingBehavior: 'production', android: { loggingBehavior: 'none' }, ios: { loggingBehavior: 'debug' } })), [], 'both platforms override it');
  // "debug" under a platform logs only in debuggable builds: the release build is clean.
  assert.deepEqual(ids(preflightCapacitor({ ...clean, android: { loggingBehavior: 'debug' } })), []);
  assert.deepEqual(ids(preflightCapacitor({ ...clean, ios: { loggingBehavior: 'debug' } })), []);
  const msg = preflightCapacitor({ ...clean, loggingBehavior: 'production' }).find((x) => x.id === 'cap-debug-logging').message;
  assert.doesNotMatch(msg, /use "production"/, 'the remedy must not be the value that logs in release');
});

test('a spike app id is a warning, not a blocker', () => {
  const f = preflightCapacitor({ ...clean, appId: 'app.towhom.spike.g01' });
  assert.deepEqual(ids(f), []);
  assert.ok(f.some((x) => x.id === 'cap-placeholder-id' && x.severity === 'warn'));
});

test('Electron: hardened main has no blocker; each missing flag or a remote load is one', () => {
  const ok = `new BrowserWindow({ webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.loadURL(ORIGIN + '/index.html');`;
  assert.deepEqual(ids(preflightElectron(ok)), []);
  assert.deepEqual(ids(preflightElectron(ok.replace('nodeIntegration: false', 'nodeIntegration: true'))), ['el-node-integration']);
  assert.deepEqual(ids(preflightElectron(ok.replace('sandbox: true', 'sandbox: false'))), ['el-sandbox']);
  assert.deepEqual(ids(preflightElectron(ok.replace('contextIsolation: true', ''))), ['el-context-isolation']);
  assert.deepEqual(ids(preflightElectron(ok.replace("win.webContents.on('will-navigate', (e) => e.preventDefault());", ''))), ['el-navigation']);
  assert.deepEqual(ids(preflightElectron(ok.replace("win.loadURL(ORIGIN + '/index.html');", "win.loadURL('https://cdn.example.com/app');"))), ['el-remote-code']);
  assert.deepEqual(ids(preflightElectron(ok + "\nwin.loadURL('http://127.0.0.1:5173/');")), [], 'a loopback dev URL is not remote code');
});

test('the G-01 spike app as it stands: Electron hardened, Capacitor WebView still debuggable', () => {
  const r = preflightApp(G01);
  assert.deepEqual(r.electron.filter((f) => f.severity === 'blocker'), []);
  // loggingBehavior "debug" logs only in debuggable builds: not a release blocker.
  assert.deepEqual(ids(r.capacitor), ['cap-webview-debuggable']);
  assert.equal(r.blockers, 1);
});

test('preflight judges only the surfaces being packaged: a mobile-only app has no Electron main (P16.09)', () => {
  const mobile = preflightApp(G01, { electron: false });
  assert.deepEqual(mobile.electron, []);
  assert.deepEqual(ids(mobile.capacitor), ['cap-webview-debuggable']);
  const desktop = preflightApp(G01, { capacitor: false });
  assert.deepEqual(desktop.capacitor, []);
  assert.equal(desktop.blockers, 0);
  const none = preflightApp(path.join(HERE, 'no-such-app'), { electron: false });
  assert.deepEqual(ids(none.capacitor), ['cap-missing'], 'a missing Capacitor config still blocks a mobile build');
  assert.deepEqual(ids(preflightApp(path.join(HERE, 'no-such-app'), { capacitor: false }).electron), ['el-missing']);
});

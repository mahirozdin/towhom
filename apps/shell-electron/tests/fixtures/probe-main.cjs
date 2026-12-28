// SPDX-License-Identifier: AGPL-3.0-only
// Test entry for tests/electron.test.cjs: starts the real shell (src/shell.cjs) on the fixture build and a throwaway
// profile directory, then probes what the running shell enforces from the page's side and the main process's side,
// prints one `SHELL_PROBE <json>` line and exits. Not shipped (the packaged entry is src/main.cjs).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { startShell } = require('../../src/shell.cjs');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (err) => {
  process.stderr.write('SHELL_PROBE_ERROR ' + String((err && err.stack) || err) + '\n');
  app.exit(1);
};
setTimeout(() => fail(new Error('probe timed out')), 45000).unref();

startShell({
  distDir: path.join(__dirname, 'app'),
  userDataDir: process.env.PROBE_USER_DATA,
  registerDeepLinks: false,
}).then(async (win) => {
  const wc = win.webContents;
  if (wc.isLoading()) await new Promise((r) => wc.once('did-finish-load', r));
  const page = (js) => wc.executeJavaScript(js, true);
  const out = {};

  const prefs = wc.getLastWebPreferences();
  out.webPreferences = {
    contextIsolation: prefs.contextIsolation,
    sandbox: prefs.sandbox,
    nodeIntegration: prefs.nodeIntegration,
    nodeIntegrationInWorker: prefs.nodeIntegrationInWorker,
    nodeIntegrationInSubFrames: prefs.nodeIntegrationInSubFrames,
    webviewTag: prefs.webviewTag,
  };
  out.origin = await page('location.origin');
  out.nodeGlobals = await page(
    `['require','process','module','Buffer','global','__dirname'].filter((n) => typeof globalThis[n] !== 'undefined')`);
  out.bridge = await page(`(() => {
    const s = window.towhomShell;
    const keys = (o, p = '') => Object.entries(o).flatMap(([k, v]) =>
      v && typeof v === 'object' ? keys(v, p + k + '.') : [p + k]);
    return { kind: s.kind, keys: keys(s).sort(), frozen: Object.isFrozen(s), hasIpc: 'ipcRenderer' in s || 'invoke' in s };
  })()`);
  out.subframeBridge = await page(`typeof document.getElementById('sub').contentWindow.towhomShell`);
  out.vaultStatus = await page('window.towhomShell.vault.status()');
  out.badArgs = await page(`window.towhomShell.vault.load('../../etc/passwd').then(() => 'accepted', (e) => String(e.message))`);
  out.vaultRoundTrip = out.vaultStatus.available
    ? await page(`(async () => {
        const p = 'p-' + 'ab'.repeat(16);
        const m = await window.towhomShell.vault.create(p);
        const again = await window.towhomShell.vault.load(p);
        await window.towhomShell.vault.drop(p);
        return m.length === 64 && again.length === 64 && m.every((b, i) => b === again[i]) && (await window.towhomShell.vault.load(p)) === null;
      })()`)
    : null;
  out.pendingCallback = await page('window.towhomShell.takeAuthCallback()');
  out.blockedScheme = await page(`window.towhomShell.openExternal('javascript:alert(1)')`);
  out.traversal = await page(`fetch('app://towhom/%2e%2e/%2e%2e/package.json').then((r) => r.status, () => 'refused')`);
  out.foreignHost = await page(`fetch('app://elsewhere/index.html').then((r) => r.status, () => 'refused')`);
  out.geolocation = await page(`navigator.permissions.query({ name: 'geolocation' }).then((s) => s.state)`);
  out.windowOpen = await page(`window.open('https://example.invalid/') === null`);
  await delay(300);
  out.windows = BrowserWindow.getAllWindows().length;
  await page(`location.href = 'https://example.invalid/'; 1`);
  await delay(800);
  out.urlAfterNavigation = wc.getURL();
  // P22.30: the back key of the window goes one entry back in the page, and nowhere when there is none
  const press = async (keyCode) => {
    const modifiers = [process.platform === 'darwin' ? 'meta' : 'alt'];
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await delay(300);
    return page('history.state');
  };
  const [backKey, forwardKey] = process.platform === 'darwin' ? ['[', ']'] : ['Left', 'Right'];
  await page(`history.replaceState(0, ''); history.pushState(1, ''); 1`);
  out.history = [await press(backKey), await press(forwardKey), await press(backKey), await press(backKey)];
  await page(`document.body.insertAdjacentHTML('beforeend', '<webview src="https://example.invalid/"></webview>'); 1`);
  await delay(300);
  out.webviewAttached = wc.mainFrame.framesInSubtree.some((f) => /example\.invalid/.test(f.url));
  // Server admission (P16 review r1): the page's own CSP, read from the served document.
  const connectSrc = () => page(`(() => {
    const p = document.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
    return p.split(';').map((d) => d.trim().split(/\\s+/)).find((d) => d[0] === 'connect-src').slice(1);
  })()`);
  const reload = async () => {
    const done = new Promise((r) => wc.once('did-finish-load', r));
    wc.reload();
    await done;
  };
  const admission = {};
  admission.before = await connectSrc();
  admission.refused = await page(`window.towhomShell.admitServer('http://mail.example.org').then(() => 'accepted', (e) => String(e.message))`);
  admission.first = await page(`window.towhomShell.admitServer('https://mail.example.org:8443')`);
  await reload();
  admission.after = await connectSrc();
  admission.again = await page(`window.towhomShell.admitServer('https://mail.example.org:8443')`);
  // P16 review r2: what a restart serves is the profile file; a check that has not passed is not written there
  const kept = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(process.env.PROBE_USER_DATA, 'server-origin.json'), 'utf8')).origin;
    } catch {
      return null;
    }
  };
  admission.uncommitted = kept();
  await page(`window.towhomShell.commitServer('https://mail.example.org:8443')`);
  admission.committed = kept();
  admission.official = await page(`window.towhomShell.admitServer('')`);
  await page(`window.towhomShell.commitServer('')`);
  await reload();
  admission.cleared = await connectSrc();
  out.admission = admission;
  process.stdout.write('SHELL_PROBE ' + JSON.stringify(out) + '\n');
  app.exit(0);
}, fail);

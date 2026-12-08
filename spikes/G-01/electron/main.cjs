// SPDX-License-Identifier: AGPL-3.0-only
// G-01 Electron shell: loads the unmodified dist/ from a privileged app:// protocol (bundled, never
// remote), with contextIsolation + sandbox on and nodeIntegration off; navigation and new windows
// are locked to the app origin. With G01_REPORT=1 it prints the page's report and quits (test mode).
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomBytes } = require('node:crypto');
const { app, BrowserWindow, protocol, net, safeStorage, shell } = require('electron');

const DIST = path.resolve(process.env.G01_DIST || path.join(__dirname, '..', 'dist'));
const ORIGIN = 'app://towhom';
const reportMode = process.env.G01_REPORT === '1';
// Test runs keep the profile (and its OPFS data) in a throwaway directory instead of the user's profile.
if (process.env.G01_USER_DATA) app.setPath('userData', path.resolve(process.env.G01_USER_DATA));

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// P1.05 (G-02): the Electron secret store ADR-0002 wraps the local key with. Probe only: is OS-backed
// encryption available, which backend (Linux: gnome_libsecret / kwallet* / basic_text = a hard-coded
// password, i.e. no protection), and does a random 32-byte key survive encrypt → decrypt.
function probeSafeStorage() {
  try {
    const available = safeStorage.isEncryptionAvailable();
    const backend = process.platform === 'linux'
      ? (typeof safeStorage.getSelectedStorageBackend === 'function' ? safeStorage.getSelectedStorageBackend() : 'unknown')
      : process.platform === 'darwin' ? 'keychain' : process.platform === 'win32' ? 'dpapi' : 'unknown';
    let roundTrip = null;
    if (available) {
      const key = randomBytes(32).toString('base64');
      roundTrip = safeStorage.decryptString(safeStorage.encryptString(key)) === key;
    }
    return { available, backend, roundTrip, platform: process.platform };
  } catch (err) {
    return { available: false, error: String(err), platform: process.platform };
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 900,
    height: 700,
    // Shown in report mode too (the test runs it under xvfb-run): a hidden window gets no animation
    // frames, so the P1.02 scroll benchmark would never run.
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(ORIGIN + '/')) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  if (reportMode) {
    win.webContents.on('did-finish-load', async () => {
      try {
        const report = await win.webContents.executeJavaScript(
          // Waits for the page report, the P1.02 scroll benchmark, the P1.03 storage probe and the P1.04 G-02 store (or their errors), at most 180 s.
          `new Promise((resolve) => { const end = Date.now() + 180000; const t = setInterval(() => { const r = window.__g01 || {}; if (document.documentElement.dataset.g01 === 'ready' && (((r.scroll || r.scrollError) && (r.storage || r.storageError) && (r.store || r.storeError)) || Date.now() > end)) { clearInterval(t); resolve({ surface: document.getElementById('surface').textContent, buildId: document.getElementById('build-id').textContent, report: JSON.parse(document.getElementById('report').textContent), start: r.start || null, scroll: r.scroll || null, scrollError: r.scrollError || null, storage: r.storage || null, storageError: r.storageError || null, store: r.store || null, storeError: r.storeError || null }); } }, 50); })`,
        );
        const prefs = win.webContents.getLastWebPreferences();
        report.safeStorage = probeSafeStorage();
        report.webPreferences = {
          contextIsolation: prefs.contextIsolation,
          sandbox: prefs.sandbox,
          nodeIntegration: prefs.nodeIntegration,
        };
        process.stdout.write('G01_REPORT ' + JSON.stringify(report) + '\n');
        app.exit(0);
      } catch (err) {
        process.stderr.write('G01_ERROR ' + String(err) + '\n');
        app.exit(1);
      }
    });
    win.webContents.on('did-fail-load', (_e, code, desc) => {
      process.stderr.write(`G01_ERROR load failed ${code} ${desc}\n`);
      app.exit(1);
    });
  }
  win.loadURL(ORIGIN + '/index.html');
}

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url);
    const file = path.normalize(path.join(DIST, decodeURIComponent(pathname)));
    if (!file.startsWith(DIST + path.sep)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  createWindow();
});

app.on('window-all-closed', () => app.quit());

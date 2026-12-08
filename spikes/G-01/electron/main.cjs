// SPDX-License-Identifier: AGPL-3.0-only
// G-01 Electron shell: loads the unmodified dist/ from a privileged app:// protocol (bundled, never
// remote), with contextIsolation + sandbox on and nodeIntegration off; navigation and new windows
// are locked to the app origin. With G01_REPORT=1 it prints the page's report and quits (test mode).
// P1.06 (G-03): with G01_PAGE=g03 the page runs only the reader spike (?g03=only); the main process serves a
// beacon endpoint on http://127.0.0.1 so escape probes that get a request out are recorded (report.beacons).
// P1.07 (G-04): with G01_PAGE=g04 the page runs only the composer bake-off (?g04=only), same beacon endpoint.
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const { app, BrowserWindow, protocol, net, safeStorage, shell } = require('electron');

const DIST = path.resolve(process.env.G01_DIST || path.join(__dirname, '..', 'dist'));
const ORIGIN = 'app://towhom';
const reportMode = process.env.G01_REPORT === '1';
const readerPage = process.env.G01_PAGE === 'g03';
const composerPage = process.env.G01_PAGE === 'g04';
const beacons = [];

function startBeaconServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (/^\/g0[34]-beacon\//.test(req.url || '')) beacons.push(req.url);
      res.writeHead(204, { 'cache-control': 'no-store' }).end();
    });
    srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${srv.address().port}`));
  });
}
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

function createWindow(query = '') {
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
        if (composerPage) {
          const out = await win.webContents.executeJavaScript(
            `new Promise((resolve) => { const end = Date.now() + 300000; const t = setInterval(() => { const r = window.__g01 || {}; if (r.composer || r.composerError || Date.now() > end) { clearInterval(t); resolve({ surface: document.getElementById('surface').textContent, buildId: document.getElementById('build-id').textContent, composer: r.composer || null, composerError: r.composerError || null }); } }, 100); })`,
          );
          await new Promise((r) => setTimeout(r, 1000));
          out.beacons = beacons;
          process.stdout.write('G04_ELECTRON ' + JSON.stringify(out) + '\n');
          app.exit(0);
          return;
        }
        if (readerPage) {
          const reader = await win.webContents.executeJavaScript(
            `new Promise((resolve) => { const end = Date.now() + 180000; const t = setInterval(() => { const r = window.__g01 || {}; if (r.reader || r.readerError || Date.now() > end) { clearInterval(t); resolve({ surface: document.getElementById('surface').textContent, buildId: document.getElementById('build-id').textContent, reader: r.reader || null, readerError: r.readerError || null }); } }, 100); })`,
          );
          await new Promise((r) => setTimeout(r, 1500)); // late requests still count
          reader.beacons = beacons;
          process.stdout.write('G03_ELECTRON ' + JSON.stringify(reader) + '\n');
          app.exit(0);
          return;
        }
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
    win.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      // Sub-frame failures are expected in the G-03 run (probe frames navigating to 204 beacons abort).
      if (!isMainFrame) return;
      process.stderr.write(`G01_ERROR load failed ${code} ${desc}\n`);
      app.exit(1);
    });
  }
  win.loadURL(ORIGIN + '/index.html' + query);
}

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url);
    const file = path.normalize(path.join(DIST, decodeURIComponent(pathname)));
    if (!file.startsWith(DIST + path.sep)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  if (readerPage) startBeaconServer().then((b) => createWindow(`?g03=only&beacon=${encodeURIComponent(b)}`));
  else if (composerPage) startBeaconServer().then((b) => createWindow(`?g04=only&beacon=${encodeURIComponent(b)}`));
  else createWindow();
});

app.on('window-all-closed', () => app.quit());

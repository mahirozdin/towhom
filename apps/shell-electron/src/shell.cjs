// SPDX-License-Identifier: AGPL-3.0-only
// The Electron shell's main-process wiring: applies policy.cjs, registers the IPC allowlist (ipc.cjs) and the
// safeStorage key vault (keyVault.cjs), serves the bundled client build over app://towhom (index.html with the
// chosen server origin admitted into its CSP, serverOrigin.cjs) and opens the window.
// main.cjs starts it with the production defaults; tests/fixtures/probe-main.cjs starts it on a fixture build and
// a throwaway profile directory and reports what the running shell actually enforces (tests/electron.test.cjs).
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { randomBytes } = require('node:crypto');
const policy = require('./policy.cjs');
const { registerIpc } = require('./ipc.cjs');
const { createKeyVault } = require('./keyVault.cjs');
const { createServerAdmission } = require('./serverOrigin.cjs');
const { readUpdateConfig, startUpdateLifecycle } = require('./updateLifecycle.cjs');

/** The client build inside a packaged app (packaging/stage.cjs copies it next to src/, P16.07). */
const PACKAGED_DIST = path.resolve(__dirname, '..', 'client-dist');
/** Default client build: the packaged copy, else the one Vite build of apps/client (development). */
const DEFAULT_DIST = fs.existsSync(path.join(PACKAGED_DIST, 'index.html'))
  ? PACKAGED_DIST
  : path.resolve(__dirname, '..', '..', 'client', 'dist');

/**
 * Starts the shell. Options: `distDir` (client build), `userDataDir` (profile directory override, tests),
 * `registerDeepLinks` (register towhom:// with the OS; off in tests so a run never touches the desktop settings).
 * Resolves with the main window once it is created.
 */
function startShell({ distDir = DEFAULT_DIST, userDataDir, registerDeepLinks = true } = {}) {
  const { app, BrowserWindow, protocol, net, safeStorage, shell, session, ipcMain } = require('electron');
  const dist = path.resolve(distDir);
  const indexFile = path.join(dist, 'index.html');
  if (userDataDir) app.setPath('userData', path.resolve(userDataDir));

  protocol.registerSchemesAsPrivileged([{ scheme: policy.APP_SCHEME, privileges: policy.APP_SCHEME_PRIVILEGES }]);

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return new Promise(() => {});
  }

  let mainWindow = null;
  let pendingCallback = null;
  const deliverCallback = (url) => {
    const cb = policy.authCallbackFrom(url);
    if (!cb) return;
    pendingCallback = cb;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('auth:callback', cb);
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  };
  app.on('open-url', (event, url) => {
    event.preventDefault();
    deliverCallback(url);
  });
  app.on('second-instance', (_event, argv) => {
    const cb = policy.authCallbackFromArgv(argv);
    if (cb) deliverCallback(cb);
    else if (mainWindow) mainWindow.focus();
  });
  const startupCallback = policy.authCallbackFromArgv(process.argv);
  if (startupCallback) pendingCallback = startupCallback;

  // Every web contents (windows, and anything a bug might create): navigation locked to the app origin, no new
  // windows (http(s)/mailto go to the OS handler only through the explicit IPC call), no <webview>.
  app.on('web-contents-created', (_e, contents) => {
    const lock = (event, url) => {
      if (!policy.navigationAllowed(url)) event.preventDefault();
    };
    contents.on('will-navigate', lock);
    contents.on('will-redirect', (event, url, _inPlace, isMainFrame) => {
      if (isMainFrame) lock(event, url);
    });
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  const vault = createKeyVault({ safeStorage, dir: app.getPath('userData'), fs, randomBytes });
  const admission = createServerAdmission({ fs, dir: app.getPath('userData') });

  // Signed auto-update with rollback (P16.07): only a packaged build that carries an update configuration.
  let updates = null;
  if (app.isPackaged) {
    const config = readUpdateConfig(fs, app.getAppPath());
    if (config) {
      updates = startUpdateLifecycle({
        fs, dir: app.getPath('userData'), config, version: app.getVersion(), platform: process.platform,
        arch: process.arch, env: process.env, flatpakInfo: fs.existsSync('/.flatpak-info'), fetch: net.fetch, randomBytes,
      });
      if (updates.relaunchPath) {
        app.relaunch({ execPath: updates.relaunchPath });
        app.exit(0);
        return new Promise(() => {});
      }
    }
  }

  return app.whenReady().then(() => {
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      callback(policy.permissionAllowed(permission, (details && details.requestingUrl) || (wc && wc.getURL())));
    });
    ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
      policy.permissionAllowed(permission, requestingOrigin));

    protocol.handle(policy.APP_SCHEME, (request) => {
      const file = policy.resolveAppFile(dist, request.url);
      if (!file) return new Response('forbidden', { status: 403 });
      if (file === indexFile) {
        return new Response(admission.serveIndex(fs.readFileSync(file, 'utf8')), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return net.fetch(pathToFileURL(file).toString());
    });

    registerIpc(ipcMain, {
      'vault:status': () => vault.status(),
      'vault:load': (profile) => vault.load(profile),
      'vault:create': (profile) => vault.create(profile),
      'vault:drop': (profile) => vault.drop(profile),
      'shell:open-external': async (url) => {
        if (!policy.externalUrlAllowed(url)) return false;
        await shell.openExternal(new URL(url.trim()).href);
        return true;
      },
      'shell:open-system-browser': async (url) => {
        if (!policy.systemBrowserUrlAllowed(url)) throw new Error('system browser takes http(s) URLs only');
        await shell.openExternal(new URL(url).href);
      },
      'server:admit': (value) => admission.admit(value),
      'server:commit': (value) => admission.commit(value),
      'auth:take-callback': () => {
        const cb = pendingCallback;
        pendingCallback = null;
        return cb;
      },
    });

    if (registerDeepLinks && !app.isDefaultProtocolClient(policy.DEEP_LINK_SCHEME)) {
      app.setAsDefaultProtocolClient(policy.DEEP_LINK_SCHEME);
    }

    mainWindow = new BrowserWindow({
      width: 1200,
      height: 800,
      show: false,
      webPreferences: policy.webPreferences(path.join(__dirname, 'preload.cjs')),
    });
    // Back and Forward (P22.30): the client closes what is open; its entries are the only ones there are.
    const step = (by) => {
      const { navigationHistory } = mainWindow.webContents;
      if (!navigationHistory.canGoToOffset(by)) return false;
      navigationHistory.goToOffset(by);
      return true;
    };
    mainWindow.webContents.on('before-input-event', (event, input) => {
      const by = policy.historyStep(input, process.platform);
      if (by !== 0 && step(by)) event.preventDefault();
    });
    // the back and forward buttons of a mouse or keyboard (Windows, Linux)
    mainWindow.on('app-command', (_event, command) => {
      if (command === 'browser-backward') step(-1);
      else if (command === 'browser-forward') step(1);
    });
    mainWindow.once('ready-to-show', () => {
      mainWindow.show();
      if (updates) updates.ready();
    });
    mainWindow.on('closed', () => {
      mainWindow = null;
    });
    mainWindow.loadURL(policy.APP_ENTRY);
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });
    return mainWindow;
  });
}

module.exports = { startShell, DEFAULT_DIST, PACKAGED_DIST };

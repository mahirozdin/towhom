// SPDX-License-Identifier: AGPL-3.0-only
// Thin adapter for the sandboxed renderer: exposes `window.towhomShell`, a frozen object of named functions over the
// IPC allowlist (src/ipc.cjs). No Node API, no ipcRenderer and no generic invoke(channel) reach the page. A sandboxed
// preload can require only 'electron', so the channel names are repeated here; tests/ipc.test.cjs proves they equal
// the main-process allowlist. The client's Electron PlatformAdapter (apps/client/src/platform/electron.ts) is the
// only consumer.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('towhomShell', {
  kind: 'electron',
  versions: { electron: process.versions.electron, chrome: process.versions.chrome },
  vault: {
    status: invoke('vault:status'),
    load: invoke('vault:load'),
    create: invoke('vault:create'),
    drop: invoke('vault:drop'),
  },
  openExternal: invoke('shell:open-external'),
  openSystemBrowser: invoke('shell:open-system-browser'),
  takeAuthCallback: invoke('auth:take-callback'),
  /** Admits the chosen server origin into the page CSP ('' = official): 'ready' now, or 'reload' first (P16 review r1). */
  admitServer: invoke('server:admit'),
  /** Remembers the server the client saved after its handshake passed ('' = official; P16 review r2). */
  commitServer: invoke('server:commit'),
  /** Calls `listener` with each sign-in callback URL the OS hands the app; returns the unsubscribe function. */
  onAuthCallback(listener) {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, url) => {
      if (typeof url === 'string') listener(url);
    };
    ipcRenderer.on('auth:callback', wrapped);
    return () => ipcRenderer.removeListener('auth:callback', wrapped);
  },
});

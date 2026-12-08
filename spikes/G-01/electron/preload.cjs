// SPDX-License-Identifier: AGPL-3.0-only
// Thin adapter: exposes only the shell kind and runtime versions; no Node API reaches the page.
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('towhomShell', {
  kind: 'electron',
  versions: { electron: process.versions.electron, chrome: process.versions.chrome },
});

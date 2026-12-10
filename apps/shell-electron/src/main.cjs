// SPDX-License-Identifier: AGPL-3.0-only
// Electron entry point: the hardened shell around the bundled client build (shell.cjs). `TOWHOM_CLIENT_DIST`
// points a development run at another client build directory; it is never a URL (the app is not remote-loaded).
'use strict';
const { startShell } = require('./shell.cjs');

startShell(process.env.TOWHOM_CLIENT_DIST ? { distDir: process.env.TOWHOM_CLIENT_DIST } : {});

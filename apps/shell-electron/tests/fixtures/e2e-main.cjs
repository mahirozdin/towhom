// SPDX-License-Identifier: AGPL-3.0-only
// Test entry for the client's offline e2e (apps/client/e2e/offline.spec.ts, P6.10): starts the real shell
// (src/shell.cjs) on a test build of the client (E2E_CLIENT_DIST) and a profile directory that outlives one run
// (E2E_USER_DATA, so a relaunch is a restart on the same OPFS store and key vault), then opens the e2e harness page
// of that build (E2E_PAGE, an app://towhom path). Not shipped (the packaged entry is src/main.cjs).
'use strict';
const { startShell } = require('../../src/shell.cjs');
const policy = require('../../src/policy.cjs');

startShell({
  distDir: process.env.E2E_CLIENT_DIST,
  userDataDir: process.env.E2E_USER_DATA,
  registerDeepLinks: false,
}).then((win) => win.loadURL(`${policy.APP_ORIGIN}${process.env.E2E_PAGE || '/index.html'}`));

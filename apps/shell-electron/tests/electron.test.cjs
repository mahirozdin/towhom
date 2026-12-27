// SPDX-License-Identifier: AGPL-3.0-only
// P6.08 acceptance (live): the real Electron runtime (pinned devDependency) runs the shell on a fixture build under
// Xvfb, and tests/fixtures/probe-main.cjs reports what is actually enforced: renderer flags, no Node globals in the
// page, the bridge surface, IPC argument checks, locked navigation, denied windows/webviews/permissions, the app://
// protocol refusing traversal and foreign hosts, and the safeStorage vault status (round-trip when available).
// Host note (as in the G-01 spike): this Ubuntu host blocks unprivileged user namespaces and chrome-sandbox is not
// setuid inside node_modules, so Electron runs with --no-sandbox here; that disables the OS process sandbox of the
// test host only. The renderer settings checked are what the shell configures; packaged builds ship the OS sandbox.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const electronBin = require('electron');

// Chromium puts its singleton socket under TMPDIR and refuses a socket path longer than sun_path (108 bytes):
// a deep workspace TMPDIR (verify runs in a worktree's .faz/tmp) gets a short private directory for the child.
const MAX_CHILD_TMPDIR = 60;

function probe() {
  const userData = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'towhom-shell-'));
  const childTmp = (process.env.TMPDIR || os.tmpdir()).length > MAX_CHILD_TMPDIR && process.platform !== 'win32'
    ? fs.mkdtempSync(path.join('/tmp', 'towhom-e-'))
    : null;
  try {
    const args = [electronBin, '--no-sandbox', path.join(__dirname, 'fixtures', 'probe-main.cjs')];
    const cmd = process.platform === 'linux' ? 'xvfb-run' : args.shift();
    // A session bus nobody listens on: safeStorage must not reach the host's keyring. A locked login keyring makes
    // libsecret wait for an unlock prompt no one can answer, which hangs the main process (P9 review r1); here
    // safeStorage reports no backend at once and the vault takes its unavailable path, which the test accepts.
    const env = {
      ...process.env,
      PROBE_USER_DATA: userData,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(userData, 'no-session-bus')}`,
    };
    if (childTmp) env.TMPDIR = childTmp;
    if (process.platform === 'linux') {
      delete env.WAYLAND_DISPLAY;
      Object.assign(env, { XDG_SESSION_TYPE: 'x11', ELECTRON_OZONE_PLATFORM_HINT: 'x11' });
    }
    const r = spawnSync(cmd, process.platform === 'linux' ? ['-a', ...args] : args, {
      env,
      encoding: 'utf8',
      timeout: 90000,
    });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('SHELL_PROBE '));
    assert.ok(line, `no probe report (exit ${r.status}, ${r.error || ''})\n${r.stdout}\n${r.stderr}`);
    return JSON.parse(line.slice('SHELL_PROBE '.length));
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
    if (childTmp) fs.rmSync(childTmp, { recursive: true, force: true });
  }
}

test('the running shell enforces the hardening contract', () => {
  const r = probe();
  assert.deepEqual(r.webPreferences, {
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
  });
  assert.equal(r.origin, 'app://towhom', 'the bundled app is served from app://towhom');
  assert.deepEqual(r.nodeGlobals, [], 'no Node globals reach the page');
  assert.equal(r.bridge.kind, 'electron');
  assert.equal(r.bridge.hasIpc, false, 'no ipcRenderer / generic invoke on the bridge');
  assert.deepEqual(r.bridge.keys, [
    'admitServer', 'commitServer', 'kind', 'onAuthCallback', 'openExternal', 'openSystemBrowser', 'takeAuthCallback', 'vault.create',
    'vault.drop', 'vault.load', 'vault.status', 'versions.chrome', 'versions.electron',
  ]);
  assert.equal(r.subframeBridge, 'undefined', 'subframes get no bridge');
  assert.match(r.badArgs, /bad arguments/, 'IPC arguments are validated in the main process');
  assert.equal(typeof r.vaultStatus.available, 'boolean');
  if (r.vaultStatus.available) assert.equal(r.vaultRoundTrip, true, 'safeStorage round-trip');
  else assert.ok(['none', 'basic_text', 'unknown'].includes(r.vaultStatus.backend), JSON.stringify(r.vaultStatus));
  assert.equal(r.pendingCallback, null);
  assert.equal(r.blockedScheme, false, 'javascript: never leaves the app');
  assert.notEqual(r.traversal, 200, 'app:// never serves outside the build directory');
  assert.notEqual(r.foreignHost, 200, 'app:// serves only the towhom host');
  assert.equal(r.geolocation, 'denied', 'permissions outside the allowlist are denied');
  assert.equal(r.windowOpen, true, 'window.open is denied');
  assert.equal(r.windows, 1);
  assert.equal(r.urlAfterNavigation, 'app://towhom/index.html', 'navigation off the app origin is cancelled');
  assert.deepEqual(r.history, [0, 1, 0, 0], 'the back and forward keys step through the entries of the page');
  assert.equal(r.webviewAttached, false, '<webview> never attaches');
  // P16 review r1: the chosen server origin reaches the served page's connect-src after one reload, nothing else does
  assert.deepEqual(r.admission.before, ["'self'"]);
  assert.match(r.admission.refused, /server origin/, 'a non-https origin is refused in the main process');
  assert.equal(r.admission.first, 'reload');
  assert.deepEqual(r.admission.after, ["'self'", 'https://mail.example.org:8443', 'wss://mail.example.org:8443']);
  assert.equal(r.admission.again, 'ready');
  // P16 review r2: an origin that was only checked is gone after a restart; a remembered one stays
  assert.equal(r.admission.uncommitted, null, 'a check that never passed is not kept across a restart');
  assert.equal(r.admission.committed, 'https://mail.example.org:8443', 'the remembered server is kept for the next start');
  assert.equal(r.admission.official, 'ready');
  assert.deepEqual(r.admission.cleared, ["'self'"], 'remembering the official backend drops the admitted origin');
});

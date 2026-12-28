// SPDX-License-Identifier: AGPL-3.0-only
// P6.08 acceptance (unit): the Electron hardening policy (src/policy.cjs).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const p = require('../src/policy.cjs');

test('every window: contextIsolation + sandbox on, nodeIntegration off everywhere, no webview', () => {
  const w = p.webPreferences('/x/preload.cjs');
  assert.equal(w.contextIsolation, true);
  assert.equal(w.sandbox, true);
  assert.equal(w.nodeIntegration, false);
  assert.equal(w.nodeIntegrationInWorker, false);
  assert.equal(w.nodeIntegrationInSubFrames, false);
  assert.equal(w.webSecurity, true);
  assert.equal(w.allowRunningInsecureContent, false);
  assert.equal(w.webviewTag, false);
  assert.equal(w.preload, '/x/preload.cjs');
});

test('the app origin is exactly app://towhom', () => {
  for (const ok of ['app://towhom/index.html', 'app://towhom/', 'app://towhom/assets/a.js?x=1#y']) {
    assert.equal(p.isAppUrl(ok), true, ok);
  }
  for (const bad of [
    'app://evil/index.html', 'app://towhom.evil.com/', 'app://towhom:8080/', 'app://u:p@towhom/',
    'https://towhom/', 'http://localhost/', 'file:///etc/passwd', 'javascript:alert(1)', 'about:blank', '', 'nonsense',
    null, undefined,
  ]) {
    assert.equal(p.isAppUrl(bad), false, String(bad));
    assert.equal(p.navigationAllowed(bad), false, String(bad));
  }
});

test('the bundled build is served from its directory only; traversal is refused', () => {
  const dist = path.resolve('/opt/towhom/dist');
  assert.equal(p.resolveAppFile(dist, 'app://towhom/index.html'), path.join(dist, 'index.html'));
  assert.equal(p.resolveAppFile(dist, 'app://towhom/'), path.join(dist, 'index.html'));
  assert.equal(p.resolveAppFile(dist, 'app://towhom/assets/x%20y.js'), path.join(dist, 'assets', 'x y.js'));
  for (const bad of [
    'app://towhom/../secret', 'app://towhom/%2e%2e/secret', 'app://towhom/%2E%2E%2Fsecret', 'app://towhom/a/%2e%2e/%2e%2e/x',
    'app://towhom/..%5c..%5cx', 'app://towhom/%00.js', 'app://towhom/%E0%A4%A', 'app://other/index.html',
    'https://towhom/index.html',
  ]) {
    const got = p.resolveAppFile(dist, bad);
    assert.ok(got === null || got.startsWith(dist + path.sep), `${bad} → ${got}`);
    if (/other|https/.test(bad)) assert.equal(got, null, bad);
  }
  assert.equal(p.resolveAppFile(dist, 'app://towhom/%2e%2e/secret'), path.join(dist, 'secret'));
  assert.equal(p.resolveAppFile(dist, 'app://towhom/..%5c..%5cx'), null);
  assert.equal(p.resolveAppFile(dist, 'app://towhom/%00.js'), null);
});

test('links leave the app only as http(s)/mailto; sign-in only as http(s)', () => {
  for (const ok of ['https://example.com/a', 'http://example.com', ' https://x.test/ ', 'mailto:a@b.test']) {
    assert.equal(p.externalUrlAllowed(ok), true, ok);
  }
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'app://towhom/', 'smb://h/s',
    'https://u:p@example.com/', 'vbscript:x', 'ms-msdt:x', '', 42, null]) {
    assert.equal(p.externalUrlAllowed(bad), false, String(bad));
  }
  assert.equal(p.systemBrowserUrlAllowed('https://id.example/authorize?x=1'), true);
  assert.equal(p.systemBrowserUrlAllowed('mailto:a@b.test'), false);
  assert.equal(p.systemBrowserUrlAllowed('file:///x'), false);
});

test('permissions: only the ones the client uses, only for the app origin', () => {
  for (const perm of ['notifications', 'persistent-storage', 'clipboard-sanitized-write', 'fileSystem']) {
    assert.equal(p.permissionAllowed(perm, 'app://towhom/index.html'), true, perm);
    assert.equal(p.permissionAllowed(perm, 'https://evil.test/'), false, perm);
  }
  for (const perm of ['media', 'geolocation', 'openExternal', 'clipboard-read', 'hid', 'usb', 'serial', 'display-capture']) {
    assert.equal(p.permissionAllowed(perm, 'app://towhom/index.html'), false, perm);
  }
});

test('the sign-in deep link is accepted only as towhom://auth/callback', () => {
  assert.equal(p.AUTH_REDIRECT_URI, 'towhom://auth/callback');
  assert.equal(p.authCallbackFrom('towhom://auth/callback?code=c&state=s'), 'towhom://auth/callback?code=c&state=s');
  for (const bad of ['towhom://auth/other?code=c', 'towhom://evil/callback', 'https://auth/callback', 'towhom://u@auth/callback',
    'towhom://auth:1/callback', 'garbage']) {
    assert.equal(p.authCallbackFrom(bad), null, bad);
  }
  assert.equal(p.authCallbackFromArgv(['/usr/bin/towhom', '--x', 'towhom://auth/callback?code=1']), 'towhom://auth/callback?code=1');
  assert.equal(p.authCallbackFromArgv(['/usr/bin/towhom', 'https://evil/']), null);
  assert.equal(p.authCallbackFromArgv(undefined), null);
});

test('the history keys of a browser: back and forward, as each system has them', () => {
  const key = (k, held = {}, type = 'keyDown') => ({ type, key: k, alt: false, control: false, meta: false, shift: false, ...held });
  for (const platform of ['linux', 'win32']) {
    assert.equal(p.historyStep(key('ArrowLeft', { alt: true }), platform), -1);
    assert.equal(p.historyStep(key('ArrowRight', { alt: true }), platform), 1);
    assert.equal(p.historyStep(key('[', { meta: true }), platform), 0);
    assert.equal(p.historyStep(key('ArrowLeft', { alt: true, control: true }), platform), 0);
    assert.equal(p.historyStep(key('ArrowLeft', { alt: true }, 'keyUp'), platform), 0);
  }
  assert.equal(p.historyStep(key('[', { meta: true }), 'darwin'), -1);
  assert.equal(p.historyStep(key(']', { meta: true }), 'darwin'), 1);
  assert.equal(p.historyStep(key('ArrowLeft', { alt: true }), 'darwin'), 0, 'a word to the left');
  assert.equal(p.historyStep(key('ArrowLeft'), 'linux'), 0);
  assert.equal(p.historyStep(key('BrowserBack'), 'win32'), -1);
  assert.equal(p.historyStep(key('BrowserForward'), 'linux'), 1);
  assert.equal(p.historyStep(undefined, 'linux'), 0);
});

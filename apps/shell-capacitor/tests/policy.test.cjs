// SPDX-License-Identifier: AGPL-3.0-only
// P6.09 acceptance (unit): the shipped capacitor.config.json and package.json satisfy the shell hardening and plugin
// policy (src/policy.cjs), and every rule turns red on the configuration that breaks it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ALLOWED_PLUGINS, checkClientBuild, checkConfig, checkPackage } = require('../src/policy.cjs');

const ROOT = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const clone = (o) => JSON.parse(JSON.stringify(o));

test('the shipped configuration is compliant', () => {
  assert.deepEqual(checkConfig(config), []);
  assert.deepEqual(checkPackage(pkg), []);
});

test('bundled app: the one client build, never a remote URL', () => {
  for (const [mut, msg] of [
    [(c) => (c.server.url = 'https://app.towhom.example'), /server\.url/],
    [(c) => (c.webDir = 'www'), /webDir/],
    [(c) => (c.webDir = '../client/src'), /webDir/],
  ]) {
    const c = clone(config);
    mut(c);
    assert.match(checkConfig(c).join('\n'), msg);
  }
});

test('WebView navigation locked, no cleartext, no mixed content, no release debugging', () => {
  const cases = [
    [(c) => (c.server.allowNavigation = ['*.example.com']), /allowNavigation/],
    [(c) => delete c.server.allowNavigation, /allowNavigation/],
    [(c) => (c.server.cleartext = true), /cleartext/],
    [(c) => (c.server.androidScheme = 'http'), /androidScheme/],
    [(c) => (c.server.hostname = 'evil.example'), /hostname/],
    [(c) => (c.android.allowMixedContent = true), /allowMixedContent/],
    [(c) => (c.android.webContentsDebuggingEnabled = true), /android\.webContentsDebuggingEnabled/],
    [(c) => (c.ios.webContentsDebuggingEnabled = true), /ios\.webContentsDebuggingEnabled/],
    [(c) => (c.plugins.CapacitorHttp.enabled = true), /CapacitorHttp/],
    [(c) => delete c.plugins.CapacitorCookies, /CapacitorCookies/],
    [(c) => (c.loggingBehavior = 'debug'), /loggingBehavior/],
  ];
  for (const [mut, msg] of cases) {
    const c = clone(config);
    mut(c);
    assert.match(checkConfig(c).join('\n'), msg, msg.source);
  }
  assert.deepEqual(checkConfig(null), ['config is not an object']);
});

test('only allowlisted, exactly pinned plugins', () => {
  const extra = clone(pkg);
  extra.dependencies['@capacitor-community/sqlite'] = '8.0.0';
  assert.match(checkPackage(extra).join('\n'), /@capacitor-community\/sqlite is not an allowed plugin/);
  const loose = clone(pkg);
  loose.dependencies['@capacitor/app'] = '^9.0.2';
  assert.match(checkPackage(loose).join('\n'), /not pinned/);
  const missing = clone(pkg);
  delete missing.dependencies['capacitor-secure-storage-plugin'];
  assert.match(checkPackage(missing).join('\n'), /capacitor-secure-storage-plugin is missing/);
  const dev = clone(pkg);
  dev.devDependencies.typescript = '6.0.3';
  assert.match(checkPackage(dev).join('\n'), /typescript is not allowed/);
  for (const p of Object.values(ALLOWED_PLUGINS)) assert.ok(['official', 'community'].includes(p.kind) && p.why);
});

// P16.21: the shell ships only the mobile client build, whose boot script admits the user's server origin into the
// page CSP; a web/desktop build (static meta, connect-src = its backend only) could never reach a custom server.
test('client build: the mobile build with its CSP boot script first, no static CSP meta', () => {
  const mobile = '<!doctype html>\n<!-- SPDX -->\n<html lang="en">\n  <head>\n    <script src="/csp-boot.js"></script>\n\n'
    + '    <meta charset="UTF-8" />\n    <script type="module" crossorigin src="/assets/index-x.js"></script>\n  </head>\n'
    + '  <body><div id="root"></div></body>\n</html>\n';
  assert.deepEqual(checkClientBuild(mobile), []);
  const web = mobile.replace('<script src="/csp-boot.js"></script>',
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;self&#39;; connect-src &#39;self&#39;">');
  assert.match(checkClientBuild(web).join('\n'), /not a mobile build/);
  assert.match(checkClientBuild(web).join('\n'), /static CSP meta/);
  const both = mobile.replace('<meta charset', '<meta http-equiv="Content-Security-Policy" content="x"><meta charset');
  assert.match(checkClientBuild(both).join('\n'), /static CSP meta/);
  const late = mobile.replace('<script src="/csp-boot.js"></script>\n', '').replace('</head>', '<script src="/csp-boot.js"></script></head>');
  assert.match(checkClientBuild(late).join('\n'), /not a mobile build/);
  assert.match(checkClientBuild('').join('\n'), /no <head>/);
});

test('native.cjs builds the client as the mobile surface and checks the build before cap sync', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'native.cjs'), 'utf8');
  assert.match(src, /TOWHOM_SURFACE: 'mobile'/);
  assert.ok(src.indexOf('checkClientBuild(') < src.indexOf("run(cap, ['sync'"));
});

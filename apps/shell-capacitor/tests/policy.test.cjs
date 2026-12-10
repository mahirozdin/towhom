// SPDX-License-Identifier: AGPL-3.0-only
// P6.09 acceptance (unit): the shipped capacitor.config.json and package.json satisfy the shell hardening and plugin
// policy (src/policy.cjs), and every rule turns red on the configuration that breaks it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ALLOWED_PLUGINS, checkConfig, checkPackage } = require('../src/policy.cjs');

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

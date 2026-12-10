// SPDX-License-Identifier: AGPL-3.0-only
// P6.09 acceptance: the client's Capacitor adapter (apps/client/src/platform/capacitor.ts) reaches exactly the plugins
// the shell ships, by the names those packages register natively; every allowlisted plugin is installed at its pin
// with a permissive license (I-13) and native sources for both platforms; no native project is committed (I-01).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ALLOWED_PLUGINS } = require('../src/policy.cjs');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const adapter = fs.readFileSync(path.join(REPO, 'apps/client/src/platform/capacitor.ts'), 'utf8');

function installed(name) {
  const dir = path.join(ROOT, 'node_modules', name);
  return { dir, pkg: JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) };
}

test('the client uses exactly the allowlisted plugins, by their registered names', () => {
  const block = adapter.match(/export const CAPACITOR_PLUGINS = \{([\s\S]*?)\} as const;/);
  assert.ok(block, 'CAPACITOR_PLUGINS not found in the client adapter');
  const used = [...block[1].matchAll(/:\s*'([A-Za-z]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(used, Object.values(ALLOWED_PLUGINS).map((p) => p.name).sort());
  for (const [name, p] of Object.entries(ALLOWED_PLUGINS)) {
    const { dir } = installed(name);
    const esm = fs.readFileSync(path.join(dir, 'dist/esm/index.js'), 'utf8');
    assert.match(esm, new RegExp(`registerPlugin\\('${p.name}'`), `${name} registers ${p.name}`);
  }
});

test('every shell dependency is installed at its pin, permissively licensed, with iOS and Android sources', () => {
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    const got = installed(name).pkg;
    assert.equal(got.version, version, name);
    assert.match(String(got.license), /^(MIT|Apache-2\.0|BSD-[23]-Clause|ISC)$/, `${name} license ${got.license}`);
  }
  for (const name of Object.keys(ALLOWED_PLUGINS)) {
    const got = installed(name).pkg;
    assert.ok(got.capacitor?.ios && got.capacitor?.android, `${name} ships native code for both platforms`);
    assert.match(String(got.peerDependencies?.['@capacitor/core']), /9/, `${name} targets Capacitor 9`);
  }
});

test('native projects are generated, gitignored and never committed', () => {
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(ignore, /^android\/$/m);
  assert.match(ignore, /^ios\/$/m);
  const tracked = execFileSync('git', ['ls-files', 'apps/shell-capacitor'], { cwd: REPO, encoding: 'utf8' })
    .split('\n').filter(Boolean);
  assert.deepEqual(tracked.filter((f) => /^apps\/shell-capacitor\/(android|ios)\//.test(f)), []);
  assert.deepEqual(tracked.filter((f) => /\.(swift|kt|kts|java|m|mm|tsx|jsx)$/.test(f)), []);
});

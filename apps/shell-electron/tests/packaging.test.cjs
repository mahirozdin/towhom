// SPDX-License-Identifier: AGPL-3.0-only
// P16.07 acceptance (unit): the desktop target matrix (packaging/targets.cjs) agrees with the updater, and the
// staging script (packaging/stage.cjs) assembles a bundled, reproducible app from the one client build.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { TARGETS, DECISIONS } = require('../packaging/targets.cjs');
const { stageApp } = require('../packaging/stage.cjs');
const u = require('../src/updater.cjs');

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'towhom-stage-'));

test('targets: macOS ships arm64 and x64 separately, Linux AppImage + deb, Windows NSIS, no Flatpak', () => {
  const has = (platform, arch, kind) => TARGETS.some((t) => t.platform === platform && t.arch === arch && t.kind === kind);
  assert.ok(has('darwin', 'arm64', 'zip') && has('darwin', 'x64', 'zip'));
  assert.equal(TARGETS.some((t) => t.arch === 'universal'), false);
  for (const arch of ['x64', 'arm64']) {
    assert.ok(has('linux', arch, 'appimage') && has('linux', arch, 'deb') && has('win32', arch, 'nsis'), arch);
  }
  assert.equal(TARGETS.some((t) => /flatpak/i.test(t.package)), false);
  assert.deepEqual(DECISIONS, { macosArch: 'separate-arm64-and-x64', flatpak: 'evaluated-not-shipped' });
});

test('targets agree with the updater: known kinds, the install mode each kind gets, a signing requirement', () => {
  const envFor = { appimage: { APPIMAGE: '/x' }, deb: {}, zip: {}, nsis: {} };
  for (const t of TARGETS) {
    assert.ok(u.PLATFORMS.includes(t.platform) && u.ARCHES.includes(t.arch) && u.ARTIFACT_KINDS.includes(t.kind), JSON.stringify(t));
    const mode = u.installMode({ platform: t.platform, env: envFor[t.kind] });
    assert.deepEqual(mode, { kind: t.kind, mode: t.update }, JSON.stringify(t));
    assert.ok(t.signing.length > 0);
  }
});

function fixtureBuild() {
  const dist = tmp();
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>ToWhom</title>');
  fs.mkdirSync(path.join(dist, 'assets'));
  fs.writeFileSync(path.join(dist, 'assets', 'index-abc123.js'), 'console.log(1)');
  return dist;
}

function fakeElectronDist() {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'electron'), '#!/bin/sh\n');
  fs.mkdirSync(path.join(d, 'resources'));
  fs.writeFileSync(path.join(d, 'resources', 'default_app.asar'), 'sample app');
  fs.writeFileSync(path.join(d, 'LICENSE'), 'MIT');
  return d;
}

test('staging bundles shell + client build under resources/app, drops the sample app, renames the binary', () => {
  const out = path.join(tmp(), 'linux-x64');
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const key = { id: 'k', publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64') };
  const res = stageApp({
    clientDist: fixtureBuild(), outDir: out, version: '1.3.0', electronDist: fakeElectronDist(), platform: 'linux',
    updateConfig: { feedUrl: 'https://releases.example.org/feed.json', keys: [key] },
  });
  const app = path.join(out, 'resources', 'app');
  assert.equal(res.appDir, app);
  assert.equal(res.binary, path.join(out, 'towhom'));
  assert.ok(fs.existsSync(res.binary));
  assert.equal(fs.existsSync(path.join(out, 'electron')), false);
  assert.equal(fs.existsSync(path.join(out, 'resources', 'default_app.asar')), false);
  for (const f of ['src/main.cjs', 'src/shell.cjs', 'src/preload.cjs', 'src/updater.cjs', 'client-dist/index.html', 'client-dist/assets/index-abc123.js']) {
    assert.ok(fs.existsSync(path.join(app, f)), f);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.3.0');
  assert.equal(pkg.main, 'src/main.cjs');
  assert.equal(pkg.license, 'AGPL-3.0-only');
  assert.equal(pkg.devDependencies, undefined);
  const cfg = JSON.parse(fs.readFileSync(path.join(app, 'update-config.json'), 'utf8'));
  assert.deepEqual(cfg.keys, [key]);
  // The packaged shell finds its bundled build (shell.cjs PACKAGED_DIST = <app>/client-dist).
  assert.ok(fs.existsSync(path.join(app, 'src', '..', 'client-dist', 'index.html')));
  // No test files or fixtures ship.
  assert.equal(fs.existsSync(path.join(app, 'tests')), false);
  const sums = fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8').trim().split('\n');
  const listed = sums.map((l) => l.split('  ')[1]);
  assert.deepEqual(listed, [...listed].sort());
  const [hash, file] = sums.find((l) => l.endsWith('client-dist/index.html')).split('  ');
  assert.equal(hash, crypto.createHash('sha256').update(fs.readFileSync(path.join(app, file))).digest('hex'));
});

test('staging is reproducible: the same inputs give identical SHA256SUMS', () => {
  const build = fixtureBuild();
  const a = path.join(tmp(), 'a');
  const b = path.join(tmp(), 'b');
  stageApp({ clientDist: build, outDir: a, version: '1.3.0' });
  stageApp({ clientDist: build, outDir: b, version: '1.3.0' });
  assert.equal(fs.readFileSync(path.join(a, 'SHA256SUMS'), 'utf8'), fs.readFileSync(path.join(b, 'SHA256SUMS'), 'utf8'));
  assert.equal(fs.existsSync(path.join(a, 'update-config.json')), false, 'no feed configured → no updater');
});

test('staging refuses a missing build, a bad version, an existing output, a bad update config and macOS', () => {
  const build = fixtureBuild();
  assert.throws(() => stageApp({ clientDist: tmp(), outDir: path.join(tmp(), 'o'), version: '1.0.0' }), /not a client build/);
  assert.throws(() => stageApp({ clientDist: build, outDir: path.join(tmp(), 'o'), version: 'latest' }), /semantic version/);
  assert.throws(() => stageApp({ clientDist: build, outDir: tmp(), version: '1.0.0' }), /already exists/);
  assert.throws(
    () => stageApp({ clientDist: build, outDir: path.join(tmp(), 'o'), version: '1.0.0', updateConfig: { feedUrl: 'http://x', keys: [] } }),
    u.UpdateError,
  );
  assert.throws(
    () => stageApp({ clientDist: build, outDir: path.join(tmp(), 'o'), version: '1.0.0', electronDist: fakeElectronDist(), platform: 'darwin' }),
    /signing pipeline/,
  );
});

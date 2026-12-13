// SPDX-License-Identifier: AGPL-3.0-only
// P16.09 acceptance: the shipping Capacitor shell is packaged with the G-09 scripts (P3.03). Its release config clears
// the store-review preflight (store checklist S-03), and the dry-run plans build through the shell's own stage scripts
// (client build, policy, patches, privacy manifest) into the Play AAB plus a release APK, and an iOS archive. Nothing is
// built or signed here: mobile/Apple builds never run in CI (I-18); real runs are P3.04 / MV-03.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..', '..');
const CLI = path.join(REPO, 'spikes/G-09/scripts/sign.mjs');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const CI_VARS = ['CI', 'GITHUB_ACTIONS', 'RUNNER_NAME', 'GITLAB_CI', 'BUILDKITE', 'JENKINS_URL', 'TF_BUILD'];

function dryRun(target, extraEnv = {}) {
  const env = { ...process.env };
  for (const k of CI_VARS) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('TOWHOM_')) delete env[k];
  const r = spawnSync(process.execPath, [CLI, target, '--app', ROOT, '--dry-run', '--json'],
    { env: { ...env, ...extraEnv }, encoding: 'utf8' });
  return r;
}

test('the package scripts run the G-09 CLI on this shell; the stage scripts are the native generator', () => {
  for (const t of ['android', 'ios']) {
    assert.equal(pkg.scripts[`stage:${t}`], `node scripts/native.cjs ${t}`);
    assert.equal(pkg.scripts[`package:${t}`], `node ../../spikes/G-09/scripts/sign.mjs ${t} --app . --out release/${t}`);
  }
  assert.ok(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n').includes('release/'), 'release output is gitignored');
});

test('the release Capacitor config clears the store-review preflight (no blocker, no warning)', () => {
  for (const t of ['android', 'ios']) {
    const r = dryRun(t);
    assert.equal(r.status, 0, r.stderr);
    const { preflight } = JSON.parse(r.stdout);
    assert.deepEqual(preflight.capacitor, [], t);
    assert.deepEqual(preflight.electron, [], `${t}: a mobile-only app is not judged as an Electron app`);
    assert.equal(preflight.blockers, 0);
  }
});

test('android plan: stage script, AAB and APK, unsigned by default; ios plan: stage script and an unsigned archive', () => {
  const a = JSON.parse(dryRun('android').stdout).plans[0];
  assert.equal(a.mode, 'unsigned');
  assert.equal(a.commands[0], 'npm run stage:android');
  assert.ok(a.commands.some((c) => c.endsWith(':app:bundleRelease')));
  assert.ok(a.commands.some((c) => c.endsWith(':app:assembleRelease')));
  assert.ok(a.commands.some((c) => /android-unsigned\.aab$/.test(c)));
  assert.ok(a.commands.some((c) => /android-unsigned\.apk$/.test(c)));
  assert.ok(!a.commands.some((c) => /jarsigner|apksigner/.test(c)));
  const i = JSON.parse(dryRun('ios').stdout).plans[0];
  assert.equal(i.commands[0], 'npm run stage:ios');
  assert.ok(i.commands.some((c) => /xcodebuild .*archive CODE_SIGNING_ALLOWED=NO/.test(c)));
  assert.deepEqual(i.hosts, ['darwin']);
});

test('packaging the shell is refused under CI, dry run included (I-18)', () => {
  const r = dryRun('android', { CI: 'true' });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /never in CI/);
});

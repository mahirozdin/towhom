// SPDX-License-Identifier: AGPL-3.0-only
// The local signing CLI: dry runs for all five targets, refusal under CI, missing credentials, wrong host before
// anything executes, and no secret value on stdout/stderr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '../scripts/sign.mjs');
const REPO = path.resolve(HERE, '../../..');
const SECRET = 'S3cr3t-CLI-ü-密';
const CI_VARS = ['CI', 'GITHUB_ACTIONS', 'RUNNER_NAME', 'GITLAB_CI', 'BUILDKITE', 'JENKINS_URL', 'TF_BUILD'];

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of CI_VARS) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('TOWHOM_')) delete env[k];
  return { ...env, ...extra };
}
const run = (args, extra) => spawnSync(process.execPath, [CLI, ...args], { env: cleanEnv(extra), encoding: 'utf8' });

test('all --dry-run --json: five unsigned plans plus the preflight of the app', () => {
  const r = run(['all', '--dry-run', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.plans.map((p) => p.target).sort(), ['android', 'ios', 'linux', 'macos', 'windows']);
  assert.ok(j.plans.every((p) => p.mode === 'unsigned' && typeof p.hostOk === 'boolean'));
  assert.equal(j.preflight.blockers, 1);
});

test('human dry run prints the commands and says nothing was executed', () => {
  const r = run(['android', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /bundleRelease/);
  assert.match(r.stdout, /dry run: nothing executed/);
});

test('a mobile target is preflighted on its Capacitor config only (P16.09)', () => {
  const j = JSON.parse(run(['android', '--dry-run', '--json']).stdout);
  assert.deepEqual(j.preflight.electron, []);
  assert.deepEqual(j.preflight.capacitor.filter((f) => f.severity === 'blocker').map((f) => f.id), ['cap-webview-debuggable']);
  const d = JSON.parse(run(['linux', '--dry-run', '--json']).stdout);
  assert.deepEqual(d.preflight.capacitor, []);
  assert.equal(d.preflight.blockers, 0);
});

test('CI refuses with exit 3, even a dry run', () => {
  for (const extra of [{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }]) {
    const r = run(['linux', '--dry-run'], extra);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /never in CI/);
  }
});

test('signed dry run without credentials: exit 4 and the variable names', () => {
  const r = run(['macos', '--mode', 'signed', '--dry-run']);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /TOWHOM_MAC_CERT_P12/);
  assert.match(r.stderr, /TOWHOM_ASC_KEY_P8/);
});

test('signed dry run with credentials from outside the repo: exit 0 and no secret printed', () => {
  const t = fs.realpathSync(os.tmpdir());
  const d = fs.mkdtempSync(path.join(t.startsWith(REPO + path.sep) ? '/tmp' : t, 'towhom-g09-cli-'));
  try {
    const ks = path.join(d, 'release.jks');
    fs.writeFileSync(ks, 'not a real keystore');
    const r = run(['android', '--mode', 'signed', '--dry-run', '--json'], {
      TOWHOM_ANDROID_KEYSTORE: ks, TOWHOM_ANDROID_KS_PASSWORD: SECRET,
      TOWHOM_ANDROID_KEY_ALIAS: 'towhom', TOWHOM_ANDROID_KEY_PASSWORD: SECRET,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!(r.stdout + r.stderr).includes(SECRET));
    assert.equal(JSON.parse(r.stdout).plans[0].mode, 'signed');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('executing on the wrong host stops with exit 5 before any step', { skip: process.platform === 'darwin' }, () => {
  const r = run(['ios']);
  assert.equal(r.status, 5);
  assert.match(r.stderr, /needs host darwin/);
  assert.doesNotMatch(r.stdout, /^\$ /m);
});

test('usage errors exit 2', () => {
  assert.equal(run([]).status, 2);
  assert.equal(run(['ipados', '--dry-run']).status, 2);
  assert.equal(run(['linux', '--mode']).status, 2);
  assert.equal(run(['linux', '--bogus']).status, 2);
});

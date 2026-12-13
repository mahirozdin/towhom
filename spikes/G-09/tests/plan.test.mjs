// SPDX-License-Identifier: AGPL-3.0-only
// G-09 signing plans: five packaged targets, unsigned mode with no signing step, signed mode only with every
// credential supplied from outside the repository, refused under any CI marker (I-18), secrets never rendered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGETS, SIGNED_ENV, buildPlan, renderStep, resolveStep, hostOk, ciMarker, PlanError } from '../lib/plan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const APP = path.join(REPO, 'spikes/G-01');
const SECRET = 'S3cr3t-şğİ-密码-value';
const base = { repoRoot: REPO, appDir: APP };

function outsideDir() {
  const t = fs.realpathSync(os.tmpdir());
  const root = t.startsWith(REPO + path.sep) ? '/tmp' : t;
  return fs.mkdtempSync(path.join(root, 'towhom-g09-'));
}

function signedEnv(target, dir) {
  const env = {};
  for (const [name, kind] of Object.entries(SIGNED_ENV[target])) {
    if (kind === 'file') {
      const f = path.join(dir, name.toLowerCase());
      fs.writeFileSync(f, 'not a real key');
      env[name] = f;
    } else env[name] = kind === 'secret' ? SECRET : `id-${name.toLowerCase()}`;
  }
  return env;
}

const text = (plan) => plan.steps.map(renderStep).join('\n');

test('exactly the five packaged targets (web ships as static assets, not signed here)', () => {
  assert.deepEqual([...TARGETS].sort(), ['android', 'ios', 'linux', 'macos', 'windows']);
});

for (const target of ['macos', 'windows', 'linux', 'ios', 'android']) {
  test(`${target}: unsigned plan has no signing step, needs no credential, ends with SHA256SUMS`, () => {
    const plan = buildPlan(target, { ...base, env: {} });
    assert.equal(plan.mode, 'unsigned');
    assert.deepEqual(plan.requiredEnv, []);
    assert.equal(plan.steps.filter((s) => s.signing).length, 0);
    assert.equal(plan.steps.at(-1).id, 'checksums');
    assert.ok(plan.steps.length >= 3);
    for (const s of plan.steps) for (const v of Object.values(s.env || {})) assert.equal(typeof v, 'string');
  });

  test(`${target}: signed plan lists its credentials and has signing and verify steps`, () => {
    const dir = outsideDir();
    try {
      const plan = buildPlan(target, { ...base, mode: 'signed', env: signedEnv(target, dir) });
      assert.deepEqual([...plan.requiredEnv].sort(), Object.keys(SIGNED_ENV[target]).sort());
      assert.ok(plan.steps.some((s) => s.signing), 'a signing step');
      assert.ok(plan.steps.some((s) => s.id.includes('verify')), 'a verification step');
      assert.equal(plan.steps.at(-1).id.startsWith('checksums'), true);
      const out = text(plan) + JSON.stringify(plan);
      assert.ok(!out.includes(SECRET), 'secret value never rendered or kept in the plan');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${target}: signed mode without credentials names every missing variable`, () => {
    assert.throws(() => buildPlan(target, { ...base, mode: 'signed', env: {} }), (e) => {
      assert.ok(e instanceof PlanError);
      assert.equal(e.code, 'MISSING_ENV');
      assert.deepEqual([...e.details].sort(), Object.keys(SIGNED_ENV[target]).sort());
      return true;
    });
  });
}

test('unsigned plans force the tools off their signing paths', () => {
  const mac = text(buildPlan('macos', { ...base, env: {} }));
  assert.match(mac, /electron-builder/);
  assert.match(mac, /-c\.mac\.identity=null/);
  assert.match(mac, /CSC_IDENTITY_AUTO_DISCOVERY=false/);
  assert.doesNotMatch(mac, /notarytool|stapler/);
  const ios = text(buildPlan('ios', { ...base, env: {} }));
  assert.match(ios, /xcodebuild .*archive/);
  assert.match(ios, /CODE_SIGNING_ALLOWED=NO/);
  assert.doesNotMatch(ios, /-exportArchive/);
  const android = text(buildPlan('android', { ...base, env: {} }));
  assert.match(android, /bundleRelease/);
  assert.match(android, /assembleRelease/);
  assert.doesNotMatch(android, /jarsigner|apksigner/);
  assert.doesNotMatch(text(buildPlan('windows', { ...base, env: {} })), /signtool/);
  assert.doesNotMatch(text(buildPlan('linux', { ...base, env: {} })), /gpg/);
});

test('signed plans use the real signing tools and pass passwords by variable name only', () => {
  const dir = outsideDir();
  try {
    const t = (target) => text(buildPlan(target, { ...base, mode: 'signed', env: signedEnv(target, dir) }));
    const mac = t('macos');
    assert.match(mac, /xcrun notarytool submit .* --wait/);
    assert.match(mac, /xcrun stapler staple/);
    assert.match(mac, /codesign --verify --deep --strict/);
    assert.match(t('ios'), /xcodebuild -exportArchive .*-exportOptionsPlist/);
    const android = t('android');
    assert.match(android, /jarsigner .*-storepass:env TOWHOM_ANDROID_KS_PASSWORD/);
    assert.match(android, /jarsigner -verify -strict/);
    assert.match(t('windows'), /signtool verify \/pa/);
    const linux = t('linux');
    assert.match(linux, /gpg .*--detach-sign/);
    assert.match(linux, /SHA256SUMS/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CI markers refuse every mode; false-ish values do not count', () => {
  for (const env of [{ CI: 'true' }, { CI: '1' }, { GITHUB_ACTIONS: 'true' }, { RUNNER_NAME: 'towhom-ci-1' },
    { GITLAB_CI: 'true' }, { BUILDKITE: 'true' }, { JENKINS_URL: 'http://ci' }, { TF_BUILD: 'True' }]) {
    for (const mode of ['unsigned', 'signed']) {
      assert.throws(() => buildPlan('linux', { ...base, mode, env }), (e) => e.code === 'CI', JSON.stringify(env));
    }
  }
  for (const env of [{ CI: 'false' }, { CI: '0' }, { CI: '' }, {}]) {
    assert.equal(ciMarker(env), null, JSON.stringify(env));
    assert.equal(buildPlan('linux', { ...base, env }).mode, 'unsigned');
  }
});

test('signed mode refuses key material inside the repository, relative paths and missing files', () => {
  const dir = outsideDir();
  try {
    const env = signedEnv('android', dir);
    const inside = path.join(REPO, 'spikes/G-09/package.json');
    assert.throws(() => buildPlan('android', { ...base, mode: 'signed', env: { ...env, TOWHOM_ANDROID_KEYSTORE: inside } }),
      (e) => e.code === 'SECRET_IN_REPO' && e.details.includes('TOWHOM_ANDROID_KEYSTORE'));
    const link = path.join(dir, 'link.jks');
    fs.symlinkSync(inside, link);
    assert.throws(() => buildPlan('android', { ...base, mode: 'signed', env: { ...env, TOWHOM_ANDROID_KEYSTORE: link } }),
      (e) => e.code === 'SECRET_IN_REPO', 'a symlink into the repo is still inside');
    assert.throws(() => buildPlan('android', { ...base, mode: 'signed', env: { ...env, TOWHOM_ANDROID_KEYSTORE: 'keys/release.jks' } }),
      (e) => e.code === 'SECRET_PATH_NOT_ABSOLUTE');
    assert.throws(() => buildPlan('android', { ...base, mode: 'signed', env: { ...env, TOWHOM_ANDROID_KEYSTORE: path.join(dir, 'nope.jks') } }),
      (e) => e.code === 'SECRET_FILE_MISSING');
    assert.throws(() => buildPlan('android', { ...base, mode: 'signed', env: { ...env, TOWHOM_ANDROID_KS_PASSWORD: '   ' } }),
      (e) => e.code === 'MISSING_ENV' && e.details.includes('TOWHOM_ANDROID_KS_PASSWORD'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unknown target or mode is refused', () => {
  assert.throws(() => buildPlan('ipados', { ...base, env: {} }), (e) => e.code === 'UNKNOWN_TARGET');
  assert.throws(() => buildPlan('web', { ...base, env: {} }), (e) => e.code === 'UNKNOWN_TARGET');
  assert.throws(() => buildPlan('linux', { ...base, mode: 'adhoc', env: {} }), (e) => e.code === 'BAD_MODE');
});

test('host rules: Apple targets only on macOS, Windows only on Windows, Android on Linux or macOS', () => {
  const p = (t) => buildPlan(t, { ...base, env: {} });
  assert.equal(hostOk(p('macos'), 'linux'), false);
  assert.equal(hostOk(p('macos'), 'darwin'), true);
  assert.equal(hostOk(p('ios'), 'win32'), false);
  assert.equal(hostOk(p('ios'), 'darwin'), true);
  assert.equal(hostOk(p('windows'), 'linux'), false);
  assert.equal(hostOk(p('windows'), 'win32'), true);
  assert.equal(hostOk(p('linux'), 'linux'), true);
  assert.equal(hostOk(p('linux'), 'darwin'), false);
  assert.equal(hostOk(p('android'), 'linux'), true);
  assert.equal(hostOk(p('android'), 'darwin'), true);
});

test('resolveStep substitutes variables only at run time and fails on a missing one', () => {
  const dir = outsideDir();
  try {
    const env = signedEnv('android', dir);
    const plan = buildPlan('android', { ...base, mode: 'signed', env });
    const sign = plan.steps.find((s) => s.signing);
    const r = resolveStep(sign, env);
    assert.ok(r.argv.includes(env.TOWHOM_ANDROID_KEYSTORE));
    assert.ok(!r.argv.includes(SECRET), 'passwords stay in the environment, not argv');
    assert.equal(r.env.TOWHOM_ANDROID_KS_PASSWORD, SECRET);
    const { TOWHOM_ANDROID_KEYSTORE, ...rest } = env;
    assert.throws(() => resolveStep(sign, rest), /TOWHOM_ANDROID_KEYSTORE/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('android ships the Play AAB and a release APK; the APK gets an APK signature, not a JAR one (P16.09)', () => {
  const unsigned = buildPlan('android', { ...base, env: {} });
  const ids = unsigned.steps.map((s) => s.id);
  assert.deepEqual(ids, ['build', 'cap-sync', 'bundle', 'apk', 'collect', 'collect-apk', 'checksums']);
  assert.match(text(unsigned), /app-release-unsigned\.apk .*android-unsigned\.apk/);
  assert.deepEqual(unsigned.steps.at(-1).run.slice(2), ['*.aab', '*.apk']);
  const dir = outsideDir();
  try {
    const env = signedEnv('android', dir);
    const plan = buildPlan('android', { ...base, mode: 'signed', env });
    const t = text(plan);
    assert.match(t, /zipalign -p -f 4 \S*app-release-unsigned\.apk \S*app-release-aligned\.apk/);
    assert.match(t, /apksigner sign --ks \$TOWHOM_ANDROID_KEYSTORE --ks-key-alias \$TOWHOM_ANDROID_KEY_ALIAS --ks-pass env:TOWHOM_ANDROID_KS_PASSWORD --key-pass env:TOWHOM_ANDROID_KEY_PASSWORD --out \S*ToWhom-0\.0\.0-android\.apk/);
    assert.match(t, /apksigner verify --verbose \S*android\.apk/);
    const order = plan.steps.map((s) => s.id);
    assert.ok(order.indexOf('align-apk') < order.indexOf('sign-apk') && order.indexOf('sign-apk') < order.indexOf('verify-apk'));
    const sign = plan.steps.find((s) => s.id === 'sign-apk');
    const r = resolveStep(sign, env);
    assert.ok(!r.argv.includes(SECRET), 'APK passwords stay in the environment');
    assert.equal(r.env.TOWHOM_ANDROID_KEY_PASSWORD, SECRET);
    assert.ok(!(t + JSON.stringify(plan)).includes(SECRET));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an app that defines stage:<target> is built with it; others with npm run build (P16.09)', () => {
  const dir = outsideDir();
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.2.3', scripts: { build: 'x', 'stage:android': 'y' } }));
    const android = buildPlan('android', { repoRoot: REPO, appDir: dir, env: {} });
    assert.deepEqual(android.steps[0].run, ['npm', 'run', 'stage:android']);
    assert.equal(android.version, '1.2.3');
    assert.deepEqual(buildPlan('ios', { repoRoot: REPO, appDir: dir, env: {} }).steps[0].run, ['npm', 'run', 'build']);
    fs.writeFileSync(path.join(dir, 'package.json'), '{ not json');
    const broken = buildPlan('android', { repoRoot: REPO, appDir: dir, env: {} });
    assert.deepEqual(broken.steps[0].run, ['npm', 'run', 'build']);
    assert.equal(broken.version, '0.0.0');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

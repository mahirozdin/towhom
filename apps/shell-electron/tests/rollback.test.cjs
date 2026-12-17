// SPDX-License-Identifier: AGPL-3.0-only
// P16.07 acceptance (unit): update rollback (src/rollback.cjs) and the shell's update lifecycle
// (src/updateLifecycle.cjs) on a real temporary directory: install → trial → healthy, install → failed trials →
// rollback to the kept AppImage, the failed version never offered again, the official feed gate (I-12).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const r = require('../src/rollback.cjs');
const u = require('../src/updater.cjs');
const { startUpdateLifecycle, readUpdateConfig } = require('../src/updateLifecycle.cjs');

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'towhom-update-'));
const empty = () => r.loadState(fs, tmp());

test('install → trial launches → healthy keeps the update', () => {
  let s = r.recordInstalled(empty(), { from: '1.2.0', to: '1.3.0', backup: '/x.previous' });
  let l = r.onLaunch(s, '1.3.0');
  assert.equal(l.decision, 'trial');
  s = r.markHealthy(l.state, '1.3.0');
  assert.equal(s.pending, null);
  assert.equal(r.onLaunch(s, '1.3.0').decision, 'normal');
});

test('a version that never becomes healthy is rolled back after MAX_TRIAL_LAUNCHES and remembered', () => {
  let s = r.recordInstalled(empty(), { from: '1.2.0', to: '1.3.0', backup: '/x.previous' });
  for (let i = 0; i < r.MAX_TRIAL_LAUNCHES; i += 1) {
    const l = r.onLaunch(s, '1.3.0');
    assert.equal(l.decision, 'trial', `launch ${i + 1}`);
    s = l.state;
  }
  const l = r.onLaunch(s, '1.3.0');
  assert.equal(l.decision, 'rollback');
  s = r.recordRolledBack(l.state);
  assert.deepEqual(s.badVersions, ['1.3.0']);
  assert.equal(s.pending, null);
  // markHealthy for another version does not end a trial; an update that did not take is forgotten.
  const other = r.recordInstalled(empty(), { from: '1.2.0', to: '1.3.0' });
  assert.equal(r.markHealthy(other, '1.2.0'), other);
  assert.equal(r.onLaunch(other, '1.2.0').decision, 'stale');
  assert.throws(() => r.recordInstalled(empty(), { from: '1.3.0', to: '1.2.0' }), /newer/);
});

test('state survives restarts; a corrupt state file never blocks a launch', () => {
  const dir = tmp();
  const s = r.recordInstalled(r.loadState(fs, dir), { from: '1.2.0', to: '1.3.0', backup: '/b' });
  r.saveState(fs, dir, s);
  assert.deepEqual(r.loadState(fs, dir), s);
  assert.equal(fs.existsSync(path.join(dir, `${r.STATE_FILE}.tmp`)), false);
  fs.writeFileSync(path.join(dir, r.STATE_FILE), '{not json');
  assert.equal(r.loadState(fs, dir).pending, null);
});

test('AppImage install keeps the previous file; rollback restores it byte for byte', () => {
  const dir = tmp();
  const target = path.join(dir, 'ToWhom.AppImage');
  fs.writeFileSync(target, 'v1.2.0');
  fs.writeFileSync(`${target}.download`, 'v1.3.0');
  const backup = r.installAppImage(fs, { target, downloaded: `${target}.download` });
  assert.equal(fs.readFileSync(target, 'utf8'), 'v1.3.0');
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  r.rollbackAppImage(fs, { target, backup });
  assert.equal(fs.readFileSync(target, 'utf8'), 'v1.2.0');
  assert.throws(() => r.rollbackAppImage(fs, { target, backup }), /no previous/);
  assert.throws(() => r.installAppImage(fs, { target, downloaded: path.join(tmp(), 'x') }), /next to the AppImage/);
});

// ── the lifecycle as shell.cjs runs it ────────────────────────────────────────────────────────────────────────

function release(version, bytes, keys) {
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const m = {
    schema: 1, product: 'towhom-desktop', channel: 'stable', version, rolloutPercent: 100,
    artifacts: [{ platform: 'linux', arch: 'x64', kind: 'appimage', url: `https://releases.example.org/${version}.AppImage`, sha256, size: bytes.length }],
  };
  return u.signFeed(Buffer.from(JSON.stringify(m)), keys);
}

function setup({ official = false, artifactBytes } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
  const config = u.parseUpdateConfig({ feedUrl: 'https://releases.example.org/feed.json', official, keys: [{ id: 'k', publicKey: pub }] });
  const good = Buffer.from('AppImage 1.3.0');
  let feed = release('1.3.0', good, [{ id: 'k', privateKey }]);
  let artifact = artifactBytes || good;
  const publish = (version, bytes) => {
    feed = release(version, bytes, [{ id: 'k', privateKey }]);
    artifact = bytes;
  };
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (url.endsWith('feed.json')) return { ok: true, status: 200, text: async () => JSON.stringify(feed) };
    const body = artifact;
    return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) };
  };
  const dir = tmp();
  const bin = tmp();
  const target = path.join(bin, 'ToWhom.AppImage');
  fs.writeFileSync(target, 'AppImage 1.2.0');
  const start = (version) => startUpdateLifecycle({
    fs, dir, config, version, platform: 'linux', arch: 'x64', env: { APPIMAGE: target }, flatpakInfo: false, fetch,
    randomBytes: crypto.randomBytes,
  });
  return { start, target, calls, dir, publish };
}

test('lifecycle: verified install, trial, healthy — no rollback', async () => {
  const { start, target } = setup();
  const first = start('1.2.0');
  assert.equal(first.decision, 'normal');
  const got = await first.check({ serverOfficial: false });
  assert.equal(got.installed, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'AppImage 1.3.0');
  const next = start('1.3.0');
  assert.equal(next.decision, 'trial');
  next.ready();
  assert.equal(start('1.3.0').decision, 'normal');
});

test('lifecycle: a crashing update rolls back to the kept AppImage and is not offered again', async () => {
  const { start, target } = setup();
  await start('1.2.0').check({ serverOfficial: false });
  for (let i = 0; i < r.MAX_TRIAL_LAUNCHES; i += 1) assert.equal(start('1.3.0').decision, 'trial'); // never ready()
  const l = start('1.3.0');
  assert.equal(l.decision, 'rollback');
  assert.equal(l.relaunchPath, target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'AppImage 1.2.0');
  const back = start('1.2.0');
  assert.equal(back.decision, 'normal');
  const again = await back.check({ serverOfficial: false });
  assert.equal(again.reason, 'rolled-back');
  assert.equal(again.installed, false);
});

test('lifecycle: a second check after an install never overwrites the kept AppImage (P16.14)', async () => {
  const { start, target, calls, publish } = setup();
  const running = start('1.2.0');
  assert.equal((await running.check({ serverOfficial: false })).installed, true);
  const downloads = calls.filter((c) => c.endsWith('.AppImage')).length;
  const again = await running.check({ serverOfficial: false }); // same process, update not yet launched
  assert.equal(again.installed, false);
  assert.equal(again.reason, 'update-pending');
  assert.equal(calls.filter((c) => c.endsWith('.AppImage')).length, downloads, 'no second download');
  assert.equal(fs.readFileSync(`${target}.previous`, 'utf8'), 'AppImage 1.2.0');
  // the update on trial does not install a newer release over its own rollback target either
  publish('1.4.0', Buffer.from('AppImage 1.4.0'));
  const trial = start('1.3.0');
  assert.equal(trial.decision, 'trial');
  const onTrial = await trial.check({ serverOfficial: false });
  assert.equal(onTrial.update.version, '1.4.0');
  assert.equal(onTrial.installed, false);
  assert.equal(onTrial.reason, 'update-pending');
  assert.equal(fs.readFileSync(target, 'utf8'), 'AppImage 1.3.0');
  assert.equal(fs.readFileSync(`${target}.previous`, 'utf8'), 'AppImage 1.2.0');
  // the crash still rolls back to the build that worked
  assert.equal(start('1.3.0').decision, 'trial');
  const l = start('1.3.0');
  assert.equal(l.decision, 'rollback');
  assert.equal(fs.readFileSync(target, 'utf8'), 'AppImage 1.2.0');
});

test('lifecycle: once the update is healthy the next release installs and keeps the healthy build (P16.14)', async () => {
  const { start, target, publish } = setup();
  await start('1.2.0').check({ serverOfficial: false });
  const healthy = start('1.3.0');
  healthy.ready();
  publish('1.4.0', Buffer.from('AppImage 1.4.0'));
  assert.equal((await healthy.check({ serverOfficial: false })).installed, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'AppImage 1.4.0');
  assert.equal(fs.readFileSync(`${target}.previous`, 'utf8'), 'AppImage 1.3.0');
});

test('lifecycle: a download that does not match the signed hash is never installed', async () => {
  const { start, target } = setup({ artifactBytes: Buffer.from('AppImage 6.6.6') });
  await assert.rejects(start('1.2.0').check({ serverOfficial: false }), /size|SHA-256/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'AppImage 1.2.0');
  assert.equal(start('1.2.0').decision, 'normal');
});

test('lifecycle: the official feed is not called with a custom server address (I-12)', async () => {
  const { start, calls } = setup({ official: true });
  const got = await start('1.2.0').check({ serverOfficial: false });
  assert.equal(got.reason, 'feed-not-allowed');
  assert.deepEqual(calls, []);
});

test('readUpdateConfig: none without a file, refused when invalid', () => {
  const dir = tmp();
  assert.equal(readUpdateConfig(fs, dir), null);
  fs.writeFileSync(path.join(dir, 'update-config.json'), JSON.stringify({ feedUrl: 'http://x', keys: [] }));
  assert.throws(() => readUpdateConfig(fs, dir), u.UpdateError);
});

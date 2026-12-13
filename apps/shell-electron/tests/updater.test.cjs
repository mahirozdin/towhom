// SPDX-License-Identifier: AGPL-3.0-only
// P16.07 acceptance (unit): signed auto-update metadata (src/updater.cjs) — signature, key rotation, tampering,
// downgrade refusal, staged rollout, artifact integrity and the I-12 feed gate.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const u = require('../src/updater.cjs');

function keypair(id) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
  return { id, privateKey, pub: { id, publicKey: raw } };
}

const BYTES = Buffer.from('linux appimage build 1.3.0');
const SHA = crypto.createHash('sha256').update(BYTES).digest('hex');

function manifest(over = {}) {
  return {
    schema: 1,
    product: 'towhom-desktop',
    channel: 'stable',
    version: '1.3.0',
    releasedAt: '2026-12-13T00:00:00Z',
    rolloutPercent: 100,
    artifacts: [
      { platform: 'linux', arch: 'x64', kind: 'appimage', url: 'https://releases.example.org/ToWhom-1.3.0.AppImage', sha256: SHA, size: BYTES.length },
      { platform: 'darwin', arch: 'arm64', kind: 'zip', url: 'https://releases.example.org/ToWhom-1.3.0-arm64.zip', sha256: SHA, size: BYTES.length },
    ],
    ...over,
  };
}
const feedOf = (m, keys) => u.signFeed(Buffer.from(JSON.stringify(m)), keys);
const INSTALL = { currentVersion: '1.2.0', platform: 'linux', arch: 'x64', kind: 'appimage', channel: 'stable', installId: 'a'.repeat(32) };

test('versions compare by semantic-version precedence', () => {
  assert.equal(u.compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(u.compareVersions('1.2.0', '1.2.0'), 0);
  assert.equal(u.compareVersions('1.2.0-beta.2', '1.2.0'), -1);
  assert.equal(u.compareVersions('1.2.0-beta.10', '1.2.0-beta.2'), 1);
  assert.equal(u.compareVersions('1.2.0-alpha', '1.2.0-beta'), -1);
  assert.equal(u.compareVersions('2.0.0', '10.0.0'), -1);
  for (const bad of ['1.2', 'v1.2.3', '01.2.3', '', null, '1.2.3.4']) assert.throws(() => u.compareVersions(bad, '1.0.0'), u.UpdateError);
});

test('a manifest signed by a trusted key verifies; key rotation accepts either configured key', () => {
  const k1 = keypair('2026-a');
  const k2 = keypair('2027-a');
  const m = manifest();
  assert.equal(u.verifyFeed(feedOf(m, [k1]), [k1.pub]).version, '1.3.0');
  // The feed signed with the new key only; a build that trusts both still verifies it.
  assert.equal(u.verifyFeed(feedOf(m, [k2]), [k1.pub, k2.pub]).version, '1.3.0');
  // Signed by both while rotating; an old build that trusts only the old key verifies too.
  assert.equal(u.verifyFeed(feedOf(m, [k2, k1]), [k1.pub]).version, '1.3.0');
});

test('tampered, unsigned, wrongly signed or malformed feeds are refused', () => {
  const k = keypair('k');
  const stranger = keypair('k'); // same key id, different key
  const feed = feedOf(manifest(), [k]);
  const tampered = { ...feed, manifest: Buffer.from(JSON.stringify(manifest({ version: '9.9.9' }))).toString('base64') };
  assert.throws(() => u.verifyFeed(tampered, [k.pub]), /no valid signature/);
  assert.throws(() => u.verifyFeed({ ...feed, signatures: [] }, [k.pub]), /no valid signature/);
  assert.throws(() => u.verifyFeed(feedOf(manifest(), [stranger]), [k.pub]), /no valid signature/);
  assert.throws(() => u.verifyFeed({ ...feed, signatures: [{ keyId: 'k', sig: 'AAAA' }] }, [k.pub]), /no valid signature/);
  assert.throws(() => u.verifyFeed({ manifest: feed.manifest }, [k.pub]), /not a signed manifest/);
  assert.throws(() => u.verifyFeed(null, [k.pub]), /not a signed manifest/);
  // Validly signed but invalid content is still refused.
  for (const bad of [
    manifest({ product: 'other' }), manifest({ schema: 2 }), manifest({ version: 'latest' }), manifest({ channel: 'nightly' }),
    manifest({ rolloutPercent: 101 }), manifest({ artifacts: [] }),
    manifest({ artifacts: [{ ...manifest().artifacts[0], url: 'http://releases.example.org/x' }] }),
    manifest({ artifacts: [{ ...manifest().artifacts[0], sha256: 'ABC' }] }),
    manifest({ artifacts: [{ ...manifest().artifacts[0], size: 0 }] }),
    manifest({ artifacts: [manifest().artifacts[0], manifest().artifacts[0]] }),
  ]) {
    assert.throws(() => u.verifyFeed(feedOf(bad, [k]), [k.pub]), u.UpdateError, JSON.stringify(bad).slice(0, 80));
  }
});

test('the update configuration needs an https feed and at least one valid public key', () => {
  const k = keypair('k');
  const ok = u.parseUpdateConfig({ feedUrl: 'https://releases.example.org/feed.json', keys: [k.pub] });
  assert.equal(ok.channel, 'stable');
  assert.equal(ok.official, false);
  for (const bad of [
    null, {}, { feedUrl: 'http://releases.example.org/f', keys: [k.pub] },
    { feedUrl: 'https://u:p@releases.example.org/f', keys: [k.pub] },
    { feedUrl: 'https://releases.example.org/f', keys: [] },
    { feedUrl: 'https://releases.example.org/f', keys: [{ id: 'k', publicKey: 'c2hvcnQ=' }] },
    { feedUrl: 'https://releases.example.org/f', keys: [k.pub, k.pub] },
    { feedUrl: 'https://releases.example.org/f', keys: [k.pub], channel: 'nightly' },
    { feedUrl: 'https://releases.example.org/f', keys: [k.pub], official: 'yes' },
  ]) {
    assert.throws(() => u.parseUpdateConfig(bad), u.UpdateError, JSON.stringify(bad));
  }
});

test('selection: only newer, same channel, own platform/arch/kind, never a rolled-back version', () => {
  const m = u.validateManifest(manifest());
  const got = u.selectUpdate(m, INSTALL);
  assert.equal(got.update.version, '1.3.0');
  assert.equal(got.update.artifact.kind, 'appimage');
  assert.equal(got.update.required, false);
  assert.equal(u.selectUpdate(m, { ...INSTALL, currentVersion: '1.3.0' }).reason, 'not-newer');
  // A feed that offers an older version is never a downgrade path (rollback is local only).
  assert.equal(u.selectUpdate(m, { ...INSTALL, currentVersion: '2.0.0' }).reason, 'not-newer');
  assert.equal(u.selectUpdate(m, { ...INSTALL, channel: 'beta' }).reason, 'channel');
  assert.equal(u.selectUpdate(m, { ...INSTALL, arch: 'arm64' }).reason, 'no-artifact');
  assert.equal(u.selectUpdate(m, { ...INSTALL, kind: 'deb' }).reason, 'no-artifact');
  assert.equal(u.selectUpdate(m, { ...INSTALL, badVersions: ['1.3.0'] }).reason, 'rolled-back');
});

test('staged rollout: deterministic bucket, share follows rolloutPercent, minimumVersion overrides it', () => {
  assert.equal(u.rolloutBucket('x', '1.3.0'), u.rolloutBucket('x', '1.3.0'));
  const ids = Array.from({ length: 2000 }, (_, i) => crypto.createHash('md5').update(String(i)).digest('hex'));
  const m = u.validateManifest(manifest({ rolloutPercent: 25 }));
  const offered = ids.filter((installId) => u.selectUpdate(m, { ...INSTALL, installId }).update).length;
  assert.ok(offered > 2000 * 0.2 && offered < 2000 * 0.3, `25% rollout offered to ${offered}/2000`);
  const none = u.validateManifest(manifest({ rolloutPercent: 0 }));
  assert.equal(ids.filter((installId) => u.selectUpdate(none, { ...INSTALL, installId }).update).length, 0);
  // Below the minimum version the update is required for everybody, rollout or not.
  const forced = u.validateManifest(manifest({ rolloutPercent: 0, minimumVersion: '1.2.5' }));
  const r = u.selectUpdate(forced, INSTALL);
  assert.equal(r.update.required, true);
  assert.equal(u.selectUpdate(forced, { ...INSTALL, currentVersion: '1.2.5' }).reason, 'rollout');
});

test('an artifact is used only when size and SHA-256 match the signed manifest', () => {
  const a = u.validateManifest(manifest()).artifacts[0];
  assert.deepEqual(u.verifyArtifact(BYTES, a), BYTES);
  assert.throws(() => u.verifyArtifact(Buffer.from('linux appimage build 1.3.1'), a), /SHA-256/);
  assert.throws(() => u.verifyArtifact(Buffer.concat([BYTES, Buffer.from('x')]), a), /size/);
  assert.throws(() => u.verifyArtifact(Buffer.alloc(0), a), /size/);
});

test('install modes: AppImage self-installs; deb, Flatpak, macOS and Windows never replace themselves', () => {
  assert.deepEqual(u.installMode({ platform: 'linux', env: { APPIMAGE: '/home/u/ToWhom.AppImage' } }), { kind: 'appimage', mode: 'self' });
  assert.deepEqual(u.installMode({ platform: 'linux', env: {} }), { kind: 'deb', mode: 'notify' });
  assert.equal(u.installMode({ platform: 'linux', env: { FLATPAK_ID: 'app.towhom', APPIMAGE: '/x' } }).mode, 'none');
  assert.equal(u.installMode({ platform: 'linux', env: {}, flatpakInfo: true }).mode, 'none');
  assert.deepEqual(u.installMode({ platform: 'darwin' }), { kind: 'zip', mode: 'notify' });
  assert.deepEqual(u.installMode({ platform: 'win32' }), { kind: 'nsis', mode: 'notify' });
});

test('I-12: the official feed is never called while the server is a custom address', async () => {
  const k = keypair('k');
  const official = u.parseUpdateConfig({ feedUrl: 'https://releases.example.org/feed.json', keys: [k.pub], official: true });
  const own = u.parseUpdateConfig({ feedUrl: 'https://updates.selfhost.example/feed.json', keys: [k.pub] });
  assert.equal(u.feedAllowed(official, { serverOfficial: false }), false);
  assert.equal(u.feedAllowed(official, { serverOfficial: undefined }), false);
  assert.equal(u.feedAllowed(official, { serverOfficial: true }), true);
  assert.equal(u.feedAllowed(own, { serverOfficial: false }), true);
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(feedOf(manifest(), [k])) };
  };
  const refused = await u.checkForUpdate({ fetch, config: official, serverOfficial: false, ...INSTALL });
  assert.equal(refused.reason, 'feed-not-allowed');
  assert.deepEqual(calls, []);
  const got = await u.checkForUpdate({ fetch, config: own, serverOfficial: false, ...INSTALL });
  assert.equal(got.update.version, '1.3.0');
  assert.deepEqual(calls, ['https://updates.selfhost.example/feed.json']);
});

test('checkForUpdate refuses a feed that fails, is not JSON or is signed by an unknown key', async () => {
  const k = keypair('k');
  const other = keypair('other');
  const config = u.parseUpdateConfig({ feedUrl: 'https://releases.example.org/feed.json', keys: [k.pub] });
  const answer = (status, body) => async () => ({ ok: status === 200, status, text: async () => body });
  await assert.rejects(u.checkForUpdate({ fetch: answer(500, ''), config, ...INSTALL }), /answered 500/);
  await assert.rejects(u.checkForUpdate({ fetch: answer(200, '<html>'), config, ...INSTALL }), /not JSON/);
  await assert.rejects(
    u.checkForUpdate({ fetch: answer(200, JSON.stringify(feedOf(manifest(), [other]))), config, ...INSTALL }),
    /no valid signature/,
  );
});

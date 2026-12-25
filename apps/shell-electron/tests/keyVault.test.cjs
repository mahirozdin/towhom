// SPDX-License-Identifier: AGPL-3.0-only
// P6.08 acceptance (unit): the safeStorage key wrap (src/keyVault.cjs, ADR-0002 key lifecycle).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createKeyVault, MATERIAL_BYTES } = require('../src/keyVault.cjs');

const PROFILE = 'p-' + 'ab'.repeat(16);
const OTHER = 'p-' + 'cd'.repeat(16);

/** A stand-in for Electron safeStorage: AES-GCM under a key only the "OS" knows. */
function fakeSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  const osKey = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString(s) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', osKey, iv);
      const ct = Buffer.concat([c.update(s, 'utf8'), c.final()]);
      return Buffer.concat([Buffer.from('v10'), iv, c.getAuthTag(), ct]);
    },
    decryptString(buf) {
      if (buf.subarray(0, 3).toString() !== 'v10') throw new Error('not wrapped');
      const d = crypto.createDecipheriv('aes-256-gcm', osKey, buf.subarray(3, 15));
      d.setAuthTag(buf.subarray(15, 31));
      return Buffer.concat([d.update(buf.subarray(31)), d.final()]).toString('utf8');
    },
  };
}

function tmp() {
  const base = process.env.TMPDIR || os.tmpdir();
  return fs.mkdtempSync(path.join(base, 'towhom-vault-'));
}
const vaultIn = (dir, opts, platform = 'linux') =>
  createKeyVault({ safeStorage: fakeSafeStorage(opts), dir, fs, randomBytes: crypto.randomBytes, platform });

test('create → load returns the same 64 bytes; the file holds them only wrapped (0600)', async () => {
  const dir = tmp();
  try {
    const v = vaultIn(dir);
    assert.deepEqual(v.status(), { available: true, backend: 'gnome_libsecret' });
    assert.equal(await v.load(PROFILE), null);
    const m = await v.create(PROFILE);
    assert.equal(m.length, MATERIAL_BYTES);
    assert.deepEqual(await v.load(PROFILE), m);
    const file = path.join(dir, 'local-keys', `${PROFILE}.key`);
    const raw = fs.readFileSync(file);
    const buf = Buffer.from(m);
    for (const needle of [buf, Buffer.from(buf.toString('base64')), Buffer.from(buf.toString('hex')), buf.subarray(0, 16)]) {
      assert.equal(raw.includes(needle), false, 'key material in the clear on disk');
    }
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(path.join(dir, 'local-keys')).length, 1, 'no temp file left behind');
    // Profiles are separate; a new create replaces the material.
    assert.equal(await v.load(OTHER), null);
    const m2 = await v.create(PROFILE);
    assert.notDeepEqual(m2, m);
    assert.deepEqual(await v.load(PROFILE), m2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the session key name (P20.03: p- + 32 hex of SHA-256 over session|<length>:<instanceId>) is accepted beside a profile', async () => {
  const dir = tmp();
  try {
    const v = vaultIn(dir);
    const instance = 'https://mail.example.org';
    const name = `p-${crypto.createHash('sha256').update(`session|${instance.length}:${instance}`).digest('hex').slice(0, 32)}`;
    const session = await v.create(name);
    const profile = await v.create(PROFILE);
    assert.deepEqual(await v.load(name), session);
    await v.drop(name);
    assert.equal(await v.load(name), null);
    assert.deepEqual(await v.load(PROFILE), profile, 'the mail profile keeps its key');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drop is a crypto-erase: the material is gone; dropping twice is fine', async () => {
  const dir = tmp();
  try {
    const v = vaultIn(dir);
    await v.create(PROFILE);
    await v.drop(PROFILE);
    assert.equal(await v.load(PROFILE), null);
    await v.drop(PROFILE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('material wrapped by another OS key, or a damaged file, reads as missing (cache rebuilt)', async () => {
  const dir = tmp();
  try {
    await vaultIn(dir).create(PROFILE);
    assert.equal(await vaultIn(dir).load(PROFILE), null, 'another OS key must not unwrap');
    const v = vaultIn(dir);
    await v.create(PROFILE);
    const file = path.join(dir, 'local-keys', `${PROFILE}.key`);
    const raw = fs.readFileSync(file);
    raw[raw.length - 1] ^= 1;
    fs.writeFileSync(file, raw);
    assert.equal(await v.load(PROFILE), null);
    fs.writeFileSync(file, '');
    assert.equal(await v.load(PROFILE), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no OS protection (unavailable, basic_text, unknown): status says so and nothing is stored', async () => {
  for (const opts of [{ available: false }, { backend: 'basic_text' }, { backend: 'unknown' }]) {
    const dir = tmp();
    try {
      const v = vaultIn(dir, opts);
      assert.equal(v.status().available, false, JSON.stringify(opts));
      await assert.rejects(v.create(PROFILE), /not available/);
      await assert.rejects(v.load(PROFILE), /not available/);
      assert.equal(fs.existsSync(path.join(dir, 'local-keys')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.deepEqual(vaultIn('/nonexistent', {}, 'darwin').status(), { available: true, backend: 'keychain' });
  assert.deepEqual(vaultIn('/nonexistent', {}, 'win32').status(), { available: true, backend: 'dpapi' });
});

test('profile names are checked: no path ever leaves the key directory', async () => {
  const dir = tmp();
  try {
    const v = vaultIn(dir);
    for (const bad of ['../../etc/passwd', 'p-../../x', 'p-XYZ', '', 'p-' + 'a'.repeat(31), 'p-' + 'A'.repeat(32), null]) {
      await assert.rejects(v.create(bad), /invalid profile/, String(bad));
      await assert.rejects(v.load(bad), /invalid profile/, String(bad));
      await assert.rejects(v.drop(bad), /invalid profile/, String(bad));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

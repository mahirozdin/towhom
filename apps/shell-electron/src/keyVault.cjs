// SPDX-License-Identifier: AGPL-3.0-only
// The Electron key wrap of ADR-0002 (key lifecycle per surface): the local profile's key material (AES-GCM-256 key +
// HMAC-SHA-256 key, 64 random bytes) is generated here, in the main process, wrapped with Electron `safeStorage`
// (Keychain / DPAPI / libsecret, kwallet) and written to <userData>/local-keys/<profile>.key (0600, atomic rename).
// The renderer receives the raw material once per open and imports it as non-extractable WebCrypto keys
// (apps/client/src/platform/electron.ts); the file on disk never holds the material in the clear.
// When safeStorage is unavailable, or on Linux reports `basic_text` (a hard-coded password, i.e. no protection) or
// `unknown`, the vault says so (status().available = false) and refuses to store keys: the client then uses the
// IndexedDB baseline and tells the user, instead of pretending OS protection exists.
// Dependencies are injected (safeStorage, fs, randomBytes) so tests/keyVault.test.cjs runs without Electron.
'use strict';
const path = require('node:path');
const { PROFILE_RE } = require('./ipc.cjs');

const MATERIAL_BYTES = 64;
const UNPROTECTED_BACKENDS = new Set(['basic_text', 'unknown']);

class VaultError extends Error {
  constructor(message) {
    super(`key vault: ${message}`);
    this.name = 'VaultError';
  }
}

function createKeyVault({ safeStorage, dir, fs, randomBytes, platform = process.platform }) {
  const keyDir = path.join(dir, 'local-keys');

  const backend = () => {
    if (platform === 'darwin') return 'keychain';
    if (platform === 'win32') return 'dpapi';
    if (typeof safeStorage.getSelectedStorageBackend === 'function') return safeStorage.getSelectedStorageBackend();
    return 'unknown';
  };

  const status = () => {
    let available = false;
    try {
      available = safeStorage.isEncryptionAvailable() === true;
    } catch {
      available = false;
    }
    const b = available ? backend() : 'none';
    return { available: available && !UNPROTECTED_BACKENDS.has(b), backend: b };
  };

  const fileOf = (profile) => {
    if (typeof profile !== 'string' || !PROFILE_RE.test(profile)) throw new VaultError('invalid profile');
    return path.join(keyDir, `${profile}.key`);
  };

  const requireAvailable = () => {
    if (!status().available) throw new VaultError('OS secret storage is not available');
  };

  return {
    status,

    /** The profile's key material, or null when none is stored or it no longer unwraps (then the cache is rebuilt). */
    async load(profile) {
      const file = fileOf(profile);
      requireAvailable();
      let wrapped;
      try {
        wrapped = await fs.promises.readFile(file);
      } catch (e) {
        if (e && e.code === 'ENOENT') return null;
        throw e;
      }
      try {
        const material = Buffer.from(safeStorage.decryptString(wrapped), 'base64');
        if (material.length !== MATERIAL_BYTES) return null;
        return new Uint8Array(material);
      } catch {
        return null;
      }
    },

    /** Generates new material, stores it wrapped (replacing any previous one) and returns it. */
    async create(profile) {
      const file = fileOf(profile);
      requireAvailable();
      const material = randomBytes(MATERIAL_BYTES);
      const wrapped = safeStorage.encryptString(Buffer.from(material).toString('base64'));
      await fs.promises.mkdir(keyDir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, wrapped, { mode: 0o600 });
      await fs.promises.rename(tmp, file);
      return new Uint8Array(material);
    },

    /** Crypto-erase: forgets the wrapped material; whatever was encrypted with it is unreadable from now on. */
    async drop(profile) {
      const file = fileOf(profile);
      try {
        await fs.promises.unlink(file);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') throw e;
      }
    },
  };
}

module.exports = { createKeyVault, VaultError, MATERIAL_BYTES };

// SPDX-License-Identifier: AGPL-3.0-only
// Where a profile's key pair lives (ADR-0002 key lifecycle). Baseline on every surface: non-extractable CryptoKey
// objects in IndexedDB (structured clone keeps them non-extractable). The Electron safeStorage and mobile
// Keychain/Keystore wraps plug in behind the same interface (P6.08/P6.09). "Public computer" mode uses the memory
// store, so nothing outlives the session.
import type { LocalKeys } from './crypto';

export interface KeyStore {
  load(profile: string): Promise<LocalKeys | null>;
  save(profile: string, keys: LocalKeys): Promise<void>;
  /** Crypto-erase: forget the keys; whatever was encrypted with them is unreadable from now on. */
  drop(profile: string): Promise<void>;
}

export class MemoryKeyStore implements KeyStore {
  private readonly keys = new Map<string, LocalKeys>();
  async load(profile: string): Promise<LocalKeys | null> {
    return this.keys.get(profile) ?? null;
  }
  async save(profile: string, keys: LocalKeys): Promise<void> {
    this.keys.set(profile, keys);
  }
  async drop(profile: string): Promise<void> {
    this.keys.delete(profile);
  }
}

const DB = 'towhom-local-keys';
const STORE = 'keys';

export class IndexedDbKeyStore implements KeyStore {
  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(req.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    } finally {
      db.close();
    }
  }

  async load(profile: string): Promise<LocalKeys | null> {
    const got = (await this.tx('readonly', (s) => s.get(profile))) as Partial<LocalKeys> | undefined;
    return got?.enc && got.mac ? { enc: got.enc, mac: got.mac } : null;
  }
  async save(profile: string, keys: LocalKeys): Promise<void> {
    await this.tx('readwrite', (s) => s.put({ enc: keys.enc, mac: keys.mac }, profile));
  }
  async drop(profile: string): Promise<void> {
    await this.tx('readwrite', (s) => s.delete(profile));
  }
}

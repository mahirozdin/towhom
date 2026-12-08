// SPDX-License-Identifier: AGPL-3.0-only
// G-02 spike (P1.05): the web baseline of the at-rest key — non-extractable WebCrypto keys (secureStore.ts)
// kept as CryptoKey objects in IndexedDB (structured clone keeps them non-extractable: page script can use
// them but never read the key bytes). Works in a Worker. ADR-0002 adds the per-surface wrap on top
// (Electron safeStorage, Keychain / Keystore plugin on mobile); this file is what every surface shares.
import { generateKeys, type SecureKeys } from './secureStore.ts';

const DB = 'towhom-g02-keys';
const STORE = 'keys';
const ID = 'local-v1';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

/** The surface's local keys; created (and stored) on first use. `created` is true when they were new. */
export async function loadOrCreateKeys(): Promise<{ keys: SecureKeys; created: boolean }> {
  const db = await open();
  try {
    const got = (await tx(db, 'readonly', (s) => s.get(ID))) as SecureKeys | undefined;
    if (got?.enc && got?.mac) return { keys: got, created: false };
    const keys = await generateKeys();
    await tx(db, 'readwrite', (s) => s.put(keys, ID));
    return { keys, created: true };
  } finally {
    db.close();
  }
}

/** Crypto-erase: forget the keys; whatever was encrypted with them is unreadable from now on. */
export async function dropKeys(): Promise<void> {
  const db = await open();
  try {
    await tx(db, 'readwrite', (s) => s.delete(ID));
  } finally {
    db.close();
  }
}

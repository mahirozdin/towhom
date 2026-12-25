// SPDX-License-Identifier: AGPL-3.0-only
// The store Worker (ADR-0002): official SQLite WASM with FTS5 on OPFS through the "opfs-sahpool" VFS (no
// SharedArrayBuffer, so no COOP/COEP; works on http, Electron app:// and Capacitor https://localhost — G-02).
// Keys: the surface's KeyStore on the page (PlatformAdapter.keyStore(): IndexedDB baseline on the web, the safeStorage
// vault in Electron), reached over this Worker's channel (keyChannel.ts). Everything else is host.ts / localStore.ts.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { createStoreHost, type StoreRequest } from './host';
import { isKeyReply, RemoteKeyStore, type KeyPort } from './keyChannel';
import { MemoryKeyStore } from './keyStore';
import { retryingLazy } from './lazy';
import { installOpfsPool, releasablePool } from './opfsPool';
import type { SqlDb } from './sql';

const sqlite = sqlite3InitModule();
/**
 * The OPFS pool, installed on the first persistent use only: an in-memory ("public computer") profile must open where
 * OPFS sync access handles are unavailable (some WebKit builds, private windows) — P11.06. A failed install (another
 * same-origin tab holds the pool's lock) is not cached, here (P8 review r1) or in SQLite (opfsPool.ts, P8.37): the next
 * persistent use tries again. Closing the store lets its files go (P20.03), so another tab can take over.
 */
const pool = releasablePool(retryingLazy(() => sqlite.then(installOpfsPool)));
const opfs = () => pool.get();

const handle = createStoreHost({
  async openDb(file, persistent) {
    const db = persistent ? new (await opfs()).OpfsSAHPoolDb(file) : new (await sqlite).oo1.DB(':memory:');
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;');
    return db as unknown as SqlDb;
  },
  async deleteDb(file) {
    (await opfs()).unlink(file);
  },
  async listDbs() {
    return (await opfs()).getFileNames();
  },
  keyStore: new RemoteKeyStore(self as unknown as KeyPort),
  memoryKeyStore: () => new MemoryKeyStore(),
  release: () => pool.release(),
});

self.onmessage = async (e: MessageEvent<StoreRequest>) => {
  if (isKeyReply(e.data)) return; // answered by RemoteKeyStore's own listener
  (self as unknown as Worker).postMessage(await handle(e.data));
};

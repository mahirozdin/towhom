// SPDX-License-Identifier: AGPL-3.0-only
// The store Worker (ADR-0002): official SQLite WASM with FTS5 on OPFS through the "opfs-sahpool" VFS (no
// SharedArrayBuffer, so no COOP/COEP; works on http, Electron app:// and Capacitor https://localhost — G-02).
// Keys: the IndexedDB baseline (keyStore.ts). Everything else is host.ts / localStore.ts.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { createStoreHost, type StoreRequest } from './host';
import { IndexedDbKeyStore, MemoryKeyStore } from './keyStore';
import type { SqlDb } from './sql';

const POOL = 'towhom-local';

const ready = (async () => {
  const sqlite3 = await sqlite3InitModule();
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: POOL });
  return { sqlite3, pool };
})();

const handle = createStoreHost({
  async openDb(file, persistent) {
    const { sqlite3, pool } = await ready;
    const db = persistent ? new pool.OpfsSAHPoolDb(file) : new sqlite3.oo1.DB(':memory:');
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;');
    return db as unknown as SqlDb;
  },
  async deleteDb(file) {
    const { pool } = await ready;
    pool.unlink(file);
  },
  keyStore: new IndexedDbKeyStore(),
  memoryKeyStore: () => new MemoryKeyStore(),
});

self.onmessage = async (e: MessageEvent<StoreRequest>) => {
  (self as unknown as Worker).postMessage(await handle(e.data));
};

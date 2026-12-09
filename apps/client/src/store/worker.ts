// SPDX-License-Identifier: AGPL-3.0-only
// The store Worker (ADR-0002): official SQLite WASM with FTS5 on OPFS through the "opfs-sahpool" VFS (no
// SharedArrayBuffer, so no COOP/COEP; works on http, Electron app:// and Capacitor https://localhost — G-02).
// Keys: the surface's KeyStore on the page (PlatformAdapter.keyStore(): IndexedDB baseline on the web, the safeStorage
// vault in Electron), reached over this Worker's channel (keyChannel.ts). Everything else is host.ts / localStore.ts.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { createStoreHost, type StoreRequest } from './host';
import { isKeyReply, RemoteKeyStore, type KeyPort } from './keyChannel';
import { MemoryKeyStore } from './keyStore';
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
  keyStore: new RemoteKeyStore(self as unknown as KeyPort),
  memoryKeyStore: () => new MemoryKeyStore(),
});

self.onmessage = async (e: MessageEvent<StoreRequest>) => {
  if (isKeyReply(e.data)) return; // answered by RemoteKeyStore's own listener
  (self as unknown as Worker).postMessage(await handle(e.data));
};

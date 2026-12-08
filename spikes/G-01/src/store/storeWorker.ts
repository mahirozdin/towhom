// SPDX-License-Identifier: AGPL-3.0-only
// G-02 spike (P1.04): the local store in a dedicated Worker — SQLite WASM (official @sqlite.org build,
// FTS5 compiled in) on OPFS through the "opfs-sahpool" VFS, which needs no SharedArrayBuffer and so no
// COOP/COEP headers (Electron app://, Capacitor https://localhost and plain http all work unchanged).
// One message in, one report out. On the first launch (or after the store was evicted/wiped) it seeds
// 100k synthetic rows; later launches reuse them and bump a launch counter, which proves persistence.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { makeRows } from '../rows';
import { getMeta, queryBench, seedStore, seededRows, setMeta, type QueryReport, type SeedReport, type SqlDb } from './schema';

export interface StoreWorkerReport {
  ok: boolean;
  error?: string;
  sqliteVersion?: string;
  fts5?: boolean;
  vfs?: string;
  /** The store was wiped on request before opening (simulated eviction). */
  wiped?: boolean;
  initMs?: number;
  openMs?: number;
  /** Launch counter read from the store before this launch incremented it (0 on a fresh store). */
  previousLaunches?: number;
  /** Rows found already seeded by an earlier launch (0 = fresh or evicted store). */
  reusedRows?: number;
  seed?: SeedReport | null;
  query?: QueryReport;
  /** Presence of the OPFS APIs the opfs-sahpool VFS requires, in this Worker. */
  opfsApis?: Record<string, boolean>;
}

const POOL = 'towhom-g02';
const DB_FILE = '/g02.sqlite3';
const ms = (t0: number) => Math.round((performance.now() - t0) * 10) / 10;

self.onmessage = async (e: MessageEvent<{ wipe?: boolean; rows?: number }>) => {
  const g = globalThis as Record<string, any>;
  const rep: StoreWorkerReport = {
    ok: false,
    opfsApis: {
      getDirectory: typeof navigator.storage?.getDirectory === 'function',
      FileSystemDirectoryHandle: typeof g.FileSystemDirectoryHandle === 'function',
      createSyncAccessHandle: typeof g.FileSystemFileHandle?.prototype?.createSyncAccessHandle === 'function',
    },
  };
  try {
    const t0 = performance.now();
    const sqlite3 = await sqlite3InitModule();
    rep.sqliteVersion = sqlite3.version.libVersion;
    rep.initMs = ms(t0);
    const t1 = performance.now();
    const pool = await sqlite3.installOpfsSAHPoolVfs({ name: POOL });
    rep.vfs = pool.vfsName;
    if (e.data?.wipe) {
      await pool.wipeFiles();
      rep.wiped = true;
    }
    const db = new pool.OpfsSAHPoolDb(DB_FILE) as unknown as SqlDb & { close(): void };
    rep.openMs = ms(t1);
    try {
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;');
      rep.fts5 = (db.selectArrays('PRAGMA compile_options') as unknown[][]).some((r) => r[0] === 'ENABLE_FTS5');
      rep.reusedRows = seededRows(db);
      rep.previousLaunches = Number(getMeta(db, 'launches') ?? 0);
      const n = e.data?.rows ?? 100_000;
      rep.seed = rep.reusedRows === n ? null : (db.exec('DELETE FROM messages; DELETE FROM meta;'), seedStore(db, makeRows(n)));
      rep.query = queryBench(db);
      setMeta(db, 'launches', String(rep.previousLaunches + 1));
      rep.ok = true;
    } finally {
      db.close();
    }
  } catch (err) {
    rep.error = `${String(err)} | ${String((err as Error)?.stack ?? '').split('\n')[0]}`;
  }
  (self as unknown as Worker).postMessage(rep);
};

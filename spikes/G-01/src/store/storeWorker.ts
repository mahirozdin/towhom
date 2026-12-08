// SPDX-License-Identifier: AGPL-3.0-only
// G-02 spike (P1.04): the local store in a dedicated Worker — SQLite WASM (official @sqlite.org build,
// FTS5 compiled in) on OPFS through the "opfs-sahpool" VFS, which needs no SharedArrayBuffer and so no
// COOP/COEP headers (Electron app://, Capacitor https://localhost and plain http all work unchanged).
// One message in, one report out. On the first launch (or after the store was evicted/wiped) it seeds
// 100k synthetic rows; later launches reuse them and bump a launch counter, which proves persistence.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { makeRows } from '../rows';
import { getMeta, queryBench, seedStore, seededRows, setMeta, type QueryReport, type SeedReport, type SqlDb } from './schema';
import { dropKeys, loadOrCreateKeys } from './keyStore.ts';
import {
  SECURE_SCHEMA_SQL, decryptBytes, decryptRow, encryptBytes, secureListPage, secureSearch, secureSearchCount, seedSecure,
  type SecureSeedReport,
} from './secureStore.ts';

/** P1.05: the encrypted store (secureStore.ts) with the surface's IndexedDB key (keyStore.ts). */
export interface SecureReport {
  ok: boolean;
  error?: string;
  /** Keys were generated on this launch (fresh profile, or after the wipe dropped them). */
  keyCreated?: boolean;
  keyExtractable?: boolean;
  keyMs?: number;
  /** Encrypted rows already present and readable with the stored key. */
  reusedRows?: number;
  /** A canary encrypted on the seeding launch decrypts with the key loaded on this launch. */
  canaryOk?: boolean | null;
  seed?: SecureSeedReport | null;
  count?: number;
  sampleOk?: boolean;
  firstPageMs?: { median: number; max: number };
  search?: Record<string, { hits: number; ms: { median: number; max: number } }>;
  /** Probe words found in the serialized encrypted database file (must be empty). */
  leaks?: string[];
  dbBytes?: number;
}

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
  secure?: SecureReport;
}

const POOL = 'towhom-g02';
const DB_FILE = '/g02.sqlite3';
const SECURE_FILE = '/g02-secure.sqlite3';
const CANARY = 'towhom-g02-canary';
/** Synthetic-corpus words that must never appear in the encrypted file. */
const LEAK_PROBES = ['Invoice', 'invoice', 'Quarterly', 'quick brown', 'toplanti', 'Toplant', 'Lovelace', 'cicek', 'çiçek'];
export const SECURE_TERMS = ['invoice', 'fox', 'toplantı notları', 'cicek'] as const;
const ms = (t0: number) => Math.round((performance.now() - t0) * 10) / 10;

async function timedAsync(fn: () => Promise<unknown>, reps = 5) {
  const t: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    await fn();
    t.push(ms(t0));
  }
  t.sort((a, b) => a - b);
  return { median: t[Math.floor((t.length - 1) / 2)], max: t[t.length - 1] };
}

function hasBytes(hay: Uint8Array, needle: string): boolean {
  const n = new TextEncoder().encode(needle);
  const first = n[0];
  for (let i = hay.indexOf(first); i >= 0 && i <= hay.length - n.length; i = hay.indexOf(first, i + 1)) {
    let j = 1;
    while (j < n.length && hay[i + j] === n[j]) j++;
    if (j === n.length) return true;
  }
  return false;
}

async function runSecure(sqlite3: any, pool: any, rows: number, wipe: boolean): Promise<SecureReport> {
  const rep: SecureReport = { ok: false };
  try {
    if (wipe) await dropKeys();
    const tk = performance.now();
    const { keys, created } = await loadOrCreateKeys();
    rep.keyMs = ms(tk);
    rep.keyCreated = created;
    rep.keyExtractable = keys.enc.extractable || keys.mac.extractable;
    const db = new pool.OpfsSAHPoolDb(SECURE_FILE) as SqlDb & { close(): void };
    try {
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;');
      db.exec(SECURE_SCHEMA_SQL);
      const present = Number(db.selectValue('SELECT count(*) FROM secure_messages'));
      const canary = db.selectArrays("SELECT v FROM secure_meta WHERE k = 'canary'")[0]?.[0] as Uint8Array | undefined;
      rep.canaryOk = null;
      if (canary) {
        try { rep.canaryOk = new TextDecoder().decode(await decryptBytes(keys, -1, canary)) === CANARY; } catch { rep.canaryOk = false; }
      }
      rep.reusedRows = present === rows && rep.canaryOk ? present : 0;
      if (rep.reusedRows === rows) {
        rep.seed = null;
      } else {
        db.exec('DROP TABLE IF EXISTS fts_secure; DROP TABLE IF EXISTS secure_messages; DROP TABLE IF EXISTS secure_meta;');
        rep.seed = await seedSecure(db, makeRows(rows), keys);
        db.selectValue('INSERT INTO secure_meta (k, v) VALUES (?, ?)', ['canary', await encryptBytes(keys, -1, new TextEncoder().encode(CANARY))]);
      }
      rep.count = Number(db.selectValue('SELECT count(*) FROM secure_messages'));
      const sample = makeRows(4243)[4242];
      const row = db.selectArrays('SELECT id, blob FROM secure_messages WHERE id = 4242')[0];
      if (row) {
        const t = await decryptRow(keys, 4242, row[1] as Uint8Array);
        rep.sampleOk = t.sender === sample.sender && t.subject === sample.subject && t.snippet === sample.snippet;
      } else rep.sampleOk = false;
      rep.firstPageMs = await timedAsync(() => secureListPage(db, keys, 0, 50));
      rep.search = {};
      for (const term of SECURE_TERMS) {
        rep.search[term] = { hits: await secureSearchCount(db, keys, term), ms: await timedAsync(() => secureSearch(db, keys, term)) };
      }
      const bytes = sqlite3.capi.sqlite3_js_db_export(db) as Uint8Array;
      rep.dbBytes = bytes.length;
      rep.leaks = LEAK_PROBES.filter((w) => hasBytes(bytes, w));
      rep.ok = true;
    } finally {
      db.close();
    }
  } catch (err) {
    rep.error = `${String(err)} | ${String((err as Error)?.stack ?? '').split('\n')[0]}`;
  }
  return rep;
}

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
    rep.secure = await runSecure(sqlite3, pool, e.data?.rows ?? 100_000, e.data?.wipe === true);
  } catch (err) {
    rep.error = `${String(err)} | ${String((err as Error)?.stack ?? '').split('\n')[0]}`;
  }
  (self as unknown as Worker).postMessage(rep);
};

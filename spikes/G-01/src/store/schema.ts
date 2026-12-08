// SPDX-License-Identifier: AGPL-3.0-only
// G-02 spike (P1.04): the local-store schema, seeding and query benchmark, written against a minimal
// SQLite handle so the same code runs in the browser Worker (OPFS) and under Node in the K1 test
// (in-memory). Synthetic metadata rows only (rows.ts), never real mail. The FTS tokenizer here
// (unicode61, remove_diacritics 2) is provisional: the tokenizer choice is P1.05 (ADR-0002).
import type { InboxRow } from '../rows';

/** The slice of sqlite-wasm's oo1.DB this spike uses. */
export interface SqlStmt {
  bind(values: unknown[]): SqlStmt;
  stepReset(): SqlStmt;
  finalize(): void;
}
export interface SqlDb {
  exec(sql: string): unknown;
  selectValue(sql: string, bind?: unknown[]): unknown;
  selectArrays(sql: string, bind?: unknown[]): unknown[][];
  prepare(sql: string): SqlStmt;
}

export const SCHEMA_VERSION = 1;
export const PAGE_SIZE = 50;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  sender TEXT NOT NULL,
  subject TEXT NOT NULL,
  snippet TEXT NOT NULL,
  date TEXT NOT NULL,
  unread INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_date ON messages (date DESC, id DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS fts_messages USING fts5(
  subject, snippet, sender,
  content='messages', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);`;

/**
 * User text → FTS5 MATCH expression: each whitespace-separated term becomes a quoted string (embedded
 * quotes doubled), terms are ANDed. User input can never inject FTS5 syntax (NEAR, column filters, *).
 * Returns null when there is nothing to search for.
 */
export function ftsMatch(input: string): string | null {
  const terms = input.normalize('NFC').split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

export function getMeta(db: SqlDb, k: string): string | null {
  const v = db.selectValue('SELECT v FROM meta WHERE k = ?', [k]);
  return typeof v === 'string' ? v : null;
}
export function setMeta(db: SqlDb, k: string, v: string): void {
  db.selectValue('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [k, v]);
}

const ms = (t0: number) => Math.round((performance.now() - t0) * 10) / 10;

export interface SeedReport {
  rows: number;
  insertMs: number;
  ftsBuildMs: number;
}

/** Writes `rows` into an empty store in transactions of `batch` rows, then builds the FTS index. */
export function seedStore(db: SqlDb, rows: InboxRow[], batch = 5000): SeedReport {
  db.exec(SCHEMA_SQL);
  const t0 = performance.now();
  const ins = db.prepare('INSERT INTO messages (id, sender, subject, snippet, date, unread) VALUES (?, ?, ?, ?, ?, ?)');
  try {
    for (let i = 0; i < rows.length; i += batch) {
      db.exec('BEGIN');
      try {
        for (const r of rows.slice(i, i + batch)) ins.bind([r.id, r.sender, r.subject, r.snippet, r.date, r.unread ? 1 : 0]).stepReset();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  } finally {
    ins.finalize();
  }
  const insertMs = ms(t0);
  const t1 = performance.now();
  db.exec("INSERT INTO fts_messages (fts_messages) VALUES ('rebuild')");
  const ftsBuildMs = ms(t1);
  setMeta(db, 'schema', String(SCHEMA_VERSION));
  setMeta(db, 'seeded_rows', String(rows.length));
  return { rows: rows.length, insertMs, ftsBuildMs };
}

/** Number of rows a previous launch fully seeded, or 0 (missing, partial or evicted store). */
export function seededRows(db: SqlDb): number {
  db.exec(SCHEMA_SQL);
  const n = Number(getMeta(db, 'seeded_rows') ?? 0);
  return n > 0 && Number(db.selectValue('SELECT count(*) FROM messages')) === n ? n : 0;
}

export function listPage(db: SqlDb, offset: number, limit = PAGE_SIZE): unknown[][] {
  return db.selectArrays(
    'SELECT id, sender, subject, snippet, date, unread FROM messages ORDER BY date DESC, id DESC LIMIT ? OFFSET ?',
    [limit, offset],
  );
}

export function searchIds(db: SqlDb, query: string, limit = PAGE_SIZE): number[] {
  const m = ftsMatch(query);
  if (!m) return [];
  // Top `limit` by bm25 rank, with the list columns of each hit (what a result list renders).
  return db.selectArrays(
    `SELECT m.id, m.sender, m.subject, m.date FROM fts_messages f JOIN messages m ON m.id = f.rowid
     WHERE fts_messages MATCH ? ORDER BY f.rank LIMIT ?`,
    [m, limit],
  ).map((r) => Number(r[0]));
}

export function searchCount(db: SqlDb, query: string): number {
  const m = ftsMatch(query);
  return m ? Number(db.selectValue('SELECT count(*) FROM fts_messages WHERE fts_messages MATCH ?', [m])) : 0;
}

export interface Timing { median: number; max: number }
function timed(fn: () => unknown, reps: number): Timing {
  const t: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    fn();
    t.push(ms(t0));
  }
  t.sort((a, b) => a - b);
  return { median: t[Math.floor((t.length - 1) / 2)], max: t[t.length - 1] };
}

/** Search terms of the benchmark: common word, subject word, Turkish word, the same without diacritics. */
export const SEARCH_TERMS = ['fox', 'invoice', 'çiçek', 'cicek', 'toplantı notları'] as const;

export interface QueryReport {
  count: number;
  unread: number;
  countMs: Timing;
  firstPageMs: Timing;
  deepPageMs: Timing;
  unreadMs: Timing;
  search: Record<string, { hits: number; ms: Timing }>;
  /** Row 4242 as stored equals the generator's row (content survived the round trip). */
  sampleId: number;
  sample: unknown[] | null;
  dbBytes: number;
}

/** Read-path benchmark on a seeded store; each query runs `reps` times (median and max reported). */
export function queryBench(db: SqlDb, reps = 5): QueryReport {
  const count = Number(db.selectValue('SELECT count(*) FROM messages'));
  const unread = Number(db.selectValue('SELECT count(*) FROM messages WHERE unread = 1'));
  const search: QueryReport['search'] = {};
  for (const term of SEARCH_TERMS) {
    search[term] = { hits: searchCount(db, term), ms: timed(() => searchIds(db, term), reps) };
  }
  const sampleId = 4242;
  return {
    count,
    unread,
    countMs: timed(() => db.selectValue('SELECT count(*) FROM messages'), reps),
    firstPageMs: timed(() => listPage(db, 0), reps),
    deepPageMs: timed(() => listPage(db, Math.max(0, Math.floor(count / 2))), reps),
    unreadMs: timed(() => db.selectValue('SELECT count(*) FROM messages WHERE unread = 1'), reps),
    search,
    sampleId,
    sample: db.selectArrays('SELECT id, sender, subject, snippet, date, unread FROM messages WHERE id = ?', [sampleId])[0] ?? null,
    dbBytes: Number(db.selectValue('SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()')),
  };
}

/** The generator's row in the column order of `listPage` / `QueryReport.sample`. */
export function rowTuple(r: InboxRow): unknown[] {
  return [r.id, r.sender, r.subject, r.snippet, r.date, r.unread ? 1 : 0];
}

// SPDX-License-Identifier: AGPL-3.0-only
// The slice of the official SQLite WASM `oo1.DB` handle the local store uses (ADR-0002). The Worker opens it on
// OPFS (opfs-sahpool VFS), the "public computer" mode and the unit tests open it in memory; everything above this
// file is the same code on every surface (I-01).

export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqlDb {
  exec(sql: string, opts?: { bind?: SqlValue[] }): unknown;
  selectValue(sql: string, bind?: SqlValue[]): unknown;
  selectArrays(sql: string, bind?: SqlValue[]): unknown[][];
  close(): void;
}

/** Runs `fn` inside one transaction: all of it commits or none of it does (a throw rolls back and rethrows). */
export function transaction<T>(db: SqlDb, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function run(db: SqlDb, sql: string, bind: SqlValue[] = []): void {
  db.exec(sql, { bind });
}

export function asBytes(v: unknown): Uint8Array | null {
  return v instanceof Uint8Array ? v : null;
}

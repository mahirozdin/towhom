// SPDX-License-Identifier: AGPL-3.0-only
// Test support for the local store (P6.01): the official SQLite WASM build under Node, in memory — the same engine
// and FTS5 build the store Worker runs on OPFS.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { AccountSummary, FolderMeta, MessageMeta } from '../src/generated/api';
import type { SqlDb } from '../src/store/sql';

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
let sqlite: Promise<Sqlite3> | null = null;
export const sqlite3 = () => (sqlite ??= sqlite3InitModule());

export type MemDb = SqlDb & { raw: unknown };

export async function memDb(): Promise<MemDb> {
  const s = await sqlite3();
  const db = new s.oo1.DB(':memory:');
  return Object.assign(db as unknown as SqlDb, { raw: db });
}

/** The whole database file as bytes (what a disk image would hold). */
export async function fileBytes(db: MemDb): Promise<Uint8Array> {
  const s = await sqlite3();
  return s.capi.sqlite3_js_db_export(db.raw as Parameters<typeof s.capi.sqlite3_js_db_export>[0]);
}

export function containsText(hay: Uint8Array, needle: string): boolean {
  const n = new TextEncoder().encode(needle);
  outer: for (let i = 0; i <= hay.length - n.length; i++) {
    for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer;
    return true;
  }
  return false;
}

export const account = (id: string, revision = 1): AccountSummary => ({
  account_id: id, kind: 'personal', protocol: 'imap', provider_preset: 'generic', connection_state: 'connected', revision,
});

export const folder = (id: string, name: string, role?: FolderMeta['role']): FolderMeta =>
  role === undefined ? { folder_id: id, name, revision: 1 } : { folder_id: id, name, role, revision: 1 };

export function message(id: string, receivedAt: string, folders: string[], over: Partial<MessageMeta> = {}): MessageMeta {
  return {
    message_id: id, thread_id: `t-${id}`, received_at: receivedAt,
    flags: { seen: false, flagged: false, answered: false, draft: false }, size: 100, revision: 1, folder_ids: folders, ...over,
  };
}

/** A view of `real` with some methods replaced (fault injection, a file that survives close). */
export function wrapDb(real: MemDb, over: Partial<Pick<SqlDb, 'exec' | 'close'>>): MemDb {
  return {
    raw: real.raw,
    exec: over.exec ?? ((sql, opts) => (opts ? real.exec(sql, opts) : real.exec(sql))),
    selectValue: (sql, bind) => real.selectValue(sql, bind),
    selectArrays: (sql, bind) => real.selectArrays(sql, bind),
    close: over.close ?? (() => real.close()),
  };
}

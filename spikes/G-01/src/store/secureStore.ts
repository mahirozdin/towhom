// SPDX-License-Identifier: AGPL-3.0-only
// G-02 spike (P1.05): the encrypted local store chosen for ADR-0002, on plain SQLite WASM (no SQLCipher):
//   - message text (sender, subject, body) is one AES-GCM-256 blob per row, 96-bit random IV, the row id
//     bound as additional data (a blob copied to another row does not decrypt); date and unread stay plain
//     so the list can sort and count without decrypting;
//   - the FTS5 index is contentless (content='', contentless_delete=1) and holds only keyed hashes of the
//     searchText.ts tokens: HMAC-SHA-256(token) truncated to 80 bits, hex. The file holds no word, folded or
//     not; the index still leaks token frequency and co-occurrence (stated in ADR-0002), and prefix search
//     is not available (exact folded tokens and phrases only);
//   - both keys are non-extractable WebCrypto keys (keyStore.ts keeps them per surface). Dropping the keys
//     is the crypto-erase: the rows no longer decrypt and no query hashes to an indexed token.
// Synthetic rows only. Runs in the browser Worker and under Node (K1) against the same SqlDb slice.
import type { InboxRow } from '../rows';
import { phraseMatch, queryTokenGroups, tokens } from './searchText.ts';
import type { SqlDb } from './schema';

export interface SecureKeys { enc: CryptoKey; mac: CryptoKey }
export interface RowText { sender: string; subject: string; snippet: string }
export interface SecureRow extends RowText { id: number; date: string; unread: number }

export const SECURE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS secure_meta (k TEXT PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS secure_messages (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  unread INTEGER NOT NULL,
  blob BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS secure_messages_date ON secure_messages (date DESC, id DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS fts_secure USING fts5(
  sender, subject, snippet,
  content='', contentless_delete=1,
  tokenize='unicode61 remove_diacritics 0'
);`;

const te = new TextEncoder();
const td = new TextDecoder();
const aad = (id: number) => te.encode(`towhom-g02:row:v1:${id}`);

export async function generateKeys(): Promise<SecureKeys> {
  const enc = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const mac = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return { enc, mac };
}

export async function encryptBytes(keys: SecureKeys, id: number, plain: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(id) }, keys.enc, plain));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

export async function decryptBytes(keys: SecureKeys, id: number, blob: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: blob.subarray(0, 12), additionalData: aad(id) }, keys.enc, blob.subarray(12)));
}

export function encryptRow(keys: SecureKeys, r: { id: number } & RowText): Promise<Uint8Array> {
  return encryptBytes(keys, r.id, te.encode(JSON.stringify({ sender: r.sender, subject: r.subject, snippet: r.snippet })));
}

export async function decryptRow(keys: SecureKeys, id: number, blob: Uint8Array): Promise<RowText> {
  return JSON.parse(td.decode(await decryptBytes(keys, id, blob))) as RowText;
}

export interface TokenHasher {
  (token: string): Promise<string>;
  /** Hashes a list (uncached tokens signed in parallel). */
  many(list: string[]): Promise<string[]>;
  readonly size: number;
}

/** Keyed token hash with an in-memory cache (the cache never touches storage). */
export function makeTokenHasher(mac: CryptoKey): TokenHasher {
  const cache = new Map<string, string>();
  const sign = async (t: string) => {
    const d = new Uint8Array(await crypto.subtle.sign('HMAC', mac, te.encode(t)));
    let hex = '';
    for (let i = 0; i < 10; i++) hex += d[i].toString(16).padStart(2, '0');
    cache.set(t, hex);
    return hex;
  };
  const one = (t: string) => Promise.resolve(cache.get(t) ?? sign(t));
  const many = async (list: string[]) => {
    const missing = [...new Set(list.filter((t) => !cache.has(t)))];
    await Promise.all(missing.map(sign));
    return list.map((t) => cache.get(t)!);
  };
  return Object.defineProperty(Object.assign(one, { many }), 'size', { get: () => cache.size }) as TokenHasher;
}

const hashers = new WeakMap<CryptoKey, TokenHasher>();
function hasherFor(keys: SecureKeys): TokenHasher {
  let h = hashers.get(keys.mac);
  if (!h) hashers.set(keys.mac, (h = makeTokenHasher(keys.mac)));
  return h;
}

async function hashedColumn(h: TokenHasher, text: string): Promise<string> {
  return (await h.many(tokens(text))).join(' ');
}

export interface SecureSeedReport { rows: number; cryptoMs: number; insertMs: number; totalMs: number; uniqueTokens: number }

const ms = (t0: number) => Math.round((performance.now() - t0) * 10) / 10;

/** Encrypts and indexes `rows` into an empty secure store, `batch` rows per transaction. */
export async function seedSecure(db: SqlDb, rows: InboxRow[], keys: SecureKeys, batch = 5000): Promise<SecureSeedReport> {
  db.exec(SECURE_SCHEMA_SQL);
  const h = hasherFor(keys);
  const t0 = performance.now();
  let cryptoMs = 0;
  let insertMs = 0;
  const insM = db.prepare('INSERT INTO secure_messages (id, date, unread, blob) VALUES (?, ?, ?, ?)');
  const insF = db.prepare('INSERT INTO fts_secure (rowid, sender, subject, snippet) VALUES (?, ?, ?, ?)');
  try {
    for (let i = 0; i < rows.length; i += batch) {
      const part = rows.slice(i, i + batch);
      const tc = performance.now();
      const prepared = await Promise.all(part.map(async (r) => [
        r, await encryptRow(keys, r), await hashedColumn(h, r.sender), await hashedColumn(h, r.subject), await hashedColumn(h, r.snippet),
      ] as const));
      cryptoMs += performance.now() - tc;
      const ti = performance.now();
      db.exec('BEGIN');
      try {
        for (const [r, blob, s, su, sn] of prepared) {
          insM.bind([r.id, r.date, r.unread ? 1 : 0, blob]).stepReset();
          insF.bind([r.id, s, su, sn]).stepReset();
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      insertMs += performance.now() - ti;
    }
  } finally {
    insM.finalize();
    insF.finalize();
  }
  return { rows: rows.length, cryptoMs: Math.round(cryptoMs), insertMs: Math.round(insertMs), totalMs: ms(t0), uniqueTokens: h.size };
}

async function decryptRows(keys: SecureKeys, arr: unknown[][]): Promise<SecureRow[]> {
  return Promise.all(arr.map(async ([id, date, unread, blob]) => ({
    id: Number(id), date: String(date), unread: Number(unread), ...(await decryptRow(keys, Number(id), blob as Uint8Array)),
  })));
}

/** Top `limit` hits by bm25 for user text, decrypted for the result list. */
export async function secureSearch(db: SqlDb, keys: SecureKeys, query: string, limit = 50): Promise<SecureRow[]> {
  const groups = queryTokenGroups(query);
  if (groups.length === 0) return [];
  const h = hasherFor(keys);
  const m = phraseMatch(await Promise.all(groups.map((g) => h.many(g))));
  return decryptRows(keys, db.selectArrays(
    `SELECT m.id, m.date, m.unread, m.blob FROM fts_secure f JOIN secure_messages m ON m.id = f.rowid
     WHERE fts_secure MATCH ? ORDER BY f.rank LIMIT ?`, [m, limit]));
}

/** Number of hits (no decryption). */
export async function secureSearchCount(db: SqlDb, keys: SecureKeys, query: string): Promise<number> {
  const groups = queryTokenGroups(query);
  if (groups.length === 0) return 0;
  const h = hasherFor(keys);
  const m = phraseMatch(await Promise.all(groups.map((g) => h.many(g))));
  return Number(db.selectValue('SELECT count(*) FROM fts_secure WHERE fts_secure MATCH ?', [m]));
}

/** A list page, newest first, decrypted. */
export async function secureListPage(db: SqlDb, keys: SecureKeys, offset: number, limit = 50): Promise<SecureRow[]> {
  return decryptRows(keys, db.selectArrays(
    'SELECT id, date, unread, blob FROM secure_messages ORDER BY date DESC, id DESC LIMIT ? OFFSET ?', [limit, offset]));
}

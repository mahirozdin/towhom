// SPDX-License-Identifier: AGPL-3.0-only
// Page application of the sync engine (P6.04, blueprint §8.3, ADR-0006): the SQL that turns one snapshot page or
// one change page into local rows. Every function here runs inside the caller's single SQLite transaction
// (LocalStore.applySnapshotPage / applyChangePage, in the store Worker), so the rows, the cursor and the remembered
// event IDs commit together or not at all — a crash or a failing statement leaves the previous page's state.
//
// Change decoding (the client half of the content-free change feed, I-06): a change carries a kind code, the entity
// ID and revision and allowlisted fields (IDs, counts, flags, codes). Known field keys:
//   thread_id (id) · received_at_ms (count, Unix ms) · size (count) · seen|flagged|answered|draft (flag) ·
//   folder_id (id, repeatable) with folder_count (count) marking the complete location set · connection_state (code).
// A change is applied only when its entity revision is newer than the stored row. A change the client cannot apply
// from the change alone (a message it has never seen without full metadata, a folder it does not know, a malformed
// location set) marks the account for a scoped resync (snapshot) instead of guessing. Unknown kinds are ignored
// (kind codes are additive).
//
// Classification (P10.10, docs/architecture/sync.md#classification-in-sync): a snapshot message and a
// `priority.updated` change carry the user's classification of the message (decision, reason codes, provenance,
// score, model, message revision) and the user's current Screener choice for its From sender. The result is stored
// like `applyClassifications` (an older message revision never replaces a newer result); the Screener choice is
// recorded for the sender like `recordScreenerChoice` (none clears it) and kept on the result, so it also applies
// once the sender becomes known here (`applySyncedScreenerTx`, when the envelope arrives). A result the client cannot
// validate is skipped, never applied; a `priority.updated` change of an unknown message is ignored. View state only:
// nothing is moved, deleted or flagged at the provider (I-07).
//
// The user's own folders (P25.05): a snapshot message and a `placements.updated` change say where the user put messages; one
// this device does not have is ignored, for it was deleted since. `user_folders.updated` only says that the list of folders is
// to be read again (`ChangePageResult.folders`). The caller applies the queue of the user's own operations on top.
import type {
  AccountSummary, Change, ChangePage, ConnectionState, FolderMeta, MessageClassification, MessageMeta, Snapshot,
} from '../generated/api';
import { checkClassification, ClassificationError, type ClassificationInput } from './importance';
import { isScreenerChoice, type ScreenerChoice } from './screener';
import { KEY_MAX_SECOND, KEY_SLOTS } from './search';
import { run, type SqlDb, type SqlValue } from './sql';
import { writePlacementTx } from './userFolders';

export type SyncPhase = 'live' | 'snapshot' | 'resync';

export interface SyncState {
  /** Opaque change-feed cursor of the last applied page (during a snapshot: the snapshot's watermark). */
  cursor: string;
  phase: SyncPhase;
  /** Highest applied change_seq; null right after a snapshot. */
  lastSeq: number | null;
  snapshotGen: number;
  /** Resume token of an interrupted snapshot. */
  snapshotToken: string | null;
}

export interface ChangePageResult {
  applied: number;
  /** Duplicates (seq at or below the applied position, or an event ID already applied) and stale or unknown changes. */
  skipped: number;
  /** The account needs a snapshot before it is current again. */
  resync: boolean;
  /** The user's own folders changed (P25.05): their list is read again. */
  folders?: true;
  /** New mail (P21.09): inserted by this page, received since the mailbox was first complete here, unread, in an inbox. */
  arrived?: string[];
}

export interface SnapshotPageResult {
  /** The last page was applied: the account is live again and continues with /changes from its cursor. */
  done: boolean;
}

/** How many applied event IDs are remembered per account. */
export const EVENT_MEMORY = 1024;

export class SyncStateError extends Error {
  constructor(message: string) {
    super(`local store: ${message}`);
    this.name = 'SyncStateError';
  }
}

const CONNECTION_STATES: ReadonlySet<string> = new Set(['pending', 'connected', 'degraded', 'auth_required', 'disabled']);

const flag = (b: boolean) => (b ? 1 : 0);

export function readSyncState(db: SqlDb, accountId: string): SyncState | null {
  const r = db.selectArrays(
    'SELECT cursor, phase, last_seq, snapshot_gen, snapshot_token FROM sync_cursors WHERE account_id = ?', [accountId])[0];
  if (!r) return null;
  return {
    cursor: String(r[0]),
    phase: String(r[1]) as SyncPhase,
    lastSeq: r[2] === null ? null : Number(r[2]),
    snapshotGen: Number(r[3]),
    snapshotToken: r[4] === null ? null : String(r[4]),
  };
}

/** Marks an account for a fresh snapshot (reset_required, cursor_expired, a change it could not apply). */
export function markResync(db: SqlDb, accountId: string, updatedAt: string): void {
  run(db, `UPDATE sync_cursors SET phase = 'resync', snapshot_token = NULL, updated_at = ? WHERE account_id = ?`,
    [updatedAt, accountId]);
}

export function writeAccount(db: SqlDb, a: AccountSummary): void {
  run(db, `INSERT INTO accounts (account_id, kind, protocol, provider_preset, connection_state, revision, message_limit)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (account_id) DO UPDATE SET kind = excluded.kind, protocol = excluded.protocol,
      provider_preset = excluded.provider_preset, connection_state = excluded.connection_state, revision = excluded.revision,
      message_limit = excluded.message_limit
    WHERE excluded.revision >= accounts.revision`,
  [a.account_id, a.kind, a.protocol, a.provider_preset, a.connection_state, a.revision, a.message_limit_bytes ?? null]);
}

/** A folder with its sealed name and its sealed path (null = not known). */
export type SealedFolder = readonly [FolderMeta, Uint8Array, Uint8Array | null];

/** One folder with its already sealed content. `gen` (a snapshot generation) marks it as seen by that snapshot. */
export function writeFolder(db: SqlDb, accountId: string, [f, name, path]: SealedFolder, gen: number | null): void {
  run(db, `INSERT INTO folders (folder_id, account_id, role, name, path, revision, snapshot_gen) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (folder_id) DO UPDATE SET role = excluded.role, name = excluded.name, path = excluded.path, revision = excluded.revision
    WHERE excluded.revision >= folders.revision AND folders.account_id = excluded.account_id`,
  [f.folder_id, accountId, f.role ?? null, name, path, f.revision, gen ?? 0]);
  if (gen !== null) run(db, 'UPDATE folders SET snapshot_gen = ? WHERE folder_id = ? AND account_id = ?', [gen, f.folder_id, accountId]);
}

function replaceLocations(db: SqlDb, id: number, accountId: string, folderIds: readonly string[]): void {
  run(db, 'DELETE FROM message_locations WHERE message = ?', [id]);
  for (const f of folderIds) {
    run(db, `INSERT OR IGNORE INTO message_locations (message, folder_id)
      SELECT ?, folder_id FROM folders WHERE folder_id = ? AND account_id = ?`, [id, f, accountId]);
  }
}

function touchThread(db: SqlDb, accountId: string, threadId: string, receivedAt: string): void {
  run(db, `INSERT INTO threads (thread_id, account_id, last_received_at) VALUES (?, ?, ?)
    ON CONFLICT (thread_id) DO UPDATE SET last_received_at = max(threads.last_received_at, excluded.last_received_at)`,
  [threadId, accountId, receivedAt]);
}

/**
 * Writes one message's metadata. A lower revision than the stored one is ignored (the stored envelope and body
 * stay); a row of another account is never touched. `gen` marks the row as seen by that snapshot, also when its
 * stored revision is newer. Returns whether the metadata was written.
 */
export function writeMessage(db: SqlDb, accountId: string, m: MessageMeta, gen: number | null): boolean {
  const cur = db.selectArrays('SELECT id, revision, account_id FROM messages WHERE message_id = ?', [m.message_id])[0];
  if (cur && String(cur[2]) !== accountId) return false;
  if (cur && gen !== null) run(db, 'UPDATE messages SET snapshot_gen = ? WHERE id = ?', [gen, Number(cur[0])]);
  if (cur && Number(cur[1]) > m.revision) return false;
  const vals: SqlValue[] = [m.thread_id, m.received_at, flag(m.flags.seen), flag(m.flags.flagged),
    flag(m.flags.answered), flag(m.flags.draft), m.size, m.revision];
  let id: number;
  if (cur) {
    id = Number(cur[0]);
    run(db, `UPDATE messages SET thread_id = ?, received_at = ?, seen = ?, flagged = ?, answered = ?, draft = ?,
      size = ?, revision = ? WHERE id = ?`, [...vals, id]);
  } else {
    const key = timeKey(db, m.received_at);
    run(db, `INSERT INTO messages (id, message_id, account_id, thread_id, received_at, seen, flagged, answered, draft,
      size, revision, snapshot_gen, key_stale) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [key, m.message_id, accountId, ...vals, gen ?? 0, key === null ? 1 : 0]);
    id = Number(db.selectValue('SELECT last_insert_rowid()'));
  }
  replaceLocations(db, id, accountId, m.folder_ids);
  touchThread(db, accountId, m.thread_id, m.received_at);
  return true;
}

/**
 * Time-ordered row ID of a new message (P11.11, docs/architecture/sync.md#local-full-text-search): the Unix second of
 * `received_at` × 2^20 plus a free slot of that second, so the FTS rowid order is newest-first order and a search can
 * read the newest hits without sorting every hit. Null (SQLite assigns the ID; the row is marked `key_stale`) when the
 * instant does not parse, is before 1970 or past 2^32 s (IDs stay exact JS numbers), or the second is full.
 */
export function timeKey(db: SqlDb, receivedAt: string): number | null {
  const sec = db.selectValue("SELECT CAST(strftime('%s', ?) AS INTEGER)", [receivedAt]);
  if (typeof sec !== 'number' || !Number.isInteger(sec) || sec < 0 || sec >= KEY_MAX_SECOND) return null;
  const base = sec * KEY_SLOTS;
  const last = db.selectValue('SELECT max(id) FROM messages WHERE id >= ? AND id < ?', [base, base + KEY_SLOTS]);
  const key = last === null || last === undefined ? base : Number(last) + 1;
  return key < base + KEY_SLOTS ? key : null;
}

/** Every client table holding a `message` column that points at `messages.id` (migrations.ts). */
const MESSAGE_CHILDREN = [
  'message_locations', 'participants', 'body_cache', 'attachment_cache', 'classifications', 'user_overrides',
  'message_overlay', 'overlay_locations', 'attachments', 'message_correspondents', 'folder_placements',
  'folder_matches', 'folder_dirty',
] as const;

/**
 * Inside a transaction (P11 review r1): gives every stale-keyed row whose received_at has a key (timeKey rules) a
 * time-ordered ID, so a cache from before the time keys (migration v8 marks every row stale) or one whose instants
 * drifted leaves the full-sort search path. Child rows follow their message; IDs move through negative values (-id - 1,
 * so a row at ID 0 moves too) so no old and new ID ever collide. The FTS index is contentless (its rows cannot be moved), so the caller re-derives it:
 * this sets `_fts_reindex` when a row moved. Returns the number of rows re-keyed.
 */
export function rekeyStaleTx(db: SqlDb, reindexKey: string): number {
  run(db, 'PRAGMA defer_foreign_keys = ON');
  run(db, 'DROP TABLE IF EXISTS temp.rekey');
  run(db, 'CREATE TEMP TABLE rekey (old INTEGER PRIMARY KEY, sec INTEGER NOT NULL, new INTEGER)');
  run(db, `INSERT INTO temp.rekey (old, sec) SELECT id, sec FROM (
      SELECT id, CAST(strftime('%s', received_at) AS INTEGER) AS sec FROM messages WHERE key_stale = 1)
    WHERE sec >= 0 AND sec < ?`, [KEY_MAX_SECOND]);
  // slots of a second continue after the highest ID of that second that stays where it is
  run(db, `UPDATE temp.rekey SET new = r.new FROM (
      SELECT k.old, k.sec * ?1 + coalesce((SELECT max(m.id) + 1 - k.sec * ?1 FROM messages m
          WHERE m.id >= k.sec * ?1 AND m.id < (k.sec + 1) * ?1 AND m.id NOT IN (SELECT old FROM temp.rekey)), 0)
        + row_number() OVER (PARTITION BY k.sec ORDER BY k.old) - 1 AS new
      FROM temp.rekey k) r
    WHERE r.old = temp.rekey.old`, [KEY_SLOTS]);
  run(db, 'DELETE FROM temp.rekey WHERE new >= (sec + 1) * ?', [KEY_SLOTS]);
  const moved = Number(db.selectValue('SELECT count(*) FROM temp.rekey'));
  if (moved > 0) {
    for (const t of ['messages', ...MESSAGE_CHILDREN]) {
      const col = t === 'messages' ? 'id' : 'message';
      run(db, `UPDATE ${t} SET ${col} = -${col} - 1 WHERE ${col} IN (SELECT old FROM temp.rekey)`);
    }
    for (const t of ['messages', ...MESSAGE_CHILDREN]) {
      const col = t === 'messages' ? 'id' : 'message';
      run(db, `UPDATE ${t} SET ${col} = (SELECT new FROM temp.rekey WHERE old = -${t}.${col} - 1)${t === 'messages' ? ', key_stale = 0' : ''}
        WHERE ${col} < 0`);
    }
    run(db, `INSERT INTO settings (k, v) VALUES (?, X'01') ON CONFLICT (k) DO UPDATE SET v = excluded.v`, [reindexKey]);
    // a scan of the folders that is under way walks by ID: a row that changed its place would be left out
    run(db, 'INSERT OR IGNORE INTO folder_dirty (message) SELECT new FROM temp.rekey WHERE EXISTS (SELECT 1 FROM folder_scans WHERE done = 0)');
  }
  run(db, 'DROP TABLE temp.rekey');
  return moved;
}

function deleteMessageRow(db: SqlDb, id: number): void {
  run(db, 'DELETE FROM fts_messages WHERE rowid = ?', [id]);
  run(db, 'DELETE FROM messages WHERE id = ?', [id]);
}

/** Change kind of a moved classification (the backend's `decision_engine::PRIORITY_CHANGED`). */
export const PRIORITY_CHANGED = 'priority.updated';
/** Model version stored for a synced result no model has decided yet (an override before the first classification). */
export const NO_MODEL = 'none';

/** The Screener state sync delivers: a choice, or none (no choice / cleared). */
export type SyncedScreener = ScreenerChoice | 'none';

/** Keyed address hashes of the From sender of message row `id` (empty while its envelope is not known). */
export function senderKeysOf(db: SqlDb, id: number): string[] {
  return db.selectArrays(`SELECT k.addr_key FROM message_correspondents mc JOIN correspondents k ON k.id = mc.correspondent
    WHERE mc.message = ? AND mc.role = 'from'`, [id]).map(([k]) => String(k));
}

/** Records (or with null clears) the Screener choice of each sender key. */
export function setScreenerTx(db: SqlDb, keys: readonly string[], choice: ScreenerChoice | null, now: string): void {
  for (const k of keys) {
    if (choice === null) run(db, 'DELETE FROM screener_senders WHERE addr_key = ?', [k]);
    else {
      run(db, `INSERT INTO screener_senders (addr_key, choice, decided_at) VALUES (?, ?, ?)
        ON CONFLICT (addr_key) DO UPDATE SET choice = excluded.choice, decided_at = excluded.decided_at`, [k, choice, now]);
    }
  }
}

/**
 * Stores one validated result for message row `id`. A result of an older message revision than the stored one is
 * ignored. `screener` (from sync) is kept beside it; undefined keeps the stored one. Returns whether it was stored.
 */
export function storeClassificationTx(db: SqlDb, id: number, c: ClassificationInput, screener?: SyncedScreener): boolean {
  const prev = db.selectValue('SELECT revision FROM classifications WHERE message = ?', [id]);
  if (prev !== undefined && prev !== null && Number(prev) > c.revision) return false;
  // categories (P10.11): undefined keeps the stored ones; null (not decided) clears them.
  const keep = c.categories === undefined ? 1 : 0;
  const categories = c.categories ? JSON.stringify(c.categories) : null;
  run(db, `INSERT INTO classifications (message, decision, score, model_version, revision, reasons, screener, categories) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (message) DO UPDATE SET decision = excluded.decision, score = excluded.score,
      model_version = excluded.model_version, revision = excluded.revision, reasons = excluded.reasons,
      screener = coalesce(excluded.screener, classifications.screener),
      categories = CASE WHEN ? = 1 THEN classifications.categories ELSE excluded.categories END`,
  [id, c.decision, c.score ?? -1, c.modelVersion, c.revision, JSON.stringify(c.reasons), screener ?? null, categories, keep]);
  return true;
}

/** Applies the synced Screener state kept on message row `id`'s result to its sender, when both are known. */
export function applySyncedScreenerTx(db: SqlDb, id: number, now: string): void {
  const state = db.selectValue('SELECT screener FROM classifications WHERE message = ?', [id]);
  if (state !== 'none' && !isScreenerChoice(state)) return;
  setScreenerTx(db, senderKeysOf(db, id), state === 'none' ? null : state, now);
}

function syncedScreener(v: unknown): SyncedScreener | undefined {
  return v === 'none' || isScreenerChoice(v) ? v : undefined;
}

/**
 * Applies the user's classification of one message of `accountId` as sync delivered it. Unknown messages and other
 * accounts' messages are skipped; an invalid result is skipped (codes only, I-06). Returns whether it was stored.
 */
export function applyClassificationTx(db: SqlDb, accountId: string, messageId: string, k: MessageClassification, now: string): boolean {
  const row = db.selectArrays('SELECT id, account_id FROM messages WHERE message_id = ?', [messageId])[0];
  if (!row || String(row[1]) !== accountId) return false;
  const id = Number(row[0]);
  let input: ClassificationInput;
  try {
    input = checkClassification({
      messageId, decision: k.decision, reasons: k.reasons, score: k.score ?? null,
      modelVersion: k.model_version ?? NO_MODEL, revision: k.message_revision, categories: k.categories ?? null,
    });
  } catch (e) {
    if (e instanceof ClassificationError) return false;
    throw e;
  }
  const screener = syncedScreener(k.screener);
  const stored = storeClassificationTx(db, id, input, screener);
  // The Screener choice is the user's current one, whatever revision the result belongs to.
  if (screener !== undefined) {
    if (!stored) run(db, 'UPDATE classifications SET screener = ? WHERE message = ?', [screener, id]);
    applySyncedScreenerTx(db, id, now);
  }
  return stored;
}

/**
 * Applies one snapshot page. `first` starts a new snapshot generation: the page's cursor becomes the watermark the
 * account continues from, the remembered event IDs are cleared and the folder set is replaced (folders come on the
 * first page only). The last page (no next_page_token) drops the account's messages this snapshot did not return
 * and puts the account back to `live`. A later page continues the snapshot in progress (an interrupted snapshot
 * resumes from its stored token; re-applying a page is harmless).
 */
export function applySnapshotPageTx(
  db: SqlDb, accountId: string, page: Snapshot, first: boolean, folders: readonly SealedFolder[], updatedAt: string,
): SnapshotPageResult {
  if (page.account.account_id !== accountId) throw new SyncStateError('snapshot page of another account');
  const st = readSyncState(db, accountId);
  if (!first && st?.phase !== 'snapshot') throw new SyncStateError('no snapshot in progress');
  writeAccount(db, page.account);
  const gen = first ? (st?.snapshotGen ?? 0) + 1 : (st as SyncState).snapshotGen;
  const token = page.next_page_token ?? null;
  if (first) {
    run(db, `INSERT INTO sync_cursors (account_id, cursor, updated_at, phase, last_seq, snapshot_gen, snapshot_token)
      VALUES (?, ?, ?, 'snapshot', NULL, ?, ?)
      ON CONFLICT (account_id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at, phase = 'snapshot',
        last_seq = NULL, snapshot_gen = excluded.snapshot_gen, snapshot_token = excluded.snapshot_token`,
    [accountId, page.cursor, updatedAt, gen, token]);
    run(db, 'DELETE FROM sync_events WHERE account_id = ?', [accountId]);
    for (const f of folders) writeFolder(db, accountId, f, gen);
    run(db, 'DELETE FROM folders WHERE account_id = ? AND snapshot_gen < ?', [accountId, gen]);
  } else {
    for (const f of folders) writeFolder(db, accountId, f, gen);
    run(db, 'UPDATE sync_cursors SET snapshot_token = ?, updated_at = ? WHERE account_id = ?', [token, updatedAt, accountId]);
  }
  for (const m of page.messages) {
    writeMessage(db, accountId, m, gen);
    placeMessage(db, accountId, m.message_id, m.placement);
    if (m.classification) applyClassificationTx(db, accountId, m.message_id, m.classification, updatedAt);
  }
  if (token !== null) return { done: false };
  run(db, 'DELETE FROM fts_messages WHERE rowid IN (SELECT id FROM messages WHERE account_id = ? AND snapshot_gen < ?)', [accountId, gen]);
  run(db, 'DELETE FROM messages WHERE account_id = ? AND snapshot_gen < ?', [accountId, gen]);
  run(db, `DELETE FROM threads WHERE account_id = ? AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.thread_id)`, [accountId]);
  // The first complete snapshot sets the point new mail is announced from; a later one keeps it (P21.09).
  run(db, `UPDATE sync_cursors SET phase = 'live', snapshot_token = NULL, updated_at = ?, notify_since = coalesce(notify_since, ?)
    WHERE account_id = ?`, [updatedAt, updatedAt, accountId]);
  return { done: true };
}

interface Fields {
  ids: Map<string, string[]>;
  counts: Map<string, number>;
  flags: Map<string, boolean>;
  codes: Map<string, string>;
  malformed: boolean;
}

function decodeFields(c: Change): Fields {
  const out: Fields = { ids: new Map(), counts: new Map(), flags: new Map(), codes: new Map(), malformed: false };
  for (const f of c.fields) {
    switch (f.type) {
      case 'id':
        out.ids.set(f.key, [...(out.ids.get(f.key) ?? []), f.value]);
        break;
      case 'count': {
        const n = /^\d{1,16}$/.test(f.value) ? Number(f.value) : NaN;
        if (Number.isSafeInteger(n)) out.counts.set(f.key, n);
        else out.malformed = true;
        break;
      }
      case 'flag':
        if (f.value === 'true' || f.value === 'false') out.flags.set(f.key, f.value === 'true');
        else out.malformed = true;
        break;
      case 'code':
        out.codes.set(f.key, f.value);
        break;
    }
  }
  return out;
}

/** RFC 3339 UTC of a Unix-ms count, without a fractional part when it is zero (the snapshot's own format). */
export function receivedAtFromMs(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

/** `inserted`: applied, and the message was not here before. */
type Outcome = 'applied' | 'inserted' | 'ignored' | 'resync';

function folderSetOf(db: SqlDb, accountId: string, f: Fields): string[] | null | 'invalid' {
  const count = f.counts.get('folder_count');
  if (count === undefined) return null;
  const ids = [...new Set(f.ids.get('folder_id') ?? [])];
  if (ids.length !== count) return 'invalid';
  for (const id of ids) {
    if (db.selectValue('SELECT 1 FROM folders WHERE folder_id = ? AND account_id = ?', [id, accountId]) === undefined) return 'invalid';
  }
  return ids;
}

function applyMessageChange(db: SqlDb, accountId: string, c: Change, f: Fields, deletedLater: ReadonlySet<string>): Outcome {
  const cur = db.selectArrays('SELECT id, revision, account_id, thread_id, received_at FROM messages WHERE message_id = ?', [c.entity_id])[0];
  if (cur && String(cur[2]) !== accountId) return 'ignored';
  if (cur && Number(cur[1]) >= c.entity_revision) return 'ignored';
  if (!cur && deletedLater.has(c.entity_id)) return 'ignored';
  if (f.malformed) return 'resync';
  const folders = folderSetOf(db, accountId, f);
  if (folders === 'invalid') return 'resync';
  const thread = f.ids.get('thread_id')?.[0];
  const ms = f.counts.get('received_at_ms');
  const receivedAt = ms === undefined ? undefined : receivedAtFromMs(ms);
  const size = f.counts.get('size');
  const flagOf = (k: string) => f.flags.get(k);
  if (!cur) {
    if (thread === undefined || receivedAt === undefined || size === undefined || folders === null) return 'resync';
    writeMessage(db, accountId, {
      message_id: c.entity_id, thread_id: thread, received_at: receivedAt, size, revision: c.entity_revision, folder_ids: folders,
      flags: { seen: flagOf('seen') ?? false, flagged: flagOf('flagged') ?? false, answered: flagOf('answered') ?? false, draft: flagOf('draft') ?? false },
    }, null);
    return 'inserted';
  }
  const id = Number(cur[0]);
  const sets: string[] = ['revision = ?'];
  const bind: SqlValue[] = [c.entity_revision];
  for (const k of ['seen', 'flagged', 'answered', 'draft'] as const) {
    const v = flagOf(k);
    if (v !== undefined) { sets.push(`${k} = ?`); bind.push(flag(v)); }
  }
  if (thread !== undefined) { sets.push('thread_id = ?'); bind.push(thread); }
  if (receivedAt !== undefined) { sets.push('received_at = ?'); bind.push(receivedAt); }
  if (size !== undefined) { sets.push('size = ?'); bind.push(size); }
  run(db, `UPDATE messages SET ${sets.join(', ')} WHERE id = ?`, [...bind, id]);
  if (folders !== null) replaceLocations(db, id, accountId, folders);
  if (thread !== undefined || receivedAt !== undefined) touchThread(db, accountId, thread ?? String(cur[3]), receivedAt ?? String(cur[4]));
  return 'applied';
}

/** Change kinds of the user's own folders (the backend's `service::folder_operations`). */
const PLACEMENTS_UPDATED = 'placements.updated';
const USER_FOLDERS_UPDATED = 'user_folders.updated';

/** Writes where the user put a message of `accountId`; false when it is not here. */
function placeMessage(db: SqlDb, accountId: string, messageId: string, place: string | undefined): boolean {
  const id = db.selectValue('SELECT id FROM messages WHERE message_id = ? AND account_id = ?', [messageId, accountId]);
  if (typeof id !== 'number' && typeof id !== 'bigint') return false;
  writePlacementTx(db, Number(id), place ?? null);
  return true;
}

function applyChange(db: SqlDb, accountId: string, c: Change, deletedLater: ReadonlySet<string>, now: string): Outcome {
  if (c.kind === PRIORITY_CHANGED) {
    return c.classification && applyClassificationTx(db, accountId, c.entity_id, c.classification, now) ? 'applied' : 'ignored';
  }
  if (c.kind === PLACEMENTS_UPDATED) {
    const placed = (c.placements ?? []).filter((p) => placeMessage(db, accountId, p.message_id, p.placement));
    return placed.length > 0 ? 'applied' : 'ignored';
  }
  const f = decodeFields(c);
  if (c.kind === 'message.deleted') {
    const cur = db.selectArrays('SELECT id, revision, account_id FROM messages WHERE message_id = ?', [c.entity_id])[0];
    if (!cur || String(cur[2]) !== accountId || Number(cur[1]) > c.entity_revision) return 'ignored';
    deleteMessageRow(db, Number(cur[0]));
    return 'applied';
  }
  if (c.kind.startsWith('message.')) return applyMessageChange(db, accountId, c, f, deletedLater);
  if (c.kind === 'folder.deleted') {
    const n = Number(db.selectValue('SELECT count(*) FROM folders WHERE folder_id = ? AND account_id = ? AND revision <= ?',
      [c.entity_id, accountId, c.entity_revision]));
    if (n === 0) return 'ignored';
    run(db, 'DELETE FROM folders WHERE folder_id = ? AND account_id = ?', [c.entity_id, accountId]);
    return 'applied';
  }
  if (c.kind.startsWith('folder.')) {
    // Folder names are content and never travel in a change: a folder the client does not have at this revision
    // comes with the next snapshot.
    const rev = db.selectValue('SELECT revision FROM folders WHERE folder_id = ? AND account_id = ?', [c.entity_id, accountId]);
    return rev !== undefined && Number(rev) >= c.entity_revision ? 'ignored' : 'resync';
  }
  if (c.kind === 'account.updated' && c.entity_id === accountId) {
    const state = f.codes.get('connection_state');
    if (state === undefined || !CONNECTION_STATES.has(state)) return 'ignored';
    run(db, 'UPDATE accounts SET connection_state = ?, revision = ? WHERE account_id = ? AND revision < ?',
      [state as ConnectionState, c.entity_revision, accountId, c.entity_revision]);
    return 'applied';
  }
  return 'ignored';
}

/**
 * The messages of `inserted` that are new mail (P21.09, ADR-0030) as the page left them. A history backfill inserts old
 * messages the same way, so one received before the mailbox was first complete here is not new. `received_at` counts
 * whole seconds: the second of that moment belongs to the new mail.
 */
function newMail(db: SqlDb, accountId: string, inserted: readonly string[]): string[] {
  if (inserted.length === 0) return [];
  const since = Date.parse(String(db.selectValue('SELECT notify_since FROM sync_cursors WHERE account_id = ?', [accountId]) ?? ''));
  if (Number.isNaN(since)) return [];
  const from = Math.floor(since / 1000) * 1000;
  return inserted.filter((id) => {
    const at = db.selectValue(`SELECT received_at FROM messages m WHERE m.message_id = ? AND m.seen = 0 AND m.draft = 0 AND EXISTS (
      SELECT 1 FROM message_locations l JOIN folders f ON f.folder_id = l.folder_id WHERE l.message = m.id AND f.role = 'inbox')`, [id]);
    return typeof at === 'string' && Date.parse(at) >= from;
  });
}

/**
 * Applies one change page in order of `seq` and moves the account to `next_cursor`. Gaps in seq are normal; a change
 * at or below the applied position, or whose event ID was already applied, is skipped (duplicate delivery).
 */
export function applyChangePageTx(db: SqlDb, accountId: string, page: ChangePage, updatedAt: string): ChangePageResult {
  const st = readSyncState(db, accountId);
  if (!st) throw new SyncStateError('no cursor for this account');
  if (st.phase === 'snapshot') throw new SyncStateError('snapshot in progress');
  let lastSeq = st.lastSeq;
  let resync = st.phase === 'resync';
  let applied = 0;
  let skipped = 0;
  let folders: true | undefined;
  const inserted: string[] = [];
  const sorted = [...page.changes].sort((a, b) => a.seq - b.seq);
  const deletedLater = new Set(sorted.filter((c) => c.kind === 'message.deleted').map((c) => c.entity_id));
  for (const c of sorted) {
    if (!Number.isSafeInteger(c.seq) || c.seq < 1) throw new SyncStateError('change without a valid seq');
    const dup = (lastSeq !== null && c.seq <= lastSeq)
      || db.selectValue('SELECT 1 FROM sync_events WHERE account_id = ? AND event_id = ?', [accountId, c.event_id]) !== undefined;
    if (dup) { skipped++; continue; }
    const outcome = applyChange(db, accountId, c, deletedLater, updatedAt);
    if (outcome === 'inserted') inserted.push(c.entity_id);
    if (outcome === 'applied' || outcome === 'inserted') applied++;
    else skipped++;
    if (outcome === 'resync') resync = true;
    if (c.kind === USER_FOLDERS_UPDATED) folders = true;
    run(db, 'INSERT OR IGNORE INTO sync_events (account_id, event_id, seq) VALUES (?, ?, ?)', [accountId, c.event_id, c.seq]);
    lastSeq = lastSeq === null ? c.seq : Math.max(lastSeq, c.seq);
  }
  run(db, 'UPDATE sync_cursors SET cursor = ?, last_seq = ?, phase = ?, updated_at = ? WHERE account_id = ?',
    [page.next_cursor, lastSeq, resync ? 'resync' : 'live', updatedAt, accountId]);
  run(db, `DELETE FROM sync_events WHERE account_id = ? AND seq <= (
    SELECT seq FROM sync_events WHERE account_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)`, [accountId, accountId, EVENT_MEMORY]);
  const arrived = newMail(db, accountId, inserted);
  return { applied, skipped, resync, ...(folders ? { folders } : {}), ...(arrived.length > 0 ? { arrived } : {}) };
}

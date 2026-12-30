// SPDX-License-Identifier: AGPL-3.0-only
// Which message is in which of the user's folders (P25.06, ADR-0037 "Where membership is computed"; docs/architecture/client.md
// "Folders"). `folder_matches` holds what each filter lets in, whatever the place or the provider folder of a message, so mail
// that comes back from Trash needs no scan. It is written when an envelope is stored, when a fact of a message changed
// (`folder_dirty`, by a trigger), and by the scan after a filter changed: from the newest message down, a chunk at a time, each
// chunk replacing the matches of its own range. A list walks `(folder_id, message)` from its end and stops at the page.
// The functions run inside the calls of LocalStore; nothing here is a provider action (I-07) and no model runs (I-02).
import { type Decider, type FolderDefinition, type MailFacts, evaluate, EMPTY_DEFINITION } from './folderFilter';
import { ACTIVE_ACCOUNT, FOLDERS_COUNT, type HiddenMail, IN_SPAM_OR_TRASH, IN_USER_FOLDER, PLACE_COUNTS, notSnoozed } from './importance';
import { SCREENER_DENIED, SCREENER_WAITING, screenerWaitingBind } from './screener';
import { KEY_MAX_SECOND, KEY_SLOTS } from './search';
import { run, type SqlDb, type SqlValue } from './sql';
import { readFilter } from './userFolders';

/** A filter as it is asked. */
export interface FolderFilter {
  readonly folderId: string;
  readonly definition: FolderDefinition;
  readonly pausedAt: string | null;
  /** It asks for To or Cc, which are sealed one by one. */
  readonly toCc: boolean;
}

export type { HiddenMail } from './importance';

export interface UserFolderQuery {
  folderId: string;
  /** One mailbox; omitted = every active one. */
  accountId?: string;
  snoozed?: HiddenMail;
  limit?: number;
  before?: { receivedAt: string; messageId: string };
}

/** Where else a message of a folder's list (P25.09) or of Primary (P26.01) is. */
export interface InUserFolders {
  /** The user put it here, so it is in no other folder. */
  readonly byHand: boolean;
  /** The folders that have it, the one of the list too, in no order. */
  readonly folders: readonly string[];
}

/** In which lists a message is (P26.02): what decides whether new mail is announced. */
export interface MailPlace {
  /** The list of Primary has it, whatever a snooze hides. */
  readonly primary: boolean;
  /** The user's folders that have it, with their notification switch. */
  readonly folders: readonly { readonly folderId: string; readonly notify: boolean }[];
  /** False: a filter still waits for something of the message, so this can change. */
  readonly settled: boolean;
}

/** In which lists a message is now, for a move by hand (P26.06). */
export interface MailSpot {
  /** The list of Primary has it. */
  readonly primary: boolean;
  /** The user's folders whose list has it, in their order. */
  readonly folders: readonly string[];
}

/** One step of the scan. */
export interface ScanChunk {
  /** Something is left to do. */
  readonly more: boolean;
  /** A filter was run over messages it had not seen: `folderScanProgress` says something else now. */
  readonly scanned: boolean;
  /** A message came into a folder or left one. */
  readonly changed: boolean;
}

/** How much of the mail on this device a filter has seen. */
export interface FolderScanProgress {
  readonly folderId: string;
  readonly done: number;
  readonly total: number;
  /** Everything was seen: a count is final, and an empty folder is empty. */
  readonly complete: boolean;
}

/** One message of the preview of a filter (P25.08). */
export interface PreviewRow {
  readonly messageId: string;
  readonly accountId: string;
  readonly receivedAt: string;
  /** The From header, or '' when there is none. */
  readonly sender: string;
  readonly subject: string;
  /** What saving does to it: it comes in, goes out, or stays. */
  readonly change: 'in' | 'out' | 'stay';
  /** The entry of the new filter that decided; null: none does, or the user put it here. */
  readonly by: Decider | null;
}

/** What saving a filter would do to the messages of one step, the newest first. */
export interface PreviewChunk {
  /** Where the next step begins; null after the last one. */
  readonly next: number | null;
  /** At most `PREVIEW_ROWS` of each kind. */
  readonly rows: readonly PreviewRow[];
  /** In the folder now, by its filter or by hand; after saving it holds `now` + `in` - `out`. */
  readonly now: number;
  readonly in: number;
  readonly out: number;
  /** Matches in Spam or Trash, and those the user put somewhere else by hand: they do not come in. */
  readonly blocked: number;
  readonly byHand: number;
  /** With the last step: mail is still being read, so more can match. */
  readonly partial: boolean;
}
/** Rows of one kind a step gives back, and a preview holds. */
export const PREVIEW_ROWS = 100;

/** Filters one step runs together, at most: they share the reading of the messages. */
const SCAN_TOGETHER = 20;
/** Messages of one step at least, however many filters there are. */
const SCAN_AT_LEAST = 25;
/** `messages.envelope_state` of a message that waits for its headers, and for its preview. */
const NO_HEADERS = 0;
const NO_PREVIEW = 1;

const uses = (d: FolderDefinition, field: string) => [...d.cards.flatMap((c) => c.rows), ...d.except.rows].some((r) => r.field === field);

/** Whether the filter can let anything in: "Except" alone does not. */
export function hasFilter(definition: string): boolean {
  const d = readFilter(definition)?.definition;
  return d !== undefined && d.senders.length + d.cards.length > 0;
}

export function folderFilter(folderId: string, definition: string, pausedAt: string | null): FolderFilter {
  const d = readFilter(definition)?.definition ?? EMPTY_DEFINITION;
  return { folderId, definition: d, pausedAt, toCc: uses(d, 'to_cc') };
}

/** The folders whose filter lets the message in; without an envelope (null) none does. */
export function foldersOfMail(filters: readonly FolderFilter[], facts: MailFacts | null): Set<string> {
  return new Set(facts === null ? [] : filters.filter((f) => evaluate(f.definition, facts, f.pausedAt).in).map((f) => f.folderId));
}

// ── Writing ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The filter of a folder changed (or it has one now, or none any more): the scan begins again; what matched stays until it is there. */
export function filterChangedTx(db: SqlDb, folderId: string, filtered: boolean): void {
  if (filtered) {
    run(db, 'INSERT INTO folder_scans (folder_id, next, done) VALUES (?, NULL, 0) ON CONFLICT (folder_id) DO UPDATE SET next = NULL, done = 0', [folderId]);
    return;
  }
  run(db, 'DELETE FROM folder_scans WHERE folder_id = ?', [folderId]);
  run(db, 'DELETE FROM folder_matches WHERE folder_id = ?', [folderId]);
}

/** Writes in which folders the message is by its filters; whether that is something new. */
export function writeMatchesTx(db: SqlDb, message: number, folders: ReadonlySet<string>): boolean {
  const was = new Set(db.selectArrays('SELECT folder_id FROM folder_matches WHERE message = ?', [message]).map(([id]) => String(id)));
  run(db, 'DELETE FROM folder_dirty WHERE message = ?', [message]);
  const gone = [...was].filter((id) => !folders.has(id));
  const added = [...folders].filter((id) => !was.has(id));
  for (const id of gone) run(db, 'DELETE FROM folder_matches WHERE folder_id = ? AND message = ?', [id, message]);
  for (const id of added) run(db, 'INSERT INTO folder_matches (folder_id, message) VALUES (?, ?)', [id, message]);
  return gone.length + added.length > 0;
}

/** What the next step of the scan reads, and for which filters; null when nothing is left. */
export interface ScanStep {
  /** `[id, message_id, account_id, received_at, size, has_attachments, envelope]`, the newest first. */
  readonly rows: readonly unknown[][];
  readonly filters: readonly FolderFilter[];
  /** The part of the walk these rows are, `[low, high)`; null = messages whose facts changed. */
  readonly range: { readonly low: number; readonly high: number; readonly last: boolean } | null;
}

const ROW = 'm.id, m.message_id, m.account_id, m.received_at, m.size, m.has_attachments, m.envelope';

export function nextScanStep(db: SqlDb, filters: readonly FolderFilter[], limit: number): ScanStep | null {
  const size = (n: number) => Math.max(SCAN_AT_LEAST, Math.min(limit, Math.floor((limit * SCAN_TOGETHER) / Math.max(1, n))));
  const dirty = db.selectArrays(`SELECT ${ROW} FROM folder_dirty d JOIN messages m ON m.id = d.message ORDER BY d.message DESC LIMIT ?`, [size(filters.length)]);
  if (dirty.length > 0) return { rows: dirty, filters, range: null };
  // the pinned folders first, then the order of the sidebar; those that stand at the same message go together
  const waiting = db.selectArrays(`SELECT s.folder_id, s.next FROM folder_scans s JOIN user_folders u ON u.folder_id = s.folder_id
    WHERE s.done = 0 ORDER BY u.pin_position IS NULL, u.pin_position, u.position`);
  const [first] = waiting;
  if (!first) return null;
  const together = new Set(waiting.filter(([, next]) => next === first[1]).slice(0, SCAN_TOGETHER).map(([id]) => String(id)));
  const high = first[1] === null ? Number.MAX_SAFE_INTEGER : Number(first[1]);
  const rows = db.selectArrays(`SELECT ${ROW} FROM messages m WHERE m.id < ? ORDER BY m.id DESC LIMIT ?`, [high, limit]);
  const last = rows.length < limit;
  return { rows, filters: filters.filter((f) => together.has(f.folderId)), range: { low: last ? 0 : Number(rows.at(-1)?.[0]), high, last } };
}

/** Writes what a step found (`found`: the folders of each row) and where the walk goes on; whether a folder changed. */
export function writeScanStepTx(db: SqlDb, step: ScanStep, found: ReadonlyMap<number, ReadonlySet<string>>): boolean {
  const { range } = step;
  if (range === null) return [...found].map(([id, folders]) => writeMatchesTx(db, id, folders)).includes(true);
  let changed = false;
  for (const { folderId } of step.filters) {
    const was = new Set(db.selectArrays('SELECT message FROM folder_matches WHERE folder_id = ? AND message >= ? AND message < ?', [folderId, range.low, range.high]).map(([id]) => Number(id)));
    for (const [id, folders] of found) {
      const is = folders.has(folderId);
      if (is && !was.delete(id)) {
        run(db, 'INSERT INTO folder_matches (folder_id, message) VALUES (?, ?)', [folderId, id]);
        changed = true;
      }
    }
    for (const id of was) run(db, 'DELETE FROM folder_matches WHERE folder_id = ? AND message = ?', [folderId, id]);
    changed ||= was.size > 0;
    run(db, 'UPDATE folder_scans SET next = ?, done = ? WHERE folder_id = ?', [range.low, Number(range.last), folderId]);
  }
  return changed;
}

// ── Reading ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What a list and a count of folders ask of a message besides its folder: one piece for both, so that they agree. */
export function shownWhere(screenerSince: string | null, snoozed: HiddenMail | undefined): { sql: string; bind: SqlValue[] } {
  const parts = [IN_USER_FOLDER, ACTIVE_ACCOUNT];
  const bind: SqlValue[] = [];
  if (screenerSince !== null) {
    parts.push(`NOT ${SCREENER_WAITING}`, `NOT ${SCREENER_DENIED}`);
    bind.push(...screenerWaitingBind(screenerSince));
  }
  const awake = notSnoozed(snoozed);
  parts.push(...awake.parts);
  bind.push(...awake.bind);
  return { sql: parts.join(' AND '), bind };
}

/** The user put the message somewhere that is there. */
export const PLACED = `EXISTS (SELECT 1 FROM folder_placements p WHERE p.message = m.id AND ${PLACE_COUNTS})`;

/** The two ways into a folder. The CROSS JOIN keeps the index of the folder outside, so its order is the order of the walk. */
const WAYS = [
  { byHand: false, others: '(SELECT group_concat(x.folder_id) FROM folder_matches x WHERE x.message = m.id)', from: 'folder_matches f CROSS JOIN messages m ON m.id = f.message', where: `NOT ${PLACED}` },
  { byHand: true, others: 'f.folder_id', from: 'folder_placements f CROSS JOIN messages m ON m.id = f.message', where: 'f.placed = 1' },
] as const;

/**
 * The row IDs of one page of a folder, newest first. A message ID is time order (`timeKey`), but within one second the lists
 * order by `message_id`: the second of the last row is read whole, and the page is sorted and cut. The rows whose ID says
 * nothing about their time (`key_stale`, normally none) are read beside the walks. The walk also says which folders have the
 * message, so that no row is read again for it.
 */
export function userFolderPage(db: SqlDb, q: UserFolderQuery, limit: number, screenerSince: string | null): ({ id: number } & InUserFolders)[] {
  if (db.selectValue('SELECT 1 FROM user_folders WHERE folder_id = ? AND shown = 1', [q.folderId]) === undefined) return [];
  const shown = shownWhere(screenerSince, q.snoozed);
  const where = [shown.sql];
  const bind = [...shown.bind];
  let end = KEY_MAX_SECOND * KEY_SLOTS;
  if (q.accountId !== undefined) {
    where.push('m.account_id = ?');
    bind.push(q.accountId);
  }
  if (q.before) {
    where.push('(m.received_at < ? OR (m.received_at = ? AND m.message_id < ?))');
    bind.push(q.before.receivedAt, q.before.receivedAt, q.before.messageId);
    const second = Math.floor(Date.parse(q.before.receivedAt) / 1000);
    if (second >= 0 && second < KEY_MAX_SECOND) end = (second + 1) * KEY_SLOTS;
  }
  const page: ({ id: number; at: string; messageId: string } & InUserFolders)[] = [];
  const read = (sql: string, params: SqlValue[]) => {
    const rows = db.selectArrays(sql, params).map(([id, at, messageId, folders, byHand]) =>
      ({ id: Number(id), at: String(at), messageId: String(messageId), folders: String(folders).split(','), byHand: byHand === 1 }));
    page.push(...rows);
    return rows;
  };
  const overlay = 'LEFT JOIN message_overlay o ON o.message = m.id';
  for (const way of WAYS) {
    const sql = (more: string) => `SELECT m.id, m.received_at, m.message_id, ${way.others}, ${Number(way.byHand)} FROM ${way.from} ${overlay}
      WHERE f.folder_id = ? AND f.message >= ? AND f.message < ? AND ${way.where} AND m.key_stale = 0 AND ${where.join(' AND ')} ${more}`;
    const rows = read(sql('ORDER BY f.message DESC LIMIT ?'), [q.folderId, 0, end, ...bind, limit]);
    const last = rows.at(-1);
    if (last !== undefined && rows.length === limit) read(sql(''), [q.folderId, Math.floor(last.id / KEY_SLOTS) * KEY_SLOTS, last.id, ...bind]);
  }
  if (db.selectValue('SELECT 1 FROM messages WHERE key_stale = 1 LIMIT 1') !== undefined) {
    read(`SELECT m.id, m.received_at, m.message_id, CASE WHEN ${PLACED} THEN ? ELSE ${WAYS[0].others} END, ${PLACED} FROM messages m ${overlay} WHERE m.key_stale = 1
      AND CASE WHEN ${PLACED}
        THEN EXISTS (SELECT 1 FROM folder_placements p WHERE p.message = m.id AND p.placed = 1 AND p.folder_id = ?)
        ELSE EXISTS (SELECT 1 FROM folder_matches f WHERE f.message = m.id AND f.folder_id = ?) END
      AND ${where.join(' AND ')} ORDER BY m.received_at DESC, m.message_id DESC LIMIT ?`, [q.folderId, q.folderId, q.folderId, ...bind, limit]);
  }
  const less = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
  return page.sort((a, b) => less(a.at, b.at) || less(a.messageId, b.messageId)).slice(0, limit);
}

/** In which of the user's folders these rows of Primary are too: read once for the page. One that the user put there is in no folder. */
export function foldersOfPage(db: SqlDb, rows: readonly number[]): Map<number, InUserFolders> {
  return new Map(db.selectArrays(`SELECT m.id, ${PLACED}, ${WAYS[0].others} FROM messages m WHERE m.id IN (SELECT value FROM json_each(?))`, [JSON.stringify(rows)])
    .map(([id, placed, folders]) => [Number(id), { byHand: placed === 1, folders: placed === 1 || folders === null ? [] : String(folders).split(',') }]));
}

/** `[message ID, folder, its notification switch]` for these messages, by the clause of the folders' lists and in their order. */
function listedIn(db: SqlDb, messageIds: readonly string[], screenerSince: string | null): { messageId: string; folderId: string; notify: boolean }[] {
  const shown = shownWhere(screenerSince, undefined);
  return db.selectArrays(`SELECT m.message_id, u.folder_id, u.notify FROM messages m LEFT JOIN message_overlay o ON o.message = m.id CROSS JOIN user_folders u
    WHERE m.message_id IN (SELECT value FROM json_each(?)) AND u.shown = 1 AND ${FOLDERS_COUNT} AND CASE WHEN ${PLACED}
      THEN EXISTS (SELECT 1 FROM folder_placements p WHERE p.message = m.id AND p.placed = 1 AND p.folder_id = u.folder_id)
      ELSE EXISTS (SELECT 1 FROM folder_matches f WHERE f.message = m.id AND f.folder_id = u.folder_id) END
    AND ${shown.sql} ORDER BY u.position`, [JSON.stringify(messageIds), ...shown.bind])
    .map(([messageId, folderId, notify]) => ({ messageId: String(messageId), folderId: String(folderId), notify: Number(notify) === 1 }));
}

/** The user's folders that have each of these messages. */
export function foldersOfMessages(db: SqlDb, messageIds: readonly string[], screenerSince: string | null): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const { messageId, folderId } of listedIn(db, messageIds, screenerSince)) found.set(messageId, [...found.get(messageId) ?? [], folderId]);
  return found;
}

/** The user's folders that have the message, by the clause of their lists, and whether a filter still waits for a part of it. */
export function foldersOfMessage(db: SqlDb, messageId: string, filters: readonly FolderFilter[], screenerSince: string | null): Omit<MailPlace, 'primary'> {
  const folders = listedIn(db, [messageId], screenerSince).map(({ folderId, notify }) => ({ folderId, notify }));
  const waits = filters.some(asksForAttachments) ? `${NO_HEADERS}, ${NO_PREVIEW}` : NO_HEADERS;
  const settled = filters.length === 0
    || db.selectValue(`SELECT 1 FROM messages m WHERE m.message_id = ? AND m.envelope_state IN (${waits}) AND NOT ${PLACED}`, [messageId]) === undefined;
  return { folders, settled };
}

/** All messages of one folder, by the clause of its list; what a live snooze hides is in it too. */
export function messagesInFolder(db: SqlDb, folderId: string, screenerSince: string | null): number {
  const shown = shownWhere(screenerSince, undefined);
  return WAYS.reduce((n, way) => n + Number(db.selectValue(`SELECT count(*) FROM ${way.from} LEFT JOIN message_overlay o ON o.message = m.id
    WHERE f.folder_id = ? AND ${way.where} AND ${shown.sql}`, [folderId, ...shown.bind])), 0);
}

/** Unread messages of every folder of the user, over every active mailbox: what the lists show, from one statement. */
export function unreadByFolder(db: SqlDb, screenerSince: string | null, snoozed: HiddenMail | undefined): Record<string, number> {
  const shown = shownWhere(screenerSince, snoozed);
  const rows = db.selectArrays(`WITH unread AS MATERIALIZED (
      SELECT m.id, p.placed, p.folder_id FROM messages m LEFT JOIN message_overlay o ON o.message = m.id
        LEFT JOIN folder_placements p ON p.message = m.id AND ${PLACE_COUNTS}
      WHERE coalesce(o.seen, m.seen) = 0 AND (p.folder_id IS NOT NULL OR (p.placed IS NULL AND EXISTS (SELECT 1 FROM folder_matches f WHERE f.message = m.id)))
        AND ${shown.sql}),
    counted AS (
      SELECT folder_id, count(*) AS n FROM unread WHERE placed = 1 GROUP BY folder_id
      UNION ALL SELECT f.folder_id, count(*) FROM unread u CROSS JOIN folder_matches f ON f.message = u.id WHERE u.placed IS NULL GROUP BY f.folder_id)
    SELECT u.folder_id, (SELECT coalesce(sum(c.n), 0) FROM counted c WHERE c.folder_id = u.folder_id) FROM user_folders u WHERE u.shown = 1`, shown.bind);
  return Object.fromEntries(rows.map(([id, n]) => [String(id), Number(n)]));
}

/** A mailbox is still learning which messages it has. */
const takesSnapshot = (db: SqlDb) => db.selectValue(`SELECT 1 FROM accounts a LEFT JOIN sync_cursors s ON s.account_id = a.account_id
  WHERE a.connection_state <> 'disabled' AND (s.phase IS NULL OR s.phase = 'snapshot') LIMIT 1`) !== undefined;

/** `[…ROW, in a folder's list, in Spam or Trash, put somewhere by the user, where]` of the messages before `before`, the newest first. */
export function previewStep(db: SqlDb, screenerSince: string | null, before: number | null, limit: number): unknown[][] {
  const shown = shownWhere(screenerSince, undefined);
  return db.selectArrays(`SELECT ${ROW}, ${shown.sql}, ${ACTIVE_ACCOUNT} AND ${IN_SPAM_OR_TRASH}, p.placed, p.folder_id
    FROM messages m LEFT JOIN message_overlay o ON o.message = m.id LEFT JOIN folder_placements p ON p.message = m.id AND ${PLACE_COUNTS}
    WHERE m.id < ? ORDER BY m.id DESC LIMIT ?`, [...shown.bind, before ?? Number.MAX_SAFE_INTEGER, limit]);
}

/** Whether messages still wait for what a filter asks of them; `attachments`: it asks for attachments too. */
export function mailArrives(db: SqlDb, attachments: boolean): boolean {
  return takesSnapshot(db) || db.selectValue(`SELECT 1 FROM messages m JOIN accounts a ON a.account_id = m.account_id
    WHERE a.connection_state <> 'disabled' AND m.envelope_state IN (${attachments ? `${NO_HEADERS}, ${NO_PREVIEW}` : NO_HEADERS}) LIMIT 1`) !== undefined;
}

/** Sorts one message into the numbers of a preview. `is`: what the new filter says; `was`: whether the one there is takes it. */
export function previewOf(at: { shown: boolean; blocked: boolean; placed: boolean; here: boolean }, is: { in: boolean; by: Decider | null }, was: boolean): PreviewRow['change'] | 'blocked' | 'byHand' | null {
  if (!at.shown) return at.blocked && is.in && !at.placed ? 'blocked' : null;
  if (at.placed) return at.here ? 'stay' : is.in ? 'byHand' : null;
  return is.in ? (was ? 'stay' : 'in') : was ? 'out' : null;
}

/**
 * How far each filter is. Seen = the scan passed the message and it has its envelope, or the server has none for it. A filter
 * that asks for attachments (`attachments`) waits for the second envelope step. Not complete while a mailbox takes its snapshot.
 */
export function scanProgress(db: SqlDb, attachments: ReadonlySet<string>): FolderScanProgress[] {
  const count = (known: string, from: number) => Number(db.selectValue(`SELECT count(*) FROM messages m
    JOIN accounts a ON a.account_id = m.account_id WHERE a.connection_state <> 'disabled' AND m.id >= ? AND ${known}`, [from]));
  const total = count('1', 0);
  const pending = takesSnapshot(db) || db.selectValue('SELECT 1 FROM folder_dirty LIMIT 1') !== undefined;
  const seen = new Map<string, number>();
  return db.selectArrays(`SELECT u.folder_id, s.next, s.done FROM user_folders u LEFT JOIN folder_scans s ON s.folder_id = u.folder_id
    WHERE u.shown = 1 ORDER BY u.position`).map(([id, next, finished]) => {
    const folderId = String(id);
    if (finished === null) return { folderId, done: total, total, complete: true }; // no filter
    const known = attachments.has(folderId) ? `m.envelope_state NOT IN (${NO_HEADERS}, ${NO_PREVIEW})` : `m.envelope_state <> ${NO_HEADERS}`;
    const from = Number(finished) === 1 ? 0 : next === null ? Number.MAX_SAFE_INTEGER : Number(next);
    const key = `${known} ${from}`;
    const done = seen.get(key) ?? count(known, from);
    seen.set(key, done);
    return { folderId, done, total, complete: done === total && Number(finished) === 1 && !pending };
  });
}

/** Whether the filter waits for the second envelope step. */
export const asksForAttachments = (f: FolderFilter) => uses(f.definition, 'has_attachment');

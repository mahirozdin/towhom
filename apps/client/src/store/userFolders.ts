// SPDX-License-Identifier: AGPL-3.0-only
// The user's own folders in the local store (P25.05, ADR-0037; docs/architecture/sync.md "The user's own folders in sync"):
// what the server said last, the queue of what the user did since, and what the user sees, which is the queue applied to the
// first. The server's answer replaces the server part, never the queue. Pure state first, then the SQL that LocalStore runs in
// its transactions. Nothing here is a provider action (I-07).
import type { UserFolder, UserFolderUpdate } from '../generated/api';
import { EMPTY_DEFINITION, FOLDER_LIMITS, definitionText, nameKey, readFilter } from './folderFilter';
import { type FolderLog, NO_LOG, messagesUndone, undoneIn, withoutUndone } from './folderLog';
import { type Change, type Folder, PRIMARY, apply, mergeDefinition } from './folderOperations';
import { run, type SqlDb } from './sql';

export { readFilter };

/** The changes of one gesture; a folder is made, deleted and gets its filter by operations of their own. */
export type FolderPatch = Exclude<Change, { create: unknown } | { delete: unknown } | { edit: unknown }>;

/** What the user did with folders. All of an operation counts or nothing. */
export type FolderOp =
  | { readonly kind: 'create'; readonly folder: string; readonly name: string; readonly icon?: string; readonly color?: number; readonly definition?: string; readonly pinned?: boolean }
  | { readonly kind: 'delete'; readonly folder: string }
  /**
   * Takes a deletion back (P25.07), as `enqueueFolderOp` gave it: `of` is the entry of the queue that deleted the folder, `was` the folder and
   * `messages` what the user had put in it, shown until the server's answer; `operationId` comes from the answer to the deletion.
   */
  | { readonly kind: 'undelete'; readonly folder: string; readonly of: string; readonly was: UserFolder; readonly messages: readonly string[]; readonly operationId?: string }
  /** Takes an operation of the history back (P25.09); `filter`: it had changed one. What that leaves only the server knows, so nothing shows before its answer. */
  | { readonly kind: 'undo'; readonly folder: string; readonly operationId: string; readonly filter: boolean }
  /**
   * Takes an operation of this device back (P26.05), as `enqueueFolderOp` gave it: `of` is its entry of the queue. One that never left
   * is dropped instead and nothing is sent. `target`: as in `SealedOp`; `operationId` comes from the answer to the operation.
   */
  | { readonly kind: 'revert'; readonly of: string; readonly target?: string; readonly operationId?: string }
  /** A saved filter: the new one and the one the user started from, as `listUserFolders` gave it. */
  | { readonly kind: 'filter'; readonly folder: string; readonly base: string; readonly definition: string }
  /** One plain setting: the name, the look (icon, color), the place, the notification switch or the pin. */
  | { readonly kind: 'setting'; readonly folder: string; readonly set: Readonly<UserFolderUpdate> }
  | { readonly kind: 'operation'; readonly changes: readonly FolderPatch[] };

/** A filter as it was sent: a repeat under the same key must be the same request. */
export interface SentFilter {
  readonly definition: string;
  /** The value of `If-Match`. */
  readonly revision: number;
}

/** What the queue keeps sealed. */
export interface SealedOp {
  readonly id: string;
  readonly op: FolderOp;
  readonly sent?: SentFilter;
  /** The name of the folder an operation puts messages in: when the server refuses it, the folder may be gone. */
  readonly target?: string;
}

/**
 * `held`: a move that waits for the answer to the question after it, the last of the queue; it counts on this device and is not sent.
 * `sending`: a request left, and nothing says that the server does not know it.
 */
export type FolderOpState = 'held' | 'queued' | 'sending';

/** One entry of the queue. */
export interface QueuedFolderOp extends SealedOp {
  readonly seq: number;
  /** The Idempotency-Key. It changes when another request takes the place of the one before. */
  readonly opKey: string;
  readonly state: FolderOpState;
  /** A saved filter whose entry another device changed too: it waits for the user's answer and counts nowhere meanwhile. */
  readonly conflict: boolean;
  /** Tries the server answered and failed. */
  readonly attempts: number;
  readonly notBefore: string | null;
  /** The server asked for this pause; a connection that is back does not end it. */
  readonly pauseUntil: string | null;
}

/** Codes of the server, and those only this side gives. */
export type FolderRefusal = string;
/** `id`: the entry of the queue, the replaced one's when a waiting setting got a new value. `undo`: what takes a deletion or an operation back. */
export type EnqueuedFolderOp = { readonly refused: FolderRefusal }
  | { readonly refused?: undefined; readonly id: string; readonly notPinned: readonly string[]; readonly undo?: FolderOp };

/** What became of a request. */
export type FolderOpOutcome =
  | { readonly type: 'done'; readonly operationId?: string; readonly appliedAt?: string; readonly notPinned?: readonly string[]; readonly folders?: readonly UserFolder[]; readonly placements?: readonly { readonly message_id: string; readonly placement?: string }[] }
  | { readonly type: 'retry'; readonly notBefore: string; readonly pauseUntil?: string; readonly uncounted: boolean; /** No request of it ever reached the server. */ readonly unsent?: boolean }
  /** `409` on a filter: the next try is made anew from what the server has now, under a new key. */
  | { readonly type: 'stale'; readonly notBefore?: string }
  | { readonly type: 'refused'; readonly code: FolderRefusal };

/** A folder as the user sees it. */
export interface UserFolderView {
  readonly folderId: string;
  readonly name: string;
  readonly icon: string;
  readonly color: number;
  /** JSON text of the filter. */
  readonly definition: string;
  /** False when a newer version wrote something in the filter that this one does not know. */
  readonly editable: boolean;
  /** The filter can let something in. */
  readonly filtered: boolean;
  readonly pausedAt: string | null;
  /** 1 is the first. */
  readonly position: number;
  readonly pinPosition: number | null;
  readonly notify: boolean;
  /** 0: the server does not have the folder yet. */
  readonly revision: number;
  /** IDs of the saved filters of this folder that wait for an answer. */
  readonly conflicts: readonly string[];
}

/** What the undo of an operation did to the messages it had moved (P25.09), as far as they are on this device. */
export interface UndoneMessages {
  /** Back in the place from before. */
  readonly back: number;
  /** Moved again since: they stay where they are. */
  readonly stayed: number;
}

// ── State ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Folders in the user's order; the places in a `UserFolder` are written by `numbered` only. */
export interface Folders {
  readonly list: readonly UserFolder[];
  /** In the user's order. */
  readonly pins: readonly string[];
  readonly placements: ReadonlyMap<string, string>;
}

const NOWHERE: ReadonlyMap<string, string> = new Map();
const byPlace = (a: number, b: number, x: string, y: string) => a - b || (x < y ? -1 : 1);

export function foldersOf(rows: readonly UserFolder[]): Folders {
  return {
    list: [...rows].sort((a, b) => byPlace(a.position, b.position, a.folder_id, b.folder_id)),
    pins: rows.filter((f) => f.pin_position !== undefined)
      .sort((a, b) => byPlace(a.pin_position ?? 0, b.pin_position ?? 0, a.folder_id, b.folder_id)).map((f) => f.folder_id),
    placements: NOWHERE,
  };
}

/** The folders with their places written into them. */
export function numbered(s: Folders): UserFolder[] {
  return s.list.map((f, i) => {
    const { pin_position: _pin, ...rest } = f;
    void _pin;
    const pin = s.pins.indexOf(f.folder_id);
    return { ...rest, position: i + 1, ...(pin < 0 ? {} : { pin_position: pin + 1 }) };
  });
}

function moved<T>(list: readonly T[], item: T, place: number): T[] {
  const rest = list.filter((x) => x !== item);
  return [...rest.slice(0, place - 1), item, ...rest.slice(place - 1)];
}

const find = (s: Folders, id: string) => s.list.find((f) => f.folder_id === id);
const replaced = (s: Folders, folder: UserFolder): Folders => ({ ...s, list: s.list.map((f) => (f.folder_id === folder.folder_id ? folder : f)) });

/** What the server answered about these folders, over `s`. */
export function answered(s: Folders, folders: readonly UserFolder[]): Folders {
  let { list, pins } = s;
  for (const f of folders) {
    const own = list.find((o) => o.folder_id === f.folder_id) ?? f;
    list = moved(list, own, f.position).map((o) => (o === own ? f : o));
    pins = f.pin_position === undefined ? pins.filter((p) => p !== f.folder_id) : moved(pins, f.folder_id, f.pin_position);
  }
  return { ...s, list, pins };
}

// ── Operations ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Settings of one kind replace each other. */
type SettingKind = 'name' | 'look' | 'position' | 'notify' | 'pin';
const KIND_OF: Readonly<Record<keyof UserFolderUpdate, SettingKind>> = {
  name: 'name', icon: 'look', color: 'look', position: 'position', notify: 'notify', pinned: 'pin', pin_position: 'pin', replaces: 'pin',
};
/** The kind of a setting, or null when it is not exactly one. */
function settingKind(set: Readonly<UserFolderUpdate>): SettingKind | null {
  const kinds = new Set(Object.keys(set).map((k) => KIND_OF[k as keyof UserFolderUpdate]));
  return kinds.size === 1 ? [...kinds][0] ?? null : null;
}

/** The folders an operation names. */
export function foldersNamed(op: FolderOp): string[] {
  if (op.kind === 'setting') return op.set.replaces === undefined ? [op.folder] : [op.folder, op.set.replaces];
  if (op.kind === 'revert') return [];
  if (op.kind !== 'operation') return [op.folder];
  return op.changes.flatMap((c) => {
    if ('place' in c) return c.place.to === PRIMARY ? [] : [c.place.to];
    const change = 'add' in c ? c.add : 'close' in c ? c.close : 'pause' in c ? c.pause : 'resume' in c ? c.resume : c.pin;
    return [change.folder];
  });
}
/** The messages an operation gives a place or takes one from. */
const messagesNamed = (op: FolderOp): readonly string[] =>
  op.kind === 'undelete' ? op.messages
    : op.kind === 'operation' ? op.changes.flatMap((c) => ('place' in c ? c.place.messages : 'close' in c ? c.close.release : [])) : [];

/** An operation as it is kept: every message once in each change, however often the selection had it. */
export const distinct = (changes: readonly FolderPatch[]): FolderPatch[] => changes.map((c) =>
  ('place' in c ? { place: { ...c.place, messages: [...new Set(c.place.messages)] } } : 'close' in c ? { close: { ...c.close, release: [...new Set(c.close.release)] } } : c));
/** The folder an operation puts messages in; null for Primary and when it moves nothing. */
export function targetOf(op: FolderOp): string | null {
  const move = op.kind === 'operation' ? op.changes.find((c) => 'place' in c) : undefined;
  return move && 'place' in move && move.place.to !== PRIMARY ? move.place.to : null;
}
/** How many messages of a refused operation are back where they were: all it moved but those that a waiting one moves again. */
export function movedBack(db: SqlDb, gone: FolderOp, queue: readonly QueuedFolderOp[]): number {
  const later = new Set(queue.flatMap((q) => messagesNamed(q.op)));
  const moved = gone.kind === 'operation' ? gone.changes.flatMap((c) => ('place' in c ? c.place.messages : [])) : [];
  return new Set(moved.filter((m) => !later.has(m) && rowOf(db, m) !== null)).size;
}

/** The name as the server keeps it, or null when it is none. */
export function folderName(text: string): string | null {
  const name = text.trim();
  const { length } = [...name];
  return length < 1 || length > FOLDER_LIMITS.max_name_chars || /\p{Cc}/u.test(name) ? null : name;
}
const nameUsed = (s: Folders, name: string, except: string) =>
  s.list.some((f) => f.folder_id !== except && nameKey(f.name) === nameKey(name));
/** The name, or "{name} (2)" and so on when it is in use, inside the limit; as `free_name` of the server. */
function freeName(s: Folders, name: string): string {
  let free = name;
  for (let n = 2; nameUsed(s, free, ''); n++) {
    const end = ` (${n})`;
    free = `${[...name].slice(0, FOLDER_LIMITS.max_name_chars - end.length).join('').trimEnd()}${end}`;
  }
  return free;
}

/**
 * The saved filter on top of what the filter is now, or null when the user has to be asked: both sides changed one entry, or a
 * newer version wrote something here that this one could lose.
 */
export function mergedFilter(op: { readonly base: string; readonly definition: string }, now: string): string | null {
  if (now === op.base || now === op.definition) return op.definition;
  const [base, mine, theirs] = [readFilter(op.base), readFilter(op.definition), readFilter(now)];
  if (!base?.editable || !mine?.editable || !theirs?.editable) return null;
  const { definition, conflicts } = mergeDefinition(base.definition, mine.definition, theirs.definition);
  return conflicts.length > 0 ? null : definitionText(definition);
}

export type AppliedFolders = { readonly refused: FolderRefusal } | { readonly refused?: undefined; readonly state: Folders; readonly notPinned: readonly string[] };
const ok = (state: Folders, notPinned: readonly string[] = []): AppliedFolders => ({ state, notPinned });

/** One operation, whole or refused, as `backend/crates/service/src/user_folders.rs` and `folder_operations.rs` apply it. */
export function applyFolderOp(s: Folders, op: FolderOp): AppliedFolders {
  if (op.kind === 'create') return create(s, op);
  if (op.kind === 'undelete') return undelete(s, op);
  if (op.kind === 'operation') return operate(s, op.changes);
  if (op.kind === 'undo' || op.kind === 'revert') return ok(s); // `seen` leaves out what a revert takes back
  const folder = find(s, op.folder);
  if (folder === undefined) return { refused: 'folder_not_found' };
  switch (op.kind) {
    case 'delete':
      return ok({
        list: s.list.filter((f) => f !== folder),
        pins: s.pins.filter((p) => p !== op.folder),
        placements: new Map([...s.placements].filter(([, to]) => to !== op.folder)),
      });
    case 'filter': {
      const definition = mergedFilter(op, folder.definition);
      return definition === null ? { refused: 'conflict' } : ok(replaced(s, { ...folder, definition }));
    }
    case 'setting':
      return setting(s, folder, op.set);
  }
}

function create(s: Folders, op: Extract<FolderOp, { kind: 'create' }>): AppliedFolders {
  const name = folderName(op.name);
  if (find(s, op.folder)) return { refused: 'id_in_use' };
  if (name === null) return { refused: 'invalid_name' };
  if (s.list.length >= FOLDER_LIMITS.max_folders) return { refused: 'too_many_folders' };
  if (nameUsed(s, name, op.folder)) return { refused: 'name_in_use' };
  const folder: UserFolder = {
    folder_id: op.folder, name, icon: op.icon ?? 'folder', color: op.color ?? 0, definition: op.definition ?? definitionText(EMPTY_DEFINITION),
    position: s.list.length + 1, notify: false, revision: 0,
  };
  const pin = op.pinned === true && s.pins.length < FOLDER_LIMITS.max_pinned;
  return ok({ ...s, list: [...s.list, folder], pins: pin ? [...s.pins, op.folder] : s.pins }, op.pinned === true && !pin ? [op.folder] : []);
}

/** The folder is back in its place, and its pin in its own while one is free (at most at the end, P26.19), with the messages that were put nowhere else since. */
function undelete(s: Folders, { folder, was, messages }: Extract<FolderOp, { kind: 'undelete' }>): AppliedFolders {
  if (find(s, folder)) return ok(s);
  if (s.list.length >= FOLDER_LIMITS.max_folders) return { refused: 'too_many_folders' };
  const { pin_position: pin, ...rest } = was;
  const free = s.pins.length < FOLDER_LIMITS.max_pinned;
  return ok({
    list: [...s.list.slice(0, was.position - 1), { ...rest, name: freeName(s, was.name) }, ...s.list.slice(was.position - 1)],
    pins: pin !== undefined && free ? moved(s.pins, folder, pin) : s.pins,
    placements: new Map([...messages.map((m) => [m, folder] as const), ...s.placements]),
  }, pin !== undefined && !free ? [folder] : []);
}

/** The server puts the pin of an undone deletion at the end: this goes right after the undo and gives it its place (P26.19). */
export const pinPlaceOf = (op: FolderOp): Extract<FolderOp, { kind: 'setting' }> | null =>
  (op.kind === 'undelete' && op.was.pin_position !== undefined ? { kind: 'setting', folder: op.folder, set: { pin_position: op.was.pin_position } } : null);
/** Only a place for the pin of this folder: nothing to ask for once it came back without one. */
export const placesPin = (op: FolderOp, folder: string): boolean =>
  op.kind === 'setting' && op.folder === folder && op.set.pin_position !== undefined && op.set.pinned === undefined;

function setting(s: Folders, folder: UserFolder, set: Readonly<UserFolderUpdate>): AppliedFolders {
  const id = folder.folder_id;
  switch (settingKind(set)) {
    case 'name': {
      const name = folderName(set.name ?? '');
      if (name === null) return { refused: 'invalid_name' };
      return nameUsed(s, name, id) ? { refused: 'name_in_use' } : ok(replaced(s, { ...folder, name }));
    }
    case 'look':
      return ok(replaced(s, { ...folder, icon: set.icon ?? folder.icon, color: set.color ?? folder.color }));
    case 'notify':
      return ok(replaced(s, { ...folder, notify: set.notify ?? folder.notify }));
    case 'position':
      return ok({ ...s, list: moved(s.list, folder, set.position ?? 1) });
    case 'pin': {
      const pins = pinsAfter(s, id, set);
      return typeof pins === 'string' ? { refused: pins } : ok({ ...s, pins });
    }
    case null:
      return { refused: 'bad_request' };
  }
}

/** The pins after a press of the pin button or a move of the pin, or why not. */
function pinsAfter(s: Folders, id: string, set: Readonly<UserFolderUpdate>): readonly string[] | FolderRefusal {
  const { pinned, pin_position: place, replaces } = set;
  if (replaces !== undefined && (pinned !== true || place !== undefined)) return 'bad_request';
  if (pinned === false) return place === undefined ? s.pins.filter((p) => p !== id) : 'bad_request';
  let { pins } = s;
  if (!pins.includes(id)) {
    if (pinned !== true) return 'not_pinned';
    if (replaces !== undefined && !find(s, replaces)) return 'folder_not_found';
    if (replaces !== undefined && pins.includes(replaces)) pins = pins.map((p) => (p === replaces ? id : p));
    else if (pins.length >= FOLDER_LIMITS.max_pinned) return 'too_many_pins';
    else pins = [...pins, id];
  }
  return place === undefined ? pins : moved(pins, id, place);
}

/** The changes of one gesture, through `apply` of the contract. Only the filters it names are read. */
function operate(s: Folders, changes: readonly FolderPatch[]): AppliedFolders {
  const read = new Map<string, Folder>();
  for (const id of foldersNamed({ kind: 'operation', changes })) {
    const f = find(s, id);
    const filter = f && readFilter(f.definition);
    if (filter === null) return { refused: 'unreadable_filter' };
    if (f && filter) read.set(id, { definition: filter.definition, pausedAt: f.paused_at ?? null });
  }
  const r = apply({ folders: read, placements: s.placements, pins: s.pins.map((folder) => ({ folder, by: null })) }, { id: '', changes });
  if (r.refused !== undefined) return { refused: r.refused };
  const { folders, placements, pins } = r.state;
  const list = s.list.map((f) => {
    const [was, now] = [read.get(f.folder_id), folders.get(f.folder_id)];
    if (now === undefined || now === was) return f;
    const { paused_at: _paused, ...rest } = f;
    void _paused;
    return {
      ...rest,
      definition: now.definition === was?.definition ? f.definition : definitionText(now.definition),
      ...(now.pausedAt === null ? {} : { paused_at: now.pausedAt }),
    };
  });
  return ok({ list, pins: pins.map((p) => p.folder), placements }, r.notPinned);
}

/**
 * What the user sees: the queue on top of the server's state, without what is undone. What cannot be applied counts nowhere; the
 * server will refuse it.
 */
export function seen(server: Folders, queue: readonly QueuedFolderOp[], log: FolderLog = NO_LOG): Folders {
  const undone = undoneIn(queue);
  return queue.reduce((s, q) => {
    if (q.conflict || undone.has(q.id)) return s;
    const r = applyFolderOp(s, q.op);
    return r.refused === undefined ? r.state : s;
  }, withoutUndone(server, log, undone));
}

/** One setting in the place of two, or null when they are of different kinds. */
function joined(old: Readonly<UserFolderUpdate>, set: Readonly<UserFolderUpdate>): Readonly<UserFolderUpdate> | null {
  const kind = settingKind(set);
  if (kind === null || settingKind(old) !== kind) return null;
  return kind === 'look' || (kind === 'pin' && set.pinned === undefined) ? { ...old, ...set } : set;
}

/**
 * The queue with one more operation. A setting takes the place of a waiting one of the same folder and kind, unless leaving the
 * older one out would change what the user sees: names, places and pins of other folders can depend on it.
 */
export function queued(server: Folders, queue: readonly QueuedFolderOp[], entry: QueuedFolderOp, log: FolderLog = NO_LOG): QueuedFolderOp[] {
  const all = [...queue, entry];
  const { op } = entry;
  if (op.kind !== 'setting') return all;
  const old = queue.findLast((q) => q.op.kind === 'setting' && q.op.folder === op.folder && settingKind(q.op.set) === settingKind(op.set));
  const set = old?.op.kind === 'setting' ? joined(old.op.set, op.set) : null;
  if (!old || !set) return all;
  // a new key: the old request may be on its way
  const one: QueuedFolderOp = { ...entry, id: old.id, op: { ...op, set }, notBefore: old.pauseUntil, pauseUntil: old.pauseUntil };
  const result = (q: readonly QueuedFolderOp[]) => {
    const s = seen(server, q, log);
    return JSON.stringify([s.list, s.pins]);
  };
  const want = result(all);
  const instead = [queue.map((q) => (q === old ? { ...one, seq: old.seq } : q)), [...queue.filter((q) => q !== old), one]];
  return instead.find((q) => result(q) === want) ?? all;
}

/** The queue without `gone`, and without the later operations that name the folder it was to make or bring back, or that take it back. */
export function withoutRefused(queue: readonly QueuedFolderOp[], gone: QueuedFolderOp): { queue: QueuedFolderOp[]; dropped: FolderOp[] } {
  const { op } = gone;
  const falls = (q: QueuedFolderOp) => ((op.kind === 'create' || op.kind === 'undelete') && q.seq > gone.seq && foldersNamed(q.op).includes(op.folder))
    || ((q.op.kind === 'undelete' || q.op.kind === 'revert') && q.op.of === gone.id);
  return { queue: queue.filter((q) => q !== gone && !falls(q)), dropped: queue.filter(falls).map((q) => q.op) };
}

// ── SQL ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The place the server has for a message row (null: none), and what the user sees until the queue is applied again. */
export function writePlacementTx(db: SqlDb, message: number, place: string | null): void {
  if (place === null) {
    run(db, 'DELETE FROM folder_placements WHERE message = ?', [message]);
    return;
  }
  const folder = place === PRIMARY ? null : place;
  run(db, `INSERT INTO folder_placements (message, folder_id, placed, server_folder_id, server_placed) VALUES (?1, ?2, 1, ?2, 1)
    ON CONFLICT (message) DO UPDATE SET folder_id = ?2, placed = 1, server_folder_id = ?2, server_placed = 1`, [message, folder]);
}

const rowOf = (db: SqlDb, messageId: string): number | null => {
  const v = db.selectValue('SELECT id FROM messages WHERE message_id = ?', [messageId]);
  return v === undefined || v === null ? null : Number(v);
};

/** The places the server has for these messages; one that is not on this device is skipped. */
export function writeServerPlacementsTx(db: SqlDb, placements: readonly { readonly message_id: string; readonly placement?: string }[]): void {
  for (const p of placements) {
    const id = rowOf(db, p.message_id);
    if (id !== null) writePlacementTx(db, id, p.placement ?? null);
  }
}

/** Where the server has the user's messages by hand: message row → place. */
export const serverPlaces = (db: SqlDb): ReadonlyMap<number, string> => new Map(
  db.selectArrays(`SELECT message, coalesce(server_folder_id, '${PRIMARY}') FROM folder_placements WHERE server_placed = 1`).map(([id, place]) => [Number(id), String(place)]));

/** Sorts the messages of an undone operation by what stood before: the server names all it may have moved, with the place they have now. */
export function undoneMessages(db: SqlDb, before: ReadonlyMap<number, string>, placements: readonly { readonly message_id: string; readonly placement?: string }[]): UndoneMessages {
  const n = { back: 0, stayed: 0 };
  for (const p of placements) {
    const id = rowOf(db, p.message_id);
    if (id !== null && (before.has(id) || p.placement !== undefined)) n[before.get(id) === p.placement ? 'stayed' : 'back']++;
  }
  return n;
}

/** Where the server has the messages of an operation by hand, by their ID. */
export function serverPlacesOf(db: SqlDb, op: FolderOp): ReadonlyMap<string, string> {
  const places = new Map<string, string>();
  for (const m of messagesNamed(op)) {
    const place = db.selectValue(`SELECT coalesce(p.server_folder_id, '${PRIMARY}') FROM folder_placements p JOIN messages m ON m.id = p.message WHERE p.server_placed = 1 AND m.message_id = ?`, [m]);
    if (typeof place === 'string') places.set(m, place);
  }
  return places;
}

/** The server has the folder no more: nothing lies in it. */
export function clearServerFolderTx(db: SqlDb, folderId: string): void {
  run(db, 'UPDATE folder_placements SET server_placed = 0, server_folder_id = NULL WHERE server_placed = 1 AND server_folder_id = ?', [folderId]);
}

/**
 * Makes the places the user sees anew: the server's, with the queue applied. A message of the queue that is not on this device
 * waits in its operation. Runs in the transaction of whatever changed the queue, the server's part or the messages.
 */
export function projectPlacementsTx(db: SqlDb, server: Folders, queue: readonly QueuedFolderOp[], log: FolderLog = NO_LOG): void {
  run(db, `UPDATE folder_placements SET placed = server_placed, folder_id = server_folder_id
    WHERE placed <> server_placed OR folder_id IS NOT server_folder_id`);
  const ops = queue.filter((q) => !q.conflict).map((q) => q.op);
  const rows = new Map<string, number>();
  const placements = new Map<string, string>();
  const read = (messageId: string, id: number, place: unknown) => {
    rows.set(messageId, id);
    if (typeof place === 'string') placements.set(messageId, place);
  };
  for (const messageId of new Set([...ops.flatMap(messagesNamed), ...messagesUndone(log, undoneIn(queue))])) {
    const row = db.selectArrays(`SELECT m.id, CASE p.server_placed WHEN 1 THEN coalesce(p.server_folder_id, '${PRIMARY}') END
      FROM messages m LEFT JOIN folder_placements p ON p.message = m.id WHERE m.message_id = ?`, [messageId])[0];
    if (row) read(messageId, Number(row[0]), row[1]);
  }
  for (const op of ops) {
    if (op.kind !== 'delete') continue;
    for (const [messageId, id, place] of db.selectArrays(`SELECT m.message_id, m.id, p.server_folder_id FROM folder_placements p
      JOIN messages m ON m.id = p.message WHERE p.server_placed = 1 AND p.server_folder_id = ?`, [op.folder])) read(String(messageId), Number(id), place);
  }
  if (rows.size > 0) {
    const after = seen({ ...server, placements }, queue, log).placements;
    for (const [messageId, id] of rows) {
      const place = after.get(messageId);
      if (place === placements.get(messageId)) continue;
      run(db, `INSERT INTO folder_placements (message, folder_id, placed, server_folder_id, server_placed) VALUES (?1, ?2, ?3, NULL, 0)
        ON CONFLICT (message) DO UPDATE SET folder_id = ?2, placed = ?3`, [id, place === undefined || place === PRIMARY ? null : place, place === undefined ? 0 : 1]);
    }
  }
  run(db, 'DELETE FROM folder_placements WHERE placed = 0 AND server_placed = 0');
}

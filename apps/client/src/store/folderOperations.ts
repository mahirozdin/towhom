// SPDX-License-Identifier: AGPL-3.0-only
// What the user does with folders, as changes that can be taken back, on the client (P25.02; ADR-0037 "Placement and operations"
// and "Undo"). `backend/crates/domain/src/folder/operations.rs` has the same functions and runs the same example files.
//
// The state is the start plus every operation that was not undone, in order. Undo takes one operation out of that list and never
// goes back to an older copy, which would erase later changes. A sender in a list is a value with the times at which it counts:
// "only new mail" is the same change with a start, and the two sides of a filter never hold one value at one time.
//
// Values in a change are canonical (`parseDefinition`, `senderOf`). Pure; no state is changed in place, and nothing here is a
// provider action (I-07).
import {
  type Card, type DefinitionErrorCode, type ExceptRow, FOLDER_LIMITS, type FolderDefinition, type Sender, type SenderEntry, type Window,
  byteLength, covers, definitionText, isEmpty, knowsEntry, overlaps, sameSender, takesSender, touches, wholeSecond, windowOf,
} from './folderFilter';

/** The place in Primary; every other place is the ID of a folder. */
export const PRIMARY = 'primary';

export interface Folder {
  readonly definition: FolderDefinition;
  /** The filter counts only mail received before this. */
  readonly pausedAt: string | null;
}
export interface Pin {
  readonly folder: string;
  /** The operation that set it; null when the pin button did. */
  readonly by: string | null;
}
/** The folders, placements and pins of the user. Name, icon, order and switches are plain settings and not here. */
export interface FolderState {
  readonly folders: ReadonlyMap<string, Folder>;
  /** Message → the one place the user gave it. Without an entry the filters decide. */
  readonly placements: ReadonlyMap<string, string>;
  /** In the user's order. */
  readonly pins: readonly Pin[];
}

/** One entry of a filter, as an edit names it. A card and a row under "Except" are named by their ID. */
export type Entry =
  | { readonly sender: SenderEntry }
  | { readonly except_sender: SenderEntry }
  | { readonly card: Card }
  | { readonly except_row: ExceptRow };

/** One change; the names are those of the example files. */
export type Change =
  /** The messages are there and nowhere else, whatever the filters say. */
  | { readonly place: { readonly messages: readonly string[]; readonly to: string } }
  /** The sender joins the list, from `after` on; the same value leaves "Except" for that time. */
  | { readonly add: { readonly folder: string; readonly sender: Sender; readonly after?: string } }
  /** The filter does not take the sender any more, from `at` on; `release`: its messages that lie in the folder by hand. */
  | { readonly close: { readonly folder: string; readonly sender: Sender; readonly at?: string; readonly release: readonly string[] } }
  | { readonly create: { readonly folder: string; readonly definition: FolderDefinition } }
  /** `pinned`: whether it was, so that an undo can pin it again. */
  | { readonly delete: { readonly folder: string; readonly pinned: boolean } }
  | { readonly edit: { readonly folder: string; readonly removed: readonly Entry[]; readonly added: readonly Entry[] } }
  | { readonly pause: { readonly folder: string; readonly at: string } }
  | { readonly resume: { readonly folder: string } }
  /** Pinned, if a place is free. */
  | { readonly pin: { readonly folder: string } };

/** One gesture of the user: all of its changes or none. */
export interface Operation {
  readonly id: string;
  readonly changes: readonly Change[];
}

export type Refusal = 'folder_not_found' | 'id_in_use' | DefinitionErrorCode;
export type Applied =
  | { readonly refused: Refusal }
  /** `notPinned`: folders it wanted to pin while all places were taken; the rest of it counts. */
  | { readonly refused?: undefined; readonly state: FolderState; readonly notPinned: readonly string[] };

// ── Lists of senders ───────────────────────────────────────────────────────────────────────────────────────────────

const always: Window = {};
const since = (at: string | undefined): Window => (at === undefined ? always : { after: wholeSecond(at) });

function withWindow(e: SenderEntry, w: Window): SenderEntry {
  const { kind, value } = e;
  const rest = Object.entries(e).filter(([k]) => !['kind', 'value', 'after', 'before'].includes(k)); // of a newer version
  return { kind, value, ...windowOf(w.after, w.before), ...Object.fromEntries(rest) };
}

/** What is left of `w` without `other`: nothing, one part or two. */
function without(w: Window, other: Window): Window[] {
  if (!overlaps(w, other)) return [w];
  const head = other.after === undefined ? [] : [windowOf(w.after, other.after)];
  const tail = other.before === undefined ? [] : [windowOf(other.before, w.before)];
  return [...head, ...tail].filter((part) => !isEmpty(part));
}

/** Both together; only for windows that touch. */
function join(a: Window, b: Window): Window {
  const after = a.after === undefined || b.after === undefined ? undefined : a.after < b.after ? a.after : b.after;
  const before = a.before === undefined || b.before === undefined ? undefined : a.before > b.before ? a.before : b.before;
  return windowOf(after, before);
}

/** Takes the time `w` away from every entry `which` names. What is left keeps its place in the list. */
const takeOut = (list: readonly SenderEntry[], w: Window, which: (s: Sender) => boolean) =>
  list.flatMap((e) => (which(e) && overlaps(e, w) ? without(e, w).map((part) => withWindow(e, part)) : [e]));

/** Adds the time of the entry: joined with the entries it touches, at the place of the first. One with an unknown part stays alone. */
function putIn(list: readonly SenderEntry[], entry: SenderEntry): SenderEntry[] {
  const joins = (e: SenderEntry) => knowsEntry(entry) && knowsEntry(e) && sameSender(e, entry) && touches(e, entry);
  const place = list.findIndex(joins);
  if (place < 0) return [...list, entry];
  const joined = withWindow(entry, list.filter(joins).reduce<Window>(join, entry));
  return list.flatMap((e, i) => (i === place ? [joined] : joins(e) ? [] : [e]));
}

// ── Changes of one filter ──────────────────────────────────────────────────────────────────────────────────────────

/** A new definition with these parts; what is not known in it stays. */
const withParts = (d: FolderDefinition, parts: { senders?: readonly SenderEntry[]; cards?: readonly Card[]; out?: readonly SenderEntry[]; rows?: readonly ExceptRow[] }): FolderDefinition => ({
  ...d,
  senders: parts.senders ?? d.senders,
  cards: parts.cards ?? d.cards,
  except: { ...d.except, senders: parts.out ?? d.except.senders, rows: parts.rows ?? d.except.rows },
});

const add = (d: FolderDefinition, e: SenderEntry) =>
  withParts(d, { senders: putIn(d.senders, e), out: takeOut(d.except.senders, e, (s) => sameSender(s, e)) });
const except = (d: FolderDefinition, e: SenderEntry) =>
  withParts(d, { out: putIn(d.except.senders, e), senders: takeOut(d.senders, e, (s) => sameSender(s, e)) });

function close(d: FolderDefinition, sender: Sender, w: Window): FolderDefinition {
  const left = withParts(d, { senders: takeOut(d.senders, w, (s) => covers(sender, s)) });
  return takesSender(left, sender, w) ? except(left, withWindow(sender, w)) : left;
}

function writeOver<T extends { readonly id: string }>(list: readonly T[], entry: T): readonly T[] {
  return list.some((e) => e.id === entry.id) ? list.map((e) => (e.id === entry.id ? entry : e)) : [...list, entry];
}

/** Takes entries out of a filter and puts others in, as the server does with a saved one. */
export function edit(d: FolderDefinition, removed: readonly Entry[], added: readonly Entry[]): FolderDefinition {
  let next = d;
  for (const e of removed) {
    if ('sender' in e) next = withParts(next, { senders: takeOut(next.senders, e.sender, (s) => sameSender(s, e.sender)) });
    else if ('except_sender' in e) next = withParts(next, { out: takeOut(next.except.senders, e.except_sender, (s) => sameSender(s, e.except_sender)) });
    else if ('card' in e) next = withParts(next, { cards: next.cards.filter((c) => c.id !== e.card.id) });
    else next = withParts(next, { rows: next.except.rows.filter((r) => r.id !== e.except_row.id) });
  }
  for (const e of added) {
    if ('sender' in e) next = add(next, e.sender);
    else if ('except_sender' in e) next = except(next, e.except_sender);
    else if ('card' in e) next = withParts(next, { cards: writeOver(next.cards, e.card) });
    else next = withParts(next, { rows: writeOver(next.except.rows, e.except_row) });
  }
  return next;
}

const LIMITS: readonly (readonly [DefinitionErrorCode, number, (d: FolderDefinition) => number])[] = [
  ['too_many_senders', FOLDER_LIMITS.max_senders, (d) => d.senders.length + d.except.senders.length],
  ['too_many_cards', FOLDER_LIMITS.max_cards, (d) => d.cards.length],
  ['too_many_rows', FOLDER_LIMITS.max_rows, (d) => d.except.rows.length],
  ['too_large', FOLDER_LIMITS.max_definition_bytes, (d) => byteLength(definitionText(d))],
];
/** The limit a new operation breaks. A filter that is over one after an undo may still shrink or stay. */
const grownOver = (now: FolderDefinition, before: FolderDefinition | undefined) =>
  LIMITS.find(([, max, size]) => size(now) > max && size(now) > (before ? size(before) : 0))?.[0];

// ── Operations ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A copy of a state while changes are made to it. */
class Draft {
  readonly folders: Map<string, Folder>;
  readonly placements: Map<string, string>;
  pins: Pin[];

  constructor(state: FolderState) {
    this.folders = new Map(state.folders);
    this.placements = new Map(state.placements);
    this.pins = [...state.pins];
  }

  /** Does one change, or nothing when it says why not. */
  change(by: string, c: Change): 'folder_not_found' | 'id_in_use' | { notPinned: string } | null {
    if ('place' in c) {
      if (c.place.to !== PRIMARY && !this.folders.has(c.place.to)) return 'folder_not_found';
      for (const m of c.place.messages) this.placements.set(m, c.place.to);
      return null;
    }
    if ('create' in c) {
      if (this.folders.has(c.create.folder)) return 'id_in_use';
      this.folders.set(c.create.folder, { definition: c.create.definition, pausedAt: null });
      return null;
    }
    if ('delete' in c) {
      const { folder } = c.delete;
      if (!this.folders.delete(folder)) return 'folder_not_found';
      for (const [m, place] of this.placements) if (place === folder) this.placements.delete(m);
      this.pins = this.pins.filter((p) => p.folder !== folder);
      return null;
    }
    if ('pin' in c) {
      if (!this.folders.has(c.pin.folder)) return 'folder_not_found';
      return this.pin(c.pin.folder, by) ? null : { notPinned: c.pin.folder };
    }
    const { folder } = 'add' in c ? c.add : 'close' in c ? c.close : 'edit' in c ? c.edit : 'pause' in c ? c.pause : c.resume;
    const row = this.folders.get(folder);
    if (row === undefined) return 'folder_not_found';
    const { definition } = row;
    if ('add' in c) this.folders.set(folder, { ...row, definition: add(definition, withWindow(c.add.sender, since(c.add.after))) });
    else if ('close' in c) {
      this.folders.set(folder, { ...row, definition: close(definition, c.close.sender, since(c.close.at)) });
      for (const m of c.close.release) if (this.placements.get(m) === folder) this.placements.delete(m);
    } else if ('edit' in c) this.folders.set(folder, { ...row, definition: edit(definition, c.edit.removed, c.edit.added) });
    else this.folders.set(folder, { ...row, pausedAt: 'pause' in c ? row.pausedAt ?? wholeSecond(c.pause.at) : null });
    return null;
  }

  /** Whether the folder is pinned afterwards. */
  pin(folder: string, by: string | null): boolean {
    if (this.pins.some((p) => p.folder === folder)) return true;
    const free = this.pins.length < FOLDER_LIMITS.max_pinned && this.folders.has(folder);
    if (free) this.pins.push({ folder, by });
    return free;
  }

  state(): FolderState {
    return { folders: this.folders, placements: this.placements, pins: this.pins };
  }
}

/** Applies a new operation: whole, or refused and nothing changed. */
export function apply(state: FolderState, operation: Operation): Applied {
  const next = new Draft(state);
  const notPinned: string[] = [];
  for (const c of operation.changes) {
    const step = next.change(operation.id, c);
    if (typeof step === 'string') return { refused: step };
    if (step !== null) notPinned.push(step.notPinned);
  }
  for (const [id, { definition }] of next.folders) {
    const before = state.folders.get(id)?.definition;
    const refused = definition === before ? undefined : grownOver(definition, before);
    if (refused !== undefined) return { refused };
  }
  return { state: next.state(), notPinned };
}

/**
 * The start with the operations applied in order. A change that finds nothing to do, because an earlier operation was undone, is
 * skipped; nothing is refused, also not a filter that is now over a limit.
 */
export function replay(start: FolderState, operations: readonly Operation[]): FolderState {
  const next = new Draft(start);
  for (const o of operations) for (const c of o.changes) next.change(o.id, c);
  return next.state();
}

/**
 * The state without the operation `id`. `history`: the operations that are not undone, oldest first; `current`: the state now. An
 * operation that is not in the history changes nothing.
 *
 * Pins are also set by a button that is in no history, so they are not replayed: a pin goes only when this operation set it, and a
 * deleted folder that was pinned is pinned again while a place is free.
 */
export function undo(start: FolderState, history: readonly Operation[], id: string, current: FolderState): FolderState {
  const at = history.findIndex((o) => o.id === id);
  const undone = history[at];
  if (undone === undefined) return current;
  const next = new Draft(replay(start, history.filter((o) => o.id !== id)));
  // A later operation that found the folder pinned already takes over the pin.
  const nextOwner = (folder: string) =>
    history.slice(at + 1).find((o) => o.changes.some((c) => 'pin' in c && c.pin.folder === folder))?.id;
  next.pins = current.pins.flatMap((p) => {
    if (!next.folders.has(p.folder)) return [];
    if (p.by !== id) return [p];
    const by = nextOwner(p.folder);
    return by === undefined ? [] : [{ folder: p.folder, by }];
  });
  for (const c of undone.changes) if ('delete' in c && c.delete.pinned) next.pin(c.delete.folder, null);
  return next.state();
}

// ── Two definitions ────────────────────────────────────────────────────────────────────────────────────────────────

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const notIn = <T>(list: readonly T[], other: readonly T[]) => list.filter((e) => !other.some((o) => same(o, e)));

/** The entries that make `to` out of `from`: an `edit` change. A card or row whose ID is still there is written over, so it keeps its place. */
export function diffDefinition(from: FolderDefinition, to: FolderDefinition): { removed: Entry[]; added: Entry[] } {
  const gone = <T extends { readonly id: string }>(list: readonly T[], other: readonly T[]) => list.filter((e) => !other.some((o) => o.id === e.id));
  return {
    removed: [
      ...notIn(from.senders, to.senders).map((sender) => ({ sender })),
      ...notIn(from.except.senders, to.except.senders).map((except_sender) => ({ except_sender })),
      ...gone(from.cards, to.cards).map((card) => ({ card })),
      ...gone(from.except.rows, to.except.rows).map((except_row) => ({ except_row })),
    ],
    added: [
      ...notIn(to.senders, from.senders).map((sender) => ({ sender })),
      ...notIn(to.cards, from.cards).map((card) => ({ card })),
      ...notIn(to.except.senders, from.except.senders).map((except_sender) => ({ except_sender })),
      ...notIn(to.except.rows, from.except.rows).map((except_row) => ({ except_row })),
    ],
  };
}

/** Two sides changed the same thing: a card, a row under "Except", or one sender with all its times in both lists. */
export interface MergeConflict {
  /** `card:<id>`, `except_row:<id>` or `<kind>:<value>`; holds what the user typed, so it is never logged. */
  readonly key: string;
  /** What each side has now; nothing when it was removed there. */
  readonly mine: readonly Entry[];
  readonly theirs: readonly Entry[];
}

/** The entries by what a user takes for one thing. */
function things(d: FolderDefinition): Map<string, Entry[]> {
  const out = new Map<string, Entry[]>();
  const put = (key: string, e: Entry) => out.set(key, [...(out.get(key) ?? []), e]);
  for (const sender of d.senders) put(`${sender.kind}:${sender.value}`, { sender });
  for (const except_sender of d.except.senders) put(`${except_sender.kind}:${except_sender.value}`, { except_sender });
  for (const card of d.cards) put(`card:${card.id}`, { card });
  for (const except_row of d.except.rows) put(`except_row:${except_row.id}`, { except_row });
  return out;
}

/**
 * My changes since `base` on top of `theirs`. What only one side changed, or both in the same way, needs no question; where both
 * differ the result has theirs, and the conflict names both versions. The result can be over a limit: `validateDefinition` says so.
 */
export function mergeDefinition(base: FolderDefinition, mine: FolderDefinition, theirs: FolderDefinition): { definition: FolderDefinition; conflicts: MergeConflict[] } {
  const [was, own, other] = [things(base), things(mine), things(theirs)];
  const conflicts: MergeConflict[] = [];
  const removed: Entry[] = [];
  const added: Entry[] = [];
  for (const key of new Set([...was.keys(), ...own.keys()])) {
    const [b, m, t] = [was.get(key) ?? [], own.get(key) ?? [], other.get(key) ?? []];
    if (same(m, b) || same(m, t)) continue;
    // A sender both added to the same list, with other times: both times count, as for two moves.
    const bothAdded = b.length === 0 && ([...m, ...t].every((e) => 'sender' in e) || [...m, ...t].every((e) => 'except_sender' in e));
    if (!same(t, b) && !bothAdded) {
      conflicts.push({ key, mine: m, theirs: t });
      continue;
    }
    const written = m.some((e) => 'card' in e || 'except_row' in e); // written over by its ID, so it keeps its place
    if (!written) removed.push(...notIn(b, m));
    added.push(...notIn(m, b));
  }
  return { definition: edit(theirs, removed, added), conflicts };
}

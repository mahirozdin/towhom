// SPDX-License-Identifier: AGPL-3.0-only
// What this device sent about the user's folders, so that an undo shows at once and without a connection (P26.05, ADR-0037 "Undo";
// docs/architecture/sync.md "The queue of the client"). The server keeps the real history and its answer always counts; this is the
// short memory of one device: the last operations that left it, and what stood before them in the folders and messages they name.
// An undone operation is taken out of that list and the rest is replayed, so what came later stays. Whatever the list does not
// explain is the work of another device, and it stays as the server has it. Pure; nothing here is a provider action (I-07).
import { type FolderDefinition, definitionText, readFilter } from './folderFilter';
import { type Change, type Folder, type FolderState, PRIMARY, mergeDefinition, replay } from './folderOperations';
import type { FolderOp, Folders, QueuedFolderOp } from './userFolders';

/** An operation that left this device. */
export interface SentOp {
  /** Its entry of the queue. */
  readonly id: string;
  /** Its name on the server; absent until the server answered. */
  readonly operationId?: string;
  readonly changes: readonly Change[];
  /** The folders this operation pinned, as far as nobody touched their pins since: its undo takes these pins back. */
  readonly pinned: readonly string[];
}

export interface FolderLog {
  /** Folders named in `ops`, as they were before the first of them. `definition` is the JSON text. */
  readonly folders: Readonly<Record<string, { readonly definition: string; readonly pausedAt: string | null }>>;
  /** The same for messages; one without an entry was in no place by hand. */
  readonly places: Readonly<Record<string, string>>;
  /** The oldest first. */
  readonly ops: readonly SentOp[];
}

export const NO_LOG: FolderLog = { folders: {}, places: {}, ops: [] };
/** So many operations are kept [PROPOSED]; the undo of an older one is the business of the list of changes. */
export const MAX_SENT = 20;

const timeOf = (c: Change): string | undefined => ('add' in c ? c.add.after : 'close' in c ? c.close.at : 'pause' in c ? c.pause.at : undefined);
/** A time after the server's becomes the server's, as it does there. */
function clamped(c: Change, now: string): Change {
  const at = timeOf(c);
  if (at === undefined || Date.parse(at) <= Date.parse(now)) return c;
  return 'add' in c ? { add: { ...c.add, after: now } } : 'close' in c ? { close: { ...c.close, at: now } } : 'pause' in c ? { pause: { ...c.pause, at: now } } : c;
}

const foldersIn = (changes: readonly Change[]) => new Set(changes.flatMap((c) => ('place' in c ? (c.place.to === PRIMARY ? [] : [c.place.to]) : Object.values(c).map((x: { folder: string }) => x.folder))));
const messagesIn = (changes: readonly Change[]) => new Set(changes.flatMap((c) => ('place' in c ? c.place.messages : 'close' in c ? c.close.release : [])));
const pinsIn = (changes: readonly Change[]) => changes.flatMap((c) => ('pin' in c ? [c.pin.folder] : []));
const changesOf = (ops: readonly SentOp[]) => ops.flatMap((o) => o.changes);

function startOf(log: FolderLog): FolderState {
  const folders = new Map<string, Folder>();
  for (const [id, f] of Object.entries(log.folders)) {
    const read = readFilter(f.definition);
    if (read) folders.set(id, { definition: read.definition, pausedAt: f.pausedAt });
  }
  return { folders, placements: new Map(Object.entries(log.places)), pins: [] };
}

/** The changes of an entry of the queue that an undo can meet; null for the others, which `mergeDefinition` leaves where they are. */
function changesFor(op: FolderOp, server: Folders): readonly Change[] | null {
  if (op.kind === 'operation') return op.changes;
  return op.kind === 'delete' ? [{ delete: { folder: op.folder, pinned: server.pins.includes(op.folder) } }] : null;
}

/**
 * The log when the first request of `q` leaves; `server` has the places of its messages. What the server has now is what stood
 * before it. A message that another device moved since an older operation belongs to that one no more: undoing it would move
 * the message away from where the other device put it.
 */
export function leaving(log: FolderLog, q: QueuedFolderOp, server: Folders): FolderLog {
  const changes = changesFor(q.op, server);
  if (changes === null) return log;
  const before = log.ops.filter((o) => o.id !== q.id);
  const known = replay(startOf(log), before).placements;
  const elsewhere = new Set([...messagesIn(changes)].filter((m) => known.get(m) !== server.placements.get(m)));
  const without = (messages: readonly string[]) => messages.filter((m) => !elsewhere.has(m));
  const ops = elsewhere.size === 0 ? before : before.map((o) => ({ ...o, changes: o.changes.map((c): Change =>
    ('place' in c ? { place: { ...c.place, messages: without(c.place.messages) } } : 'close' in c ? { close: { ...c.close, release: without(c.close.release) } } : c)) }));
  const [earlier, named] = [foldersIn(changesOf(ops)), foldersIn(changes)];
  const folders = { ...log.folders };
  for (const f of server.list) {
    if (named.has(f.folder_id) && !earlier.has(f.folder_id)) folders[f.folder_id] = { definition: f.definition, pausedAt: f.paused_at ?? null };
  }
  const places = Object.fromEntries([...Object.entries(log.places).filter(([m]) => !elsewhere.has(m)), ...[...server.placements].filter(([m]) => elsewhere.has(m))]);
  return trimmed({ folders, places, ops: [...ops, { id: q.id, changes, pinned: pinsIn(changes).filter((f) => !server.pins.includes(f)) }] });
}

/** Only what its operations name. */
function trimmed(log: FolderLog): FolderLog {
  const all = changesOf(log.ops);
  const [folders, messages] = [foldersIn(all), messagesIn(all)];
  const only = <T>(from: Readonly<Record<string, T>>, names: ReadonlySet<string>) => Object.fromEntries(Object.entries(from).filter(([k]) => names.has(k)));
  return { folders: only(log.folders, folders), places: only(log.places, messages), ops: log.ops };
}

/** The server did it. The oldest operations become part of the start, unless one still waits for its undo (`undone`). */
export function confirmed(log: FolderLog, id: string, answer: { operationId: string; appliedAt?: string | undefined; notPinned: readonly string[] }, undone: ReadonlySet<string>): FolderLog {
  const { operationId, appliedAt, notPinned } = answer;
  let next: FolderLog = { ...log, ops: log.ops.map((o) => (o.id !== id ? o : {
    id, operationId, changes: appliedAt === undefined ? o.changes : o.changes.map((c) => clamped(c, appliedAt)), pinned: o.pinned.filter((f) => !notPinned.includes(f)),
  })) };
  while (next.ops.length > MAX_SENT) {
    const [oldest, ...ops] = next.ops as [SentOp, ...SentOp[]];
    if (undone.has(oldest.id)) break;
    const { folders, placements } = replay(startOf(next), [oldest]);
    next = trimmed({
      folders: Object.fromEntries([...folders].map(([f, { definition, pausedAt }]) => [f, { definition: definitionText(definition), pausedAt }])),
      places: Object.fromEntries(placements), ops,
    });
  }
  return next;
}

/** An operation the server refused, never got or took back. A later one that wanted a pin which was there already keeps it now. */
export function forgotten(log: FolderLog, which: (o: SentOp) => boolean): FolderLog {
  const at = log.ops.findIndex(which);
  const own = log.ops[at];
  if (own === undefined) return log;
  const ops = log.ops.filter((o) => o !== own);
  for (const f of own.pinned) {
    const heir = ops.findIndex((o, i) => i >= at && pinsIn(o.changes).includes(f));
    if (heir >= 0) ops[heir] = { ...ops[heir] as SentOp, pinned: [...(ops[heir] as SentOp).pinned, f] };
  }
  return trimmed({ ...log, ops });
}

/** The user pressed the pin of these folders: no operation takes it back any more. */
export const pinnedByHand = (log: FolderLog, folders: readonly string[]): FolderLog =>
  (log.ops.some((o) => o.pinned.some((f) => folders.includes(f)))
    ? { ...log, ops: log.ops.map((o) => ({ ...o, pinned: o.pinned.filter((f) => !folders.includes(f)) })) } : log);

/** The entries of the queue whose undo waits behind them, or that the server has already. */
export const undoneIn = (queue: readonly QueuedFolderOp[]): ReadonlySet<string> => new Set(queue.flatMap((q) => (q.op.kind === 'revert' ? [q.op.of] : [])));

/** The messages whose place an undo that waits may change. */
export const messagesUndone = (log: FolderLog, undone: ReadonlySet<string>): string[] => [...messagesIn(changesOf(log.ops.filter((o) => undone.has(o.id))))];

const sameFolder = (a: Folder, b: Folder) => a === b || (a.pausedAt === b.pausedAt && definitionText(a.definition) === definitionText(b.definition));

/**
 * What the server would have without the operations in `undone`. An operation that is still on its way counts as done only when it is
 * undone: the server may have it or not, and either way it is gone afterwards. The others on their way come from the queue.
 */
export function withoutUndone(server: Folders, log: FolderLog, undone: ReadonlySet<string>): Folders {
  if (!log.ops.some((o) => undone.has(o.id))) return server;
  const start = startOf(log);
  const done = log.ops.filter((o) => o.operationId !== undefined || undone.has(o.id));
  const left = done.filter((o) => !undone.has(o.id));
  const [now, then] = [replay(start, done), replay(start, left)];
  const list = server.list.map((f) => {
    const [a, b] = [now.folders.get(f.folder_id), then.folders.get(f.folder_id)];
    const { paused_at: at = null, ...rest } = f;
    const own = a && b && !sameFolder(a, b) ? readFilter(f.definition) : null;
    if (!a || !b || !own) return f;
    const pausedAt = at === a.pausedAt ? b.pausedAt : at;
    return { ...rest, definition: undoneFilter(f.definition, own.definition, a.definition, b.definition), ...(pausedAt === null ? {} : { paused_at: pausedAt }) };
  });
  const placements = new Map(server.placements);
  for (const m of messagesUndone(log, undone)) {
    const [a, b] = [now.placements.get(m), then.placements.get(m)];
    if (a === b || placements.get(m) !== a) continue; // moved since, here or elsewhere
    if (b === undefined) placements.delete(m);
    else placements.set(m, b);
  }
  const unpinned = new Set(done.flatMap((o, i) => (undone.has(o.id)
    ? o.pinned.filter((f) => !done.slice(i + 1).some((later) => !undone.has(later.id) && pinsIn(later.changes).includes(f))) : [])));
  return { list, pins: server.pins.filter((p) => !unpinned.has(p)), placements };
}

/** The filter the server has (`text`), without what the undone operations did: `now` is with them, `then` without. */
function undoneFilter(text: string, server: FolderDefinition, now: FolderDefinition, then: FolderDefinition): string {
  const [a, b] = [definitionText(now), definitionText(then)];
  if (a === b || text === b) return text;
  return text === a ? b : definitionText(mergeDefinition(now, then, server).definition);
}

// SPDX-License-Identifier: AGPL-3.0-only
// Test support for the user's own folders (P25.05): a backend that keeps folders, places and idempotency keys as
// `backend/crates/service` does (docs/api/rest.md), with two devices, lost answers and a connection that goes away.
import { type ApiClient, ApiError, type FolderHistoryItem, type FolderOperation, type UserFolder, type UserFolderList } from '../src/generated/api';
import type { Net, Seen } from './app-support';
import { EMPTY_DEFINITION, definitionText } from '../src/store/folderFilter';
import { type Change, type FolderState, type Operation, diffDefinition, replay, undo as without } from '../src/store/folderOperations';
import type { StoreApi, StoreMethod } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { type FolderOp, type FolderPatch, type Folders, applyFolderOp, foldersOf, numbered, readFilter } from '../src/store/userFolders';
import { NotSentError } from '../src/sync/network';
import { FolderOpDispatcher, type FolderOpResult, type UserFolderApi } from '../src/sync/userFolders';
import { type MemDb, memDb } from './store-support';

export const PROFILE = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
export const EMPTY = '{"version":1,"senders":[],"cards":[],"except":{"senders":[],"rows":[]}}';
/** The filter with these addresses in its sender list. */
export const filterOf = (...addresses: string[]) =>
  JSON.stringify({ version: 1, senders: addresses.map((value) => ({ kind: 'address', value })), cards: [], except: { senders: [], rows: [] } });
export const sendersOf = (definition: string | undefined) =>
  (JSON.parse(definition ?? EMPTY) as { senders: { value: string }[] }).senders.map((s) => s.value);

export const apiError = (status: number, code: string, message = code, over: { retryable?: boolean; retryAfterSeconds?: number } = {}) => new ApiError({
  status, code: code as ApiError['code'], message, retryable: over.retryable ?? false, requestId: undefined, retryAfterSeconds: over.retryAfterSeconds,
});

export interface SeenRequest { what: string; key: string; body: unknown; ifMatch?: string | undefined }

/** What the history of the server keeps of an operation. */
interface Logged extends Operation { readonly at: string; undone: string | null }
const parsed = (text: string | undefined) => (text === undefined ? EMPTY_DEFINITION : readFilter(text)?.definition ?? EMPTY_DEFINITION);
/** The kinds in the order in which the first one names the operation. */
const KINDS = [['create', 'create'], ['delete', 'delete'], ['edit', 'edit'], ['place', 'move'], ['add', 'senders'], ['close', 'senders'], ['pause', 'pause'], ['resume', 'resume'], ['pin', 'pin']] as const;
const messagesOf = (changes: readonly Change[]) => [...new Set(changes.flatMap((c) => ('place' in c ? c.place.messages : 'close' in c ? c.close.release : [])))];
const names = (c: Change, folder: string) => Object.values(c).some((x: { folder?: string; to?: string }) => x.folder === folder || x.to === folder);

export class FakeFolderServer implements UserFolderApi {
  state: Folders = foldersOf([]);
  online = true;
  /** Requests that change something, as they arrived. */
  readonly requests: SeenRequest[] = [];
  lists = 0;
  /** The next answers that get lost after the server applied the request. */
  loseAnswers = 0;
  /** Fails the next requests before anything is applied. */
  failWith: ApiError[] = [];
  /** Runs when a request arrives, before it is applied: another device is faster. */
  before: ((r: SeenRequest) => void) | null = null;
  /** The deletions that can be taken back, by operation. */
  private readonly deleted = new Map<string, { folder: UserFolder; messages: string[] }>();
  private readonly keys = new Map<string, { digest: string; answer: () => unknown }>();
  private n = 0;
  private others = 0;

  /** The history, the oldest first, and the state before it. */
  readonly log: Logged[] = [];
  private base: FolderState | null = null;
  /** Reads of the history, by folder and cursor. */
  readonly historyReads: string[] = [];

  /** Messages that are deleted or not readable: left out of an operation (`skipped`). */
  readonly gone = new Set<string>();
  /** The time of the server: a later one in a change becomes this. */
  now = '2026-12-29T09:20:00Z';
  /** The operation that set a pin; a pin of the button has none. */
  private readonly pinnedBy = new Map<string, string>();

  /** What another device does: applied at once. */
  other(op: FolderOp): string {
    this.commit(op, `other-${++this.others}`);
    return this.log.at(-1)?.id ?? '';
  }

  private meaning(): FolderState {
    return {
      folders: new Map(this.state.list.map((f) => [f.folder_id, { definition: parsed(f.definition), pausedAt: f.paused_at ?? null }])),
      placements: this.state.placements, pins: this.state.pins.map((folder) => ({ folder, by: this.pinnedBy.get(folder) ?? null })),
    };
  }

  private changesOf(op: FolderOp, was: UserFolder | undefined): readonly Change[] {
    switch (op.kind) {
      case 'create':
        return [{ create: { folder: op.folder, definition: parsed(op.definition) } }];
      case 'delete':
        return [{ delete: { folder: op.folder, pinned: was?.pin_position !== undefined } }];
      case 'filter':
        return [{ edit: { folder: op.folder, ...diffDefinition(parsed(was?.definition), parsed(this.folder(op.folder)?.definition)) } }];
      case 'operation':
        return op.changes;
      default:
        return [];
    }
  }

  /** The oldest operations leave the history: they become part of its start. */
  prune(n: number): void {
    const gone = this.log.splice(0, n);
    if (this.base) this.base = replay(this.base, gone.filter((o) => o.undone === null));
  }

  /** Another device, or this one, takes an operation back; the messages that may have moved. */
  takeBack(id: string): readonly string[] {
    const own = this.log.find((o) => o.id === id);
    if (!own || !this.base) throw apiError(404, 'not_found', 'Not found');
    if (own.undone !== null) return messagesOf(own.changes);
    const next = without(this.base, this.log.filter((o) => o.undone === null), id, this.meaning());
    own.undone = '2026-12-30T10:00:00Z';
    for (const f of this.state.pins) this.pinnedBy.delete(f);
    for (const p of next.pins) if (p.by !== null) this.pinnedBy.set(p.folder, p.by);
    this.state = {
      ...this.state, placements: next.placements, pins: next.pins.map((p) => p.folder),
      list: this.state.list.map((f) => {
        const now = next.folders.get(f.folder_id);
        const definition = now === undefined ? f.definition : definitionText(now.definition);
        const paused = now?.pausedAt ?? null;
        if (definition === f.definition && paused === (f.paused_at ?? null)) return f;
        const { paused_at: _paused, ...rest } = f;
        void _paused;
        return { ...rest, definition, revision: f.revision + 1, ...(paused === null ? {} : { paused_at: paused }) };
      }),
    };
    return messagesOf(own.changes);
  }

  listFolderOperations: ApiClient['listFolderOperations'] = async ({ folderId, cursor }) => {
    if (!this.online) throw new NotSentError();
    this.historyReads.push(`${folderId} ${cursor ?? ''}`.trim());
    if (!this.folder(folderId)) throw apiError(404, 'not_found', 'Not found');
    const all = this.log.filter((o) => o.changes.some((c) => names(c, folderId))).reverse();
    const from = Number(cursor ?? 0);
    const page = all.slice(from, from + 50);
    return {
      operations: page.map((o): FolderHistoryItem => ({
        operation_id: o.id, kind: KINDS.find(([key]) => o.changes.some((c) => key in c))?.[1] ?? 'pin', message_count: messagesOf(o.changes).length, applied_at: o.at,
        changes: JSON.stringify({ version: 1, changes: o.changes.map((c) => ('place' in c ? { place: { ...c.place, messages: [] } } : 'close' in c ? { close: { ...c.close, release: [] } } : c)) }),
        ...(o.undone === null ? {} : { undone_at: o.undone }),
      })),
      ...(all.length > from + 50 ? { next_cursor: String(from + 50) } : {}),
    };
  };

  folder(id: string): UserFolder | undefined {
    return numbered(this.state).find((f) => f.folder_id === id);
  }

  private commit(op: FolderOp, id?: string): readonly string[] {
    const was = 'folder' in op ? this.folder(op.folder) : undefined;
    const start = this.meaning();
    const before = new Map(numbered(this.state).map((f) => [f.folder_id, JSON.stringify(f)]));
    const r = applyFolderOp(this.state, op);
    if (r.refused !== undefined) {
      throw r.refused === 'folder_not_found' ? apiError(404, 'not_found', op.kind === 'operation' ? 'folder_not_found' : 'Not found')
        : r.refused === 'id_in_use' ? apiError(409, 'conflict', 'id_in_use') : apiError(422, 'invalid_policy', r.refused);
    }
    const list = numbered(r.state).map((f) => (before.get(f.folder_id) === JSON.stringify(f) ? f : { ...f, revision: f.revision + 1 }));
    const pinned = r.state.pins.filter((f) => !this.state.pins.includes(f));
    this.state = { ...foldersOf(list), placements: r.state.placements };
    if (op.kind === 'setting' && op.set.pinned !== undefined) this.pinnedBy.delete(op.folder);
    const changes = this.changesOf(op, was);
    if (changes.length > 0) {
      this.base ??= start;
      this.log.push({ id: id ?? (op.kind === 'create' || op.kind === 'filter' ? `made-${++this.others}` : `op-${++this.n}`), changes, at: new Date(Date.parse('2026-12-29T09:20:00Z') + (this.n + this.others) * 60_000).toISOString(), undone: null });
      if (op.kind === 'operation') for (const f of pinned) this.pinnedBy.set(f, this.log.at(-1)?.id ?? '');
    }
    return r.notPinned;
  }

  private async handle<T>(what: string, key: string, body: unknown, apply: () => () => T, ifMatch?: string): Promise<T> {
    if (!this.online) throw new NotSentError();
    const seen: SeenRequest = { what, key, body: structuredClone(body), ...(ifMatch === undefined ? {} : { ifMatch }) };
    this.requests.push(seen);
    const failure = this.failWith.shift();
    if (failure) throw failure;
    this.before?.(seen);
    const digest = JSON.stringify([what, body]);
    let kept = this.keys.get(key);
    if (kept && kept.digest !== digest) throw apiError(409, 'conflict', 'Idempotency key reused with a different payload');
    if (!kept) this.keys.set(key, (kept = { digest, answer: apply() }));
    if (this.loseAnswers > 0) {
      this.loseAnswers--;
      throw new TypeError('connection reset');
    }
    return structuredClone(kept.answer()) as T;
  }

  private read(id: string): UserFolder {
    const f = this.folder(id);
    if (!f) throw apiError(404, 'not_found', 'Not found');
    return f;
  }

  listUserFolders: UserFolderApi['listUserFolders'] = async () => {
    if (!this.online) throw new NotSentError();
    this.lists++;
    return {
      folders: structuredClone(numbered(this.state)), history_days: 90, fields: ['from', 'to_cc', 'subject', 'has_attachment', 'size', 'account'], changes: ['place', 'add', 'close', 'pause', 'resume', 'pin'],
      limits: { folders: 200, pinned: 8, name_characters: 80, definition_bytes: 65536, senders: 500, cards: 16, rows: 8, values: 50 },
    } satisfies UserFolderList;
  };

  createUserFolder: UserFolderApi['createUserFolder'] = ({ idempotencyKey, body }) => this.handle('create', idempotencyKey, body, () => {
    const { folder_id: folder, ...rest } = body;
    this.commit({ kind: 'create', folder, ...rest });
    return () => this.read(folder);
  });

  updateUserFolder: UserFolderApi['updateUserFolder'] = ({ idempotencyKey, folderId, body }) => this.handle(`update ${folderId}`, idempotencyKey, body, () => {
    this.commit({ kind: 'setting', folder: folderId, set: body });
    return () => this.read(folderId);
  });

  deleteUserFolder: UserFolderApi['deleteUserFolder'] = ({ idempotencyKey, folderId }) => this.handle(`delete ${folderId}`, idempotencyKey, null, () => {
    const folder = this.read(folderId);
    const messages = [...this.state.placements].filter(([, to]) => to === folderId).map(([id]) => id);
    this.commit({ kind: 'delete', folder: folderId });
    const operation_id = this.log.at(-1)?.id ?? '';
    this.deleted.set(operation_id, { folder, messages });
    return () => ({ folder_id: folderId, operation_id });
  });

  saveUserFolderFilter: UserFolderApi['saveUserFolderFilter'] = ({ idempotencyKey, folderId, ifMatch, body }) => this.handle(`filter ${folderId}`, idempotencyKey, body, () => {
    const now = this.read(folderId);
    if (ifMatch !== `"${now.revision}"`) throw apiError(409, 'conflict', 'stale_revision');
    this.commit({ kind: 'filter', folder: folderId, base: now.definition, definition: body.definition });
    return () => this.read(folderId);
  }, ifMatch);

  /** A deletion: the folder is back in its place, under a free name, its pin at the end while a place is free, with what lay in it and was put nowhere else since. */
  undoFolderOperation: UserFolderApi['undoFolderOperation'] = ({ idempotencyKey, operationId }) => this.handle(`undo ${operationId}`, idempotencyKey, null, () => {
    const gone = this.deleted.get(operationId);
    if (!gone) return this.answerOf(operationId, this.takeBack(operationId));
    const { folder, messages } = gone;
    const own = this.log.find((o) => o.id === operationId);
    if (own) own.undone ??= '2026-12-30T10:00:00Z';
    if (!this.folder(folder.folder_id)) {
      const list = numbered(this.state);
      if (list.length >= 200) throw apiError(422, 'invalid_policy', 'too_many_folders');
      const used = list.some((f) => f.name.toLowerCase() === folder.name.toLowerCase());
      const { pin_position: pin, ...rest } = folder;
      const { pins } = this.state;
      list.splice(folder.position - 1, 0, { ...rest, ...(pin !== undefined && pins.length < 8 ? { pin_position: pins.length + 1 } : {}), name: used ? `${folder.name} (2)` : folder.name, revision: folder.revision + 2 });
      this.state = {
        ...foldersOf(list.map((f, i) => ({ ...f, position: i + 1 }))),
        placements: new Map([...messages.map((id) => [id, folder.folder_id] as const), ...this.state.placements]),
      };
    }
    return this.answerOf(operationId, messages);
  });

  private answerOf(operationId: string, messages: readonly string[]): () => FolderOperation {
    return () => ({
      operation_id: operationId, applied_at: '2026-12-29T09:20:00Z', undone_at: '2026-12-29T09:21:00Z', skipped: [], not_pinned: [], folders: numbered(this.state),
      placements: messages.map((message_id) => {
        const placement = this.state.placements.get(message_id);
        return { message_id, ...(placement === undefined ? {} : { placement }) };
      }),
    });
  }

  applyFolderOperation: UserFolderApi['applyFolderOperation'] = ({ idempotencyKey, body }) => this.handle('operation', idempotencyKey, body, () => {
    const asked = body.changes as unknown as FolderPatch[];
    const named = asked.flatMap((c) => ('place' in c ? c.place.messages : 'close' in c ? c.close.release : []));
    const skipped = [...new Set(named.filter((m) => this.gone.has(m)))];
    const here = (messages: readonly string[]) => [...new Set(messages)].filter((m) => !this.gone.has(m));
    const early = (at: string) => (at > this.now ? this.now : at);
    const changes = asked.map((c): FolderPatch => {
      if ('place' in c) return { place: { ...c.place, messages: here(c.place.messages) } };
      if ('add' in c) return c.add.after === undefined ? c : { add: { ...c.add, after: early(c.add.after) } };
      if ('close' in c) return { close: { ...c.close, release: here(c.close.release), ...(c.close.at === undefined ? {} : { at: early(c.close.at) }) } };
      return c;
    }).filter((c) => !('place' in c) || c.place.messages.length > 0);
    if (changes.length === 0) throw apiError(404, 'not_found', 'messages_not_found');
    const notPinned = [...this.commit({ kind: 'operation', changes })];
    const id = this.log.at(-1)?.id ?? '';
    const messages = changes.flatMap((c) => ('place' in c ? c.place.messages : 'close' in c ? c.close.release : []));
    return (): FolderOperation => ({
      operation_id: id, applied_at: this.now, skipped, not_pinned: notPinned, folders: numbered(this.state),
      placements: messages.map((message_id) => {
        const placement = this.state.placements.get(message_id);
        return { message_id, ...(placement === undefined ? {} : { placement }) };
      }),
    });
  });
}

/** A store called as over the Worker protocol. */
export const callerOf = (store: LocalStore): MailStoreCaller => ({
  call: ((method: StoreMethod, ...args: unknown[]) => (store as unknown as Record<string, (...a: unknown[]) => unknown>)[method]?.(...args)) as unknown as StoreApi & never,
});

/** One device: its database survives `restart`. */
export async function device(server: FakeFolderServer) {
  const db: MemDb = await memDb();
  const keyStore = new MemoryKeyStore();
  const clock = { now: Date.parse('2026-12-29T09:20:00Z') };
  const results: FolderOpResult[] = [];
  let changes = 0;
  const d = {
    db, keyStore, clock, results,
    store: undefined as unknown as LocalStore,
    dispatcher: undefined as unknown as FolderOpDispatcher,
    get changes() { return changes; },
    async restart() {
      d.store = await LocalStore.open({ db, profile: PROFILE, keyStore });
      d.dispatcher = new FolderOpDispatcher({
        api: server, store: callerOf(d.store), now: () => new Date(clock.now), random: () => 1,
        onChange: () => { changes++; }, onResult: (r) => results.push(r),
      });
    },
    async names() { return (await d.store.listUserFolders()).map((f) => f.name); },
    async folder(id: string) { return (await d.store.listUserFolders()).find((f) => f.folderId === id); },
    /** Message → where the user put it, as the lists read it. */
    places(): Record<string, string> {
      return Object.fromEntries(db.selectArrays(`SELECT m.message_id, coalesce(p.folder_id, 'primary') FROM folder_placements p
        JOIN messages m ON m.id = p.message WHERE p.placed = 1 ORDER BY 1`)) as Record<string, string>;
    },
    async does(op: FolderOp, held = false) {
      const r = await d.store.enqueueFolderOp(op, [], held);
      if (r.refused !== undefined) throw new Error(r.refused);
      return r;
    },
  };
  await d.restart();
  return d;
}

export const place = (to: string, ...messages: string[]): FolderPatch => ({ place: { messages, to } });
export const add = (folder: string, value: string): FolderPatch => ({ add: { folder, sender: { kind: 'address', value } } });
export const operation = (...changes: FolderPatch[]): FolderOp => ({ kind: 'operation', changes });

/** Puts the fake server of folders behind the HTTP routes of the fake backend; a refusal is worded as the server does. */
export function folderRoutes(net: Net, server: FakeFolderServer): void {
  const key = (s: Seen) => s.headers.get('Idempotency-Key') ?? '';
  const id = (s: Seen) => s.path.split('/')[3] ?? '';
  const route = (method: string, path: string | RegExp, run: (s: Seen) => Promise<unknown>) => ({ method, path, answer: (s: Seen) => run(s).catch((e: unknown) => {
    if (!(e instanceof ApiError)) throw e;
    return new Response(JSON.stringify({ error: { code: e.code, message: e.message, retryable: e.retryable, request_id: 'req_fake' } }), { status: e.status });
  }) });
  (net.routes ??= []).push(
    route('GET', '/v1/user-folders', () => server.listUserFolders({})),
    route('POST', '/v1/user-folders', (s) => server.createUserFolder({ idempotencyKey: key(s), body: s.body as never })),
    route('PATCH', /^\/v1\/user-folders\/[^/]+$/, (s) => server.updateUserFolder({ idempotencyKey: key(s), folderId: id(s), body: s.body as never })),
    route('DELETE', /^\/v1\/user-folders\/[^/]+$/, (s) => server.deleteUserFolder({ idempotencyKey: key(s), folderId: id(s) })),
    route('PUT', /^\/v1\/user-folders\/[^/]+\/filter$/, (s) => server.saveUserFolderFilter({ idempotencyKey: key(s), folderId: id(s), ifMatch: s.headers.get('If-Match') ?? '', body: s.body as never })),
    route('GET', '/v1/folder-operations', (s) => {
      const q = new URLSearchParams(s.path.split('?')[1]);
      const cursor = q.get('cursor');
      return server.listFolderOperations({ folderId: q.get('folder_id') ?? '', ...(cursor === null ? {} : { cursor }) });
    }),
    route('POST', '/v1/folder-operations', (s) => server.applyFolderOperation({ idempotencyKey: key(s), body: s.body as never })),
    route('POST', /^\/v1\/folder-operations\/[^/]+\/undo$/, (s) => server.undoFolderOperation({ idempotencyKey: key(s), operationId: id(s) })),
  );
}

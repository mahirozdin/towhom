// SPDX-License-Identifier: AGPL-3.0-only
// Test support for the user's own folders (P25.05): a backend that keeps folders, places and idempotency keys as
// `backend/crates/service` does (docs/api/rest.md), with two devices, lost answers and a connection that goes away.
import { ApiError, type FolderOperation, type UserFolder, type UserFolderList } from '../src/generated/api';
import type { Net, Seen } from './app-support';
import type { StoreApi, StoreMethod } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { type FolderOp, type FolderPatch, type Folders, applyFolderOp, foldersOf, numbered } from '../src/store/userFolders';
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

  /** What another device does: applied at once. */
  other(op: FolderOp): void {
    this.commit(op);
  }

  folder(id: string): UserFolder | undefined {
    return numbered(this.state).find((f) => f.folder_id === id);
  }

  private commit(op: FolderOp): readonly string[] {
    const before = new Map(numbered(this.state).map((f) => [f.folder_id, JSON.stringify(f)]));
    const r = applyFolderOp(this.state, op);
    if (r.refused !== undefined) {
      throw r.refused === 'folder_not_found' ? apiError(404, 'not_found', op.kind === 'operation' ? 'folder_not_found' : 'Not found')
        : r.refused === 'id_in_use' ? apiError(409, 'conflict', 'id_in_use') : apiError(422, 'invalid_policy', r.refused);
    }
    const list = numbered(r.state).map((f) => (before.get(f.folder_id) === JSON.stringify(f) ? f : { ...f, revision: f.revision + 1 }));
    this.state = { ...foldersOf(list), placements: r.state.placements };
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
    const operation_id = `op-${++this.n}`;
    this.deleted.set(operation_id, { folder, messages });
    return () => ({ folder_id: folderId, operation_id });
  });

  saveUserFolderFilter: UserFolderApi['saveUserFolderFilter'] = ({ idempotencyKey, folderId, ifMatch, body }) => this.handle(`filter ${folderId}`, idempotencyKey, body, () => {
    const now = this.read(folderId);
    if (ifMatch !== `"${now.revision}"`) throw apiError(409, 'conflict', 'stale_revision');
    this.commit({ kind: 'filter', folder: folderId, base: now.definition, definition: body.definition });
    return () => this.read(folderId);
  }, ifMatch);

  /** Deletions only: the folder is back in its place, under a free name, with what lay in it and was put nowhere else since. */
  undoFolderOperation: UserFolderApi['undoFolderOperation'] = ({ idempotencyKey, operationId }) => this.handle(`undo ${operationId}`, idempotencyKey, null, () => {
    const gone = this.deleted.get(operationId);
    if (!gone) throw apiError(404, 'not_found', 'Not found');
    const { folder, messages } = gone;
    if (!this.folder(folder.folder_id)) {
      const list = numbered(this.state);
      if (list.length >= 200) throw apiError(422, 'invalid_policy', 'too_many_folders');
      const used = list.some((f) => f.name.toLowerCase() === folder.name.toLowerCase());
      const { pin_position: _pin, ...rest } = folder;
      void _pin;
      list.splice(folder.position - 1, 0, { ...rest, name: used ? `${folder.name} (2)` : folder.name, revision: folder.revision + 2 });
      this.state = {
        ...foldersOf(list.map((f, i) => ({ ...f, position: i + 1 }))),
        placements: new Map([...messages.map((id) => [id, folder.folder_id] as const), ...this.state.placements]),
      };
    }
    return (): FolderOperation => ({
      operation_id: operationId, applied_at: '2026-12-29T09:20:00Z', undone_at: '2026-12-29T09:21:00Z', skipped: [], not_pinned: [], folders: numbered(this.state),
      placements: messages.map((message_id) => {
        const placement = this.state.placements.get(message_id);
        return { message_id, ...(placement === undefined ? {} : { placement }) };
      }),
    });
  });

  applyFolderOperation: UserFolderApi['applyFolderOperation'] = ({ idempotencyKey, body }) => this.handle('operation', idempotencyKey, body, () => {
    const changes = body.changes as unknown as FolderPatch[];
    const notPinned = [...this.commit({ kind: 'operation', changes })];
    const id = `op-${++this.n}`;
    const messages = changes.flatMap((c) => ('place' in c ? c.place.messages : 'close' in c ? c.close.release : []));
    return (): FolderOperation => ({
      operation_id: id, applied_at: '2026-12-29T09:20:00Z', skipped: [], not_pinned: notPinned, folders: numbered(this.state),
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
    async does(op: FolderOp) {
      const r = await d.store.enqueueFolderOp(op);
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
    route('POST', '/v1/folder-operations', (s) => server.applyFolderOperation({ idempotencyKey: key(s), body: s.body as never })),
    route('POST', /^\/v1\/folder-operations\/[^/]+\/undo$/, (s) => server.undoFolderOperation({ idempotencyKey: key(s), operationId: id(s) })),
  );
}

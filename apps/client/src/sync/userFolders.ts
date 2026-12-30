// SPDX-License-Identifier: AGPL-3.0-only
// The user's own folders between the local store and the backend (P25.05, ADR-0037; docs/architecture/sync.md "The user's own
// folders in sync"; I-03, I-07). The screen reads the folders from the store and hands it what the user did
// (`createUserFolderSource`); `FolderOpDispatcher` sends the queue and reads the server's list. One queue for the user, not one
// per mailbox, because an operation covers all of them. Rules:
//   - one request at a time, in order; the list is read in the same lane, so an older answer never overwrites a newer one;
//   - a repeat of a request has the same Idempotency-Key and the same body, so a lost answer never applies twice;
//   - what the server refuses is taken back whole, with the later operations on a folder it did not make: one result, one reason;
//   - `409` on a saved filter is no refusal: the list is read, the change is made anew on top of it and sent under a new key, at
//     most `MAX_MERGES` times in one run. Where both sides changed one entry the store sets it aside until the user answers;
//   - a move waits in the queue for the answer to its question (`held`), so both leave as one request (P26.05); its undo drops what
//     never left, and follows as a request of its own what may have;
//   - waiting is that of the outbox (`outcomeOfError`): no connection waits as long as it takes, a connection that is back ends
//     the backoff but never a pause the server asked for. An ended session is such a wait too: the work goes out after the next sign-in.
import { ApiError, type ApiClient, type FolderChange, type FolderOperationPage, type UserFolderList } from '../generated/api';
import { type MailStoreCaller, UnansweredError } from '../store/mailbox';
import type { EnqueuedFolderOp, FolderOp, FolderOpOutcome, FolderPatch, FolderRefusal, QueuedFolderOp, UndoneMessages, UserFolderView } from '../store/userFolders';
import type { FolderResults } from './hints';
import { noAnswer, NotSentError } from './network';
import { outcomeOfError } from './outbox';
import { NOT_SENT } from '../store/outboxApply';

export type UserFolderApi = Pick<ApiClient,
  'listUserFolders' | 'createUserFolder' | 'updateUserFolder' | 'deleteUserFolder' | 'saveUserFolderFilter' | 'applyFolderOperation' | 'undoFolderOperation'>;

/** What this server can do with folders; the screen offers nothing else (`fields` of a filter, `changes` of an operation). */
export type FolderOffer = Omit<UserFolderList, 'folders'>;
/** The sealed setting that keeps the offer for the time without a connection. */
const OFFER_SETTING = 'user_folders.offer';

/** What the server did with an operation of the user. */
export type FolderOpResult =
  | {
    readonly type: 'done'; readonly id: string; readonly op: FolderOp;
    /** For its undo, where the answer names it. */
    readonly operationId?: string;
    /** Folders it wanted to pin while all places were taken. */
    readonly notPinned: readonly string[];
    /** Messages that were left out, without a reason. */
    readonly skipped: readonly string[];
    /** An undo: what became of the messages the operation had moved. */
    readonly undone?: UndoneMessages;
  }
  /**
   * `dropped`: later operations that went with it, because it was to make their folder, or its undo. `target`: the folder it put messages in,
   * by the name it had then; `back`: so many messages are back where they were.
   */
  | {
    readonly type: 'refused'; readonly id: string; readonly op: FolderOp; readonly code: FolderRefusal; readonly dropped: readonly FolderOp[];
    readonly target?: string; readonly back?: number;
  };

/** What became of a saved filter while the editor still stands there. Whatever it is, the queue keeps the edit until the server took or refused it. */
export type SavedFilter =
  /** The server has it, or it goes there later: there is no connection, or something stands before it. */
  | { readonly type: 'done' }
  | { readonly type: 'later' }
  /** Not kept (`enqueueFolderOp`), or the server took it back. */
  | { readonly type: 'refused'; readonly code: FolderRefusal }
  /** Another device changed the same entry: the user has to say which one counts. `id`: the entry of the queue that waits. */
  | { readonly type: 'conflict'; readonly id: string }
  /** The folder changed under it `MAX_MERGES` times in a row. */
  | { readonly type: 'busy'; readonly id: string };

/** What became of an undo while the list of changes still stands there (P25.09). */
export type UndoneOp = SavedFilter & { readonly undone?: UndoneMessages | undefined };

/** How long the editor waits for the server: for a request on its way, and for one that nobody has begun to send. */
const ANSWER_MS = 5000;
const START_MS = 1000;
const LOOK_MS = 50;

/** Watches the entry of the queue until it is known what became of it. `said`: what the dispatcher told of it. */
async function outcomeOf(store: MailStoreCaller, id: string, said: () => FolderOpResult | undefined): Promise<SavedFilter> {
  for (let waited = 0; ; waited += LOOK_MS) {
    const queue = await store.call('listFolderOps');
    const own = queue.find((q) => q.id === id);
    const result = said();
    if (result?.type === 'refused') return { type: 'refused', code: result.code };
    if (!own) return { type: 'done' };
    if (own.conflict) return { type: 'conflict', id };
    if (own.notBefore !== null) return own.sent ? { type: 'later' } : { type: 'busy', id }; // the store takes the request away when the revision was old
    const before = queue.some((q) => q.seq < own.seq && !q.conflict && q.notBefore !== null);
    if (before || waited >= (own.sent ? ANSWER_MS : START_MS)) return { type: 'later' };
    await new Promise((res) => { setTimeout(res, LOOK_MS); });
  }
}

/** The folders for the screen: always from this device, sent when there is a connection. */
export interface UserFolderSource {
  list(): Promise<UserFolderView[]>;
  /** Shown at once and sent later; `refused` when it cannot count already here. */
  change(op: FolderOp): Promise<EnqueuedFolderOp>;
  /** The same for a move whose question comes now (P26.05): it is shown, and sent when `answer` says how the question ended. */
  hold(changes: readonly FolderPatch[]): Promise<EnqueuedFolderOp>;
  /** `changes`: the move with what the user chose, all of it one operation; omitted = only the move. */
  answer(id: string, changes?: readonly FolderPatch[]): Promise<EnqueuedFolderOp>;
  /**
   * The same for a saved filter, and what becomes of it in the next moments (P25.08). `answers`: the saved filters that waited for
   * the user's answer; this one takes their place.
   */
  save(op: Extract<FolderOp, { kind: 'filter' }>, answers: readonly string[]): Promise<SavedFilter>;
  /** Tries a saved filter again at once that is still in the queue. */
  retry(id: string): Promise<SavedFilter>;
  /** Takes an operation of the history back; a queue entry, so an answer that gets lost never undoes twice. */
  undo(op: Extract<FolderOp, { kind: 'undo' }>): Promise<UndoneOp>;
  /** What was done to a folder, the newest first, a page at a time; always from the server, so without a connection it rejects with `UnansweredError`. Omitted: no way to it. */
  history?: FolderHistory;
  /** This device keeps nothing after the session (a public computer): every filter runs again over all mail. */
  temporary: boolean;
  /** Null until the server's list was read once on this device. */
  offer(): Promise<FolderOffer | null>;
  /** The user opened one of the folders. */
  opened(): void;
  /** Hears what became of each change; returns the way to stop. */
  onResult(fn: (result: FolderOpResult) => void): () => void;
}

export type FolderHistory = (folderId: string, cursor?: string) => Promise<FolderOperationPage>;

export interface UserFolderSourceOptions {
  /** The user made a folder or opened one (P25.06). */
  onUsed?(): void;
  /** What the dispatcher tells. */
  results?: Pick<FolderResults, 'subscribe'>;
  /** The user does not want to wait for the next try of what is queued. */
  onRetry?(): void;
  history?: FolderHistory;
  temporary?: boolean;
}

/** `onQueued`: something waits to be sent. */
export function createUserFolderSource(store: MailStoreCaller, onQueued: () => void, { onUsed = () => undefined, results, onRetry = onQueued, history, temporary = false }: UserFolderSourceOptions = {}): UserFolderSource {
  /** Hears the dispatcher from before `begin`, so that no answer is too early. */
  const watched = async (begin: () => Promise<string | SavedFilter>): Promise<SavedFilter> => {
    const heard = new Map<string, FolderOpResult>();
    const stop = results?.subscribe((r) => heard.set(r.id, r));
    try {
      const id = await begin();
      return typeof id === 'string' ? await outcomeOf(store, id, () => heard.get(id)) : id;
    } finally {
      stop?.();
    }
  };
  return {
    list: () => store.call('listUserFolders'),
    async change(op) {
      const r = await store.call('enqueueFolderOp', op);
      if (r.refused === undefined) {
        onQueued();
        if (op.kind === 'create') onUsed();
      }
      return r;
    },
    async hold(changes) {
      const r = await store.call('enqueueFolderOp', { kind: 'operation', changes }, [], true);
      if (r.refused === undefined) onQueued(); // the one held before may leave now
      return r;
    },
    async answer(id, changes) {
      const r = await (changes === undefined ? store.call('answerFolderOp', id) : store.call('answerFolderOp', id, changes));
      if (r.refused === undefined) onQueued();
      return r;
    },
    save: (op, answers) => watched(async () => {
      const r = await store.call('enqueueFolderOp', op, answers);
      if (r.refused !== undefined) return { type: 'refused', code: r.refused };
      onQueued();
      return r.id;
    }),
    retry: (id) => watched(async () => {
      const waiting = (await store.call('listFolderOps')).find((q) => q.id === id);
      onRetry();
      // until the dispatcher took it up, its entry still says that it waits
      for (let waited = 0; waiting !== undefined && waited < START_MS; waited += LOOK_MS) {
        await new Promise((res) => { setTimeout(res, LOOK_MS); });
        const now = (await store.call('listFolderOps')).find((q) => q.id === id);
        if (!now || now.conflict || now.sent || now.opKey !== waiting.opKey) break;
      }
      return id;
    }),
    async undo(op) {
      let undone: UndoneMessages | undefined;
      const stop = results?.subscribe((r) => {
        if (r.type === 'done' && r.op.kind === 'undo' && r.op.operationId === op.operationId) ({ undone } = r);
      });
      try {
        return { ...await watched(async () => {
          const r = await store.call('enqueueFolderOp', op);
          if (r.refused !== undefined) return { type: 'refused', code: r.refused };
          onQueued();
          return r.id;
        }), undone };
      } finally {
        stop?.();
      }
    },
    ...(history ? { history: (folderId: string, cursor?: string) => history(folderId, cursor).catch((e: unknown) => {
      throw noAnswer(e) ? new UnansweredError() : e;
    }) } : {}),
    temporary,
    opened: onUsed,
    onResult: (fn) => results?.subscribe(fn) ?? (() => undefined),
    offer: async () => (await store.call('getSetting', OFFER_SETTING)) as FolderOffer | null,
  };
}

export interface FolderDispatcherOptions {
  api: UserFolderApi;
  store: MailStoreCaller;
  organizationId?: string;
  now?: () => Date;
  random?: () => number;
  /** As in the outbox: 1 s doubling up to 5 min, 8 tries that the server answered. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
  /** What the user sees changed. */
  onChange?(): void;
  /** What became of an operation. */
  onResult?(result: FolderOpResult): void;
}

/** Tries of one saved filter in one run, each on top of a newer version of the server. */
export const MAX_MERGES = 3;

interface Answer {
  outcome: FolderOpOutcome;
  operationId?: string;
  notPinned?: readonly string[];
  skipped?: readonly string[];
}

export class FolderOpDispatcher {
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  /** The list is to be read: the start, a change elsewhere, or a refusal that says this device knows less than the server. */
  private listWanted = true;
  private woken = false;
  /** Tries that did not count, for the backoff only. */
  private readonly waits = new Map<string, number>();

  constructor(private readonly o: FolderDispatcherOptions) {}

  /** Sends what is due and reads the list if it is wanted; calls meanwhile become one more round. Never rejects. */
  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.again = true;
    this.running ??= (async () => {
      while (this.again && !this.stopped) {
        this.again = false;
        // The store of an ended session, or a failing disk: the queue stays for the next run.
        await this.round().catch(() => undefined);
      }
      this.running = null; // in the turn of the last look at `again`
    })();
    return this.running;
  }

  /** The folders changed elsewhere. */
  refresh(): Promise<void> {
    this.listWanted = true;
    return this.run();
  }

  /** The connection is back: waiting ends, and the list may have changed meanwhile. */
  wake(): Promise<void> {
    this.waits.clear();
    this.woken = true;
    return this.refresh();
  }

  /** Nothing is sent or read any more; a request on its way is repeated by the next session under its key. */
  stop(): void {
    this.stopped = true;
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private get org(): { organizationId?: string } {
    return this.o.organizationId === undefined ? {} : { organizationId: this.o.organizationId };
  }

  private async round(): Promise<void> {
    const { woken } = this;
    this.woken = false;
    const merges = new Map<string, number>();
    for (;;) {
      if (this.listWanted) await this.readList();
      if (this.stopped) return;
      const { op, changed } = await this.o.store.call('claimFolderOp', this.now().toISOString(), woken);
      if (changed) this.o.onChange?.();
      if (!op || !await this.send(op, merges)) return;
    }
  }

  /** False when no answer came; the list stays wanted then. */
  private async readList(): Promise<boolean> {
    this.listWanted = false;
    let answer: UserFolderList;
    try {
      answer = await this.o.api.listUserFolders(this.org);
    } catch {
      this.listWanted = true;
      return false;
    }
    const { folders, ...offer } = answer;
    const changed = await this.o.store.call('applyUserFolders', folders);
    await this.o.store.call('setSetting', OFFER_SETTING, offer);
    if (changed) this.o.onChange?.();
    return true;
  }

  /** One request and what became of it; false when the queue has to wait. */
  private async send(q: QueuedFolderOp, merges: Map<string, number>): Promise<boolean> {
    let answer: Answer;
    try {
      answer = await this.request(q);
    } catch (e) {
      answer = { outcome: await this.failed(q, e, merges) };
    }
    const { outcome } = answer;
    if (outcome.type === 'retry' && outcome.uncounted) this.waits.set(q.id, (this.waits.get(q.id) ?? 0) + 1);
    else this.waits.delete(q.id);
    const { changed, dropped, back, undone } = await this.o.store.call('settleFolderOp', q.opKey, outcome);
    if (changed || outcome.type === 'done' || outcome.type === 'refused') this.o.onChange?.();
    if (outcome.type === 'done') {
      this.o.onResult?.({
        type: 'done', id: q.id, op: q.op, notPinned: answer.notPinned ?? [], skipped: answer.skipped ?? [],
        ...(answer.operationId === undefined ? {} : { operationId: answer.operationId }), ...(undone === undefined ? {} : { undone }),
      });
    } else if (outcome.type === 'refused') {
      this.listWanted = true; // the server knows something that this device does not
      this.o.onResult?.({ type: 'refused', id: q.id, op: q.op, code: outcome.code, dropped, ...(q.target === undefined ? {} : { target: q.target }), ...(back === undefined ? {} : { back }) });
    }
    return outcome.type !== 'retry' && (outcome.type !== 'stale' || outcome.notBefore === undefined);
  }

  private async request({ op, opKey, sent }: QueuedFolderOp): Promise<Answer> {
    const { api } = this.o;
    const o = { ...this.org, idempotencyKey: opKey };
    switch (op.kind) {
      case 'create': {
        const { kind: _kind, folder, ...rest } = op;
        void _kind;
        const made = await api.createUserFolder({ ...o, body: { folder_id: folder, ...rest } });
        return { outcome: { type: 'done', folders: [made] }, notPinned: op.pinned === true && made.pin_position === undefined ? [folder] : [] };
      }
      case 'delete': {
        const { operation_id: operationId } = await api.deleteUserFolder({ ...o, folderId: op.folder });
        return { outcome: { type: 'done', operationId }, operationId };
      }
      case 'undelete':
        // the deletion of another device came first: this one does not know its operation
        if (op.operationId === undefined) return { outcome: { type: 'refused', code: 'not_found' } };
        return this.takeBack(op.operationId, o);
      case 'revert':
        // the operation goes first, and its answer writes the ID here
        if (op.operationId === undefined) return { outcome: { type: 'refused', code: 'not_found' } };
        return this.takeBack(op.operationId, o);
      case 'undo':
        return this.takeBack(op.operationId, o);
      case 'setting':
        return { outcome: { type: 'done', folders: [await api.updateUserFolder({ ...o, folderId: op.folder, body: op.set })] } };
      case 'filter': {
        const { definition, revision } = sent ?? { definition: op.definition, revision: 1 }; // the store always says what is sent
        return { outcome: { type: 'done', folders: [await api.saveUserFolderFilter({ ...o, folderId: op.folder, ifMatch: `"${revision}"`, body: { definition } })] } };
      }
      case 'operation': {
        const a = await api.applyFolderOperation({ ...o, body: { changes: op.changes as unknown as FolderChange[] } });
        const { operation_id: operationId, applied_at: appliedAt, not_pinned: notPinned } = a;
        return { outcome: { type: 'done', operationId, appliedAt, notPinned, folders: a.folders, placements: a.placements }, operationId, notPinned, skipped: a.skipped };
      }
    }
  }

  private async takeBack(operationId: string, o: { organizationId?: string; idempotencyKey: string }): Promise<Answer> {
    const a = await this.o.api.undoFolderOperation({ ...o, operationId });
    return { outcome: { type: 'done', folders: a.folders, placements: a.placements }, notPinned: a.not_pinned };
  }

  private async failed(q: QueuedFolderOp, e: unknown, merges: Map<string, number>): Promise<FolderOpOutcome> {
    const { baseDelayMs = 1000, maxDelayMs = 300_000, maxAttempts = 8, random = Math.random } = this.o;
    const wait = (cause: unknown) => outcomeOfError(cause, q.attempts + 1, { baseDelayMs, maxDelayMs, maxAttempts }, this.now(), random, this.waits.get(q.id));
    if (e instanceof ApiError && !e.retryable) {
      if (e.status === 404 && q.op.kind === 'delete') return { type: 'done' }; // somebody else deleted it: nothing is left to do
      if (e.status === 409 && q.op.kind === 'filter') {
        const tries = (merges.get(q.id) ?? 0) + 1;
        merges.set(q.id, tries);
        // Without the server's list there is nothing to merge with: the same request goes again later.
        if (!await this.readList()) return asRetry(wait(new TypeError('no list'))) ?? { type: 'stale' };
        const later = tries < MAX_MERGES ? null : asRetry(wait(new TypeError('changed again')));
        return later ? { type: 'stale', notBefore: later.notBefore } : { type: 'stale' };
      }
    }
    // The server looks at the session before anything else: nothing was done, and the next sign-in sends it.
    const outcome = wait(e instanceof ApiError && e.status === 401 ? new NotSentError('the session ended') : e);
    // Codes of folders travel as the message, as for boxes.
    const code = e instanceof ApiError && /^[a-z][a-z_]*$/.test(e.message) ? e.message : null;
    if (outcome.type === 'failed') return { type: 'refused', code: outcome.code === 'retries_exhausted' ? outcome.code : code ?? outcome.code };
    const later = asRetry(outcome);
    if (later) return outcome.type === 'retry' && outcome.code === NOT_SENT && q.state === 'queued' ? { ...later, unsent: true } : later;
    return { type: 'refused', code: code ?? (e as ApiError).code };
  }
}

/** The outcome when it is a wait. */
function asRetry(outcome: ReturnType<typeof outcomeOfError>): Extract<FolderOpOutcome, { type: 'retry' }> | null {
  if (outcome.type !== 'retry') return null;
  const { notBefore, pauseUntil, uncounted } = outcome;
  return { type: 'retry', notBefore, uncounted: uncounted === true, ...(pauseUntil === undefined ? {} : { pauseUntil }) };
}

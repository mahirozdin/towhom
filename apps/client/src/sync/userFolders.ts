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
//   - waiting is that of the outbox (`outcomeOfError`): no connection waits as long as it takes, a connection that is back ends
//     the backoff but never a pause the server asked for.
import { ApiError, type ApiClient, type FolderChange, type UserFolderList } from '../generated/api';
import type { MailStoreCaller } from '../store/mailbox';
import type { EnqueuedFolderOp, FolderOp, FolderOpOutcome, FolderRefusal, QueuedFolderOp, UserFolderView } from '../store/userFolders';
import type { FolderResults } from './hints';
import { outcomeOfError } from './outbox';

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
  }
  /** `dropped`: later operations that went with it, because it was to make their folder. */
  | { readonly type: 'refused'; readonly id: string; readonly op: FolderOp; readonly code: FolderRefusal; readonly dropped: readonly FolderOp[] };

/** The folders for the screen: always from this device, sent when there is a connection. */
export interface UserFolderSource {
  list(): Promise<UserFolderView[]>;
  /** Shown at once and sent later; `refused` when it cannot count already here. */
  change(op: FolderOp): Promise<EnqueuedFolderOp>;
  /** Null until the server's list was read once on this device. */
  offer(): Promise<FolderOffer | null>;
  /** The user opened one of the folders. */
  opened(): void;
  /** Hears what became of each change; returns the way to stop. */
  onResult(fn: (result: FolderOpResult) => void): () => void;
}

/** `onQueued`: something waits to be sent. `onUsed`: the user made a folder or opened one (P25.06). `results`: what the dispatcher tells. */
export function createUserFolderSource(store: MailStoreCaller, onQueued: () => void, onUsed: () => void = () => undefined, results?: Pick<FolderResults, 'subscribe'>): UserFolderSource {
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
    const { changed, dropped } = await this.o.store.call('settleFolderOp', q.opKey, outcome);
    if (changed || outcome.type === 'done' || outcome.type === 'refused') this.o.onChange?.();
    if (outcome.type === 'done') {
      this.o.onResult?.({
        type: 'done', id: q.id, op: q.op, notPinned: answer.notPinned ?? [], skipped: answer.skipped ?? [],
        ...(answer.operationId === undefined ? {} : { operationId: answer.operationId }),
      });
    } else if (outcome.type === 'refused') {
      this.listWanted = true; // the server knows something that this device does not
      this.o.onResult?.({ type: 'refused', id: q.id, op: q.op, code: outcome.code, dropped });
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
      case 'undelete': {
        // the deletion of another device came first: this one does not know its operation
        if (op.operationId === undefined) return { outcome: { type: 'refused', code: 'not_found' } };
        const a = await api.undoFolderOperation({ ...o, operationId: op.operationId });
        return { outcome: { type: 'done', folders: a.folders, placements: a.placements }, notPinned: a.not_pinned };
      }
      case 'setting':
        return { outcome: { type: 'done', folders: [await api.updateUserFolder({ ...o, folderId: op.folder, body: op.set })] } };
      case 'filter': {
        const { definition, revision } = sent ?? { definition: op.definition, revision: 1 }; // the store always says what is sent
        return { outcome: { type: 'done', folders: [await api.saveUserFolderFilter({ ...o, folderId: op.folder, ifMatch: `"${revision}"`, body: { definition } })] } };
      }
      case 'operation': {
        const a = await api.applyFolderOperation({ ...o, body: { changes: op.changes as unknown as FolderChange[] } });
        return { outcome: { type: 'done', folders: a.folders, placements: a.placements }, operationId: a.operation_id, notPinned: a.not_pinned, skipped: a.skipped };
      }
    }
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
    const outcome = wait(e);
    // Codes of folders travel as the message, as for boxes.
    const code = e instanceof ApiError && /^[a-z][a-z_]*$/.test(e.message) ? e.message : null;
    if (outcome.type === 'failed') return { type: 'refused', code: outcome.code === 'retries_exhausted' ? outcome.code : code ?? outcome.code };
    return asRetry(outcome) ?? { type: 'refused', code: code ?? (e as ApiError).code };
  }
}

/** The outcome when it is a wait. */
function asRetry(outcome: ReturnType<typeof outcomeOfError>): Extract<FolderOpOutcome, { type: 'retry' }> | null {
  if (outcome.type !== 'retry') return null;
  const { notBefore, pauseUntil, uncounted } = outcome;
  return { type: 'retry', notBefore, uncounted: uncounted === true, ...(pauseUntil === undefined ? {} : { pauseUntil }) };
}

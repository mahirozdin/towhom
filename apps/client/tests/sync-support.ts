// SPDX-License-Identifier: AGPL-3.0-only
// Test support for the sync engine (P6.04): an in-memory model of one account's backend side — live folders and
// messages, the per-account change feed with gaps in change_seq, keyset snapshot pages with a watermark cursor,
// pruning (cursor_expired), and delivery faults (duplicated and re-delivered events). Plus a seeded PRNG for the
// property tests (no extra dependency).
import { ApiError, type AccountSummary, type Change, type ChangeField, type ChangePage, type FolderMeta, type MessageMeta, type Snapshot } from '../src/generated/api';
import type { CreateActionOptions, GetAccountChangesOptions, GetAccountSnapshotOptions, GetOperationOptions, MailActionRequest, Operation } from '../src/generated/api';
import type { SyncApi } from '../src/sync/engine';
import type { OutboxApi } from '../src/sync/outbox';

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0x100000000;
  };
}

export const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
export const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

const cursorOf = (seq: number) => `cur.${seq}.sig`;
const seqOf = (cursor: string) => {
  const m = /^cur\.(\d+)\.sig$/.exec(cursor);
  return m ? Number(m[1]) : NaN;
};

export const expired = () => new ApiError({
  status: 410, code: 'cursor_expired', message: 'cursor expired', retryable: false, requestId: undefined, retryAfterSeconds: undefined,
});

export interface Faults {
  /** Probability that a change page repeats an event already delivered in it or before it. */
  duplicate?: number;
  /** Probability that next_cursor lags behind the page (the next page re-delivers some events). */
  lag?: number;
}

export interface ActionFaults {
  /** Probability that the request never arrives (transport error before the backend). */
  dropBefore?: number;
  /** Probability that the backend applies the action but the response is lost. */
  dropAfter?: number;
  /** Probability of a retryable 503. */
  unavailable?: number;
}

const apiError = (status: number, code: string, retryable: boolean) => new ApiError({
  status, code: code as ApiError['code'], message: code, retryable, requestId: undefined, retryAfterSeconds: undefined,
});

export class FakeBackend implements SyncApi, OutboxApi {
  account: AccountSummary;
  folders = new Map<string, FolderMeta>();
  messages = new Map<string, MessageMeta>();
  log: Change[] = [];
  head = 0;
  floor = 0;
  calls = { snapshot: 0, changes: 0 };
  faults: Faults = {};
  /** POST /v1/actions side: idempotency records (key → payload digest + operation), applied actions in order. */
  actionFaults: ActionFaults = {};
  idempotency = new Map<string, { digest: string; op: Operation }>();
  applied: { key: string; body: MailActionRequest }[] = [];
  received: { key: string; body: MailActionRequest }[] = [];
  keyMismatches = 0;
  /** Accept now, apply at the provider later (applyDeferred). */
  deferApply = false;
  deferred: { op: Operation; body: MailActionRequest; key: string }[] = [];
  /** Called with every request that reaches the backend, before it is handled. */
  onAction: ((key: string, body: MailActionRequest) => Promise<void> | void) | null = null;
  /** Tag inside generated IDs, so two fake accounts never share an ID in one local store. */
  idTag = '';
  private n = 0;

  constructor(readonly accountId: string, private readonly r: () => number = rng(1)) {
    this.account = { account_id: accountId, kind: 'personal', protocol: 'imap', provider_preset: 'generic', connection_state: 'connected', revision: 1 };
  }

  private id(prefix: string) {
    this.n++;
    return `${prefix}${this.idTag}-${this.n.toString().padStart(5, '0')}`;
  }

  /** Appends an event; change_seq jumps by 1–3 (gaps are normal). */
  emit(kind: string, entityId: string, revision: number, fields: ChangeField[]): Change {
    this.head += 1 + Math.floor(this.r() * 3);
    const c: Change = { seq: this.head, event_id: this.id('ev'), kind, entity_id: entityId, entity_revision: revision, fields };
    this.log.push(c);
    return c;
  }

  addFolder(name: string, role?: FolderMeta['role']): FolderMeta {
    const f: FolderMeta = role === undefined ? { folder_id: this.id('f'), name, revision: 1 } : { folder_id: this.id('f'), name, role, revision: 1 };
    this.folders.set(f.folder_id, f);
    return f;
  }

  static fullFields(m: MessageMeta): ChangeField[] {
    return [
      { key: 'thread_id', type: 'id', value: m.thread_id },
      { key: 'received_at_ms', type: 'count', value: String(Date.parse(m.received_at)) },
      { key: 'size', type: 'count', value: String(m.size) },
      ...(['seen', 'flagged', 'answered', 'draft'] as const).map((k): ChangeField => ({ key: k, type: 'flag', value: String(m.flags[k]) })),
      { key: 'folder_count', type: 'count', value: String(m.folder_ids.length) },
      ...m.folder_ids.map((f): ChangeField => ({ key: 'folder_id', type: 'id', value: f })),
    ];
  }

  createMessage(receivedMs: number, folderIds: string[], emit = true): MessageMeta {
    const id = this.id('m');
    const m: MessageMeta = {
      message_id: id, thread_id: `t-${id}`, received_at: new Date(receivedMs).toISOString().replace('.000Z', 'Z'),
      flags: { seen: false, flagged: false, answered: false, draft: false }, size: 100 + this.n, revision: 1, folder_ids: [...folderIds],
    };
    this.messages.set(id, m);
    if (emit) this.emit('message.created', id, 1, FakeBackend.fullFields(m));
    return m;
  }

  setFlags(id: string, flags: Partial<MessageMeta['flags']>): void {
    const m = this.messages.get(id);
    if (!m) throw new Error('no message');
    m.flags = { ...m.flags, ...flags };
    m.revision++;
    this.emit('message.flags', id, m.revision, Object.entries(flags).map(([k, v]): ChangeField => ({ key: k, type: 'flag', value: String(v) })));
  }

  move(id: string, folderIds: string[]): void {
    const m = this.messages.get(id);
    if (!m) throw new Error('no message');
    m.folder_ids = [...folderIds];
    m.revision++;
    this.emit('message.updated', id, m.revision, [
      { key: 'folder_count', type: 'count', value: String(folderIds.length) },
      ...folderIds.map((f): ChangeField => ({ key: 'folder_id', type: 'id', value: f })),
    ]);
  }

  deleteMessage(id: string): void {
    const m = this.messages.get(id);
    if (!m) throw new Error('no message');
    this.messages.delete(id);
    this.emit('message.deleted', id, m.revision + 1, []);
  }

  deleteFolder(id: string): void {
    const f = this.folders.get(id);
    if (!f) throw new Error('no folder');
    this.folders.delete(id);
    for (const m of this.messages.values()) m.folder_ids = m.folder_ids.filter((x) => x !== id);
    this.emit('folder.deleted', id, f.revision + 1, []);
  }

  /** Applies a desired-state action at the provider (only fields that change emit an event). */
  applyAction(body: MailActionRequest): void {
    const roleOf = (role: string) => [...this.folders.values()].filter((f) => f.role === role).map((f) => f.folder_id);
    for (const id of body.message_ids) {
      const m = this.messages.get(id);
      if (!m) continue;
      if (body.action === 'set_read' && m.flags.seen !== body.value) this.setFlags(id, { seen: body.value === true });
      if (body.action === 'set_flagged' && m.flags.flagged !== body.value) this.setFlags(id, { flagged: body.value === true });
      let target: string[] | null = null;
      if (body.action === 'move' && body.target_folder_id !== undefined) {
        // JMAP sets exactly the folders a move names; IMAP takes the destination (P20.26)
        const also = this.account.protocol === 'jmap' ? (body.also_folder_ids ?? []).filter((f) => this.folders.has(f)) : [];
        target = [body.target_folder_id, ...also];
        // Gmail's folders are labels: a move adds one and leaves the inbox; only Trash and Spam take the others along (ADR-0031)
        const alone = [...roleOf('trash'), ...roleOf('junk')];
        if (['gmail', 'google_workspace'].includes(this.account.provider_preset) && roleOf('all').length > 0 && !alone.includes(body.target_folder_id)) {
          const left = new Set([...roleOf('inbox'), ...alone, ...(body.from_folder_id === undefined ? [] : [body.from_folder_id])]);
          target = [...new Set([...m.folder_ids.filter((f) => !left.has(f)), ...roleOf('all'), body.target_folder_id])];
        }
      }
      if (body.action === 'trash') target = roleOf('trash').slice(0, 1);
      if (body.action === 'archive') {
        // with an archive folder the message is moved there, out of every other one (both adapters, P24.05)
        const out = new Set([...roleOf('inbox'), ...roleOf('trash')]);
        const arch = roleOf('archive')[0];
        target = arch !== undefined ? [arch] : m.folder_ids.filter((f) => !out.has(f));
      }
      if (target !== null && [...target].sort().join() !== [...m.folder_ids].sort().join()) this.move(id, target);
    }
  }

  applyDeferred(): void {
    for (const d of this.deferred.splice(0)) {
      this.applyAction(d.body);
      this.applied.push({ key: d.key, body: d.body });
      d.op.status = 'reconciled';
      d.op.provider_confirmed = true;
    }
  }

  async createAction(o: CreateActionOptions): Promise<Operation> {
    if (this.r() < (this.actionFaults.dropBefore ?? 0)) throw new TypeError('network down');
    this.received.push({ key: o.idempotencyKey, body: structuredClone(o.body) });
    await this.onAction?.(o.idempotencyKey, o.body);
    if (this.r() < (this.actionFaults.unavailable ?? 0)) throw apiError(503, 'provider_unavailable', true);
    const digest = JSON.stringify(o.body);
    const prior = this.idempotency.get(o.idempotencyKey);
    if (prior) {
      if (prior.digest !== digest) { this.keyMismatches++; throw apiError(409, 'conflict', false); }
      return structuredClone(prior.op);
    }
    if (o.body.account_id !== this.accountId) throw apiError(404, 'not_found', false);
    if (o.body.message_ids.some((id) => !this.messages.has(id))
      || (o.body.target_folder_id !== undefined && !this.folders.has(o.body.target_folder_id))) throw apiError(404, 'not_found', false);
    const op: Operation = { operation_id: crypto.randomUUID(), status: 'accepted', provider_confirmed: false, revision: 0, request_id: 'req_fake' };
    this.idempotency.set(o.idempotencyKey, { digest, op });
    if (this.deferApply) {
      this.deferred.push({ op, body: structuredClone(o.body), key: o.idempotencyKey });
    } else {
      this.applyAction(o.body);
      this.applied.push({ key: o.idempotencyKey, body: structuredClone(o.body) });
      // the response says accepted; the operation reads reconciled from now on
      const res = structuredClone(op);
      op.status = 'reconciled';
      op.provider_confirmed = true;
      if (this.r() < (this.actionFaults.dropAfter ?? 0)) throw new TypeError('connection reset');
      return res;
    }
    if (this.r() < (this.actionFaults.dropAfter ?? 0)) throw new TypeError('connection reset');
    return structuredClone(op);
  }

  getOperation(o: GetOperationOptions): Promise<Operation> {
    for (const { op } of this.idempotency.values()) if (op.operation_id === o.operationId) return Promise.resolve(structuredClone(op));
    return Promise.reject(apiError(404, 'not_found', false));
  }

  /** A kind this client does not know yet (kinds are additive). */
  unknownEvent(): void {
    this.emit('thread.reply_received', this.id('t'), 1, [{ key: 'count', type: 'count', value: '1' }]);
  }

  /** Tombstone retention: positions at or below `through` can no longer be read. */
  prune(through: number): void {
    this.floor = Math.max(this.floor, Math.min(through, this.head));
    this.log = this.log.filter((c) => c.seq > this.floor);
  }

  private ordered(): MessageMeta[] {
    return [...this.messages.values()].sort((a, b) =>
      a.received_at === b.received_at ? (a.message_id < b.message_id ? 1 : -1) : (a.received_at < b.received_at ? 1 : -1));
  }

  getAccountSnapshot(o: GetAccountSnapshotOptions): Promise<Snapshot> {
    this.calls.snapshot++;
    if (o.accountId !== this.accountId) return Promise.reject(new Error('foreign account'));
    const limit = o.limit ?? 100;
    let watermark: number;
    let after: { r: string; id: string } | null = null;
    if (o.pageToken === undefined) {
      watermark = this.head;
    } else {
      const [w, r, id] = JSON.parse(atob(o.pageToken)) as [number, string, string];
      if (w < this.floor) return Promise.reject(expired());
      watermark = w;
      after = { r, id };
    }
    const all = this.ordered().filter((m) => !after || m.received_at < after.r || (m.received_at === after.r && m.message_id < after.id));
    const rows = all.slice(0, limit).map((m) => structuredClone(m));
    const last = rows[rows.length - 1];
    const page: Snapshot = {
      account: structuredClone(this.account),
      folders: o.pageToken === undefined ? [...this.folders.values()].map((f) => structuredClone(f)) : [],
      messages: rows,
      cursor: cursorOf(watermark),
    };
    if (all.length > limit && last) page.next_page_token = btoa(JSON.stringify([watermark, last.received_at, last.message_id]));
    return Promise.resolve(page);
  }

  getAccountChanges(o: GetAccountChangesOptions): Promise<ChangePage> {
    this.calls.changes++;
    const from = seqOf(o.cursor);
    if (o.accountId !== this.accountId || !Number.isInteger(from) || from < this.floor || from > this.head) return Promise.reject(expired());
    const limit = o.limit ?? 500;
    const after = this.log.filter((c) => c.seq > from);
    const changes = after.slice(0, limit).map((c) => structuredClone(c));
    let next = changes.length ? (changes[changes.length - 1] as Change).seq : from;
    if (changes.length && this.r() < (this.faults.duplicate ?? 0)) {
      const older = this.log.filter((c) => c.seq <= next);
      changes.splice(Math.floor(this.r() * (changes.length + 1)), 0, structuredClone(pick(this.r, older.slice(-8))));
    }
    if (changes.length > 1 && this.r() < (this.faults.lag ?? 0)) {
      next = (changes[Math.floor(this.r() * (changes.length - 1))] as Change).seq;
    }
    return Promise.resolve({ changes, next_cursor: cursorOf(next), has_more: this.log.some((c) => c.seq > next) });
  }
}

export interface Projection {
  folders: string[];
  messages: { id: string; thread: string; received: number; size: number; flags: MessageMeta['flags']; folders: string[] }[];
}

export function serverProjection(b: FakeBackend): Projection {
  return {
    folders: [...b.folders.keys()].sort(),
    messages: [...b.messages.values()].map((m) => ({
      id: m.message_id, thread: m.thread_id, received: Date.parse(m.received_at), size: m.size, flags: m.flags, folders: [...m.folder_ids].sort(),
    })).sort((a, b2) => (a.id < b2.id ? -1 : 1)),
  };
}

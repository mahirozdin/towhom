// SPDX-License-Identifier: AGPL-3.0-only
// Mail runtime (P6.10, blueprint §8.2–§8.4, docs/architecture/sync.md): drives one mailbox account of the open local
// profile against the backend. One run = flush the outbox (oldest pending action first, per-account order), then sync
// the change feed, then poll the operations of accepted actions. A run never throws: without a connection the
// outbox parks its actions in RETRY_WAIT (same idempotency key on every resend) and the run reports `offline`; the
// next run — the periodic tick, the browser's `online` event or a local action — picks up where it stopped. Because
// the outbox and the cursor live in the local store, a restart in between changes nothing: the new runtime resends
// the same actions with the same keys and the backend replays instead of applying twice (E04).
// P11.09 (UX-13): every run ends with a health result — the last successful sync time and, when a run stops early, why
// (no connection, the ToWhom server unavailable, signed out, another error) — kept in the store per mailbox and shown
// by the sync health view; after a successful run the offline cache scope is applied (copies that aged out go).
// P8 review r1: every run also dispatches the account's queued sends (src/sync/drafts.ts) right after the outbox flush,
// so a Send pressed offline reaches the backend on the first run with a connection; a queued send that is not
// accepted stays queued with its key for the next run, and `sendResults` keeps the last run's outcomes for the UI.
// P16.22 (ADR-0028): after a successful sync the run fills the envelopes (sender, subject, snippet, attachment
// metadata) of the messages the store holds without one (src/sync/envelopes.ts); a failure there never fails the run.
import { ApiError } from '../generated/api';
import type { SyncProblem, SyncResult } from '../store/offlineScope';
import type { NewAction } from '../store/outboxApply';
import { dispatchPendingSends, storeClientDraftQueue, type DispatchResult, type DraftApi, type DraftQueueCaller } from './drafts';
import { SyncEngine, storeClientSyncStore, type StoreCaller, type SyncApi } from './engine';
import { EnvelopeFiller, storeClientEnvelopeStore, type EnvelopeApi, type EnvelopeStoreCaller } from './envelopes';
import { OutboxDispatcher, storeClientOutboxStore, type OutboxApi, type OutboxOptions, type OutboxStoreCaller } from './outbox';

/** What the runtime needs from the store Worker client (LocalStoreClient.call, or a test double). */
export type RuntimeStoreCaller = StoreCaller & OutboxStoreCaller & DraftQueueCaller & EnvelopeStoreCaller & {
  call(method: 'enqueueAction', action: NewAction): Promise<unknown>;
  call(method: 'recordSyncResult', accountId: string, result: SyncResult): Promise<void>;
  call(method: 'enforceOfflineScopes', now: string): Promise<number>;
};

/** What the sync health view reads from a runtime (UX-13). */
export interface RuntimeHealth {
  accountId: string;
  status: RuntimeStatus;
  /** Why the last finished run stopped early; null after a successful run or before the first. */
  problem: SyncProblem | null;
  /** End of the last successful run of this runtime (ISO); the store keeps it across restarts. */
  lastSuccessAt: string | null;
}

/** Maps a failed run to what the user is told (docs/product/ux.md UX-13). */
export function classifySyncError(e: unknown): SyncProblem {
  // No response at all: fetch failed, connection reset, timeout; or no request, while the session waits for its
  // refresh (SessionUnavailableError, P20.01): the user is still signed in.
  if (!(e instanceof ApiError)) return 'offline';
  if (e.status === 0) return 'offline';
  if (e.status === 401 || e.status === 403) return 'signed_out';
  if (e.status >= 500 || e.status === 429 || e.retryable || e.code === 'unexpected_response') return 'server_unavailable';
  return 'error';
}

export type RuntimeStatus = 'idle' | 'running' | 'online' | 'offline';

export interface RunReport {
  /** True when the change feed was read to its end in this run. */
  online: boolean;
  sent: number;
  accepted: number;
  retrying: number;
  rolledBack: number;
  /** Change events applied from the feed. */
  applied: number;
  /** Snapshot pages applied (bootstrap, reset, resync): each one replaces what the user sees. */
  snapshotPages: number;
  /** Accepted actions whose operation settled (reconciled, conflict, failed). */
  settled: number;
  /** Queued sends the backend accepted in this run (the local draft left the queue). */
  dispatched: number;
  /** Message envelopes filled in this run (P16.22). */
  envelopes: number;
}

/** Minimal event target for connectivity hints (`window` in the app). */
export interface ConnectivityEvents {
  addEventListener(type: 'online', fn: () => void): void;
  removeEventListener(type: 'online', fn: () => void): void;
}

export interface MailRuntimeOptions {
  /** Without `getMessageEnvelopes` no envelope is filled (test doubles); the app's API client always has it. */
  api: SyncApi & OutboxApi & DraftApi & Partial<EnvelopeApi>;
  store: RuntimeStoreCaller;
  accountId: string;
  organizationId?: string;
  /** Period of the background run (default 30 s); retries due earlier wait for it or for a hint. */
  intervalMs?: number;
  /** Outbox timing (tests, e2e): clock, jitter, backoff. */
  outbox?: Pick<OutboxOptions, 'now' | 'random' | 'baseDelayMs' | 'maxDelayMs' | 'maxAttempts'>;
  /** Called after a run or a local action changed what the user sees. */
  onChange?(): void;
  /** Connectivity hints: an `online` event starts a run at once. */
  connectivity?: ConnectivityEvents;
  timers?: { setInterval(fn: () => void, ms: number): unknown; clearInterval(handle: unknown): void };
  /** Clock of the health records (default: now). */
  now?: () => Date;
}

const DEFAULT_INTERVAL_MS = 30_000;

export class MailRuntime {
  private readonly engine: SyncEngine;
  private readonly outbox: OutboxDispatcher;
  private readonly envelopes: EnvelopeFiller | null;
  private running: Promise<RunReport> | null = null;
  private again = false;
  private timer: unknown = null;
  private state: RuntimeStatus = 'idle';
  private problem: SyncProblem | null = null;
  private lastSuccessAt: string | null = null;
  private sends: DispatchResult[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly onOnline = () => void this.kick();

  constructor(private readonly opts: MailRuntimeOptions) {
    const org = opts.organizationId === undefined ? {} : { organizationId: opts.organizationId };
    this.engine = new SyncEngine({ api: opts.api, store: storeClientSyncStore(opts.store), ...org });
    this.outbox = new OutboxDispatcher({ ...opts.outbox, api: opts.api, store: storeClientOutboxStore(opts.store), ...org });
    const envelopeApi = opts.api.getMessageEnvelopes?.bind(opts.api);
    this.envelopes = envelopeApi
      ? new EnvelopeFiller({ api: { getMessageEnvelopes: envelopeApi }, store: storeClientEnvelopeStore(opts.store), accountId: opts.accountId, ...org })
      : null;
  }

  get status(): RuntimeStatus {
    return this.state;
  }

  /** The queued sends of the last run that got that far, and what became of each (sent, retry, failed + code). */
  get sendResults(): readonly DispatchResult[] {
    return this.sends;
  }

  get health(): RuntimeHealth {
    return { accountId: this.opts.accountId, status: this.state, problem: this.problem, lastSuccessAt: this.lastSuccessAt };
  }

  /** Called whenever `health` changes (a run starts or ends). Returns the unsubscribe function. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private setState(s: RuntimeStatus): void {
    this.state = s;
    for (const fn of this.listeners) fn();
  }

  /** Runs once now, then every `intervalMs` and on every `online` hint, until `stop()`. */
  start(): Promise<RunReport> {
    if (this.timer === null) {
      const t = this.opts.timers ?? globalThis;
      this.timer = t.setInterval(() => void this.kick(), this.opts.intervalMs ?? DEFAULT_INTERVAL_MS);
      this.opts.connectivity?.addEventListener('online', this.onOnline);
    }
    return this.kick();
  }

  stop(): void {
    if (this.timer !== null) (this.opts.timers ?? globalThis).clearInterval(this.timer as never);
    this.timer = null;
    this.opts.connectivity?.removeEventListener('online', this.onOnline);
  }

  /** The user's archive (a desired state, I-08: a human action). Commits locally at once, then tries to send it. */
  async archive(messageIds: string[]): Promise<void> {
    await this.opts.store.call('enqueueAction', { accountId: this.opts.accountId, kind: 'archive', messageIds });
    this.opts.onChange?.();
    void this.kick();
  }

  /** One run (single-flight: calls during a run coalesce into one follow-up run). Never rejects. */
  kick(): Promise<RunReport> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = (async () => {
      const total: RunReport = { online: false, sent: 0, accepted: 0, retrying: 0, rolledBack: 0, applied: 0, snapshotPages: 0, settled: 0, dispatched: 0, envelopes: 0 };
      try {
        do {
          this.again = false;
          this.setState('running');
          const r = await this.runOnce();
          total.online = r.online;
          total.sent += r.sent;
          total.accepted += r.accepted;
          total.retrying += r.retrying;
          total.rolledBack += r.rolledBack;
          total.applied += r.applied;
          total.snapshotPages += r.snapshotPages;
          total.settled += r.settled;
          total.dispatched += r.dispatched;
          total.envelopes += r.envelopes;
          this.setState(r.online ? 'online' : 'offline');
        } while (this.again);
      } finally {
        this.running = null;
      }
      if (total.applied + total.snapshotPages + total.accepted + total.rolledBack + total.settled + total.dispatched + total.envelopes > 0) this.opts.onChange?.();
      return total;
    })();
    this.running = run;
    return run;
  }

  private async runOnce(): Promise<RunReport> {
    const r: RunReport = { online: false, sent: 0, accepted: 0, retrying: 0, rolledBack: 0, applied: 0, snapshotPages: 0, settled: 0, dispatched: 0, envelopes: 0 };
    try {
      Object.assign(r, await this.outbox.flush());
      const org = this.opts.organizationId === undefined ? {} : { organizationId: this.opts.organizationId };
      this.sends = await dispatchPendingSends(storeClientDraftQueue(this.opts.store), this.opts.api, { ...org, accountId: this.opts.accountId });
      r.dispatched = this.sends.filter((x) => x.outcome === 'sent').length;
      const s = await this.engine.sync(this.opts.accountId);
      r.applied = s.applied;
      r.snapshotPages = s.snapshotPages;
      r.settled = await this.outbox.poll();
      r.online = true;
    } catch (e) {
      // No connection (or the backend is unavailable): everything stays in the local store for the next run.
      r.online = false;
      this.problem = classifySyncError(e);
    }
    const at = (this.opts.now?.() ?? new Date()).toISOString();
    if (r.online) {
      this.problem = null;
      this.lastSuccessAt = at;
    }
    // Health and scope upkeep never fail a run: the mail state above is already committed.
    await this.opts.store.call('recordSyncResult', this.opts.accountId, r.online ? { ok: true, at } : { ok: false, at, problem: this.problem ?? 'error' })
      .catch(() => undefined);
    if (r.online) await this.opts.store.call('enforceOfflineScopes', at).catch(() => undefined);
    // Envelopes after the scope upkeep: a message that just aged out is not fetched for nothing.
    if (r.online && this.envelopes) r.envelopes = await this.envelopes.fill().catch(() => 0);
    return r;
  }
}

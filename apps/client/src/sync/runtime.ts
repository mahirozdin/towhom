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
// P16.22 (ADR-0028): after a successful sync the envelopes (sender, subject, snippet, attachment metadata) of the
// messages the store holds without one are filled (src/sync/envelopes.ts): headers first, then previews, the rows the
// list says are on screen (`showing`) before the others (P20.08).
// P21.05: a run that reached the server also saves the drafts that no composer holds (src/sync/draftSaves.ts).
// P21.06: a queued send the backend refused is `failed`, one it took stays as `sending`; every run then asks what became
// of the sends (src/sync/sendOutcomes.ts), a fresh one again after a few seconds.
// P22.34: an `online` event, "Retry now" (`retryNow`) and the first run that gets through after a problem send at once what
// waits for a retry; an action the provider confirmed stays projected until the feed shows it.
// P20.13 (ADR-0033): while the mailbox is `auth_required` the lane asks for nothing; it goes on once the state changed.
// P20.05 (ADR-0032 "User work first"): that fill has its own single-flight lane which no run awaits; a failure, a 429 or
// a 503 there never fails a run and only pauses the lane. `onChange` fires after every run that changed something and for the
// stored envelope answers, once for those that come within FILL_SHOW_MS (P21.18). User work (outbox, queued sends) asked for while a run reads the feed starts at once, and a
// timer starts it when the undo delay of a queued send ends. `stop()` aborts the fill; `fillEnded()` tells when its last
// store write is done.
import { type ApiClient, ApiError } from '../generated/api';
import type { SyncProblem, SyncResult } from '../store/offlineScope';
import type { NewAction } from '../store/outboxApply';
import { dispatchPendingSends, storeClientDraftQueue, type DispatchResult, type DraftApi, type DraftQueueCaller } from './drafts';
import { SyncEngine, storeClientSyncStore, type StoreCaller, type SyncApi } from './engine';
import type { MailboxAccount } from '../store/importance';
import type { OpenDrafts } from '../composer/openDrafts';
import { type LocalDraft, scheduledLater } from '../store/drafts';
import { type DraftDeleteCaller, dispatchDraftDeletes } from './draftDeletes';
import { type DraftSaveCaller, DraftSaver } from './draftSaves';
import { followSends, type SendOutcomeCaller } from './sendOutcomes';
import { EnvelopeFiller, type FillOptions, storeClientEnvelopeStore, type EnvelopeApi, type EnvelopeStoreCaller } from './envelopes';
import type { MailHint } from './hints';
import { OutboxDispatcher, storeClientOutboxStore, type OutboxApi, type OutboxOptions, type OutboxStoreCaller } from './outbox';

/** What the runtime needs from the store Worker client (LocalStoreClient.call, or a test double). */
export type RuntimeStoreCaller = StoreCaller & OutboxStoreCaller & DraftQueueCaller & DraftSaveCaller & DraftDeleteCaller & SendOutcomeCaller & EnvelopeStoreCaller & {
  call(method: 'enqueueAction', action: NewAction): Promise<unknown>;
  call(method: 'recordSyncResult', accountId: string, result: SyncResult): Promise<void>;
  call(method: 'enforceOfflineScopes', now: string): Promise<number>;
  call(method: 'listAccounts'): Promise<MailboxAccount[]>;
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
  /** Accepted actions whose operation settled (reconciled, conflict, failed), and sends whose outcome became known. */
  settled: number;
  /** Queued sends the backend took in this run (the local draft left the queue). */
  dispatched: number;
}

const emptyReport = (): RunReport =>
  ({ online: false, sent: 0, accepted: 0, retrying: 0, rolledBack: 0, applied: 0, snapshotPages: 0, settled: 0, dispatched: 0 });

/** What the outbox and the queued sends did: the part of a run the user waits for. */
type UserWork = Pick<RunReport, 'sent' | 'accepted' | 'retrying' | 'rolledBack' | 'dispatched' | 'settled'>;

function add(into: RunReport, r: Partial<RunReport>): void {
  for (const k of ['sent', 'accepted', 'retrying', 'rolledBack', 'applied', 'snapshotPages', 'settled', 'dispatched'] as const) into[k] += r[k] ?? 0;
}

/** Whether the run changed what the user sees. */
const changed = (r: Partial<RunReport>): boolean =>
  (r.applied ?? 0) + (r.snapshotPages ?? 0) + (r.accepted ?? 0) + (r.rolledBack ?? 0) + (r.settled ?? 0) + (r.dispatched ?? 0) > 0;

/** Minimal event target for connectivity hints (`window` in the app). */
export interface ConnectivityEvents {
  addEventListener(type: 'online', fn: () => void): void;
  removeEventListener(type: 'online', fn: () => void): void;
}

export interface MailRuntimeOptions {
  /** Without `getMessageEnvelopes` no envelope is filled (test doubles); the app's API client always has it. */
  api: SyncApi & OutboxApi & DraftApi & Partial<EnvelopeApi> & Partial<Pick<ApiClient, 'deleteDraft'>>;
  store: RuntimeStoreCaller;
  accountId: string;
  organizationId?: string;
  /** Period of the background run (default 30 s); retries due earlier wait for it or for a hint. */
  intervalMs?: number;
  /** Outbox timing (tests, e2e): clock, jitter, backoff. */
  outbox?: Pick<OutboxOptions, 'now' | 'random' | 'baseDelayMs' | 'maxDelayMs' | 'maxAttempts'>;
  /** Called after a run or a local action changed what the user sees. */
  onChange?(): void;
  /** P21.18: what concerns the views beside the list (hints.ts): sends, a connection that is back, new mail. */
  onHint?(hint: MailHint): void;
  /** New mail one run brought into the inbox (P21.09); called when the run ended, also when it stopped early. */
  onArrived?(messageIds: readonly string[]): void;
  /** P25.05: the user's own folders may have changed on another device. */
  onFolders?(): void;
  /** P21.05: the page's open composers; with it a run also saves the drafts nobody has open to the provider's Drafts. */
  openDrafts?: OpenDrafts;
  /** Connectivity hints: an `online` event starts a run at once. */
  connectivity?: ConnectivityEvents;
  timers?: { setInterval(fn: () => void, ms: number): unknown; clearInterval(handle: unknown): void };
  /** Clock of the health records and of the fill's pause after a 429 or 503 (default: now). */
  now?: () => Date;
}

const DEFAULT_INTERVAL_MS = 30_000;
/** A send is asked for its outcome this often while it is fresh; afterwards with the runs. */
const OUTCOME_POLL_MS = 5000;
const FRESH_SEND_MS = 2 * 60_000;
/** Pause of the envelope fill after a 429 or 503 that names none. */
const FILL_PAUSE_S = 30;
/** Envelope answers within this time refresh the list once (P21.18); one alone waits this long, or for the fill's end. */
const FILL_SHOW_MS = 200;
/** Longest delay `setTimeout` takes; a longer one would fire at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export class MailRuntime {
  private readonly engine: SyncEngine;
  private readonly outbox: OutboxDispatcher;
  private readonly envelopes: EnvelopeFiller | null;
  private readonly drafts: DraftSaver | null;
  private running: Promise<RunReport> | null = null;
  private again = false;
  private arrived: string[] = [];
  /** The next run starts with a fresh snapshot (P21.09). */
  private resetWanted = false;
  /** The run in progress reads the feed: user work asked for now does not wait for it. */
  private syncing = false;
  private total: RunReport | null = null;
  private aside: Promise<void> | null = null;
  private asideAgain = false;
  private stopped = false;
  private filling: Promise<void> | null = null;
  private fillAgain = false;
  /** The fill in progress stored an answer: one that finds nothing missing is no fill. */
  private filled = false;
  /** The headers of new mail, asked beside a running preview request (P23.17). */
  private fillingNew: Promise<void> | null = null;
  private fillAbort: AbortController | null = null;
  /** The backend throttled the fill, or could not reach the provider: not before then (ms). */
  private fillNotBefore = 0;
  private fillTimer: ReturnType<typeof setTimeout> | undefined;
  /** The mailbox waits for a new password: the backend cannot read it, so no envelope is asked for (P20.13). */
  private signInNeeded = false;
  private visible: readonly string[] = [];
  private sendTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set while a stored envelope answer waits to be shown. */
  private showTimer: ReturnType<typeof setTimeout> | undefined;
  private timer: unknown = null;
  private state: RuntimeStatus = 'idle';
  private problem: SyncProblem | null = null;
  private lastSuccessAt: string | null = null;
  private sends: DispatchResult[] = [];
  private readonly listeners = new Set<() => void>();
  /** The next user work begins with the actions that wait for a retry (P22.34). */
  private wakeWanted = false;
  private readonly onOnline = () => void this.retryNow();

  constructor(private readonly opts: MailRuntimeOptions) {
    const org = opts.organizationId === undefined ? {} : { organizationId: opts.organizationId };
    this.engine = new SyncEngine({ api: opts.api, store: storeClientSyncStore(opts.store), ...org, onArrived: (ids) => this.arrived.push(...ids), onFolders: () => { if (!this.stopped) opts.onFolders?.(); } });
    this.outbox = new OutboxDispatcher({ ...opts.outbox, api: opts.api, store: storeClientOutboxStore(opts.store), ...org });
    this.drafts = opts.openDrafts
      ? new DraftSaver({ api: opts.api, store: opts.store, open: opts.openDrafts, accountId: opts.accountId, ...org, now: () => this.now() })
      : null;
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
    this.stopped = false;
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
    this.stopped = true;
    clearTimeout(this.sendTimer);
    clearTimeout(this.showTimer);
    this.showTimer = undefined;
    clearTimeout(this.fillTimer);
    this.fillAbort?.abort();
    this.drafts?.stop();
  }

  /** The messages on screen now, of any account (P20.08): their previews are filled next, without waiting for a run. */
  showing(messageIds: readonly string[]): void {
    this.visible = messageIds;
    if (messageIds.length > 0 && this.state !== 'offline') this.startFill();
  }

  /** Envelopes are coming in (P25.06). */
  get fills(): boolean {
    return this.filled && (this.filling !== null || this.fillingNew !== null);
  }

  /** Settles once no envelope fill runs: after `stop()`, once the lane writes nothing more to the store. */
  async fillEnded(): Promise<void> {
    while (this.filling || this.fillingNew) await Promise.all([this.filling, this.fillingNew]);
  }

  /** The user's archive (a desired state, I-08: a human action). Commits locally at once, then tries to send it. */
  async archive(messageIds: string[]): Promise<void> {
    await this.opts.store.call('enqueueAction', { accountId: this.opts.accountId, kind: 'archive', messageIds });
    this.opts.onChange?.();
    void this.kick();
  }

  /** The live channel said the cursor is of no use any more (P21.09): the next run, at once, takes a fresh snapshot. */
  reset(): Promise<RunReport> {
    this.resetWanted = true;
    return this.kick();
  }

  /** One run that does not wait for the backoff of earlier tries: the connection is back, or the user asked (P22.34). */
  retryNow(): Promise<RunReport> {
    this.wakeWanted = true;
    return this.kick();
  }

  /**
   * One run (single-flight: calls during a run coalesce into one follow-up run). While the run reads the feed, the
   * outbox and the queued sends start at once beside it. Never rejects.
   */
  kick(): Promise<RunReport> {
    if (this.running) {
      this.again = true;
      if (this.syncing) this.workAside();
      return this.running;
    }
    const run = (async () => {
      const total = emptyReport();
      this.total = total;
      try {
        do {
          this.again = false;
          this.setState('running');
          const r = await this.runOnce();
          total.online = r.online;
          add(total, r);
          this.setState(r.online ? 'online' : 'offline');
          if (changed(r)) this.show();
        } while (this.again);
      } finally {
        this.running = null;
        this.total = null;
      }
      return total;
    })();
    this.running = run;
    return run;
  }

  /**
   * The user's work: the outbox, then the queued sends and the draft deletions that are due; then the timer for the next
   * one held back.
   */
  private async userWork(): Promise<UserWork> {
    if (this.wakeWanted) {
      this.wakeWanted = false;
      await this.outbox.wake(this.opts.accountId);
    }
    const flushed = await this.outbox.flush();
    const org = this.opts.organizationId === undefined ? {} : { organizationId: this.opts.organizationId };
    const since = Date.now();
    const o = { ...org, accountId: this.opts.accountId, onSent: (d: LocalDraft) => this.opts.openDrafts?.sent(d), ...(this.opts.openDrafts ? { open: this.opts.openDrafts } : {}) };
    this.sends = await dispatchPendingSends(storeClientDraftQueue(this.opts.store), this.opts.api, o);
    const refused = this.sends.filter((x) => x.outcome === 'failed').length;
    const known = await followSends(this.opts.store, this.opts.api, {
      ...o, except: new Set(this.sends.filter((x) => x.outcome === 'sent').map((x) => x.draftId)),
    });
    const deleteDraft = this.opts.api.deleteDraft?.bind(this.opts.api);
    if (deleteDraft) {
      await dispatchDraftDeletes(this.opts.store, { deleteDraft }, {
        ...org, accountId: this.opts.accountId, ...(this.opts.openDrafts ? { open: this.opts.openDrafts } : {}),
      });
    }
    // One that waits for the connection changes no list, only what is said about it.
    if (this.sends.some((x) => x.outcome === 'retry')) this.opts.openDrafts?.changed();
    await this.armSendTimer(since).catch(() => undefined);
    const dispatched = this.sends.filter((x) => x.outcome === 'sent').length;
    if (dispatched + refused + known > 0) this.hint('sends');
    return { ...flushed, dispatched, settled: refused + known };
  }

  /** User work beside a run that reads the feed; single-flight, with one more pass for a call during it. */
  private workAside(): void {
    if (this.aside) {
      this.asideAgain = true;
      return;
    }
    this.aside = (async () => {
      do {
        this.asideAgain = false;
        const w = await this.userWork();
        if (this.total) add(this.total, w);
        if (changed(w)) this.show();
      } while (this.asideAgain);
    })().catch(() => undefined).finally(() => { this.aside = null; });
  }

  /**
   * One timer for the earliest queued send or draft deletion (P21.05) that a dispatch begun at `since` had to leave for later, or
   * for the outcome of a fresh send (P21.06). A send already due then waits for the tick or a hint (it did not get
   * through, or another run holds it), so this never spins.
   */
  private async armSendTimer(since: number): Promise<void> {
    const drafts = await this.opts.store.call('listDrafts', this.opts.accountId);
    clearTimeout(this.sendTimer);
    if (this.stopped) return;
    const next = (d: LocalDraft): number => {
      if (d.status === 'deleted') return Date.parse(d.deleteAfter ?? '');
      if (d.status === 'pending_send') return Date.parse(d.sendAfter ?? d.sendAt ?? '');
      if (d.status !== 'sending') return NaN;
      if (scheduledLater(d, since)) return Date.parse(d.sendAt ?? '');
      return since - Date.parse(d.sendAt ?? d.queuedAt ?? '') < FRESH_SEND_MS ? since + OUTCOME_POLL_MS : NaN;
    };
    const due = drafts.map(next).filter((t) => t > since);
    if (due.length === 0) return;
    this.sendTimer = setTimeout(() => void this.kick(), Math.min(Math.max(Math.min(...due) - Date.now(), 0), MAX_TIMEOUT_MS));
  }

  /** The list is read again now, with every envelope stored so far. */
  private show(): void {
    clearTimeout(this.showTimer);
    this.showTimer = undefined;
    this.opts.onChange?.();
  }

  private showSoon(): void {
    if (!this.stopped) this.showTimer ??= setTimeout(() => this.show(), FILL_SHOW_MS);
  }

  /**
   * Starts the envelope fill unless one runs (then one more follows it, and new mail gets its headers beside it), the
   * runtime stopped or the backend throttles.
   */
  private startFill(): void {
    const filler = this.envelopes;
    if (!filler || this.stopped) return;
    // One for both lanes until `stop()`: the headers of new mail can outlast the fill they ran beside.
    if (!this.fillAbort || this.fillAbort.signal.aborted) this.fillAbort = new AbortController();
    const { signal } = this.fillAbort;
    if (this.filling) {
      this.fillAgain = true;
      this.fillNew(filler, signal);
      return;
    }
    this.filling = (async () => {
      try {
        do {
          this.fillAgain = false;
          await this.checkSignIn();
          if (this.signInNeeded || !this.fillReady()) break;
          await filler.fill(this.fillOptions(signal));
        } while (this.fillAgain && !signal.aborted);
      } catch (e) {
        this.fillFailed(e);
      } finally {
        if (this.showTimer !== undefined) this.show();
        this.filled = false;
        this.filling = null; // in the same turn as the loop's last look at `fillAgain`: no trigger falls between
      }
    })();
  }

  private fillNew(filler: EnvelopeFiller, signal: AbortSignal): void {
    if (!this.fillReady()) return;
    const beside: Promise<void> = filler.fillNew(this.fillOptions(signal)).then((stored) => {
      if (this.fillingNew === beside) this.fillingNew = null;
      if (stored > 0) this.startFill(); // their previews: the fill they ran beside may be over
    }, (e: unknown) => {
      if (this.fillingNew === beside) this.fillingNew = null;
      this.fillFailed(e);
    });
    this.fillingNew = beside;
  }

  private fillOptions(signal: AbortSignal): FillOptions {
    return { signal, onStored: () => {
      this.filled = true;
      this.showSoon();
    }, visible: () => this.visible, ready: () => this.fillReady() };
  }

  private fillReady(): boolean {
    return this.now().getTime() >= this.fillNotBefore;
  }

  /** The mail state is committed; the lane goes on after the pause the backend asked for, else with the next successful run. */
  private fillFailed(e: unknown): void {
    if (!(e instanceof ApiError) || (e.status !== 429 && e.status !== 503)) return;
    const pause = Math.max((e.retryAfterSeconds ?? FILL_PAUSE_S) * 1000, this.fillNotBefore - this.now().getTime());
    this.fillNotBefore = this.now().getTime() + pause;
    this.fillAfterPause();
  }

  /** One timer for the end of the pause; it looks again when the clock was set back meanwhile. */
  private fillAfterPause(): void {
    clearTimeout(this.fillTimer);
    if (this.stopped) return;
    this.fillTimer = setTimeout(() => {
      if (!this.fillReady()) this.fillAfterPause();
      else if (this.state !== 'offline') this.startFill();
    }, Math.min(Math.max(this.fillNotBefore - this.now().getTime(), 0), MAX_TIMEOUT_MS));
  }

  /** Reads whether the mailbox waits for a new password; once it does not any more, an earlier pause ends too. */
  private async checkSignIn(): Promise<void> {
    const accounts = await this.opts.store.call('listAccounts');
    const needed = accounts.some((a) => a.accountId === this.opts.accountId && a.connectionState === 'auth_required');
    if (this.signInNeeded && !needed) this.fillNotBefore = 0;
    this.signInNeeded = needed;
  }

  private hint(hint: MailHint): void {
    if (!this.stopped) this.opts.onHint?.(hint);
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  private async runOnce(): Promise<RunReport> {
    const r = emptyReport();
    try {
      Object.assign(r, await this.userWork());
      this.syncing = true;
      const reset = this.resetWanted;
      this.resetWanted = false;
      const readFrom = this.outbox.now();
      const s = await (reset ? this.engine.reset(this.opts.accountId) : this.engine.sync(this.opts.accountId));
      r.applied = s.applied;
      r.snapshotPages = s.snapshotPages;
      r.settled += await this.outbox.feedRead(this.opts.accountId, readFrom);
      r.settled += await this.outbox.poll();
      // What failed while there was no connection goes now, not when its pause ends (P22.34).
      if (this.problem !== null && !this.stopped && await this.outbox.wake(this.opts.accountId) > 0) this.again = true;
      r.online = true;
    } catch (e) {
      // No connection (or the backend is unavailable): everything stays in the local store for the next run.
      r.online = false;
      this.problem = classifySyncError(e);
    } finally {
      this.syncing = false;
    }
    if (this.arrived.length > 0 && !this.stopped) {
      this.opts.onArrived?.(this.arrived.splice(0));
      this.hint('arrived');
    }
    const at = this.now().toISOString();
    if (r.online) {
      if (this.problem !== null) this.hint('online');
      this.problem = null;
      this.lastSuccessAt = at;
    }
    // Health and scope upkeep never fail a run: the mail state above is already committed.
    await this.opts.store.call('recordSyncResult', this.opts.accountId, r.online ? { ok: true, at } : { ok: false, at, problem: this.problem ?? 'error' })
      .catch(() => undefined);
    if (r.online) await this.opts.store.call('enforceOfflineScopes', at).catch(() => undefined);
    // Beside the runs: a large attachment never holds up the user's next action.
    if (r.online && !this.stopped) this.drafts?.start();
    // Envelopes after the scope upkeep: a message that just aged out is not fetched for nothing.
    if (r.online) this.startFill();
    return r;
  }
}

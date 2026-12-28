// SPDX-License-Identifier: AGPL-3.0-only
// Outbox dispatcher (P6.05, blueprint §8.4, docs/architecture/sync.md#offline-commands-optimistic-state-and-conflicts).
// The UI never waits for it: LocalStore.enqueueAction commits the action and its optimistic projection locally; this
// dispatcher later sends the outbox through the generated client (POST /v1/actions, network.ts, I-03). Rules:
//   - per-account order: an account sends its oldest unsent action and nothing after it until that one is accepted
//     or rolled back (a waiting retry holds the account back); accounts do not hold each other back;
//   - every send of an action carries the same Idempotency-Key and the same payload, so a resend after a lost
//     response or a crash replays the first result instead of applying twice;
//   - 2xx → ACCEPTED (API acceptance is not provider confirmation: the action stays projected until the provider
//     base shows it or its operation reports reconciled); 409 / 404 → CONFLICT; a transport error, a 5xx or a
//     retryable error → RETRY_WAIT with jittered exponential backoff (Retry-After respected); after `maxAttempts`
//     → FAILED. Only an answer that proves the backend handled the action uses up an attempt: no answer, no session
//     token, 429, 502, 503 and 504 (a proxy in front of a stopped backend) wait as long as it takes (P20.01); any
//     other error → FAILED. Rolled-back actions leave the projection and wait for the user's retry;
//   - a connection that is back ends the backoff, never the wait the server asked for: Retry-After of any answer (P22.39),
//     or the pause after 429 (P22.34).
import { ApiError, type ApiClient } from '../generated/api';
import type { ClaimedAction } from '../store/localStore';
import { type ActionOutcome, type LocalAction, NOT_SENT } from '../store/outboxApply';
import { NotSentError } from './network';

/** The store side the dispatcher needs: the LocalStore itself or the Worker client. */
export interface OutboxStore {
  claimNextActions(now: string): Promise<ClaimedAction[]>;
  settleAction(actionId: string, outcome: ActionOutcome, now: string): Promise<LocalAction | null>;
  listActions(accountId?: string): Promise<LocalAction[]>;
  wakeActions(accountId: string, now: string): Promise<number>;
  dropConfirmed(accountId: string, readFrom: string, now: string): Promise<number>;
}

export type OutboxApi = Pick<ApiClient, 'createAction' | 'getOperation'>;

export interface OutboxOptions {
  api: OutboxApi;
  store: OutboxStore;
  organizationId?: string;
  now?: () => Date;
  random?: () => number;
  /** First retry delay (default 1 s); doubles per attempt up to `maxDelayMs` (default 5 min), with full jitter. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Sends the backend handled and failed before an action gives up as FAILED (default 8). */
  maxAttempts?: number;
}

export interface FlushReport {
  sent: number;
  accepted: number;
  retrying: number;
  rolledBack: number;
}

/** Statuses that do not prove the backend handled the action (P20.01). */
const NOT_HANDLED: ReadonlySet<number> = new Set([0, 429, 502, 503, 504]);

/**
 * Maps a send failure to an outcome (exported for the property tests' oracle). `attempts` includes this send;
 * `waits` are the earlier sends that did not count: they only lengthen the pause.
 */
export function outcomeOfError(e: unknown, attempts: number, o: Required<Pick<OutboxOptions, 'baseDelayMs' | 'maxDelayMs' | 'maxAttempts'>>,
  now: Date, random: () => number, waits = 0): ActionOutcome {
  const backoff = Math.min(o.maxDelayMs, o.baseDelayMs * 2 ** Math.max(0, attempts + waits - 1));
  const jittered = Math.ceil(backoff / 2 + random() * backoff / 2);
  if (e instanceof ApiError) {
    if (e.status === 409) return { type: 'conflict', code: e.code };
    if (e.status === 404) return { type: 'conflict', code: e.code };
    const transient = e.retryable || e.status === 0 || e.status >= 500 || e.status === 429 || e.code === 'unexpected_response';
    if (!transient) return { type: 'failed', code: e.code };
    const uncounted = NOT_HANDLED.has(e.status);
    if (!uncounted && attempts >= o.maxAttempts) return { type: 'failed', code: 'retries_exhausted' };
    const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
    const asked = e.retryAfterSeconds === undefined ? undefined : e.retryAfterSeconds * 1000;
    const notBefore = at(Math.max(asked ?? 0, jittered));
    // 429 without Retry-After asks for a pause too, of no given length
    const pauseUntil = asked !== undefined ? at(asked) : e.status === 429 ? notBefore : undefined;
    // The backend checks the quota before it records anything, so 429 means the same for an undo as a request that
    // never left (P20.25). The other statuses may come after the record.
    const code = e.status === 429 ? NOT_SENT : e.code;
    return { type: 'retry', notBefore, code, uncounted, ...(pauseUntil === undefined ? {} : { pauseUntil }) };
  }
  const notBefore = new Date(now.getTime() + jittered).toISOString();
  // No network or no session token: the request never left the device (P20.24).
  if (e instanceof NotSentError) return { type: 'retry', notBefore, code: NOT_SENT, uncounted: true };
  // No response (reset connection, timeout, unreachable server): the request may or may not have arrived. Resending
  // with the same idempotency key is safe.
  return { type: 'retry', notBefore, code: 'network', uncounted: true };
}

export class OutboxDispatcher {
  private flushing: Promise<FlushReport> | null = null;
  private again = false;
  /** Sends per action that did not count, for the backoff only (a restart begins with short pauses again). */
  private readonly waits = new Map<string, number>();

  constructor(private readonly opts: OutboxOptions) {}

  private get cfg() {
    return { baseDelayMs: this.opts.baseDelayMs ?? 1000, maxDelayMs: this.opts.maxDelayMs ?? 300_000, maxAttempts: this.opts.maxAttempts ?? 8 };
  }

  now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /** The connection is back, or the user asked (P22.34): the backoff of the account's waiting actions ends; how many are due now. */
  async wake(accountId: string): Promise<number> {
    this.waits.clear();
    return this.opts.store.wakeActions(accountId, this.now().toISOString());
  }

  /** The feed was read to its end, begun at `from`: what was confirmed long before and does not show in it goes; how many. */
  feedRead(accountId: string, from: Date): Promise<number> {
    return this.opts.store.dropConfirmed(accountId, from.toISOString(), this.now().toISOString());
  }

  /**
   * Sends every action that is due, account by account in order, until nothing more is sendable now. Calls during a
   * flush coalesce into one follow-up flush.
   */
  flush(): Promise<FlushReport> {
    if (this.flushing) {
      this.again = true;
      return this.flushing;
    }
    const run = (async () => {
      const total: FlushReport = { sent: 0, accepted: 0, retrying: 0, rolledBack: 0 };
      try {
        do {
          this.again = false;
          for (;;) {
            const claims = await this.opts.store.claimNextActions(this.now().toISOString());
            if (claims.length === 0) break;
            await Promise.all(claims.map((c) => this.send(c, total)));
          }
        } while (this.again);
      } finally {
        this.flushing = null;
      }
      return total;
    })();
    this.flushing = run;
    return run;
  }

  private async send({ action, request }: ClaimedAction, total: FlushReport): Promise<void> {
    const org = this.opts.organizationId === undefined ? {} : { organizationId: this.opts.organizationId };
    let outcome: ActionOutcome;
    try {
      const operation = await this.opts.api.createAction({ idempotencyKey: action.idempotencyKey, body: request, ...org });
      outcome = { type: 'operation', operation };
    } catch (e) {
      outcome = outcomeOfError(e, action.attempts, this.cfg, this.now(), this.opts.random ?? Math.random, this.waits.get(action.actionId));
    }
    if (outcome.type !== 'retry') this.waits.delete(action.actionId);
    else if (outcome.uncounted) this.waits.set(action.actionId, (this.waits.get(action.actionId) ?? 0) + 1);
    total.sent++;
    const after = await this.opts.store.settleAction(action.actionId, outcome, this.now().toISOString());
    if (outcome.type === 'retry') total.retrying++;
    else if (outcome.type === 'operation' && (after === null || after.state === 'ACCEPTED')) total.accepted++;
    else total.rolledBack++;
  }

  /** Asks the backend for the operation of every ACCEPTED action not known to be confirmed (reconciled / conflict / failed / unknown). */
  async poll(): Promise<number> {
    const org = this.opts.organizationId === undefined ? {} : { organizationId: this.opts.organizationId };
    const accepted = (await this.opts.store.listActions()).filter((a) => a.state === 'ACCEPTED' && a.confirmedAt === null && a.operationId !== null);
    let settled = 0;
    for (const a of accepted) {
      let operation;
      try {
        operation = await this.opts.api.getOperation({ operationId: a.operationId as string, ...org });
      } catch {
        continue; // a poll is a hint; the change feed reconciles too
      }
      if (operation.status === 'accepted') continue;
      await this.opts.store.settleAction(a.actionId, { type: 'operation', operation }, this.now().toISOString());
      settled++;
    }
    return settled;
  }
}

/** Minimal shape of the Worker client (store/client.ts LocalStoreClient.call). */
export interface OutboxStoreCaller {
  call(method: 'claimNextActions', now: string): Promise<ClaimedAction[]>;
  call(method: 'settleAction', actionId: string, outcome: ActionOutcome, now: string): Promise<LocalAction | null>;
  call(method: 'listActions', accountId?: string): Promise<LocalAction[]>;
  call(method: 'wakeActions', accountId: string, now: string): Promise<number>;
  call(method: 'dropConfirmed', accountId: string, readFrom: string, now: string): Promise<number>;
}

/** The dispatcher's store over the store Worker protocol. */
export function storeClientOutboxStore(client: OutboxStoreCaller): OutboxStore {
  return {
    claimNextActions: (now) => client.call('claimNextActions', now),
    settleAction: (id, o, now) => client.call('settleAction', id, o, now),
    listActions: (a) => (a === undefined ? client.call('listActions') : client.call('listActions', a)),
    wakeActions: (a, now) => client.call('wakeActions', a, now),
    dropConfirmed: (a, from, now) => client.call('dropConfirmed', a, from, now),
  };
}

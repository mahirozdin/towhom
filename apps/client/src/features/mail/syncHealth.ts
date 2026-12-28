// SPDX-License-Identifier: AGPL-3.0-only
// Connection / sync health (P11.09, UX-13; docs/product/ux.md "Connection and sync health"): one pure view model over
// what the device knows — the mail runtimes (running, last problem), the stored per-mailbox health records, each
// mailbox's connection state as the backend reports it, the outbox and the queued sends. The view never guesses:
// "offline" is a run that got no response, "server unavailable" a ToWhom backend that answered with an outage, a
// provider outage is the backend's `degraded` connection state of that mailbox, or its answer that a queued send found no
// provider (P23.06: known at once, the state follows after a second failed sync); "sign-in needed" is its `auth_required`.
import type { MailboxAccount } from '../../store/importance';
import { type LocalDraft, scheduledLater, waitsForProvider } from '../../store/drafts';
import type { SyncHealthRecord, SyncProblem } from '../../store/offlineScope';
import { BLOCKING_STATES, ROLLED_BACK_STATES, type LocalAction } from '../../store/outboxApply';
import type { RuntimeHealth } from '../../sync/runtime';

/** Overall level, most urgent first: what the status line leads with. */
export type HealthLevel = 'offline' | 'server_unavailable' | 'signed_out' | 'provider_outage' | 'attention' | 'syncing' | 'ok';

export type MailboxIssue = 'provider_outage' | 'sign_in' | 'connecting' | null;

export interface MailboxHealth {
  accountId: string;
  connectionState: MailboxAccount['connectionState'];
  issue: MailboxIssue;
  lastSuccessAt: string | null;
  problem: SyncProblem | null;
}

/** Why a rolled-back action did not happen, in words the user can act on. */
export type RollbackReason = 'changed' | 'retries' | 'unknown' | 'failed';

export interface SyncHealthView {
  level: HealthLevel;
  /** Oldest last-successful-sync time over the active mailboxes (how stale the device may be); null = a mailbox never synced. */
  lastSyncAt: string | null;
  running: boolean;
  /** Actions not yet accepted by the server (waiting, sending, retrying). */
  waiting: number;
  /** Of those, actions waiting for a retry after a failed send. */
  retrying: number;
  /** Accepted by the server, waiting for the provider to confirm. */
  confirming: number;
  /** Composed messages queued to send, or on their way (P21.06; one the server holds for a later time is neither). */
  queuedSends: number;
  /** Composed messages that were not sent, or that nobody knows of whether they were (P21.06). */
  failedSends: number;
  rolledBack: readonly LocalAction[];
  mailboxes: readonly MailboxHealth[];
}

export interface HealthInputs {
  runtimes: readonly RuntimeHealth[];
  accounts: readonly MailboxAccount[];
  records: readonly SyncHealthRecord[];
  actions: readonly LocalAction[];
  drafts: readonly LocalDraft[];
}

const ISSUE: Readonly<Record<MailboxAccount['connectionState'], MailboxIssue>> = {
  connected: null, degraded: 'provider_outage', auth_required: 'sign_in', pending: 'connecting', disabled: null,
};

const later = (a: string | null, b: string | null) => (a === null ? b : b === null ? a : Date.parse(a) >= Date.parse(b) ? a : b);

export function rollbackReason(code: string | null): RollbackReason {
  if (code === 'conflict' || code === 'not_found') return 'changed';
  if (code === 'retries_exhausted') return 'retries';
  if (code === 'unknown_outcome') return 'unknown';
  return 'failed';
}

export function buildSyncHealth(i: HealthInputs): SyncHealthView {
  const active = i.accounts.filter((a) => a.connectionState !== 'disabled');
  const activeIds = new Set(active.map((a) => a.accountId));
  const mailboxes: MailboxHealth[] = active.map((a) => {
    const rec = i.records.find((r) => r.accountId === a.accountId) ?? null;
    const rt = i.runtimes.find((r) => r.accountId === a.accountId) ?? null;
    // The runtime knows the latest run of this session; the record carries it across restarts.
    const problem = rt && rt.status !== 'idle' ? rt.problem : rec?.problem ?? null;
    return {
      accountId: a.accountId,
      connectionState: a.connectionState,
      issue: ISSUE[a.connectionState] ?? (i.drafts.some((d) => d.accountId === a.accountId && waitsForProvider(d)) ? 'provider_outage' : null),
      lastSuccessAt: later(rec?.lastSuccessAt ?? null, rt?.lastSuccessAt ?? null),
      problem,
    };
  });
  const sends = i.drafts.filter((d) => activeIds.has(d.accountId));
  const failedSends = sends.filter((d) => d.status === 'failed' || d.status === 'unknown').length;
  const actions = i.actions.filter((a) => activeIds.has(a.accountId));
  const rolledBack = actions.filter((a) => ROLLED_BACK_STATES.includes(a.state));
  const waiting = actions.filter((a) => BLOCKING_STATES.includes(a.state));
  const problems = new Set(mailboxes.map((m) => m.problem).filter((p): p is SyncProblem => p !== null));
  const running = i.runtimes.some((r) => r.status === 'running');
  let level: HealthLevel = 'ok';
  if (problems.has('offline')) level = 'offline';
  else if (problems.has('server_unavailable')) level = 'server_unavailable';
  else if (problems.has('signed_out')) level = 'signed_out';
  else if (mailboxes.some((m) => m.issue === 'provider_outage')) level = 'provider_outage';
  else if (rolledBack.length > 0 || failedSends > 0 || problems.has('error') || mailboxes.some((m) => m.issue === 'sign_in')) level = 'attention';
  else if (running || mailboxes.some((m) => m.issue === 'connecting')) level = 'syncing';
  const lastSyncAt = mailboxes.length === 0 || mailboxes.some((m) => m.lastSuccessAt === null) ? null
    : mailboxes.reduce<string>((min, m) => (Date.parse(m.lastSuccessAt as string) < Date.parse(min) ? (m.lastSuccessAt as string) : min),
      mailboxes[0]?.lastSuccessAt as string);
  return {
    level,
    lastSyncAt,
    running,
    waiting: waiting.length,
    retrying: waiting.filter((a) => a.state === 'RETRY_WAIT').length,
    confirming: actions.filter((a) => a.state === 'ACCEPTED' && a.confirmedAt === null).length,
    queuedSends: sends.filter((d) => d.status === 'pending_send' || (d.status === 'sending' && !scheduledLater(d, Date.now()))).length,
    failedSends,
    rolledBack,
    mailboxes,
  };
}

/**
 * "5 minutes ago" in the UI locale, never rounding by more than a unit's worth: minutes under two hours, hours under
 * two days, then days (null under a minute: the UI says "just now").
 */
export function relativeTime(iso: string, now: Date, locale: string): string | null {
  const diff = Math.round((Date.parse(iso) - now.getTime()) / 1000);
  if (!Number.isFinite(diff)) return null;
  if (Math.abs(diff) < 60) return null;
  const fmt = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
  const abs = Math.abs(diff);
  const [unit, size]: [Intl.RelativeTimeFormatUnit, number] = abs < 7200 ? ['minute', 60] : abs < 172_800 ? ['hour', 3600] : ['day', 86_400];
  return fmt.format(Math.trunc(diff / size), unit);
}

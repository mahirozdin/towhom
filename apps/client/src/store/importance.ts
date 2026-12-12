// SPDX-License-Identifier: AGPL-3.0-only
// Important + Unified Inbox (P11.01, UX-01) on the local store. The decision model runs only on the backend (I-02,
// I-05); the client keeps its per-message result — decision + short reason codes, never text (I-06) — in the
// `classifications` table and computes the views from it (docs/product/smart-boxes.md):
//   - views span every active mailbox (connection_state ≠ disabled), optionally one account;
//   - only mail in a provider inbox (role `inbox`, optimistic moves included) is considered: Spam, Trash, Archive and
//     other folders never fall back into Important;
//   - Important = decision `important`; the review surface = `needs_review`, `pending`, or no result yet — pending
//     classification is always visible, never silently hidden;
//   - the views never change provider state (I-07): they are read-only queries.
// How results reach the store (sync of decisions + overrides) is the contract of TODO P10.01; `applyClassifications`
// is the store side of it.
import type { ConnectionState } from '../generated/api';
import { SCREENER_DENIED, SCREENER_WAITING, screenerWaitingBind } from './screener';
import type { SqlValue } from './sql';

export const IMPORTANCE_DECISIONS = ['important', 'not_important', 'needs_review', 'pending'] as const;
export type ImportanceDecision = (typeof IMPORTANCE_DECISIONS)[number];

/** Reason codes the decision engine emits (backend/crates/decision-engine/src/calibration.rs) plus the VIP override. */
export const KNOWN_REASONS = [
  'security_alert', 'phishing_suspected', 'action_required', 'reply_expected', 'deadline', 'urgent', 'vip_sender',
] as const;
export type KnownReason = (typeof KNOWN_REASONS)[number];

export const MAX_REASONS = 8;
const REASON_RE = /^[a-z][a-z0-9_]{0,39}$/;

/** What a list row knows about the importance of a message. No result yet = `pending`. */
export interface Importance {
  decision: ImportanceDecision;
  reasons: string[];
}

export const pendingImportance = (): Importance => ({ decision: 'pending', reasons: [] });

/** One message's result as the backend delivers it (labels and codes only). */
export interface ClassificationInput {
  messageId: string;
  decision: ImportanceDecision;
  reasons: string[];
  /** Calibrated `important` probability; null when pending or uncalibrated. */
  score: number | null;
  modelVersion: string;
  /** Message revision the result was computed from; an older one than the stored result is ignored. */
  revision: number;
}

export class ClassificationError extends Error {
  constructor(detail: string) {
    super(`classification: ${detail}`);
    this.name = 'ClassificationError';
  }
}

/** Validates one input: known decision, short machine reason codes (never text), sane score and revision. */
export function checkClassification(c: ClassificationInput): ClassificationInput {
  if (typeof c.messageId !== 'string' || c.messageId === '') throw new ClassificationError('message id');
  if (!(IMPORTANCE_DECISIONS as readonly string[]).includes(c.decision)) throw new ClassificationError('decision');
  if (!Array.isArray(c.reasons) || c.reasons.length > MAX_REASONS || !c.reasons.every((r) => typeof r === 'string' && REASON_RE.test(r))) {
    throw new ClassificationError('reason codes');
  }
  if (c.score !== null && !(typeof c.score === 'number' && c.score >= 0 && c.score <= 1)) throw new ClassificationError('score');
  if (!Number.isInteger(c.revision) || c.revision < 1) throw new ClassificationError('revision');
  if (typeof c.modelVersion !== 'string' || c.modelVersion === '' || c.modelVersion.length > 128) throw new ClassificationError('model version');
  // A not-important result carries no reasons (the engine emits none); duplicates collapse, order is kept.
  const reasons = c.decision === 'not_important' ? [] : [...new Set(c.reasons)];
  return { ...c, reasons };
}

export function importanceOf(decision: unknown, reasons: unknown): Importance {
  if (typeof decision !== 'string' || !(IMPORTANCE_DECISIONS as readonly string[]).includes(decision)) return pendingImportance();
  let list: string[] = [];
  try {
    const parsed: unknown = JSON.parse(typeof reasons === 'string' ? reasons : '[]');
    if (Array.isArray(parsed)) list = parsed.filter((r): r is string => typeof r === 'string' && REASON_RE.test(r));
  } catch {
    list = [];
  }
  return { decision: decision as ImportanceDecision, reasons: list };
}

export function isKnownReason(code: string): code is KnownReason {
  return (KNOWN_REASONS as readonly string[]).includes(code);
}

/**
 * Important and the review surface (UX-01); All Inbox = every provider-inbox message, any decision (UX-02); the
 * Screener (first-time senders waiting for allow/deny) and Screened out (denied senders), P10.06 / UX-10.
 */
export type InboxView = 'important' | 'review' | 'all' | 'screener' | 'screened_out';

export interface InboxQuery {
  view: InboxView;
  /** One mailbox; omitted = every active mailbox (the Unified Inbox). */
  accountId?: string;
  limit?: number;
  before?: { receivedAt: string; messageId: string };
}

export interface InboxCounts {
  /** Unread messages in Important (the unread counter). */
  importantUnread: number;
  /** Messages waiting on the review surface (needs review or pending classification). */
  review: number;
  /** Messages waiting in the Screener; present only while the Screener is on (P10.06). */
  screener?: number;
}

/** A mailbox as the account filter shows it. */
export interface MailboxAccount {
  accountId: string;
  providerPreset: string;
  connectionState: ConnectionState;
}

// SQL pieces over `messages m LEFT JOIN message_overlay o LEFT JOIN classifications c` (localStore.ts).
export const ACTIVE_ACCOUNT = `EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = m.account_id AND a.connection_state <> 'disabled')`;
export const IN_PROVIDER_INBOX = `(CASE WHEN o.has_locations = 1
  THEN EXISTS (SELECT 1 FROM overlay_locations l JOIN folders f ON f.folder_id = l.folder_id WHERE l.message = m.id AND f.role = 'inbox')
  ELSE EXISTS (SELECT 1 FROM message_locations l JOIN folders f ON f.folder_id = l.folder_id WHERE l.message = m.id AND f.role = 'inbox') END)`;
// The unary + keeps SQLite off the decision index (half the rows are Important): the view walks the newest-first
// received_at index and stops at the page size instead of sorting every Important message (P11.11).
export const IS_IMPORTANT = `+c.decision = 'important'`;
export const IS_REVIEW = `(c.decision IS NULL OR c.decision IN ('needs_review', 'pending'))`;

/**
 * WHERE clause + bindings of an inbox view (without the view predicate when `view` is null: the counts).
 * `screenerSince`: the moment the Screener was switched on, null while it is off (P10.06): then the inbox views leave
 * out waiting and screened-out mail, and the Screener views list them; off, the Screener views are empty.
 */
export function inboxWhere(q: Pick<InboxQuery, 'accountId' | 'before'>, view: InboxView | null, screenerSince: string | null = null): { where: string; bind: SqlValue[] } {
  const parts = [ACTIVE_ACCOUNT, IN_PROVIDER_INBOX];
  const bind: SqlValue[] = [];
  if (view === 'important') parts.push(IS_IMPORTANT);
  if (view === 'review') parts.push(IS_REVIEW);
  if (view === 'screener' || view === 'screened_out') {
    if (screenerSince === null) parts.push('0');
    else if (view === 'screener') {
      parts.push(SCREENER_WAITING);
      bind.push(...screenerWaitingBind(screenerSince));
    } else parts.push(SCREENER_DENIED);
  } else if (view !== null && screenerSince !== null) {
    parts.push(`NOT ${SCREENER_WAITING}`, `NOT ${SCREENER_DENIED}`);
    bind.push(...screenerWaitingBind(screenerSince));
  }
  if (q.accountId !== undefined) {
    parts.push('m.account_id = ?');
    bind.push(q.accountId);
  }
  if (q.before) {
    parts.push('(m.received_at < ? OR (m.received_at = ? AND m.message_id < ?))');
    bind.push(q.before.receivedAt, q.before.receivedAt, q.before.messageId);
  }
  return { where: parts.join(' AND '), bind };
}

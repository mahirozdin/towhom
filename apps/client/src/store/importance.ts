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
// is the store side of it. P10.07: Action Required / Awaiting Reply select on the `action_required` / `reply_expected`
// reason codes, "possibly missed" on the band just below the Important cut-off.
import type { ConnectionState, FolderRole } from '../generated/api';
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
  /**
   * Taxonomy categories for the user (P10.11): the user's correction, else the model's categories at the calibrated
   * category cut-off. null = not decided (pending, uncalibrated); undefined = keep what is stored.
   */
  categories?: string[] | null;
}

/**
 * The Smart box group (P10.11; docs/product/smart-boxes.md "Box groups", owner decision KR41 / ADR-0025): one box per
 * category of the decision model's fixed taxonomy v1, in taxonomy order
 * (backend/crates/decision-engine/src/tasks.rs).
 */
export const SMART_CATEGORIES = [
  'personal', 'business', 'finance', 'security', 'incident', 'receipt', 'promotion', 'newsletter', 'social', 'support', 'legal',
] as const;
export type SmartCategory = (typeof SMART_CATEGORIES)[number];

export function isSmartCategory(v: unknown): v is SmartCategory {
  return typeof v === 'string' && (SMART_CATEGORIES as readonly string[]).includes(v);
}

/** The list view of one Smart box. */
export type CategoryView = `category_${SmartCategory}`;
export const categoryView = (c: SmartCategory): CategoryView => `category_${c}`;
export function categoryOf(view: InboxView | null): SmartCategory | null {
  if (view === null || !view.startsWith('category_')) return null;
  const c = view.slice('category_'.length);
  return isSmartCategory(c) ? c : null;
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
  if (c.categories === undefined || c.categories === null) return { ...c, reasons };
  if (!Array.isArray(c.categories) || c.categories.length > 32 || !c.categories.every((x) => typeof x === 'string')) {
    throw new ClassificationError('categories');
  }
  // Labels of a later taxonomy this build does not know are left out; stored in taxonomy order, once each.
  const categories = SMART_CATEGORIES.filter((x) => c.categories?.includes(x));
  return { ...c, reasons, categories };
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
 * Primary (P26.01, `IN_PRIMARY`); Important and the review surface (UX-01); All Inbox = every provider-inbox message, any decision (UX-02); the
 * Starred and Sent over every mailbox (P22.03), whatever provider folder a starred message is in; Archive, Spam (`junk`) and
 * Trash over every mailbox (P24.01, docs/development/folders/p24-shared-boxes.md S1–S7); the
 * Screener (first-time senders waiting for allow/deny) and Screened out (denied senders), P10.06 / UX-10; Action
 * Required, Awaiting Reply and the "possibly missed" safety net, P10.07 / UX-08.
 */
export type InboxView =
  | 'primary' | 'important' | 'review' | 'all' | 'starred' | 'sent' | 'archive' | 'junk' | 'trash' | 'screener' | 'screened_out' | 'action_required' | 'awaiting_reply' | 'possibly_missed'
  | CategoryView;

/**
 * P10.07 (UX-08; docs/product/smart-boxes.md "Action views"): the views that select on a task's reason code, and the
 * task each one is corrected through (`task_correction`, ADR-0024). A message is in the view while the user's
 * classification carries the code: `important` or `needs_review` (uncertain, shown and marked so); a not-important
 * result carries no codes. A correction removes only that code (the backend answer), so the message leaves only that
 * view and keeps its importance.
 */
export const ACTION_VIEWS = { action_required: 'action_required', awaiting_reply: 'reply_expected' } as const;
export type ActionView = keyof typeof ACTION_VIEWS;
export type CorrectableTask = (typeof ACTION_VIEWS)[ActionView];

export function isActionView(view: InboxView | null): view is ActionView {
  return view === 'action_required' || view === 'awaiting_reply';
}

/**
 * The "possibly missed" safety net (blueprint §4.3 item 6): messages the model scored in the band just below the
 * Important cut-off (`needs_review` with a calibrated score) received in the last days. The default window is
 * [PROPOSED] (no number in the blueprint); the list offers 3, 7 and 14 days.
 */
export const POSSIBLY_MISSED_DAYS = 7;
export const POSSIBLY_MISSED_WINDOWS = [3, 7, 14] as const;
/** Date filter of the action views (UX-08): any time or the last N days. */
export const ACTION_WINDOWS = [7, 30] as const;

/** The ISO moment `days` days before `now`. */
export function daysAgo(days: number, now: Date = new Date()): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/** What the live snoozes hide (`hiddenBySnooze`): the store does not know them. */
export interface HiddenMail {
  readonly messages: readonly string[];
  readonly threads: readonly string[];
}

export interface InboxQuery {
  view: InboxView;
  /** One mailbox; omitted = every active mailbox (the Unified Inbox). */
  accountId?: string;
  /**
   * Date filter (P10.07): only mail received at or after this ISO moment. `possibly_missed` without it covers the last
   * POSSIBLY_MISSED_DAYS days.
   */
  since?: string;
  /** What the live snoozes hide (P26.01): only a view that is asked with it leaves it out by itself, so that a page stays full. */
  snoozed?: HiddenMail;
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

/**
 * Every count of the box groups (P10.11), from one read of the store: the Focus views and the Smart boxes count the
 * same rows at the same moment, so a message counted in Important is counted in All Inbox too.
 */
export interface BoxCounts extends InboxCounts {
  /** Messages in Action Required / Awaiting Reply (any time). */
  actionRequired: number;
  awaitingReply: number;
  /** Messages in "possibly missed" over its default window (POSSIBLY_MISSED_DAYS). */
  possiblyMissed: number;
  /** Unread messages in the provider inboxes (All Inbox). */
  allUnread: number;
  /** Unread messages of Primary (P26.01), by the clause of its list: over every active mailbox, whatever the account filter says. */
  primaryUnread: number;
  /** Unread messages of the shared Archive, Spam and Trash (P24.01): over every active mailbox, whatever the account filter says. */
  archiveUnread: number;
  junkUnread: number;
  trashUnread: number;
  /**
   * Unread messages per Smart box; null while no message in scope has decided categories (no calibrated category
   * cut-off yet: the Smart group is not shown rather than shown empty).
   */
  categories: Record<SmartCategory, number> | null;
  /** Only when asked for (P26.21). */
  arrivals?: Arrivals;
}

/** A message of Primary that has no headers yet, so that no filter was asked about it; not one the user put there. */
export interface Arrival {
  readonly messageId: string;
  readonly accountId: string;
  readonly receivedAt: string;
  readonly size: number;
  /** Its headers are on their way, and the user did not put it there. */
  readonly waits: boolean;
  /** It is in `primaryUnread`. */
  readonly unread: boolean;
}
/**
 * The newest mail of Primary that is unread or still waits for its headers, one by one, from the read that counted `primaryUnread`
 * (P26.21, P26.23): so far down the screen counts the rows it shows, and takes only the rest from the number.
 */
export interface Arrivals {
  /** All of it that came at `from` or later, in any order. */
  readonly mail: readonly Arrival[];
  /** The time `ARRIVALS_NEAR` messages down; null = there are not so many, and `mail` is all. */
  readonly from: string | null;
  /** The mailboxes that know which messages they have: only what comes into these is new mail. None while this device fills. */
  readonly live: readonly string[];
}
/** More than can come between two reads without the device counting as filling. */
export const ARRIVALS_NEAR = 1000;

/** A mailbox as the account filter shows it. */
export interface MailboxAccount {
  accountId: string;
  providerPreset: string;
  connectionState: ConnectionState;
  /** The largest message the mailbox sends (octets, encoded); absent = not known (P21.06). */
  messageLimitBytes?: number;
}

// SQL pieces over `messages m LEFT JOIN message_overlay o LEFT JOIN classifications c` (localStore.ts).
export const ACTIVE_ACCOUNT = `EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = m.account_id AND a.connection_state <> 'disabled')`;
export const IN_PROVIDER_INBOX = `(CASE WHEN o.has_locations = 1
  THEN EXISTS (SELECT 1 FROM overlay_locations l JOIN folders f ON f.folder_id = l.folder_id WHERE l.message = m.id AND f.role = 'inbox')
  ELSE EXISTS (SELECT 1 FROM message_locations l JOIN folders f ON f.folder_id = l.folder_id WHERE l.message = m.id AND f.role = 'inbox') END)`;
const IN_ROLE = (table: 'overlay_locations' | 'message_locations', roles: string) =>
  `EXISTS (SELECT 1 FROM ${table} l JOIN folders f ON f.folder_id = l.folder_id WHERE l.message = m.id AND f.role IN (${roles}))`;
// Starred and Sent are a few messages among many: the set in the first line is read once, and the walk over the newest-first
// index asks nothing else of a message outside it (100 among 100,000, P22.03). The second part decides.
/** In a provider folder of role `role`, pending moves included. */
const IN_BOX = (role: 'sent' | 'junk' | 'trash') => `m.id IN (SELECT l.message FROM message_locations l JOIN folders f ON f.folder_id = l.folder_id WHERE f.role = '${role}'
    UNION SELECT l.message FROM overlay_locations l JOIN folders f ON f.folder_id = l.folder_id WHERE f.role = '${role}')
  AND (CASE WHEN o.has_locations = 1 THEN ${IN_ROLE('overlay_locations', `'${role}'`)} ELSE ${IN_ROLE('message_locations', `'${role}'`)} END)`;
export const IN_SENT = IN_BOX('sent');
/** Starred, in a folder, and in neither Spam nor Trash, pending changes included. */
export const IS_STARRED = `m.id IN (SELECT id FROM messages WHERE flagged = 1 UNION SELECT message FROM message_overlay WHERE flagged = 1)
  AND (coalesce(o.flagged, m.flagged) = 1 AND (CASE WHEN o.has_locations = 1
  THEN EXISTS (SELECT 1 FROM overlay_locations l WHERE l.message = m.id) AND NOT ${IN_ROLE('overlay_locations', "'junk', 'trash'")}
  ELSE EXISTS (SELECT 1 FROM message_locations l WHERE l.message = m.id) AND NOT ${IN_ROLE('message_locations', "'junk', 'trash'")} END))`;

/** The setting that is there while the server keeps no folders (`setFoldersKept`). */
export const FOLDERS_OFF_SETTING = 'user_folders.off';
/** The folders the user sees. None while the server keeps none: what this device still knows of them decides nothing then. */
export const FOLDERS_COUNT = `NOT EXISTS (SELECT 1 FROM settings WHERE k = '${FOLDERS_OFF_SETTING}')`;

/** Of a placement `p`: the user put the message in Primary (no folder), or in a folder there is. A place in a folder that is gone counts as none. */
export const PLACE_COUNTS = `(p.placed = 1 AND (p.folder_id IS NULL OR p.folder_id IN (SELECT folder_id FROM user_folders WHERE shown = 1 AND ${FOLDERS_COUNT})))`;
/** The pinned folders the user sees. */
export const PINNED_FOLDERS = `SELECT folder_id FROM user_folders WHERE shown = 1 AND pin_position IS NOT NULL AND ${FOLDERS_COUNT}`;

/**
 * What makes inbox mail Primary (P26.01, ADR-0037 "Primary, pins and limits"): the user put it there, or put it nowhere and no
 * pinned folder matches it. The unary + looks the matches of the one message up instead of walking every pinned folder.
 */
export const IN_PRIMARY = `coalesce((SELECT p.folder_id IS NULL FROM folder_placements p WHERE p.message = m.id AND ${PLACE_COUNTS}),
  NOT EXISTS (SELECT 1 FROM folder_matches x WHERE x.message = m.id
    AND +x.folder_id IN (${PINNED_FOLDERS})))`;

/** Leaves out what the live snoozes hide: one piece for the lists and the counts. */
export function notSnoozed(snoozed: HiddenMail | undefined): { parts: string[]; bind: SqlValue[] } {
  const parts: string[] = [];
  const bind: SqlValue[] = [];
  for (const [column, ids] of [['message_id', snoozed?.messages ?? []], ['thread_id', snoozed?.threads ?? []]] as const) {
    if (ids.length === 0) continue;
    parts.push(`m.${column} NOT IN (SELECT value FROM json_each(?))`);
    bind.push(JSON.stringify(ids));
  }
  return { parts, bind };
}

/** The All Mail folder of a mailbox that has labels and no archive folder (`allMailFolders`, outboxApply.ts): Gmail. */
export interface AllMailFolder {
  accountId: string;
  folderId: string;
}
/** What keeps a message of All Mail out of Archive (S2). Mail to oneself that was archived still has Sent, so it is out (S3). */
const NOT_ARCHIVED = ['inbox', 'sent', 'drafts', 'junk', 'trash'] as const;

/** What `belongsTo` looks at: of the message its star and folders, of its mailbox the folders with their roles. */
export interface PlacedMessage {
  accountId: string;
  folderIds: readonly string[];
  flags: { flagged: boolean };
}
export interface RoleFolder {
  accountId: string;
  folderId: string;
  role: FolderRole | null;
  /** The folders of the mailbox are labels (`foldersAreLabels`). */
  labels?: true;
}

/**
 * The rules of the SQL in this file, for one message and what an action can change of it (P24.05): whether its folders and its
 * star have it in `view`. The views over the inboxes ask for more, which no action touches. A test compares the two.
 */
export function belongsTo(view: InboxView, m: PlacedMessage, folders: readonly RoleFolder[]): boolean {
  const own = folders.filter((f) => f.accountId === m.accountId);
  const has = (...roles: FolderRole[]) => own.some((f) => f.role !== null && roles.includes(f.role) && m.folderIds.includes(f.folderId));
  switch (view) {
    case 'starred':
      return m.flags.flagged && m.folderIds.length > 0 && !has('junk', 'trash');
    case 'sent':
    case 'junk':
    case 'trash':
      return has(view);
    case 'archive':
      // `inArchive`: All Mail stands for the archive of a mailbox with labels and without an archive folder
      return own.some((f) => f.labels) && !own.some((f) => f.role === 'archive') ? has('all') && !has(...NOT_ARCHIVED) : has('archive');
    default:
      return has('inbox');
  }
}

const NEVER_IN_FOLDERS = ['junk', 'trash'] as const;
const OUTGOING = ['sent', 'drafts'] as const;

/**
 * Whether the user's own folders can hold the message (P25.06, docs/product/folders.md "What a folder can contain"): never in Spam
 * or Trash; what is in no inbox and in Sent or Drafts neither (All Mail of Gmail holds sent mail too). Which folder: the filters.
 */
export function belongsToUserFolders(m: Pick<PlacedMessage, 'accountId' | 'folderIds'>, folders: readonly RoleFolder[]): boolean {
  const roles = folders.filter((f) => f.accountId === m.accountId && m.folderIds.includes(f.folderId)).map((f) => f.role);
  const has = (list: readonly (FolderRole | null)[]) => list.some((r) => roles.includes(r));
  return !has(NEVER_IN_FOLDERS) && (has(['inbox']) || (m.folderIds.length > 0 && !has(OUTGOING)));
}

// The unary + makes SQLite look the folders of the one message up instead of every folder of the role.
const HAS_ROLE = (table: 'overlay_locations' | 'message_locations', roles: readonly string[]) =>
  `EXISTS (SELECT 1 FROM ${table} l WHERE l.message = m.id AND +l.folder_id IN (SELECT folder_id FROM folders WHERE role IN (${roles.map((r) => `'${r}'`).join(', ')})))`;

const PLACED_FOR_FOLDERS = (table: 'overlay_locations' | 'message_locations') => `(NOT ${HAS_ROLE(table, NEVER_IN_FOLDERS)} AND (${HAS_ROLE(table, ['inbox'])}
    OR (EXISTS (SELECT 1 FROM ${table} l WHERE l.message = m.id) AND NOT ${HAS_ROLE(table, OUTGOING)})))`;
/** Mail that the user's own folders can hold (`belongsToUserFolders`), pending moves included. */
export const IN_USER_FOLDER = `(CASE WHEN o.has_locations = 1 THEN ${PLACED_FOR_FOLDERS('overlay_locations')} ELSE ${PLACED_FOR_FOLDERS('message_locations')} END)`;
/** In Spam or Trash, pending moves included: a filter can match it, and no folder of the user holds it. */
export const IN_SPAM_OR_TRASH = `(CASE WHEN o.has_locations = 1 THEN ${HAS_ROLE('overlay_locations', NEVER_IN_FOLDERS)} ELSE ${HAS_ROLE('message_locations', NEVER_IN_FOLDERS)} END)`;

/**
 * In Archive (S2), pending moves included. One rule per mailbox: one of `allMail` = in All Mail and in no folder of
 * NOT_ARCHIVED; any other = in a folder of role `archive`, so nothing where there is none.
 */
function inArchive(allMail: readonly AllMailFolder[]): { sql: string; bind: SqlValue[] } {
  const labelled = JSON.stringify(allMail.map((f) => f.accountId));
  const at = (table: 'overlay_locations' | 'message_locations') => `CASE WHEN m.account_id IN (SELECT value FROM json_each(?))
    THEN NOT ${HAS_ROLE(table, NOT_ARCHIVED)} AND ${HAS_ROLE(table, ['all'])} ELSE ${HAS_ROLE(table, ['archive'])} END`;
  return { sql: `(CASE WHEN o.has_locations = 1 THEN ${at('overlay_locations')} ELSE ${at('message_locations')} END)`, bind: [labelled, labelled] };
}

/**
 * Every message that can be in Archive, as a set read once (P24.01): for a walk that has to go far. It only saves time and
 * holds a few messages too many; `inArchive` decides. Of Gmail it is All Mail EXCEPT the first folder of each other role:
 * ordered by message, SQLite reads both sides side by side from the key and sorts nothing (LIMIT -1 = no limit; without
 * one it drops an ORDER BY in here).
 */
export function archiveCandidates(allMail: readonly AllMailFolder[]): { sql: string; bind: SqlValue[] } {
  const except = NOT_ARCHIVED.map((role) => `EXCEPT SELECT message FROM message_locations
      WHERE folder_id = (SELECT min(folder_id) FROM folders WHERE account_id = ? AND role = '${role}')`).join(' ');
  return {
    sql: `+m.id IN (SELECT message FROM message_locations WHERE folder_id IN (SELECT folder_id FROM folders WHERE role = 'archive')
      UNION ALL SELECT message FROM message_overlay WHERE has_locations = 1
      ${allMail.map(() => `UNION ALL SELECT * FROM (SELECT message FROM message_locations WHERE folder_id = ? ${except} ORDER BY 1 LIMIT -1)`).join(' ')})`,
    bind: allMail.flatMap((f) => [f.folderId, ...NOT_ARCHIVED.map(() => f.accountId)]),
  };
}

// The unary + keeps SQLite off the decision index (half the rows are Important): the view walks the newest-first
// received_at index and stops at the page size instead of sorting every Important message (P11.11).
export const IS_IMPORTANT = `+c.decision = 'important'`;
export const IS_REVIEW = `(c.decision IS NULL OR c.decision IN ('needs_review', 'pending'))`;
/** The result carries the reason code `code` (codes are validated `[a-z0-9_]` and stored as a JSON array). */
export const HAS_REASON = (code: CorrectableTask) => `(c.decision IN ('important', 'needs_review') AND instr(c.reasons, '"${code}"') > 0)`;
export const IS_POSSIBLY_MISSED = `(c.decision = 'needs_review' AND c.score >= 0)`;
/** The user's categories include `c` (validated labels, stored as a JSON array; NULL = not decided). */
export const IN_CATEGORY = (c: SmartCategory) => `instr(c.categories, '"${c}"') > 0`;

/** The Screener is about new mail in the inbox: it filters none of these (S4). */
const UNSCREENED: ReadonlySet<InboxView> = new Set(['sent', 'archive', 'junk', 'trash']);

/**
 * WHERE clause + bindings of an inbox view (without the view predicate when `view` is null: the counts).
 * `screenerSince`: the moment the Screener was switched on, null while it is off (P10.06): then the inbox views leave
 * out waiting and screened-out mail, and the Screener views list them; off, the Screener views are empty.
 * `allMail`: the mailboxes whose Archive is All Mail (`allMailFolders`); only the view `archive` asks for them.
 */
export function inboxWhere(
  q: Pick<InboxQuery, 'accountId' | 'before' | 'since' | 'snoozed'>, view: InboxView | null, screenerSince: string | null = null,
  allMail: readonly AllMailFolder[] = [], now: Date = new Date(),
): { where: string; bind: SqlValue[] } {
  const bind: SqlValue[] = [];
  let parts = [ACTIVE_ACCOUNT, IN_PROVIDER_INBOX];
  if (view === 'starred') parts = [IS_STARRED, ACTIVE_ACCOUNT];
  if (view === 'sent' || view === 'junk' || view === 'trash') parts = [IN_BOX(view), ACTIVE_ACCOUNT];
  if (view === 'archive') {
    const archive = inArchive(allMail);
    parts = [archive.sql, ACTIVE_ACCOUNT];
    bind.push(...archive.bind);
  }
  if (view === 'primary') parts.push(IN_PRIMARY);
  if (view === 'important') parts.push(IS_IMPORTANT);
  if (view === 'review') parts.push(IS_REVIEW);
  if (isActionView(view)) parts.push(HAS_REASON(ACTION_VIEWS[view]));
  if (view === 'possibly_missed') parts.push(IS_POSSIBLY_MISSED);
  const category = categoryOf(view);
  if (category !== null) parts.push(IN_CATEGORY(category));
  if (view === 'screener' || view === 'screened_out') {
    if (screenerSince === null) parts.push('0');
    else if (view === 'screener') {
      parts.push(SCREENER_WAITING);
      bind.push(...screenerWaitingBind(screenerSince));
    } else parts.push(SCREENER_DENIED);
  } else if (view !== null && !UNSCREENED.has(view) && screenerSince !== null) {
    parts.push(`NOT ${SCREENER_WAITING}`, `NOT ${SCREENER_DENIED}`);
    bind.push(...screenerWaitingBind(screenerSince));
  }
  const awake = notSnoozed(q.snoozed);
  parts.push(...awake.parts);
  bind.push(...awake.bind);
  if (q.accountId !== undefined) {
    parts.push('m.account_id = ?');
    bind.push(q.accountId);
  }
  const since = q.since ?? (view === 'possibly_missed' ? daysAgo(POSSIBLY_MISSED_DAYS, now) : undefined);
  if (since !== undefined) {
    if (Number.isNaN(Date.parse(since))) throw new ClassificationError('date filter');
    parts.push('m.received_at >= ?');
    // the stored format (receivedAtFromMs): RFC 3339 UTC in whole seconds, so text order is time order
    bind.push(new Date(Math.floor(Date.parse(since) / 1000) * 1000).toISOString().replace('.000Z', 'Z'));
  }
  if (q.before) {
    parts.push('(m.received_at < ? OR (m.received_at = ? AND m.message_id < ?))');
    bind.push(q.before.receivedAt, q.before.receivedAt, q.before.messageId);
  }
  return { where: parts.join(' AND '), bind };
}

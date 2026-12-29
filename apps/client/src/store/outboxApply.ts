// SPDX-License-Identifier: AGPL-3.0-only
// Outbox and optimistic projection (P6.05, blueprint §8.4, docs/architecture/sync.md#offline-commands-optimistic-state-and-conflicts).
// The SQL half: every function here runs inside the caller's single SQLite transaction (LocalStore, in the store
// Worker), so an action row, its message refs and the optimistic overlay commit together or not at all.
//
// Model:
//   - `messages` / `message_locations` stay the provider base (only the sync engine writes them);
//   - `pending_actions` is the outbox: one desired-state action (set_read=true, never a toggle) with a stable UUID,
//     a per-account `seq` (send order), its idempotency key and its `local_action` state;
//   - `message_overlay` / `overlay_locations` hold the optimistic projection: the base with every active action of
//     the message applied in `seq` order. It is recomputed from scratch for the account after every outbox or base
//     change, so a reconciled provider snapshot replaces the base and the overlay follows;
//   - per-field merge: an action only touches its own field (seen, flagged or the location set).
import type { MailActionKind, MailActionRequest, Operation } from '../generated/api';
import type { AllMailFolder } from './importance';
import { run, type SqlDb, type SqlValue } from './sql';

export type LocalActionState =
  | 'CREATED' | 'QUEUED' | 'IN_FLIGHT' | 'ACCEPTED' | 'RECONCILED' | 'RETRY_WAIT' | 'CONFLICT' | 'FAILED' | 'UNKNOWN_OUTCOME';

/**
 * Allowed transitions. The §8.4 diagram, plus the user's explicit retry of a rolled-back action (FAILED / CONFLICT /
 * UNKNOWN_OUTCOME → QUEUED, with a new idempotency key and a new seq at the end of the account's queue).
 */
export const TRANSITIONS: Readonly<Record<LocalActionState, readonly LocalActionState[]>> = {
  CREATED: ['QUEUED'],
  QUEUED: ['IN_FLIGHT'],
  IN_FLIGHT: ['ACCEPTED', 'RETRY_WAIT', 'CONFLICT', 'FAILED', 'UNKNOWN_OUTCOME'],
  RETRY_WAIT: ['QUEUED'],
  ACCEPTED: ['RECONCILED', 'CONFLICT', 'FAILED', 'UNKNOWN_OUTCOME'],
  RECONCILED: [],
  CONFLICT: ['QUEUED'],
  FAILED: ['QUEUED'],
  UNKNOWN_OUTCOME: ['QUEUED'],
};

/** States whose intent is still shown in the optimistic projection. */
export const ACTIVE_STATES: readonly LocalActionState[] = ['CREATED', 'QUEUED', 'IN_FLIGHT', 'RETRY_WAIT', 'ACCEPTED'];
/** States that hold back later actions of the same account (per-account order). */
export const BLOCKING_STATES: readonly LocalActionState[] = ['CREATED', 'QUEUED', 'IN_FLIGHT', 'RETRY_WAIT'];
/** Rolled back visibly; the user may retry. */
export const ROLLED_BACK_STATES: readonly LocalActionState[] = ['CONFLICT', 'FAILED', 'UNKNOWN_OUTCOME'];

const sqlList = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(', ');
const ACTIVE_SQL = sqlList(ACTIVE_STATES);
const BLOCKING_SQL = sqlList(BLOCKING_STATES);

export class OutboxError extends Error {
  constructor(message: string) {
    super(`outbox: ${message}`);
    this.name = 'OutboxError';
  }
}

export function assertTransition(from: LocalActionState, to: LocalActionState): void {
  if (!TRANSITIONS[from].includes(to)) throw new OutboxError(`illegal transition ${from} → ${to}`);
}

export const MAX_ACTION_MESSAGES = 100;
/** Further folders of one move (contract `also_folder_ids`). */
export const MAX_ALSO_FOLDERS = 100;

export interface NewAction {
  /** Stable UUID of the action (the UI may pass its own; a repeat with the same payload returns the first action). */
  actionId?: string;
  accountId: string;
  kind: MailActionKind;
  messageIds: string[];
  /** Desired flag state for set_read / set_flagged. */
  value?: boolean;
  /** Destination folder for move. */
  targetFolderId?: string;
  /** Only for a move of a JMAP account (P20.26): the further folders the message is in afterwards. */
  alsoFolderIds?: string[];
  /** Only for a move (P22.33): a folder the message is not in afterwards, the label an undone move had added. */
  fromFolderId?: string;
}

export interface LocalAction {
  actionId: string;
  accountId: string;
  seq: number;
  kind: MailActionKind;
  value: boolean | null;
  targetFolderId: string | null;
  /** The further folders of a move (P20.26). */
  alsoFolderIds: string[];
  /** The folder a move leaves besides (P22.33). */
  fromFolderId: string | null;
  messageIds: string[];
  /** Base revision of each message when the action was created (same order as messageIds). */
  baseRevisions: number[];
  state: LocalActionState;
  idempotencyKey: string;
  attempts: number;
  notBefore: string | null;
  operationId: string | null;
  /** When the provider's confirmation was read; the action is still ACCEPTED while the base does not show it (P22.34). */
  confirmedAt: string | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The desired state of an action. */
type Intent = Pick<LocalAction, 'kind' | 'value' | 'targetFolderId'> & Partial<Pick<LocalAction, 'alsoFolderIds' | 'fromFolderId'>>;
/** What an action asks the backend for. */
type ActionPayload = Pick<LocalAction, 'accountId' | 'kind' | 'messageIds' | 'value' | 'targetFolderId' | 'alsoFolderIds' | 'fromFolderId'>;

/** The provider state one action can change: the per-field merge unit. */
export interface FieldState {
  seen: boolean;
  flagged: boolean;
  /** Sorted folder IDs. */
  folders: string[];
}

export interface FolderRoles {
  inbox: ReadonlySet<string>;
  archive: string | null;
  trash: string | null;
  /**
   * All Mail of an account whose folders are labels (Gmail, ADR-0031, with no archive folder): one message is in
   * several folders there, and archive or a move only changes its labels. `null` elsewhere, also when another server
   * has an All Mail folder (P20.23).
   */
  all: string | null;
  /** Trash and Spam: a message there is in no other folder. */
  alone: ReadonlySet<string>;
}

/** The roles of one account's folders; `labels`: its folders are labels (`foldersAreLabels`). */
export function rolesOf(folders: readonly { folderId: string; role: string | null }[], labels: boolean): FolderRoles {
  const of = (...roles: string[]) => folders.filter((f) => f.role !== null && roles.includes(f.role)).map((f) => f.folderId).sort();
  const archive = of('archive')[0] ?? null;
  return {
    inbox: new Set(of('inbox')),
    archive,
    trash: of('trash')[0] ?? null,
    all: labels && archive === null ? of('all')[0] ?? null : null,
    alone: new Set(of('trash', 'junk')),
  };
}

/** A labelled message out of INBOX, Trash and Spam, in All Mail and `target`; its other labels stay. */
const relabelled = (folders: readonly string[], roles: FolderRoles, all: string, target: string): string[] =>
  [...new Set([...folders.filter((f) => !roles.inbox.has(f) && !roles.alone.has(f)), all, target])].sort();

/** The desired state of one action applied to `s` (pure; desired-state semantics, never a toggle). */
export function applyIntent(
  s: FieldState, a: Intent, roles: FolderRoles,
): FieldState {
  switch (a.kind) {
    case 'set_read':
      return { ...s, seen: a.value === true };
    case 'set_flagged':
      return { ...s, flagged: a.value === true };
    case 'move':
      if (a.targetFolderId === null) return s;
      return {
        ...s,
        folders: roles.all === null || roles.alone.has(a.targetFolderId)
          ? [...new Set([a.targetFolderId, ...(a.alsoFolderIds ?? [])])].sort()
          : relabelled(s.folders, roles, roles.all, a.targetFolderId).filter((f) => f !== a.fromFolderId),
      };
    case 'archive': {
      if (roles.all !== null) {
        // a message in Trash or Spam is not in INBOX: already archived
        return s.folders.some((f) => roles.alone.has(f)) ? s : { ...s, folders: relabelled(s.folders, roles, roles.all, roles.all) };
      }
      // no folder to archive to: the server refuses it
      if (roles.archive === null) return { ...s, folders: s.folders.filter((f) => !roles.inbox.has(f) && f !== roles.trash) };
      // the provider moves the message there, out of every other folder (P24.05); archived already = nothing to do
      const archived = s.folders.includes(roles.archive) && !s.folders.some((f) => roles.inbox.has(f) || roles.alone.has(f));
      return archived ? s : { ...s, folders: [roles.archive] };
    }
    case 'trash':
      return { ...s, folders: roles.trash === null ? [] : [roles.trash] };
  }
}

const sameState = (a: FieldState, b: FieldState) =>
  a.seen === b.seen && a.flagged === b.flagged && a.folders.length === b.folders.length && a.folders.every((f, i) => f === b.folders[i]);

/**
 * Whether the folders of an account are labels (P20.23). The client is not told the server's Gmail extensions, so it
 * goes by the Gmail presets, and for Gmail connected by its server address by the synced base: over IMAP only a server
 * with those extensions has one message in All Mail and in another folder (one location per message elsewhere).
 * Never over JMAP: a message can be in several folders there, but a move replaces them all.
 */
export function foldersAreLabels(db: SqlDb, accountId: string): boolean {
  const [protocol, preset] = db.selectArrays('SELECT protocol, provider_preset FROM accounts WHERE account_id = ?', [accountId])[0] ?? [];
  if (protocol !== 'imap') return false;
  if (preset === 'gmail' || preset === 'google_workspace') return true;
  return db.selectValue(`SELECT 1 FROM folders f JOIN message_locations a ON a.folder_id = f.folder_id
    JOIN message_locations o ON o.message = a.message AND o.folder_id <> a.folder_id
    WHERE f.account_id = ? AND f.role = 'all' LIMIT 1`, [accountId]) !== undefined;
}

/**
 * The All Mail folders that stand for Archive (P24.01): of the mailboxes with labels and without an archive folder, as
 * `rolesOf` has it for an action. The roles are asked first: `foldersAreLabels` may read all of All Mail.
 */
export function allMailFolders(db: SqlDb): AllMailFolder[] {
  return db.selectArrays(`SELECT account_id, folder_id FROM folders f WHERE role = 'all'
      AND NOT EXISTS (SELECT 1 FROM folders x WHERE x.account_id = f.account_id AND x.role = 'archive') ORDER BY account_id, folder_id`)
    .map(([accountId, folderId]) => ({ accountId: String(accountId), folderId: String(folderId) }))
    .filter((f) => foldersAreLabels(db, f.accountId));
}

export function folderRoles(db: SqlDb, accountId: string): FolderRoles {
  const rows = db.selectArrays('SELECT folder_id, role FROM folders WHERE account_id = ? ORDER BY folder_id', [accountId]);
  return rolesOf(rows.map(([id, role]) => ({ folderId: String(id), role: role === null ? null : String(role) })), foldersAreLabels(db, accountId));
}

interface BaseRow {
  id: number;
  revision: number;
  state: FieldState;
}

function baseOf(db: SqlDb, accountId: string, messageId: string): BaseRow | null {
  const r = db.selectArrays('SELECT id, revision, seen, flagged FROM messages WHERE message_id = ? AND account_id = ?', [messageId, accountId])[0];
  if (!r) return null;
  const id = Number(r[0]);
  const folders = db.selectArrays('SELECT folder_id FROM message_locations WHERE message = ? ORDER BY folder_id', [id]).map((x) => String(x[0]));
  return { id, revision: Number(r[1]), state: { seen: r[2] === 1, flagged: r[3] === 1, folders } };
}

const ACTION_COLS = `action_id, account_id, seq, kind, value, target_folder_id, state, idempotency_key, attempts, not_before,
  operation_id, error_code, created_at, updated_at, also_folder_ids, from_folder_id, confirmed_at`;

const folderIdsOf = (json: unknown): string[] => (json === null ? [] : JSON.parse(String(json)) as string[]);

function toAction(db: SqlDb, r: unknown[]): LocalAction {
  const actionId = String(r[0]);
  const refs = db.selectArrays('SELECT message_id, base_revision FROM pending_action_messages WHERE action_id = ? ORDER BY ord', [actionId]);
  return {
    actionId,
    accountId: String(r[1]),
    seq: Number(r[2]),
    kind: String(r[3]) as MailActionKind,
    value: r[4] === null ? null : r[4] === 1,
    targetFolderId: r[5] === null ? null : String(r[5]),
    messageIds: refs.map((x) => String(x[0])),
    baseRevisions: refs.map((x) => Number(x[1])),
    state: String(r[6]) as LocalActionState,
    idempotencyKey: String(r[7]),
    attempts: Number(r[8]),
    notBefore: r[9] === null ? null : String(r[9]),
    operationId: r[10] === null ? null : String(r[10]),
    errorCode: r[11] === null ? null : String(r[11]),
    createdAt: String(r[12]),
    updatedAt: String(r[13]),
    alsoFolderIds: folderIdsOf(r[14]),
    fromFolderId: r[15] === null ? null : String(r[15]),
    confirmedAt: r[16] === null ? null : String(r[16]),
  };
}

export function readAction(db: SqlDb, actionId: string): LocalAction | null {
  const r = db.selectArrays(`SELECT ${ACTION_COLS} FROM pending_actions WHERE action_id = ?`, [actionId])[0];
  return r ? toAction(db, r) : null;
}

/** The outbox (oldest first per account), optionally of one account. Reconciled actions are not kept. */
export function listActionsTx(db: SqlDb, accountId?: string): LocalAction[] {
  const rows = accountId === undefined
    ? db.selectArrays(`SELECT ${ACTION_COLS} FROM pending_actions ORDER BY account_id, seq`)
    : db.selectArrays(`SELECT ${ACTION_COLS} FROM pending_actions WHERE account_id = ? ORDER BY seq`, [accountId]);
  return rows.map((r) => toAction(db, r));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The request body an action sends (canonical: the same action always sends the same payload). */
export function requestOf(a: ActionPayload): MailActionRequest {
  const body: MailActionRequest = { account_id: a.accountId, action: a.kind, message_ids: [...a.messageIds] };
  if (a.kind === 'set_read' || a.kind === 'set_flagged') body.value = a.value === true;
  if (a.kind === 'move' && a.targetFolderId !== null) body.target_folder_id = a.targetFolderId;
  if (a.alsoFolderIds.length > 0) body.also_folder_ids = [...a.alsoFolderIds];
  if (a.fromFolderId !== null) body.from_folder_id = a.fromFolderId;
  return body;
}

/** Checks a new action against the request contract and the local base; returns its normalized form. */
export function validateNewAction(db: SqlDb, n: NewAction, actionId: string): ActionPayload {
  if (!UUID.test(actionId)) throw new OutboxError('action ID must be a UUID');
  const ids = [...new Set(n.messageIds)];
  if (ids.length !== n.messageIds.length) throw new OutboxError('duplicate message IDs');
  if (ids.length < 1 || ids.length > MAX_ACTION_MESSAGES) throw new OutboxError(`an action takes 1–${MAX_ACTION_MESSAGES} messages`);
  const flagKind = n.kind === 'set_read' || n.kind === 'set_flagged';
  if (flagKind !== (typeof n.value === 'boolean')) throw new OutboxError(`${n.kind} ${flagKind ? 'needs' : 'takes no'} value`);
  if ((n.kind === 'move') !== (n.targetFolderId !== undefined)) throw new OutboxError(`${n.kind} ${n.kind === 'move' ? 'needs' : 'takes no'} target folder`);
  if (!['set_read', 'set_flagged', 'archive', 'move', 'trash'].includes(n.kind)) throw new OutboxError('unknown action kind');
  const alsoFolderIds = [...(n.alsoFolderIds ?? [])];
  if (alsoFolderIds.length > 0 && (n.kind !== 'move' || alsoFolderIds.length > MAX_ALSO_FOLDERS
    || new Set([n.targetFolderId, ...alsoFolderIds]).size !== alsoFolderIds.length + 1)) {
    throw new OutboxError(`only a move takes further folders: at most ${MAX_ALSO_FOLDERS} distinct ones besides its target folder`);
  }
  const from = n.fromFolderId === undefined ? [] : [n.fromFolderId];
  if (from.some((f) => n.kind !== 'move' || f === n.targetFolderId || alsoFolderIds.includes(f))) {
    throw new OutboxError('only a move leaves a folder, and it is none of those the message goes to');
  }
  for (const id of n.targetFolderId === undefined ? [] : [n.targetFolderId, ...alsoFolderIds, ...from]) {
    if (db.selectValue('SELECT 1 FROM folders WHERE folder_id = ? AND account_id = ?', [id, n.accountId]) === undefined) {
      throw new OutboxError('unknown target folder');
    }
  }
  for (const id of ids) {
    if (db.selectValue('SELECT 1 FROM messages WHERE message_id = ? AND account_id = ?', [id, n.accountId]) === undefined) {
      throw new OutboxError('unknown message of this account');
    }
  }
  return {
    accountId: n.accountId, kind: n.kind, messageIds: ids, value: flagKind ? (n.value as boolean) : null,
    targetFolderId: n.targetFolderId ?? null, alsoFolderIds, fromFolderId: n.fromFolderId ?? null,
  };
}

const samePayload = (a: ActionPayload, b: ActionPayload) =>
  JSON.stringify(requestOf(a)) === JSON.stringify(requestOf(b));

/**
 * Inserts a validated action (CREATED → QUEUED) at the end of its account's queue and recomputes the projection, in
 * the caller's transaction. A repeat of an existing action ID with the same payload returns the existing action;
 * with another payload it is refused.
 */
export function enqueueActionTx(
  db: SqlDb, actionId: string, a: ReturnType<typeof validateNewAction>, sealedPayload: Uint8Array, now: string,
): LocalAction {
  const existing = readAction(db, actionId);
  if (existing) {
    if (!samePayload(existing, a)) throw new OutboxError('action ID reused with a different payload');
    return existing;
  }
  assertTransition('CREATED', 'QUEUED');
  const seq = Number(db.selectValue('SELECT coalesce(max(seq), 0) + 1 FROM pending_actions WHERE account_id = ?', [a.accountId]));
  run(db, `INSERT INTO pending_actions (action_id, account_id, seq, kind, state, payload, created_at, value, target_folder_id,
    idempotency_key, attempts, updated_at, also_folder_ids, from_folder_id) VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  [actionId, a.accountId, seq, a.kind, sealedPayload, now, a.value === null ? null : (a.value ? 1 : 0), a.targetFolderId, actionId, now,
    a.alsoFolderIds.length === 0 ? null : JSON.stringify(a.alsoFolderIds), a.fromFolderId]);
  a.messageIds.forEach((mid, ord) => {
    const base = baseOf(db, a.accountId, mid);
    run(db, 'INSERT INTO pending_action_messages (action_id, ord, message_id, base_revision) VALUES (?, ?, ?, ?)',
      [actionId, ord, mid, base?.revision ?? 0]);
  });
  recomputeOverlay(db, a.accountId);
  return readAction(db, actionId) as LocalAction;
}

function setState(db: SqlDb, a: LocalAction, to: LocalActionState, now: string, extra: Record<string, SqlValue> = {}): void {
  assertTransition(a.state, to);
  const keys = Object.keys(extra);
  run(db, `UPDATE pending_actions SET state = ?, updated_at = ?${keys.map((k) => `, ${k} = ?`).join('')} WHERE action_id = ?`,
    [to, now, ...keys.map((k) => extra[k] as SqlValue), a.actionId]);
}

function dropReconciled(db: SqlDb, a: LocalAction, now: string): void {
  setState(db, a, 'RECONCILED', now);
  run(db, 'DELETE FROM pending_actions WHERE action_id = ?', [a.actionId]);
}

/**
 * Recomputes the optimistic projection of one account: for every message with an active action, the base with
 * those actions applied in `seq` order; a message whose result equals its base has no overlay row.
 */
export function recomputeOverlay(db: SqlDb, accountId: string): void {
  run(db, 'DELETE FROM overlay_locations WHERE message IN (SELECT id FROM messages WHERE account_id = ?)', [accountId]);
  run(db, 'DELETE FROM message_overlay WHERE message IN (SELECT id FROM messages WHERE account_id = ?)', [accountId]);
  const rows = db.selectArrays(`SELECT m.message_id, a.kind, a.value, a.target_folder_id, a.also_folder_ids, a.from_folder_id FROM pending_actions a
    JOIN pending_action_messages m ON m.action_id = a.action_id
    WHERE a.account_id = ? AND a.state IN (${ACTIVE_SQL}) ORDER BY a.seq, m.ord`, [accountId]);
  if (rows.length === 0) return;
  const roles = folderRoles(db, accountId);
  const known = new Set(db.selectArrays('SELECT folder_id FROM folders WHERE account_id = ?', [accountId]).map((r) => String(r[0])));
  const byMessage = new Map<string, Intent[]>();
  for (const [mid, kind, value, target, also, from] of rows) {
    if (target !== null && !known.has(String(target))) continue; // move target gone at the provider: provider truth
    const list = byMessage.get(String(mid)) ?? [];
    list.push({
      kind: String(kind) as MailActionKind, value: value === null ? null : value === 1, targetFolderId: target === null ? null : String(target),
      alsoFolderIds: folderIdsOf(also).filter((f) => known.has(f)), fromFolderId: from === null ? null : String(from),
    });
    byMessage.set(String(mid), list);
  }
  for (const [mid, intents] of byMessage) {
    const base = baseOf(db, accountId, mid);
    if (!base) continue; // gone at the provider: provider truth wins (the action is settled by reconcileTx)
    const projected = intents.reduce((s, a) => applyIntent(s, a, roles), base.state);
    if (sameState(projected, base.state)) continue;
    const moved = projected.folders.join('\n') !== base.state.folders.join('\n');
    run(db, 'INSERT INTO message_overlay (message, seen, flagged, has_locations) VALUES (?, ?, ?, ?)',
      [base.id, projected.seen ? 1 : 0, projected.flagged ? 1 : 0, moved ? 1 : 0]);
    if (moved) for (const f of projected.folders) run(db, 'INSERT INTO overlay_locations (message, folder_id) VALUES (?, ?)', [base.id, f]);
  }
}

export interface ReconcileResult {
  reconciled: number;
}

/**
 * Settles ACCEPTED actions against the provider base after a sync page or an outbox change, then recomputes the
 * projection. An ACCEPTED action is RECONCILED when the base already shows its desired state for every message that
 * still exists, or when none of its messages exists any more (a move/delete conflict resolves to provider truth;
 * the deleted row stays gone because the sync engine dropped it). It waits while an earlier active action of the
 * account touches one of its messages (its result is not final yet). Actions not yet accepted are never settled
 * here: the backend answers them (404/409 → CONFLICT, rolled back visibly with a retry option).
 */
export function reconcileTx(db: SqlDb, accountId: string, now: string): ReconcileResult {
  const out: ReconcileResult = { reconciled: 0 };
  const roles = folderRoles(db, accountId);
  const active = db.selectArrays(`SELECT ${ACTION_COLS} FROM pending_actions WHERE account_id = ? AND state IN (${ACTIVE_SQL}) ORDER BY seq`, [accountId])
    .map((r) => toAction(db, r));
  const touched = new Set<string>();
  for (const a of active) {
    const blocked = a.messageIds.some((m) => touched.has(m));
    a.messageIds.forEach((m) => touched.add(m));
    if (a.state !== 'ACCEPTED' || blocked || a.messageIds.length === 0) continue;
    const live = a.messageIds.map((m) => baseOf(db, accountId, m)).filter((b): b is BaseRow => b !== null);
    if (live.every((b) => sameState(applyIntent(b.state, a, roles), b.state))) {
      dropReconciled(db, a, now);
      out.reconciled++;
    }
  }
  recomputeOverlay(db, accountId);
  return out;
}

/**
 * How long the base may take to show what the provider confirmed (P22.34) [PROPOSED]: the server writes the operation
 * before its next delta run brings the change into the feed.
 */
export const CONFIRMED_GRACE_MS = 30_000;

/**
 * Drops the confirmed actions that a complete read of the feed, begun at `readFrom`, did not show although it began
 * `CONFIRMED_GRACE_MS` after their confirmation: something later replaced them (another device's intent wins).
 */
export function dropConfirmedTx(db: SqlDb, accountId: string, readFrom: string, now: string): number {
  const before = new Date(Date.parse(readFrom) - CONFIRMED_GRACE_MS).toISOString();
  const rows = db.selectArrays(`SELECT ${ACTION_COLS} FROM pending_actions
    WHERE account_id = ? AND state = 'ACCEPTED' AND confirmed_at <= ? ORDER BY seq`, [accountId, before]).map((r) => toAction(db, r));
  if (rows.length === 0) return 0;
  for (const a of rows) dropReconciled(db, a, now);
  reconcileTx(db, accountId, now);
  return rows.length;
}

/** The attempts of a claimed action without the send its claim counted. */
function withoutThisSend(a: LocalAction): number {
  return Math.max(0, a.attempts - 1);
}

/**
 * After a crash, an action left IN_FLIGHT may or may not have reached the backend: resend it with the same key. It is
 * due at once (no not_before): the wall clock at open need not match the dispatcher's clock, and a not_before taken
 * from it could hold the resend back until that clock catches up. The send had no answer, so it does not count.
 */
export function recoverInFlightTx(db: SqlDb, now: string): number {
  const rows = db.selectArrays(`SELECT ${ACTION_COLS} FROM pending_actions WHERE state = 'IN_FLIGHT'`).map((r) => toAction(db, r));
  for (const a of rows) setState(db, a, 'RETRY_WAIT', now, { not_before: null, error_code: 'network', attempts: withoutThisSend(a) });
  return rows.length;
}

/**
 * Claims the next sendable action of every account (per-account order): the account's oldest action in a blocking
 * state, if it is QUEUED or a RETRY_WAIT that is due. An account whose head is IN_FLIGHT or still waiting sends
 * nothing; ACCEPTED actions do not hold back later ones. The claimed action is IN_FLIGHT with one more attempt.
 */
export function claimNextTx(db: SqlDb, now: string): LocalAction[] {
  const heads = db.selectArrays(`SELECT ${ACTION_COLS} FROM pending_actions a WHERE a.state IN (${BLOCKING_SQL})
    AND a.seq = (SELECT min(b.seq) FROM pending_actions b WHERE b.account_id = a.account_id AND b.state IN (${BLOCKING_SQL}))
    ORDER BY a.account_id`).map((r) => toAction(db, r));
  const claimed: LocalAction[] = [];
  for (let a of heads) {
    if (a.state === 'IN_FLIGHT' || a.state === 'CREATED') continue;
    if (a.state === 'RETRY_WAIT') {
      if (a.notBefore !== null && a.notBefore > now) continue;
      setState(db, a, 'QUEUED', now);
      a = { ...a, state: 'QUEUED' };
    }
    setState(db, a, 'IN_FLIGHT', now, { attempts: a.attempts + 1, not_before: null });
    claimed.push(readAction(db, a.actionId) as LocalAction);
  }
  return claimed;
}

/**
 * The connection is back, or the user asked: the waiting actions of an account are due at once (P22.34), but none before
 * the time the server asked it to wait for (P22.39). Returns how many are due now.
 */
export function wakeActionsTx(db: SqlDb, accountId: string, now: string): number {
  run(db, `UPDATE pending_actions SET not_before = pause_until
    WHERE account_id = ? AND state = 'RETRY_WAIT' AND pause_until > ? AND not_before > pause_until`, [accountId, now]);
  const waits = "account_id = ? AND state = 'RETRY_WAIT' AND not_before > ? AND (pause_until IS NULL OR pause_until <= ?)";
  const n = Number(db.selectValue(`SELECT count(*) FROM pending_actions WHERE ${waits}`, [accountId, now, now]));
  if (n > 0) run(db, `UPDATE pending_actions SET not_before = NULL WHERE ${waits}`, [accountId, now, now]);
  return n;
}

/**
 * The error code of a try the backend recorded nothing of: it never left the device (no network, or no session token;
 * P20.24), or it was refused with 429 (P20.25). A waiting action has it only while that is true of every try, so its
 * undo can simply drop it.
 */
export const NOT_SENT = 'not_sent';

/** What the dispatcher learned about an action. */
export type ActionOutcome =
  | { type: 'operation'; operation: Operation }
  /**
   * `uncounted`: nothing proves the backend handled the send, so it gives its attempt back (P20.01). `pauseUntil`: the server
   * asked for no request before then (Retry-After, 429); a part of the wait until `notBefore`.
   */
  | { type: 'retry'; notBefore: string; code: string; uncounted?: boolean; pauseUntil?: string }
  | { type: 'conflict'; code: string }
  | { type: 'failed'; code: string }
  | { type: 'unknown_outcome'; code: string };

/**
 * Applies an outcome to an IN_FLIGHT action (the response of its send) or an ACCEPTED one (an operation poll), then
 * reconciles the account. A confirmed action keeps its overlay until the base shows it (P22.34): the page of the feed being
 * read may be older than the confirmation, and the message would jump back. An outcome for an action in any other state is stale and ignored (returns null).
 */
export function settleActionTx(db: SqlDb, actionId: string, o: ActionOutcome, now: string): LocalAction | null {
  const a = readAction(db, actionId);
  if (!a) return null;
  const fromSend = a.state === 'IN_FLIGHT';
  if (!fromSend && !(a.state === 'ACCEPTED' && o.type === 'operation')) return null;
  if (o.type === 'operation') {
    const op = o.operation;
    if (fromSend) setState(db, a, 'ACCEPTED', now, { operation_id: op.operation_id, error_code: null });
    const accepted = readAction(db, actionId) as LocalAction;
    switch (op.status) {
      case 'accepted':
        break;
      case 'reconciled':
        // reconcileTx below drops it when the base shows it, dropConfirmedTx when the feed never does
        if (accepted.confirmedAt === null) run(db, 'UPDATE pending_actions SET confirmed_at = ?, updated_at = ? WHERE action_id = ?', [now, now, actionId]);
        break;
      case 'conflict':
        setState(db, accepted, 'CONFLICT', now, { error_code: 'conflict' });
        break;
      case 'failed':
        setState(db, accepted, 'FAILED', now, { error_code: 'failed' });
        break;
      case 'unknown_outcome':
        setState(db, accepted, 'UNKNOWN_OUTCOME', now, { error_code: 'unknown_outcome' });
        break;
    }
  } else if (o.type === 'retry') {
    // the claim kept the code of the try before: none, or NOT_SENT, or one that may have reached the backend
    const code = o.code === NOT_SENT ? a.errorCode ?? NOT_SENT : o.code;
    setState(db, a, 'RETRY_WAIT', now, { not_before: o.notBefore, pause_until: o.pauseUntil ?? null, error_code: code, attempts: o.uncounted ? withoutThisSend(a) : a.attempts });
  } else {
    const to: LocalActionState = o.type === 'conflict' ? 'CONFLICT' : o.type === 'failed' ? 'FAILED' : 'UNKNOWN_OUTCOME';
    setState(db, a, to, now, { error_code: o.code, not_before: null });
  }
  reconcileTx(db, a.accountId, now);
  return readAction(db, actionId);
}

/**
 * The user's retry of a rolled-back action: back to QUEUED at the end of its account's queue (a new explicit
 * intent), with a fresh idempotency key (the old key would replay the old result) and its attempts reset.
 */
export function retryActionTx(db: SqlDb, actionId: string, now: string): LocalAction {
  const a = readAction(db, actionId);
  if (!a) throw new OutboxError('unknown action');
  if (!ROLLED_BACK_STATES.includes(a.state)) throw new OutboxError(`cannot retry an action in state ${a.state}`);
  const seq = Number(db.selectValue('SELECT max(seq) + 1 FROM pending_actions WHERE account_id = ?', [a.accountId]));
  const round = Number(/\.r(\d+)$/.exec(a.idempotencyKey)?.[1] ?? 0) + 1;
  setState(db, a, 'QUEUED', now, {
    seq, idempotency_key: `${a.actionId}.r${round}`, attempts: 0, not_before: null, operation_id: null, confirmed_at: null, error_code: null,
  });
  recomputeOverlay(db, a.accountId);
  return readAction(db, actionId) as LocalAction;
}

/** Removes a rolled-back action the user dismissed (its overlay is already gone). */
export function dismissActionTx(db: SqlDb, actionId: string): void {
  const a = readAction(db, actionId);
  if (!a) return;
  if (!ROLLED_BACK_STATES.includes(a.state)) throw new OutboxError(`cannot dismiss an action in state ${a.state}`);
  run(db, 'DELETE FROM pending_actions WHERE action_id = ?', [actionId]);
}

/** States in which no answer is expected: the user's undo takes the action out of the outbox (P11.06; `maybeApplied`). */
export const CANCELLABLE_STATES: readonly LocalActionState[] = ['CREATED', 'QUEUED', 'RETRY_WAIT'];

/**
 * Whether the provider may have applied an action, or a part of it, although the outbox still has it as waiting or
 * rolled back. Its undo cannot just drop it. The backend records an action before it answers, so this holds when
 *   - it was sent and no usable answer came (P20.24): RETRY_WAIT, unless no try was recorded (`NOT_SENT`), or
 *     FAILED after the last of such tries;
 *   - the backend took it and its operation failed (P20.21): `failed` keeps what was applied;
 *   - the user retried it (P20.21): it has a new key, and the first round's operation is no longer known.
 */
export const maybeApplied = (a: LocalAction): boolean =>
  a.idempotencyKey !== a.actionId || (a.state === 'RETRY_WAIT' && a.errorCode !== NOT_SENT)
  || (ROLLED_BACK_STATES.includes(a.state) && (a.operationId !== null || a.errorCode === 'retries_exhausted'));

/** A message's state as the user saw it right before an action (the undo target, P11.06). */
export interface PriorState {
  messageId: string;
  seen: boolean;
  flagged: boolean;
  folderIds: string[];
}

/** The user's undo of one queued action: what it did and the state each of its messages had before. */
export interface UndoRequest {
  actionId: string;
  accountId: string;
  kind: MailActionKind;
  /** move: where it went. */
  targetFolderId?: string;
  prior: PriorState[];
}

export type UndoOutcome = 'cancelled' | 'dismissed' | 'compensated';

/** Removes an action that waits to be sent (or sent again) and recomputes the projection. */
export function cancelActionTx(db: SqlDb, actionId: string): void {
  const a = readAction(db, actionId);
  if (!a) return;
  if (!CANCELLABLE_STATES.includes(a.state)) throw new OutboxError(`cannot cancel an action in state ${a.state}`);
  run(db, 'DELETE FROM pending_actions WHERE action_id = ?', [actionId]);
  recomputeOverlay(db, a.accountId);
}

/**
 * The desired-state actions that bring the messages of an action that already left the device (IN_FLIGHT, ACCEPTED
 * or reconciled) back to the state the user saw before it: set_read / set_flagged restore each message's previous
 * value; archive / trash / move move each message back to its previous provider inbox folder, else its first previous
 * folder other than Gmail's All Mail. On JMAP a move replaces the whole set of folders, so it also names the others the
 * message had (P20.26); an IMAP move has one target. On Gmail a move added a label: the move back leaves it again, for the
 * messages that did not have it before (P22.33); `labelStays` are those where that is not possible. Messages that no
 * longer exist, or had no folder, are left alone. Pure over the local base; the caller enqueues the result.
 */
export function compensationFor(db: SqlDb, u: Omit<UndoRequest, 'actionId'>): { actions: NewAction[]; labelStays: string[] } {
  const known = new Set(db.selectArrays('SELECT folder_id FROM folders WHERE account_id = ?', [u.accountId]).map((r) => String(r[0])));
  const roles = folderRoles(db, u.accountId);
  const sets = db.selectValue('SELECT protocol FROM accounts WHERE account_id = ?', [u.accountId]) === 'jmap';
  const added = addedLabel(db, u, roles);
  const labelStays: string[] = [];
  const live = u.prior.filter((p) => db.selectValue('SELECT 1 FROM messages WHERE message_id = ? AND account_id = ?', [p.messageId, u.accountId]) !== undefined);
  const groups = new Map<string, string[]>();
  const add = (key: string, id: string) => groups.set(key, [...(groups.get(key) ?? []), id]);
  for (const p of live) {
    if (u.kind === 'set_read') add(String(p.seen), p.messageId);
    else if (u.kind === 'set_flagged') add(String(p.flagged), p.messageId);
    else {
      const folders = p.folderIds.filter((f) => known.has(f));
      const home = folders.find((f) => roles.inbox.has(f)) ?? [...folders].sort((a, b) =>
        Number(a === roles.all) - Number(b === roles.all) || (a < b ? -1 : 1))[0];
      if (home === undefined) continue;
      const others = sets ? [...new Set(folders)].filter((f) => f !== home).sort().slice(0, MAX_ALSO_FOLDERS) : [];
      // Trash and Spam take every label along
      const leaves = added !== null && !p.folderIds.includes(added.folderId) && !roles.alone.has(home) ? added : null;
      if (leaves?.stays) labelStays.push(p.messageId);
      add(JSON.stringify([leaves === null || leaves.stays ? null : leaves.folderId, home, ...others]), p.messageId);
    }
  }
  const out: NewAction[] = [];
  for (const [key, ids] of groups) {
    for (let i = 0; i < ids.length; i += MAX_ACTION_MESSAGES) {
      const messageIds = ids.slice(i, i + MAX_ACTION_MESSAGES);
      if (u.kind === 'set_read' || u.kind === 'set_flagged') {
        out.push({ accountId: u.accountId, kind: u.kind, messageIds, value: key === 'true' });
        continue;
      }
      const [from, targetFolderId, ...alsoFolderIds] = JSON.parse(key) as [string | null, string, ...string[]];
      out.push({
        accountId: u.accountId, kind: 'move', messageIds, targetFolderId,
        ...(alsoFolderIds.length === 0 ? {} : { alsoFolderIds }), ...(from === null ? {} : { fromFolderId: from }),
      });
    }
  }
  return { actions: out, labelStays };
}

/** What Gmail shows as a folder but no move takes away: All Mail, and what follows a message's own state. */
const NOT_TAKEN = ['all', 'drafts', 'sent', 'flagged'];

/**
 * The label a move added, in an account whose folders are labels. It is taken away by a move to All Mail (ADR-0031), so it
 * `stays` where All Mail is hidden from the app. A message that went to INBOX, Trash or Spam leaves it with any move.
 */
function addedLabel(db: SqlDb, u: Omit<UndoRequest, 'actionId'>, roles: FolderRoles): { folderId: string; stays: boolean } | null {
  const folderId = u.kind === 'move' ? u.targetFolderId : undefined;
  if (folderId === undefined || roles.inbox.has(folderId) || roles.alone.has(folderId) || !foldersAreLabels(db, u.accountId)) return null;
  const role = db.selectArrays('SELECT role FROM folders WHERE folder_id = ? AND account_id = ?', [folderId, u.accountId])[0];
  if (role === undefined) return null; // the label is gone, and with it every copy there
  const allMail = db.selectValue("SELECT 1 FROM folders WHERE account_id = ? AND role = 'all' LIMIT 1", [u.accountId]);
  return { folderId, stays: allMail === undefined || NOT_TAKEN.includes(String(role[0])) };
}

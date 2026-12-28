// SPDX-License-Identifier: AGPL-3.0-only
// Optimistic mail actions (P11.06, docs/product/ux.md "Mail actions and undo", blueprint §8.4). Archive, delete (to
// the provider's Trash), move, star and read are human, desired-state actions (I-08):
//   - the UI shows the result at once (≤ 50 ms: rows leave the list, flags flip) from its own optimistic layer, before
//     the store Worker answers; the store then commits each action and its projection in one local transaction and
//     the outbox sends it later (sync/outbox.ts) — nothing here waits for the network;
//   - a batch is split per mailbox and into chunks of at most MAX_ACTION_MESSAGES messages (the request contract's
//     limit); every chunk commits on its own, so a batch can partly succeed and the result says which part did not;
//   - undo cancels an action the backend has no record of; one already sent is restored by new desired-state actions
//     (LocalStore.undoAction); the result counts only messages that really were cancelled or restored (P20.09),
//     and an action that failed at the provider (P20.21) or whose answer was lost (P20.24) is restored too: it, or a
//     part of it, may be done;
//   - the mark-read preference decides whether opening a message marks it read: at once, after a short delay, or never.
import type { MailActionKind } from '../../generated/api';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import type { MailboxFolder } from '../../store/mailboxes';
import type { SearchQuery } from '../../store/search';
import { MAX_ACTION_MESSAGES, type PriorState, applyIntent, rolesOf } from '../../store/outboxApply';

/** What the user asked for (one desired state; never a toggle). */
export interface ActionRequest {
  kind: MailActionKind;
  /** set_read / set_flagged: the desired value. */
  value?: boolean;
  /** move: the destination folder (it belongs to one mailbox). */
  targetFolderId?: string;
  /** move: the mailbox of the destination folder. */
  targetAccountId?: string;
  /** move: the user reported spam (true) or took it back (false); only the words differ from any other move. */
  spam?: boolean;
}

/** The label of an action in the UI and its result text. */
export type ActionLabel = 'archive' | 'trash' | 'move' | 'read' | 'unread' | 'star' | 'unstar' | 'spam' | 'notSpam';

export function actionLabel(r: ActionRequest): ActionLabel {
  switch (r.kind) {
    case 'set_read':
      return r.value ? 'read' : 'unread';
    case 'set_flagged':
      return r.value ? 'star' : 'unstar';
    case 'move':
      return r.spam === undefined ? 'move' : r.spam ? 'spam' : 'notSpam';
    default:
      return r.kind;
  }
}

export interface ActionChunk {
  accountId: string;
  messages: StoredMessage[];
}

/** Splits a selection per mailbox (first-seen order) and into chunks of at most `max` messages; duplicates dropped. */
export function splitBatch(messages: readonly StoredMessage[], max: number = MAX_ACTION_MESSAGES): ActionChunk[] {
  const byAccount = new Map<string, StoredMessage[]>();
  const seen = new Set<string>();
  for (const m of messages) {
    if (seen.has(m.messageId)) continue;
    seen.add(m.messageId);
    byAccount.set(m.accountId, [...(byAccount.get(m.accountId) ?? []), m]);
  }
  const out: ActionChunk[] = [];
  for (const [accountId, list] of byAccount) {
    for (let i = 0; i < list.length; i += max) out.push({ accountId, messages: list.slice(i, i + max) });
  }
  return out;
}

export type FailReason = 'gone' | 'other_mailbox' | 'error';

/** One committed chunk: its outbox action and the state its messages had before (for undo). */
export interface QueuedChunk {
  actionId: string;
  accountId: string;
  messageIds: string[];
  prior: PriorState[];
}

export interface BatchResult {
  request: ActionRequest;
  total: number;
  queued: QueuedChunk[];
  failed: { accountId: string; messageIds: string[]; reason: FailReason }[];
}

export const doneCount = (r: BatchResult) => r.queued.reduce((n, c) => n + c.messageIds.length, 0);
export const failedCount = (r: BatchResult) => r.failed.reduce((n, c) => n + c.messageIds.length, 0);

const priorOf = (m: StoredMessage): PriorState =>
  ({ messageId: m.messageId, seen: m.flags.seen, flagged: m.flags.flagged, folderIds: [...m.folderIds] });

/** Reason of a refused chunk, from the store's error text (outbox validation). */
function reasonOf(e: unknown): FailReason {
  const text = e instanceof Error ? e.message : String(e);
  return /unknown message|unknown target folder/.test(text) ? 'gone' : 'error';
}

/**
 * Commits a batch chunk by chunk. A chunk the store refuses (a message that sync removed meanwhile, a folder gone)
 * fails alone; when one message of a chunk is gone, the rest of the chunk is retried without it once, so the result
 * names exactly the messages that could not change. A move only applies to the mailbox that owns the folder.
 */
export async function runBatch(store: MailStoreCaller, request: ActionRequest, messages: readonly StoredMessage[],
  newId: () => string = () => crypto.randomUUID()): Promise<BatchResult> {
  const chunks = splitBatch(messages);
  const result: BatchResult = { request, total: chunks.reduce((n, c) => n + c.messages.length, 0), queued: [], failed: [] };
  for (const chunk of chunks) {
    if (request.kind === 'move' && chunk.accountId !== request.targetAccountId) {
      result.failed.push({ accountId: chunk.accountId, messageIds: chunk.messages.map((m) => m.messageId), reason: 'other_mailbox' });
      continue;
    }
    await commitChunk(store, request, chunk.accountId, chunk.messages, newId, result, true);
  }
  return result;
}

async function commitChunk(store: MailStoreCaller, request: ActionRequest, accountId: string, messages: StoredMessage[],
  newId: () => string, result: BatchResult, split: boolean): Promise<void> {
  const actionId = newId();
  const messageIds = messages.map((m) => m.messageId);
  try {
    await store.call('enqueueAction', {
      actionId, accountId, kind: request.kind, messageIds,
      ...(request.value === undefined ? {} : { value: request.value }),
      ...(request.targetFolderId === undefined ? {} : { targetFolderId: request.targetFolderId }),
    });
    result.queued.push({ actionId, accountId, messageIds, prior: messages.map(priorOf) });
  } catch (e) {
    const reason = reasonOf(e);
    if (!split || reason !== 'gone' || messages.length === 1) {
      result.failed.push({ accountId, messageIds, reason });
      return;
    }
    // find the messages that are gone: commit the chunk again one message at a time
    for (const m of messages) await commitChunk(store, request, accountId, [m], newId, result, false);
  }
}

/** What an undo did: messages cancelled or restored, and the ones still where the action put them. */
export interface UndoResult {
  undone: number;
  notUndone: number;
  /** Those of `undone` that already left the device: their way back is queued, the provider has not moved them yet. */
  movingBack: number;
  /** The messages not undone, per mailbox. */
  left: { accountId: string; count: number }[];
  /** Those of `movingBack` that keep the label the move gave them: it cannot be taken away (P22.33). */
  labelStays?: number;
}

/**
 * Undoes every committed chunk of a batch, newest first. Only what the store reports counts as undone: an action that
 * was cancelled or dismissed (never one the provider may have done, P20.21, P20.24), or the messages its compensating
 * actions name. A message the sync has replaced since is
 * not restored (ADR-0031), and a chunk whose undo fails does not hide the others.
 */
export async function undoBatch(store: MailStoreCaller, r: BatchResult): Promise<UndoResult> {
  const moves = r.request.kind !== 'set_read' && r.request.kind !== 'set_flagged';
  let undone = 0;
  let movingBack = 0;
  let labelled = 0;
  const left = new Map<string, number>();
  for (const c of [...r.queued].reverse()) {
    let restored = 0;
    try {
      const { outcome, actions, labelStays } = await store.call('undoAction', {
        actionId: c.actionId, accountId: c.accountId, kind: r.request.kind, prior: c.prior,
        ...(r.request.targetFolderId === undefined ? {} : { targetFolderId: r.request.targetFolderId }),
      });
      restored = outcome === 'compensated' ? new Set(actions.flatMap((a) => a.messageIds)).size : c.messageIds.length;
      if (moves && outcome === 'compensated') movingBack += restored;
      labelled += labelStays?.length ?? 0;
    } catch {
      // nothing of this chunk was undone
    }
    undone += restored;
    const rest = c.messageIds.length - restored;
    if (rest > 0) left.set(c.accountId, (left.get(c.accountId) ?? 0) + rest);
  }
  return {
    undone,
    notUndone: [...left.values()].reduce((n, c) => n + c, 0),
    movingBack,
    left: [...left].map(([accountId, count]) => ({ accountId, count })),
    ...(labelled === 0 ? {} : { labelStays: labelled }),
  };
}

/** The roles of one mailbox's folders. */
const rolesIn = (own: readonly MailboxFolder[]) => rolesOf(own, own.some((f) => f.labels === true));

/** The folder the action put the messages of a mailbox in (archive: Archive, else Gmail's All Mail); none for a flag. */
export function destinationFolder(r: ActionRequest, accountId: string, folders: readonly MailboxFolder[]): MailboxFolder | undefined {
  const own = folders.filter((f) => f.accountId === accountId);
  switch (r.kind) {
    case 'trash':
      return own.find((f) => f.role === 'trash');
    case 'archive':
      return own.find((f) => f.role === 'archive') ?? own.find((f) => f.folderId === rolesIn(own).all);
    case 'move':
      return own.find((f) => f.folderId === r.targetFolderId);
    default:
      return undefined;
  }
}

/**
 * Whether the action takes its messages out of the list on screen: archive and delete always do (a list never shows
 * Archive or Trash mixed into an inbox view; in those folders the row is replaced once the store answers); a move does
 * unless the list is the destination folder itself; flag changes never do. `folder` is the listed one (`null`: a view
 * over several). In a folder of a Gmail account a row leaves only when the message loses that label (ADR-0031): archive
 * and a move elsewhere empty INBOX and keep the row in every other label and in All Mail.
 */
export function leavesList(r: ActionRequest, folder: { accountId: string; folderId: string } | null, folders: readonly MailboxFolder[] = []): boolean {
  if (r.kind === 'set_read' || r.kind === 'set_flagged') return false;
  const folderId = folder?.folderId ?? null;
  if (folderId !== null) {
    const roles = rolesIn(folders.filter((f) => f.accountId === folder?.accountId));
    if (roles.all !== null) {
      const listed = { seen: false, flagged: false, folders: roles.alone.has(folderId) ? [folderId] : [folderId, roles.all] };
      return !applyIntent(listed, intentOf(r), roles).folders.includes(folderId);
    }
  }
  if (r.kind === 'archive' || r.kind === 'trash') return true;
  return r.targetFolderId !== folderId;
}

/**
 * The same for the results of a search (P22.32): a row leaves only when its message no longer fits the search. A search in
 * one folder is that folder's list; any other holds mail of every folder, Spam and Trash only when they were asked for.
 */
export function leavesSearch(r: ActionRequest, query: Pick<SearchQuery, 'accountId' | 'folderId' | 'includeJunkTrash'>, folders: readonly MailboxFolder[]): boolean {
  if (query.folderId !== undefined && query.accountId !== undefined) return leavesList(r, { accountId: query.accountId, folderId: query.folderId }, folders);
  if (query.includeJunkTrash) return false;
  const role = folders.find((f) => f.folderId === r.targetFolderId)?.role;
  return r.kind === 'trash' || (r.kind === 'move' && (role === 'trash' || role === 'junk'));
}

/**
 * Whether the action takes this message out of Starred or Sent (P22.03). It depends on the message: its folders after the
 * action are those of its own mailbox, where they may be labels. The rules are those of the views (store/importance.ts).
 */
export function leavesView(r: ActionRequest, view: 'starred' | 'sent', m: StoredMessage, folders: readonly MailboxFolder[]): boolean {
  const own = folders.filter((f) => f.accountId === m.accountId);
  // a folder of another mailbox: the message does not move (runBatch)
  if (r.kind === 'move' && !own.some((f) => f.folderId === r.targetFolderId)) return false;
  const roles = rolesIn(own);
  const then = applyIntent({ seen: m.flags.seen, flagged: m.flags.flagged, folders: [...m.folderIds] }, intentOf(r), roles);
  if (view === 'sent') return !own.some((f) => f.role === 'sent' && then.folders.includes(f.folderId));
  return !then.flagged || then.folders.length === 0 || then.folders.some((id) => roles.alone.has(id));
}

const intentOf = (r: ActionRequest) => ({ kind: r.kind, value: r.value ?? null, targetFolderId: r.targetFolderId ?? null });

/**
 * The messages an archive, a delete or a move would take somewhere else (P22.17): Delete in Trash and Archive in Archive change
 * nothing, so they are not offered and never reported as done. Nor is Archive in a mailbox without a folder to archive to:
 * the server refuses it there (P23.06). Before the folders are known every message counts.
 */
export function movedBy(r: ActionRequest, targets: readonly StoredMessage[], folders: readonly MailboxFolder[]): StoredMessage[] {
  const roles = new Map<string, ReturnType<typeof rolesIn> | null>();
  return targets.filter((m) => {
    let own = roles.get(m.accountId);
    if (own === undefined) {
      const list = folders.filter((f) => f.accountId === m.accountId);
      own = list.length === 0 ? null : rolesIn(list);
      roles.set(m.accountId, own);
    }
    if (own === null) return true;
    if (r.kind === 'archive' && own.archive === null && own.all === null) return false;
    return foldersAfter(r, m, own).join('\n') !== [...m.folderIds].sort().join('\n');
  });
}

const foldersAfter = (r: ActionRequest, m: StoredMessage, roles: ReturnType<typeof rolesIn>): string[] =>
  applyIntent({ seen: false, flagged: false, folders: [...m.folderIds].sort() }, intentOf(r), roles).folders;

/** A draft at the provider: nobody sent it, so it is not answered, reported as spam or waited for (P22.32). */
export const isDraft = (m: StoredMessage, folders: readonly MailboxFolder[]): boolean =>
  m.flags.draft || folders.some((f) => f.role === 'drafts' && f.accountId === m.accountId && m.folderIds.includes(f.folderId));

/** What a label account's own state shows as folders: a star, a draft and a sent mail are not made by a move (P22.32). */
const STATE_ROLES: readonly MailboxFolder['role'][] = ['flagged', 'drafts', 'sent'];

/** The folders a move of `targets` can go to: those of their one mailbox where it would change something. */
export function moveTargets(targets: readonly StoredMessage[], folders: readonly MailboxFolder[]): MailboxFolder[] {
  const accountId = targets[0]?.accountId;
  if (targets.some((m) => m.accountId !== accountId)) return [];
  const own = folders.filter((f) => f.accountId === accountId);
  return own.filter((f) => !(f.labels === true && STATE_ROLES.includes(f.role)) && movedBy({ kind: 'move', targetFolderId: f.folderId }, targets, own).length > 0);
}

/**
 * "Report spam" (P21.02): a move to the Spam folder of the targets' one mailbox, for targets outside it; "Not spam": a
 * move to its inbox, for targets that are all in Spam. Null = neither is offered, nor for a draft. Nothing tells the provider's filter.
 */
export function spamRequest(targets: readonly StoredMessage[], folders: readonly MailboxFolder[]): ActionRequest | null {
  const accountId = targets[0]?.accountId;
  if (accountId === undefined || targets.some((m) => m.accountId !== accountId || isDraft(m, folders))) return null;
  const folderOf = (role: MailboxFolder['role']) => folders.find((f) => f.accountId === accountId && f.role === role)?.folderId;
  const junk = folderOf('junk');
  if (junk === undefined) return null;
  const inJunk = targets.filter((m) => m.folderIds.includes(junk)).length;
  if (inJunk === 0) return { kind: 'move', targetFolderId: junk, targetAccountId: accountId, spam: true };
  const inbox = folderOf('inbox');
  return inJunk === targets.length && inbox !== undefined
    ? { kind: 'move', targetFolderId: inbox, targetAccountId: accountId, spam: false } : null;
}

/** The row that opens when the open one leaves `rows` (newest first): the next older one that stays, else the newer one. */
export function nextOpen(rows: readonly StoredMessage[], openId: string, leaving: ReadonlySet<string>): StoredMessage | null {
  const at = rows.findIndex((m) => m.messageId === openId);
  if (at === -1) return null;
  const stays = (m: StoredMessage) => m.messageId !== openId && !leaving.has(m.messageId);
  return rows.slice(at + 1).find(stays) ?? rows.slice(0, at).reverse().find(stays) ?? null;
}

/** What the open message shows right after an action it stays open for, before the store's projection arrives. */
export function optimisticState(m: StoredMessage, r: ActionRequest, folders: readonly MailboxFolder[]): StoredMessage {
  if (r.kind === 'set_read') return { ...m, flags: { ...m.flags, seen: r.value === true }, pending: true };
  if (r.kind === 'set_flagged') return { ...m, flags: { ...m.flags, flagged: r.value === true }, pending: true };
  const own = folders.filter((f) => f.accountId === m.accountId);
  return own.length === 0 ? m : { ...m, folderIds: foldersAfter(r, m, rolesIn(own)), pending: true };
}

/** Mark-read preference (a local user setting, sealed in the store). */
export type MarkReadPreference = 'open' | 'delay' | 'manual';
export const MARK_READ_PREFERENCES: readonly MarkReadPreference[] = ['open', 'delay', 'manual'];
export const MARK_READ_SETTING = 'mail.markRead';
export const DEFAULT_MARK_READ: MarkReadPreference = 'open';
export const MARK_READ_DELAY_MS = 3000;

export function markReadPreference(v: unknown): MarkReadPreference {
  return MARK_READ_PREFERENCES.find((p) => p === v) ?? DEFAULT_MARK_READ;
}

/** The delay before an opened unread message is marked read; null = never (manual). */
export function markReadDelay(pref: MarkReadPreference, delayMs: number = MARK_READ_DELAY_MS): number | null {
  return pref === 'open' ? 0 : pref === 'delay' ? delayMs : null;
}

// SPDX-License-Identifier: AGPL-3.0-only
// Optimistic mail actions (P11.06, docs/product/ux.md "Mail actions and undo", blueprint §8.4). Archive, delete (to
// the provider's Trash), move, star and read are human, desired-state actions (I-08):
//   - the UI shows the result at once (≤ 50 ms: rows leave the list, flags flip) from its own optimistic layer, before
//     the store Worker answers; the store then commits each action and its projection in one local transaction and
//     the outbox sends it later (sync/outbox.ts) — nothing here waits for the network;
//   - a batch is split per mailbox and into chunks of at most MAX_ACTION_MESSAGES messages (the request contract's
//     limit); every chunk commits on its own, so a batch can partly succeed and the result says which part did not;
//   - undo cancels an action still on the device; one already sent is restored by new desired-state actions
//     (LocalStore.undoAction);
//   - the mark-read preference decides whether opening a message marks it read: at once, after a short delay, or never.
import type { MailActionKind } from '../../generated/api';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import { MAX_ACTION_MESSAGES, type PriorState } from '../../store/outboxApply';

/** What the user asked for (one desired state; never a toggle). */
export interface ActionRequest {
  kind: MailActionKind;
  /** set_read / set_flagged: the desired value. */
  value?: boolean;
  /** move: the destination folder (it belongs to one mailbox). */
  targetFolderId?: string;
  /** move: the mailbox of the destination folder. */
  targetAccountId?: string;
}

/** The label of an action in the UI and its result text. */
export type ActionLabel = 'archive' | 'trash' | 'move' | 'read' | 'unread' | 'star' | 'unstar';

export function actionLabel(r: ActionRequest): ActionLabel {
  switch (r.kind) {
    case 'set_read':
      return r.value ? 'read' : 'unread';
    case 'set_flagged':
      return r.value ? 'star' : 'unstar';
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

/** Undoes every committed chunk of a batch, newest first; returns how many messages were restored or cancelled. */
export async function undoBatch(store: MailStoreCaller, r: BatchResult): Promise<number> {
  let undone = 0;
  for (const c of [...r.queued].reverse()) {
    await store.call('undoAction', { actionId: c.actionId, accountId: c.accountId, kind: r.request.kind, prior: c.prior });
    undone += c.messageIds.length;
  }
  return undone;
}

/**
 * Whether the action takes its messages out of the list on screen: archive and delete always do (a list never shows
 * Archive or Trash mixed into an inbox view; in those folders the row is replaced once the store answers); a move does
 * unless the list is the destination folder itself; flag changes never do.
 */
export function leavesList(r: ActionRequest, folderId: string | null): boolean {
  if (r.kind === 'archive' || r.kind === 'trash') return true;
  if (r.kind === 'move') return r.targetFolderId !== folderId;
  return false;
}

/** The flags a row shows right after a flag action, before the store's projection arrives. */
export function optimisticFlags(m: StoredMessage, r: ActionRequest): StoredMessage {
  if (r.kind === 'set_read') return { ...m, flags: { ...m.flags, seen: r.value === true }, pending: true };
  if (r.kind === 'set_flagged') return { ...m, flags: { ...m.flags, flagged: r.value === true }, pending: true };
  return m;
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

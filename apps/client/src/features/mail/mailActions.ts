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
import type { FolderRole, MailActionKind } from '../../generated/api';
import { senderAddress } from '../../store/folderFilter';
import { groupFolders } from '../../store/folderGroups';
import { type InboxView, belongsTo, belongsToUserFolders } from '../../store/importance';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import { FOLDER_ROLE_ORDER, type FolderRef, type MailboxFolder, compareNames } from '../../store/mailboxes';
import type { SearchQuery } from '../../store/search';
import { MAX_ACTION_MESSAGES, type PriorState, applyIntent, rolesOf } from '../../store/outboxApply';

/** One folder per mailbox, by account ID. */
export type FolderTargets = Readonly<Record<string, string>>;

/** What the user asked for (one desired state; never a toggle). */
export interface ActionRequest {
  kind: MailActionKind;
  /** set_read / set_flagged: the desired value. */
  value?: boolean;
  /** move: the destination folder of each mailbox, by account ID (P24.04). A message of any other mailbox does not move. */
  targets?: FolderTargets;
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
 * names exactly the messages that could not change. A move goes to the folder of each message's own mailbox; one without a
 * target does not move.
 */
export async function runBatch(store: MailStoreCaller, request: ActionRequest, messages: readonly StoredMessage[],
  newId: () => string = () => crypto.randomUUID()): Promise<BatchResult> {
  const chunks = splitBatch(messages);
  const result: BatchResult = { request, total: chunks.reduce((n, c) => n + c.messages.length, 0), queued: [], failed: [] };
  for (const chunk of chunks) {
    if (request.kind === 'move' && request.targets?.[chunk.accountId] === undefined) {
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
  const targetFolderId = request.targets?.[accountId];
  try {
    await store.call('enqueueAction', {
      actionId, accountId, kind: request.kind, messageIds,
      ...(request.value === undefined ? {} : { value: request.value }),
      ...(targetFolderId === undefined ? {} : { targetFolderId }),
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
  /** The mailboxes where messages of `movingBack` keep the label the move gave them: it cannot be taken away (P22.33). */
  labelStays?: string[];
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
  const labelled = new Set<string>();
  const left = new Map<string, number>();
  for (const c of [...r.queued].reverse()) {
    let restored = 0;
    const targetFolderId = r.request.targets?.[c.accountId];
    try {
      const { outcome, actions, labelStays } = await store.call('undoAction', {
        actionId: c.actionId, accountId: c.accountId, kind: r.request.kind, prior: c.prior,
        ...(targetFolderId === undefined ? {} : { targetFolderId }),
      });
      restored = outcome === 'compensated' ? new Set(actions.flatMap((a) => a.messageIds)).size : c.messageIds.length;
      if (moves && outcome === 'compensated') movingBack += restored;
      if (labelStays && labelStays.length > 0) labelled.add(c.accountId);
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
    ...(labelled.size === 0 ? {} : { labelStays: [...labelled] }),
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
      return own.find((f) => f.folderId === r.targets?.[accountId]);
    default:
      return undefined;
  }
}

/**
 * What the list on screen shows: a view over the mailboxes, provider folders, one or a merged row of several (P24.03), or one of
 * the user's own folders (P25.06), where a message stays wherever its mailbox puts it but in Spam and Trash.
 */
export type ShownList = { view: InboxView } | { userFolder: string } | { folders: readonly FolderRef[] };

/**
 * Whether the action takes this message out of the list on screen (P24.05). The answer is per message, because the mailboxes
 * differ: archive takes an IMAP message out of its folder, on Gmail it keeps its label (ADR-0031). It is the projection the
 * store makes of the action (`applyIntent`), tested with the rule of the list, so no row leaves and comes back.
 */
export function leavesShown(r: ActionRequest, list: ShownList, m: StoredMessage, folders: readonly MailboxFolder[]): boolean {
  if (r.kind === 'set_read') return false;
  if (r.kind === 'set_flagged') return 'view' in list && list.view === 'starred' && r.value !== true;
  const own = folders.filter((f) => f.accountId === m.accountId);
  // no folder of its mailbox: the message does not move (runBatch)
  if (r.kind === 'move' && !own.some((f) => f.folderId === r.targets?.[m.accountId])) return false;
  const folderIds = foldersAfter(r, m, own);
  if ('view' in list) return !belongsTo(list.view, { ...m, folderIds }, own);
  if ('userFolder' in list) return !belongsToUserFolders({ ...m, folderIds }, own);
  return !list.folders.some((f) => f.accountId === m.accountId && folderIds.includes(f.folderId));
}

/**
 * The same for the results of a search (P22.32): a row leaves only when its message no longer fits the search. A search in
 * one folder is that folder's list; any other holds mail of every folder, Spam and Trash only when they were asked for.
 */
export function leavesSearch(r: ActionRequest, query: Pick<SearchQuery, 'accountId' | 'folderId' | 'includeJunkTrash'>, m: StoredMessage, folders: readonly MailboxFolder[]): boolean {
  if (query.folderId !== undefined && query.accountId !== undefined) {
    return leavesShown(r, { folders: [{ accountId: query.accountId, folderId: query.folderId }] }, m, folders);
  }
  if (query.includeJunkTrash) return false;
  return r.kind === 'trash' || (r.kind === 'move'
    && folders.some((f) => f.accountId === m.accountId && (f.role === 'trash' || f.role === 'junk') && r.targets?.[m.accountId] === f.folderId));
}

/** What the action asks for in one mailbox. */
const intentOf = (r: ActionRequest, accountId: string) => ({ kind: r.kind, value: r.value ?? null, targetFolderId: r.targets?.[accountId] ?? null });

/**
 * The messages an archive, a delete or a move would take somewhere else (P22.17): Delete in Trash and Archive in Archive change
 * nothing, so they are not offered and never reported as done. Nor is Archive in a mailbox without a folder to archive to:
 * the server refuses it there (P23.06). Before the folders are known every message counts.
 *
 * When the messages are of several mailboxes, a move also leaves one alone that is in its folder already (P24.04, case 5): on
 * JMAP it would lose its other folders because of a choice made for the rest. Two still move: one that is in Spam or Trash as
 * well, and one in the inbox of a mailbox with labels, where only the inbox goes and every other label stays.
 */
export function movedBy(r: ActionRequest, targets: readonly StoredMessage[], folders: readonly MailboxFolder[]): StoredMessage[] {
  const moves = mover(folders, new Set(targets.map((m) => m.accountId)).size > 1);
  return targets.filter((m) => moves(r, m));
}

/** Whether an archive, a delete or a move takes a message somewhere else (`several`: one of several mailboxes); the folders are looked at once per mailbox. */
function mover(folders: readonly MailboxFolder[], several: boolean): (r: ActionRequest, m: StoredMessage) => boolean {
  const roles = new Map<string, ReturnType<typeof rolesIn> | null>();
  return (r, m) => {
    let own = roles.get(m.accountId);
    if (own === undefined) {
      const list = folders.filter((f) => f.accountId === m.accountId);
      own = list.length === 0 ? null : rolesIn(list);
      roles.set(m.accountId, own);
    }
    if (own === null) return true;
    if (r.kind === 'archive' && own.archive === null && own.all === null) return false;
    const { inbox, alone, all } = own;
    const target = r.kind === 'move' ? r.targets?.[m.accountId] : undefined;
    if (several && target !== undefined && m.folderIds.includes(target)
      && !m.folderIds.some((f) => f !== target && (alone.has(f) || (all !== null && inbox.has(f))))) return false;
    return placesAfter(r, m, own).join('\n') !== [...m.folderIds].sort().join('\n');
  };
}

const placesAfter = (r: ActionRequest, m: StoredMessage, roles: ReturnType<typeof rolesIn>): string[] =>
  applyIntent({ seen: false, flagged: false, folders: [...m.folderIds].sort() }, intentOf(r, m.accountId), roles).folders;

/** The folders of a message after the action; `own`: those of its mailbox. */
export const foldersAfter = (r: ActionRequest, m: StoredMessage, own: readonly MailboxFolder[]): string[] => placesAfter(r, m, rolesIn(own));

/** A draft at the provider: nobody sent it, so it is not answered, reported as spam or waited for (P22.32). */
export const isDraft = (m: StoredMessage, folders: readonly MailboxFolder[]): boolean =>
  m.flags.draft || folders.some((f) => f.role === 'drafts' && f.accountId === m.accountId && m.folderIds.includes(f.folderId));

/** The user wrote it: it is no draft, and its From is one of `own`, the canonical addresses and aliases of the user (P26.18). */
const isSent = (m: StoredMessage, folders: readonly MailboxFolder[], own: ReadonlySet<string>): boolean => {
  const from = senderAddress(m.envelope?.sender ?? '');
  return from !== null && own.has(from) && !isDraft(m, folders);
};

/** What a label account's own state shows as folders: a star, a draft and a sent mail are not made by a move (P22.32). */
const STATE_ROLES: readonly MailboxFolder['role'][] = ['flagged', 'drafts', 'sent'];

/** One entry of the Move menu: a folder in each mailbox of the messages (P24.04). */
export interface MoveTarget {
  /** The folder ID when the messages are of one mailbox, else the key of the row (`groupFolders`) or `role:<role>`. */
  key: string;
  name: string;
  role: FolderRole | null;
  targets: FolderTargets;
  /** The mailboxes of the messages that do not have it; with one the entry is shown and cannot be chosen. */
  missing: readonly string[];
}

/** The mailboxes in their order, with the address each is called by, and how the screen calls a role. */
export interface MoveNames {
  accounts: readonly { accountId: string; address: string }[];
  roles: Partial<Record<FolderRole, string>>;
}

const NOBODY: ReadonlySet<string> = new Set();

/** The boxes every mailbox may have: `groupFolders` has no row for them. */
const MOVE_BOXES = ['inbox', 'sent', 'archive', 'junk', 'trash'] as const;

/**
 * Where a move of `targets` can go, in the order of the menu. Of one mailbox: its folders where it would change something. Of
 * several (P24.04): the rows of `groupFolders` over these mailboxes and Inbox, Sent, Archive, Spam and Trash by their role, where
 * Archive of a label account is All Mail, as in the shared Archive. One that a mailbox does not have is in the list all the
 * same and names it (`missing`): a move never works for a part of the selection by design.
 *
 * Drafts is only for drafts, and Sent only for what the user wrote (`ownAddresses`, P26.18): a received message in one of them
 * would look like one the user wrote. For a mixed selection neither is there.
 */
export function moveTargets(targets: readonly StoredMessage[], folders: readonly MailboxFolder[], names: MoveNames = { accounts: [], roles: {} }, ownAddresses: ReadonlySet<string> = NOBODY): MoveTarget[] {
  const selected = new Set(targets.map((m) => m.accountId));
  const written: Partial<Record<FolderRole, boolean>> = { drafts: targets.every((m) => isDraft(m, folders)), sent: targets.every((m) => isSent(m, folders, ownAddresses)) };
  // all of them: what is not offered still says how its mailbox names its paths (`inboxIsPrefix`)
  const own = folders.filter((f) => selected.has(f.accountId));
  const offered = (role: FolderRole | null) => role === null || written[role] !== false;
  const moves = mover(own, selected.size > 1);
  const changes = (to: FolderTargets) => targets.some((m) => moves({ kind: 'move', targets: to }, m));
  const closed = (f: MailboxFolder) => f.labels === true && STATE_ROLES.includes(f.role);
  if (selected.size <= 1) {
    return own.filter((f) => offered(f.role) && !closed(f))
      .map((f) => ({ key: f.folderId, name: f.name, role: f.role, targets: { [f.accountId]: f.folderId }, missing: [] }))
      .filter((x) => changes(x.targets));
  }
  const accounts = [...names.accounts.filter((a) => selected.has(a.accountId)),
    ...[...selected].filter((id) => !names.accounts.some((a) => a.accountId === id)).map((accountId) => ({ accountId, address: accountId }))];
  const entry = (key: string, name: string, role: FolderRole | null, to: FolderTargets): MoveTarget =>
    ({ key, name, role, targets: to, missing: accounts.flatMap((a) => (to[a.accountId] === undefined ? [a.accountId] : [])) });
  const boxes = MOVE_BOXES.filter(offered).flatMap((role) => {
    const found = accounts.flatMap(({ accountId }) =>
      (role === 'archive' ? destinationFolder({ kind: 'archive' }, accountId, own) : own.find((f) => f.accountId === accountId && f.role === role)) ?? []);
    const first = found[0];
    if (!first || found.some(closed)) return [];
    return [entry(`role:${role}`, names.roles[role] ?? first.name, role, Object.fromEntries(found.map((f) => [f.accountId, f.folderId])))];
  });
  const shut = new Set(own.filter(closed).map((f) => `${f.accountId} ${f.folderId}`));
  const rows = groupFolders(own, accounts, names.roles)
    .filter((g) => offered(g.role) && !g.members.some((m) => shut.has(`${m.accountId} ${m.folderId}`)))
    .map((g) => entry(g.key, g.name, g.role, Object.fromEntries(g.members.map((m) => [m.accountId, m.folderId]))));
  const rank = (role: FolderRole | null) => (role === null ? FOLDER_ROLE_ORDER.length : FOLDER_ROLE_ORDER.indexOf(role));
  return [...boxes, ...rows].filter((x) => x.missing.length > 0 || changes(x.targets))
    .sort((a, b) => rank(a.role) - rank(b.role) || compareNames(a.name, b.name) || (a.key < b.key ? -1 : 1));
}

/** "Report spam" or "Not spam" for a selection. */
export interface SpamOffer {
  request: ActionRequest;
  /** The mailboxes without the folder it needs: with one it is shown and cannot be chosen. */
  missing: readonly string[];
}

/**
 * "Report spam" (P21.02): a move to the Spam folder of each message's own mailbox (P24.04), for targets outside it; "Not
 * spam": a move to the inboxes, for targets that are all in Spam. Null = neither is offered: a mixed selection, a draft in
 * it, or no mailbox of it has the folder. Nothing tells the provider's filter.
 */
export function spamRequest(targets: readonly StoredMessage[], folders: readonly MailboxFolder[]): SpamOffer | null {
  if (targets.length === 0 || targets.some((m) => isDraft(m, folders))) return null;
  const junk = new Set(folders.filter((f) => f.role === 'junk').map((f) => `${f.accountId} ${f.folderId}`));
  const inJunk = targets.filter((m) => m.folderIds.some((id) => junk.has(`${m.accountId} ${id}`))).length;
  if (inJunk > 0 && inJunk < targets.length) return null;
  const spam = inJunk === 0;
  const accounts = [...new Set(targets.map((m) => m.accountId))];
  const to = accounts.flatMap((id) => {
    const f = folders.find((x) => x.accountId === id && x.role === (spam ? 'junk' : 'inbox'));
    return f ? [[id, f.folderId] as const] : [];
  });
  if (to.length === 0) return null;
  const found = Object.fromEntries(to);
  return { request: { kind: 'move', targets: found, spam }, missing: accounts.filter((id) => found[id] === undefined) };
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
  return own.length === 0 ? m : { ...m, folderIds: foldersAfter(r, m, own), pending: true };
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

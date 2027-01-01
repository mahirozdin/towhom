// SPDX-License-Identifier: AGPL-3.0-only
// The rules of a move by hand to one of the user's folders or to Primary (P26.06, docs/product/folders.md "Moving a message"): what is
// offered, what is off and why, and which rows leave. Pure; such a move changes no folder of the provider (I-07).
import type { MailSpot } from '../../store/folderMembers';
import { PRIMARY } from '../../store/folderOperations';
import { type RoleFolder, belongsTo, belongsToUserFolders } from '../../store/importance';
import type { StoredMessage } from '../../store/localStore';
import type { MailboxFolder } from '../../store/mailboxes';
import type { UserFolderView } from '../../store/userFolders';
import { isDraft } from '../mail/mailActions';

export type OwnFolder = Pick<UserFolderView, 'folderId' | 'name' | 'icon' | 'color'>;

/** Why a target is off; the texts are `folders.move.off.*`. */
export type MoveBar = 'spam' | 'trash' | 'archived' | 'notInInbox' | 'someNotInInbox';

export type Movable =
  /** These move; the others are only in the target already. */
  | { readonly state: 'on'; readonly messages: readonly StoredMessage[] }
  | { readonly state: 'off'; readonly reason: MoveBar }
  /** Not offered. */
  | { readonly state: 'none' };

export interface MoveFacts {
  /** The provider's folders. */
  readonly folders: readonly MailboxFolder[];
  /** Where the messages are, as far as it is known. */
  readonly spots: ReadonlyMap<string, MailSpot>;
}

/** Where a message is: by the store, else by its row in the list of `listed` (a folder or Primary; null = another list); null = not known. */
export function placeOf(m: StoredMessage, spots: ReadonlyMap<string, MailSpot>, listed: string | null): MailSpot | null {
  return spots.get(m.messageId) ?? (listed !== null && m.userFolders ? { primary: listed === PRIMARY, folders: m.userFolders.folders } : null);
}

/** Whether a move to `target` changes anything for a message that is there now. */
export const changesPlace = (at: MailSpot, target: string): boolean =>
  (target === PRIMARY ? !at.primary || at.folders.length > 0 : at.primary || at.folders.length !== 1 || at.folders[0] !== target);

const NONE: Movable = { state: 'none' };
const has = (m: StoredMessage, role: RoleFolder['role'], folders: readonly RoleFolder[]) =>
  folders.some((f) => f.role === role && f.accountId === m.accountId && m.folderIds.includes(f.folderId));

/** What keeps these messages out of every folder, and out of Primary, wherever they are now; null = nothing. `none`: they are no received mail. */
export function moveBars(messages: readonly StoredMessage[], folders: readonly MailboxFolder[]): { folder: MoveBar | 'none' | null; primary: MoveBar | 'none' | null } {
  const both = (bar: MoveBar | 'none') => ({ folder: bar, primary: bar });
  if (messages.length === 0 || messages.some((m) => m.remoteOnly || isDraft(m, folders))) return both('none');
  for (const [role, reason] of [['junk', 'spam'], ['trash', 'trash']] as const) if (messages.some((m) => has(m, role, folders))) return both(reason);
  if (messages.some((m) => !belongsToUserFolders(m, folders))) return both('none');
  if (messages.every((m) => has(m, 'inbox', folders))) return { folder: null, primary: null };
  const [one] = messages;
  return { folder: null, primary: messages.length > 1 || !one ? 'someNotInInbox' : belongsTo('archive', one, folders) ? 'archived' : 'notInInbox' };
}

/** Which of these messages a move to `target` (a folder, or Primary) moves. It is made for all of them or for none. */
export function movable(messages: readonly StoredMessage[], target: string, { folders, spots }: MoveFacts): Movable {
  const bar = moveBars(messages, folders)[target === PRIMARY ? 'primary' : 'folder'];
  if (bar !== null) return bar === 'none' ? NONE : { state: 'off', reason: bar };
  const moves = messages.filter((m) => {
    const at = spots.get(m.messageId);
    return at === undefined || changesPlace(at, target);
  });
  return moves.length === 0 ? NONE : { state: 'on', messages: moves };
}

/** Whether a moved message leaves the list on screen: that of a folder or of Primary (null = any other, which it does not leave). */
export const leavesPlace = (list: string | null, target: string): boolean => list !== null && list !== target;

/** An entry of the Move menu. */
export interface FolderTarget {
  /** The folder's ID, or Primary. */
  readonly target: string;
  /** Null for Primary. */
  readonly name: string | null;
  readonly icon: string;
  readonly color: number;
  /** Why it is off. */
  readonly reason: MoveBar | null;
}

/**
 * Primary and the user's folders, in their order, for these messages. Primary stands there for a message that lies in a folder, and off for one
 * that is in no inbox. Without a folder there is nothing.
 */
export function folderTargets(messages: readonly StoredMessage[], own: readonly OwnFolder[], facts: MoveFacts): FolderTarget[] {
  if (own.length === 0) return [];
  const offer = (target: string, look: Pick<FolderTarget, 'name' | 'icon' | 'color'>): FolderTarget[] => {
    const r = movable(messages, target, facts);
    return r.state === 'none' ? [] : [{ target, ...look, reason: r.state === 'off' ? r.reason : null }];
  };
  const lies = messages.some((m) => (facts.spots.get(m.messageId)?.folders.length ?? 0) > 0);
  const primary = offer(PRIMARY, { name: null, icon: 'inbox', color: 0 }).filter((x) => (x.reason === null ? lies : x.reason !== 'spam' && x.reason !== 'trash'));
  return [...primary, ...own.flatMap(({ folderId, name, icon, color }) => offer(folderId, { name, icon, color }))];
}

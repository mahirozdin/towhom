// SPDX-License-Identifier: AGPL-3.0-only
// Where dragged messages can be dropped (P26.08, docs/product/folders.md): the user's folders and Primary by the rules of the Move menu
// (folderMoves.ts), Archive, Spam, Trash and the provider's folders by those of the mail actions. Pure.
import type { MailSpot } from '../../store/folderMembers';
import type { FolderGroup } from '../../store/folderGroups';
import { PRIMARY } from '../../store/folderOperations';
import type { InboxView } from '../../store/importance';
import type { StoredMessage } from '../../store/localStore';
import type { MailboxFolder } from '../../store/mailboxes';
import { type ActionRequest, isDraft, movedBy } from '../mail/mailActions';
import type { DropVerdict } from './dragStore';
import { type MoveBar, changesPlace, moveBars, placeOf } from './folderMoves';

export const ownTarget = (folderId: string) => `own:${folderId}`;
export const PRIMARY_TARGET = ownTarget(PRIMARY);
export const groupTarget = (key: string) => `group:${key}`;
const VIEWS = ['archive', 'junk', 'trash'] as const;
export type RealView = (typeof VIEWS)[number];
/** The target of a view in the sidebar; null = nothing can be dropped there. */
export const viewTarget = (view: InboxView): string | null => (view === 'primary' ? PRIMARY_TARGET : (VIEWS as readonly InboxView[]).includes(view) ? `view:${view}` : null);
/** The folder of the user, or Primary, that a target is; null = a place of the mailbox. */
export const ownOf = (target: string): string | null => (target.startsWith('own:') ? target.slice('own:'.length) : null);

/** What a target is, for the words about it: a folder of the user or Primary, a view of the mailboxes, or a folder of the accounts. */
export type TargetKind = { readonly own: string } | { readonly view: RealView } | { readonly group: string };
export function kindOf(target: string): TargetKind | null {
  const own = ownOf(target);
  if (own !== null) return { own };
  const view = VIEWS.find((v) => target === `view:${v}`);
  if (view !== undefined) return { view };
  return target.startsWith('group:') ? { group: target.slice('group:'.length) } : null;
}

/** Why nothing would happen. `missing`: mailboxes without such a folder. */
export type DropReason = MoveBar | 'there' | 'notReceived' | { readonly missing: readonly string[] };

export interface DropScene {
  readonly messages: readonly StoredMessage[];
  /** The provider's folders. */
  readonly folders: readonly MailboxFolder[];
  readonly groups: readonly FolderGroup[];
  /** Where the messages are, as far as it is known. */
  readonly spots: ReadonlyMap<string, MailSpot>;
  /** The list on screen when it is Primary or a folder of the user. */
  readonly listed: string | null;
  /** The target that is the open list. */
  readonly open: string | null;
  /** The server takes moves to the user's folders, and there is one. */
  readonly own: boolean;
  /** The text of a reason. */
  say(reason: DropReason): string;
}

/** What a drop on a place of the mailbox asks for; null = that is none for these messages. */
export function dropRequest(target: string, { messages, folders, groups }: Pick<DropScene, 'messages' | 'folders' | 'groups'>): { request: ActionRequest; missing: readonly string[] } | null {
  const accounts = [...new Set(messages.map((m) => m.accountId))];
  const move = (to: ReadonlyMap<string, string>, spam = false) => ({
    request: { kind: 'move' as const, targets: Object.fromEntries([...to].filter(([id]) => accounts.includes(id))), ...(spam ? { spam } : {}) }, missing: accounts.filter((id) => !to.has(id)),
  });
  const view = VIEWS.find((v) => target === `view:${v}`) as RealView | undefined;
  if (view === 'junk') return messages.some((m) => isDraft(m, folders)) ? null : move(new Map(folders.filter((f) => f.role === 'junk').map((f) => [f.accountId, f.folderId])), true);
  if (view !== undefined) return { request: { kind: view }, missing: [] };
  const group = groups.find((g) => groupTarget(g.key) === target);
  // what is there is written, not moved
  return !group || group.role === 'drafts' ? null : move(new Map(group.members.map((m) => [m.accountId, m.folderId])));
}

/** What a drop on each target would do. Every answer is kept: the targets ask again at each change of the drag. */
export function dropJudge(scene: DropScene): (target: string) => DropVerdict {
  const { messages, folders, spots, listed, say } = scene;
  const known = new Map<string, DropVerdict>();
  const bars = moveBars(messages, folders);
  const off = (reason: DropReason): DropVerdict => ({ state: 'off', reason: say(reason) });
  const own = (to: string): DropVerdict => {
    if (!scene.own) return { state: 'none' };
    const bar = to === PRIMARY ? bars.primary : bars.folder;
    if (bar !== null) return off(bar === 'none' ? 'notReceived' : bar);
    return messages.some((m) => {
      const at = placeOf(m, spots, listed);
      return at === null || changesPlace(at, to);
    }) ? { state: 'on' } : off('there');
  };
  const judge = (target: string): DropVerdict => {
    if (target === scene.open) return { state: 'none' };
    const to = ownOf(target);
    if (to !== null) return own(to);
    const real = dropRequest(target, scene);
    if (real === null) return { state: 'none' };
    if (real.missing.length > 0) return off({ missing: real.missing });
    return movedBy(real.request, messages, folders).length > 0 ? { state: 'on' } : off('there');
  };
  return (target) => {
    const verdict = known.get(target) ?? judge(target);
    known.set(target, verdict);
    return verdict;
  };
}

/** The place among `ids`, from 1, that a folder takes beside another one; null = it stays where it is, or one of them is gone. */
export function sortedPlace(ids: readonly string[], folderId: string, beside: string, after: boolean): number | null {
  const from = ids.indexOf(folderId);
  const to = ids.filter((id) => id !== folderId).indexOf(beside);
  if (from === -1 || to === -1) return null;
  const place = to + (after ? 2 : 1);
  return place === from + 1 ? null : place;
}

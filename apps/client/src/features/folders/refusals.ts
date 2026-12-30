// SPDX-License-Identifier: AGPL-3.0-only
// Why something about a user's folder did not happen, in words (P25.07): in the form while the user is still there, in a notice when
// the server said no later. The texts never name an address or a value of a filter.
import { useEffect } from 'react';
import type { Translate } from '../../i18n/I18nProvider';
import { FOLDER_LIMITS } from '../../store/folderFilter';
import type { FolderOp, FolderRefusal } from '../../store/userFolders';
import type { UserFolderSource } from '../../sync/userFolders';
import { counted } from './counts';

/** What the user wanted. */
export type FolderWish = 'create' | 'rename' | 'delete' | 'undelete' | 'change' | 'undo';

/** What the last thing done to a folder can still be told. */
export type FolderNotice =
  | { readonly phase: 'deleted'; readonly name: string; undo(): void }
  /** An operation of the history was taken back (P25.09). `filter`: it had changed one. */
  | { readonly phase: 'undone'; readonly filter: boolean; readonly back: number; readonly stayed: number }
  /** The pin is off (P26.04). `count`: mail of its filter that Primary shows again; `partial`: at least so much. */
  | { readonly phase: 'unpinned'; readonly folderId: string; readonly name: string; readonly count: number; readonly partial: boolean }
  /** Another device deleted the folder that was to be pinned. */
  | { readonly phase: 'gone'; readonly name: string }
  /** `name`: null when nobody here knows it any more. */
  | { readonly phase: 'failed'; readonly wish: FolderWish; readonly name: string | null; readonly code: FolderRefusal };

export function refusalText(t: Translate, code: FolderRefusal): string {
  switch (code) {
    case 'name_in_use':
      return t('folders.problem.nameInUse');
    case 'invalid_name':
      return t('folders.problem.invalid');
    case 'too_many_folders':
      return t('folders.problem.tooMany', { limit: FOLDER_LIMITS.max_folders });
    case 'folder_not_found':
    case 'not_found':
      return t('folders.problem.gone');
    default:
      return t('folders.problem.refused');
  }
}

/** The same for a name that was just typed: what is wrong with it. */
export function nameProblem(t: Translate, code: FolderRefusal, typed: string): string {
  const { length } = [...typed.trim()];
  if (code !== 'invalid_name') return refusalText(t, code);
  return length === 0 ? t('folders.problem.empty')
    : length > FOLDER_LIMITS.max_name_chars ? t('folders.problem.long', { limit: FOLDER_LIMITS.max_name_chars }) : refusalText(t, code);
}

export const failureText = (t: Translate, { wish, name, code }: Extract<FolderNotice, { phase: 'failed' }>): string =>
  `${name === null ? t('folders.failed.unnamed') : t(`folders.failed.${wish}`, { folder: name })} ${wish === 'undo' && code === 'not_found' ? t('folders.changes.old') : refusalText(t, code)}`;

/** What the undo did. After a change of a filter more messages follow than those that were moved, so only those that stay are counted. */
export function undoneText(t: Translate, { filter, back, stayed }: Extract<FolderNotice, { phase: 'undone' }>): string {
  if (filter) return stayed > 0 ? t('folders.undone.filterStayed', { count: stayed }) : t('folders.undone.filter');
  return stayed > 0 ? t('folders.undone.stayed', { count: stayed }) : back > 0 ? t('folders.undone.back', { count: back }) : `${t('mail.actions.undone')}.`;
}

export const unpinnedText = (t: Translate, { name, count, partial }: Extract<FolderNotice, { phase: 'unpinned' }>): string =>
  `${t('folders.unpinned', { folder: name })}${count === 0 ? '' : ` ${counted(t, 'folders.unpinned.back', count, partial)}`}`;

/** The change of a pin that the server refused is asked again (`usePins`): no place was free, or the folder that was to give its own is gone. */
export const pinAsksAgain = ({ set }: Extract<FolderOp, { kind: 'setting' }>, code: FolderRefusal): boolean =>
  set.pinned === true && (code === 'too_many_pins' || (set.replaces !== undefined && code === 'not_found'));
const aboutPin = (op: FolderOp) => op.kind === 'setting' && (op.set.pinned !== undefined || op.set.pin_position !== undefined);

const wishOf = (op: FolderOp): FolderWish =>
  op.kind === 'create' || op.kind === 'delete' || op.kind === 'undelete' ? op.kind : op.kind === 'setting' && op.set.name !== undefined ? 'rename' : 'change';

/** Tells what the server refused; what this device had shown is taken back already. */
export function useFolderRefusals(source: UserFolderSource | undefined, tell: (notice: FolderNotice) => void): void {
  useEffect(() => source?.onResult((r) => {
    if (r.type !== 'refused' || r.op.kind === 'undo') return; // an undo is told by the list of changes (useOwnFolders)
    const { op, code } = r;
    if (op.kind === 'setting' && pinAsksAgain(op, code)) return;
    const say = (name: string | null) => tell(name !== null && aboutPin(op) && code === 'not_found' ? { phase: 'gone', name } : { phase: 'failed', wish: wishOf(op), name, code });
    if (op.kind === 'create') say(op.name);
    else if (op.kind === 'undelete') say(op.was.name);
    else if (op.kind === 'operation') say(null);
    else void source.list().then((all) => say(all.find((f) => f.folderId === op.folder)?.name ?? null), () => say(null));
  }), [source, tell]);
}

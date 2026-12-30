// SPDX-License-Identifier: AGPL-3.0-only
// What can be done with a folder of the user, in its row of the sidebar (P25.07) and on its page (P25.09).
import type { MenuEntry } from '../../design/controls/Menu';
import { chevronDown, chevronUp, circlePause, funnel, history, palette, pencil, trash2 } from '../../design/icons/mail';
import type { Translate } from '../../i18n/I18nProvider';
import type { UserFolderView } from '../../store/userFolders';

/** What the section can ask for; stable, so that an action on mail does not draw the tree again. */
export interface FolderCommands {
  add(): void;
  /** Opens the editor of its filter. */
  filter(folder: UserFolderView): void;
  rename(folder: UserFolderView): void;
  look(folder: UserFolderView): void;
  /** To this place; 1 is the first. */
  move(folder: UserFolderView, position: number): void;
  remove(folder: UserFolderView): void;
  /** Stops the filter for new mail, or lets it go on; omitted while the server does not offer it. */
  pause?(folder: UserFolderView): void;
  /** The list of what was done to it; omitted without a way to the server. */
  changes?(folder: UserFolderView): void;
}

export function folderMenu(t: Translate, folder: UserFolderView, last: number, c: FolderCommands): MenuEntry[] {
  const at = folder.position;
  const { pause, changes } = c;
  return [
    { key: 'filter', label: t(folder.filtered ? 'folders.filter.edit' : 'folders.filter.add'), icon: funnel, onSelect: () => c.filter(folder) },
    ...(pause && folder.filtered ? [{ key: 'pause', label: t(folder.pausedAt === null ? 'folders.filter.pause' : 'folders.filter.resume'), icon: circlePause, onSelect: () => pause(folder) }] : []),
    { key: 'rename', label: t('folders.rename'), icon: pencil, onSelect: () => c.rename(folder) },
    { key: 'look', label: t('folders.look'), icon: palette, onSelect: () => c.look(folder) },
    ...(changes ? [{ key: 'changes', label: t('folders.changes'), icon: history, onSelect: () => changes(folder) }] : []),
    ...(at > 1 ? [{ key: 'earlier', label: t('folders.earlier'), icon: chevronUp, onSelect: () => c.move(folder, at - 1) }] : []),
    ...(at < last ? [{ key: 'later', label: t('folders.later'), icon: chevronDown, onSelect: () => c.move(folder, at + 1) }] : []),
    'separator',
    { key: 'delete', label: t('folders.delete'), hint: t('folders.delete.hint'), icon: trash2, danger: true, onSelect: () => c.remove(folder) },
  ];
}

// SPDX-License-Identifier: AGPL-3.0-only
// "Folders" in the sidebar (P25.07, docs/development/folders/p25-folders-and-filters.md): the user's own folders in their order, "+"
// for a new one, and a menu on every row. They are no provider folders and no views: the hidden badge tells them apart.
import { type FocusEvent, useEffect, useId, useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { Menu, type MenuEntry } from '../../design/controls/Menu';
import { Icon } from '../../design/Icon';
import { chevronDown, chevronUp, ellipsis, funnel, palette, pencil, plus, trash2 } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { UserFolderView } from '../../store/userFolders';
import { TreeCount } from '../mail/TreeCount';
import { folderShape } from './folderLook';

/** One folder with its number of unread messages. */
export interface TreeFolder {
  folder: UserFolderView;
  unread: number;
  /** Mail is still being read or tested: the number is "at least". */
  partial: boolean;
}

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
}

/** Room a menu needs under its row, in px; with less it opens above. */
const MENU_ROOM = 266;

/** What can be done with a folder, in its row and on its page. */
function folderMenu(t: ReturnType<typeof useT>, folder: UserFolderView, last: number, c: FolderCommands): MenuEntry[] {
  const at = folder.position;
  return [
    { key: 'filter', label: t(folder.filtered ? 'folders.filter.edit' : 'folders.filter.add'), icon: funnel, onSelect: () => c.filter(folder) },
    { key: 'rename', label: t('folders.rename'), icon: pencil, onSelect: () => c.rename(folder) },
    { key: 'look', label: t('folders.look'), icon: palette, onSelect: () => c.look(folder) },
    ...(at > 1 ? [{ key: 'earlier', label: t('folders.earlier'), icon: chevronUp, onSelect: () => c.move(folder, at - 1) }] : []),
    ...(at < last ? [{ key: 'later', label: t('folders.later'), icon: chevronDown, onSelect: () => c.move(folder, at + 1) }] : []),
    'separator',
    { key: 'delete', label: t('folders.delete'), icon: trash2, onSelect: () => c.remove(folder) },
  ];
}

function FolderRow({ item: { folder, unread, partial }, last, current, commands, onOpen }: {
  item: TreeFolder; last: number; current: boolean; commands: FolderCommands; onOpen(folderId: string): void;
}) {
  const t = useT();
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<'end' | 'up-end' | null>(null);
  const label = t('folders.more', { folder: folder.name });
  return (
    <li className="folder-row">
      <button type="button" className="tree-item" data-kind="user-folder" data-user-folder={folder.folderId} {...(current ? { 'aria-current': 'page' as const } : {})}
        title={partial && unread > 0 ? `${folder.name}\n${t('folders.unreadPartial', { count: unread })}` : folder.name} onClick={() => onOpen(folder.folderId)}>
        <span className="folder-ink" data-ink={folder.color}><Icon of={folderShape(folder.icon)} /></span>
        <span className="tree-name" dir="auto">{folder.name}</span>
        <span className="tree-badge visually-hidden" data-badge="user-folder">{t('folders.badge')}</span>
        <TreeCount n={unread} kind="user-folder" text={partial ? 'folders.unreadPartial' : undefined} />
      </button>
      <span className="menu-layer">
        <IconButton ref={more} icon={ellipsis} className="folder-more" data-action="folder-more" label={label} tooltip="end" aria-haspopup="menu" aria-expanded={menu !== null}
          onClick={(e) => {
            const row = e.currentTarget.getBoundingClientRect();
            const box = e.currentTarget.closest('.sidebar-scroll')?.getBoundingClientRect();
            setMenu((open) => (open !== null ? null : box && box.bottom - row.bottom < MENU_ROOM && row.top - box.top > MENU_ROOM ? 'up-end' : 'end'));
          }} />
        <Menu open={menu !== null} onClose={() => setMenu(null)} opener={more} label={label} placement={menu ?? 'end'} entries={folderMenu(t, folder, last, commands)} />
      </span>
    </li>
  );
}

export function FolderList({ folders, currentId, commands, onOpen }: {
  folders: readonly TreeFolder[]; currentId: string | null; commands: FolderCommands; onOpen(folderId: string): void;
}) {
  const t = useT();
  const id = useId();
  const add = useRef<HTMLButtonElement>(null);
  /** What had the focus in a row: the row can go away with it, here or because another device deleted the folder. */
  const focused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement === null || document.activeElement === document.body) add.current?.focus();
  });
  return (
    <section className="tree-section" data-section="folders" aria-labelledby={`${id}-title`}>
      <div className="tree-heading folder-heading">
        <h2 id={`${id}-title`}>{t('folders.title')}</h2>
        <IconButton ref={add} icon={plus} data-action="folder-new" label={t('folders.new')} tooltip="end" onClick={commands.add} />
      </div>
      <ul className="tree-items" onFocus={(e: FocusEvent<HTMLElement>) => { focused.current = e.target; }}>
        {folders.map((item) => (
          <FolderRow key={item.folder.folderId} item={item} last={folders.length} current={item.folder.folderId === currentId} commands={commands} onOpen={onOpen} />
        ))}
      </ul>
    </section>
  );
}

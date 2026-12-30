// SPDX-License-Identifier: AGPL-3.0-only
// "Folders" in the sidebar (P25.07, docs/development/folders/p25-folders-and-filters.md): the user's own folders in their order, "+"
// for a new one, and on every row a menu and, always in view, its pin (P26.04). Messages are dropped on a row, and a row is dragged among the others (P26.08). They are no provider folders and no views: the hidden badge tells them apart.
import { type FocusEvent, useEffect, useId, useRef, useState } from 'react';
import { currentAppearance } from '../../design/appearance';
import { IconButton } from '../../design/controls/IconButton';
import { Menu } from '../../design/controls/Menu';
import { Icon } from '../../design/Icon';
import { ellipsis, pin, plus } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { UserFolderView } from '../../store/userFolders';
import { useGestures } from '../commands/useGestures';
import { TreeCount } from '../mail/TreeCount';
import { dropText } from './DragCard';
import { dropProps, useDrop, useSorted } from './dragStore';
import { ownTarget, sortedPlace } from './dropTargets';
import { folderShape } from './folderLook';
import { type FolderCommands, folderMenu } from './folderMenu';

/** One folder with its number of unread messages. */
export interface TreeFolder {
  folder: UserFolderView;
  unread: number;
  /** Mail is still being read or tested: the number is "at least". */
  partial: boolean;
}

/** Room a menu needs under its row, in px at text size 1; with less it opens above, if it fits there: only below can it be scrolled to. */
const MENU_ROOM = 374;

function FolderRow({ item: { folder, unread, partial }, last, current, commands, onOpen }: {
  item: TreeFolder; last: number; current: boolean; commands: FolderCommands; onOpen(folderId: string): void;
}) {
  const t = useT();
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<'end' | 'up-end' | null>(null);
  const pinned = folder.pinPosition !== null;
  const target = ownTarget(folder.folderId);
  const drop = useDrop(target, 'tree');
  const sorted = useSorted(folder.folderId, 'tree');
  const label = t('folders.more', { folder: folder.name });
  return (
    <li className="folder-row" data-sort="tree" data-sort-id={folder.folderId} {...(sorted === null ? {} : sorted === 'dragged' ? { 'data-sorted': '' } : { 'data-line': sorted })}
      {...dropProps(target, 'tree', null)}>
      <button type="button" className="tree-item" data-kind="user-folder" data-user-folder={folder.folderId} {...(drop === null ? {} : { 'data-drop': drop })} {...(current ? { 'aria-current': 'page' as const } : {})}
        title={partial && unread > 0 ? `${folder.name}\n${t('folders.unreadPartial', { count: unread })}` : folder.name} onClick={() => onOpen(folder.folderId)}>
        <span className="folder-ink" data-ink={folder.color}><Icon of={folderShape(folder.icon)} /></span>
        <span className="tree-name" dir="auto">{drop === 'over' ? dropText(t, folder.name) : folder.name}</span>
        <span className="tree-badge visually-hidden" data-badge="user-folder">{t('folders.badge')}</span>
        <TreeCount n={unread} kind="user-folder" text={partial ? 'folders.unreadPartial' : undefined} />
      </button>
      <span className="menu-layer">
        <IconButton ref={more} icon={ellipsis} className="folder-more" data-action="folder-more" label={label} tooltip="end" aria-haspopup="menu" aria-expanded={menu !== null}
          onClick={(e) => {
            const row = e.currentTarget.getBoundingClientRect();
            const box = e.currentTarget.closest('.sidebar-scroll')?.getBoundingClientRect();
            const room = MENU_ROOM * Math.max(1, currentAppearance().textScale);
            setMenu((open) => (open !== null ? null : box && box.bottom - row.bottom < room && row.top - box.top > room ? 'up-end' : 'end'));
          }} />
        <Menu open={menu !== null} onClose={() => setMenu(null)} opener={more} label={label} placement={menu ?? 'end'} entries={folderMenu(t, folder, last, commands)} />
      </span>
      <IconButton icon={pin} className="folder-pin" data-action="pin" data-pin={folder.folderId} pressed={pinned} label={t(pinned ? 'folders.unpin' : 'folders.pin', { folder: folder.name })}
        tooltip="end" onClick={() => commands.pin(folder)} />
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
  const order = useRef(folders);
  useEffect(() => {
    order.current = folders;
  });
  const gestures = useGestures({
    row: (at) => {
      const row = at.closest<HTMLElement>('[data-user-folder]');
      return row && { row, drag: true };
    },
    plan: (row) => {
      const folderId = row.dataset['userFolder'] ?? '';
      return {
        drag: { kind: 'sort', list: 'tree', folderId, place: (beside, after) => sortedPlace(order.current.map((f) => f.folder.folderId), folderId, beside, after) },
        onPlace: (place) => {
          const moved = order.current.find((f) => f.folder.folderId === folderId);
          if (moved) commands.move(moved.folder, place);
        },
      };
    },
  });
  return (
    <section className="tree-section" data-section="folders" aria-labelledby={`${id}-title`} {...gestures}>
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

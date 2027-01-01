// SPDX-License-Identifier: AGPL-3.0-only
// The head of a folder's page (P25.09): its icon in its colour beside the title, and the same menu its row in the sidebar has.
import { useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { Menu } from '../../design/controls/Menu';
import { Icon } from '../../design/Icon';
import { ellipsis } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { UserFolderView } from '../../store/userFolders';
import { folderShape } from './folderLook';
import { type FolderCommands, folderMenu } from './folderMenu';

export const FolderInk = ({ folder }: { folder: UserFolderView }) => <span className="folder-ink folder-page-ink" data-ink={folder.color}><Icon of={folderShape(folder.icon)} /></span>;

export function FolderPageMenu({ folder, last, commands }: { folder: UserFolderView; last: number; commands: FolderCommands }) {
  const t = useT();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = t('folders.more', { folder: folder.name });
  return (
    <span className="menu-layer">
      <IconButton ref={opener} icon={ellipsis} data-action="folder-page-more" label={label} tooltip="end" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} />
      <Menu open={open} onClose={() => setOpen(false)} opener={opener} label={label} placement="end" entries={folderMenu(t, folder, last, commands)} />
    </span>
  );
}

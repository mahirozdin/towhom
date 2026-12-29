// SPDX-License-Identifier: AGPL-3.0-only
// "Move to" (P22.02): a button that opens the folders these messages can go to, by role and then by name, narrowed by typing;
// Enter takes the first. For messages of several mailboxes a folder that one of them does not have is off and says so
// (P24.04). It is a menu and no `select`, so that the command (`V`, the palette) can open it.
import { type RefObject, useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { SearchMenu } from '../../design/controls/SearchMenu';
import type { IconShape } from '../../design/Icon';
import { archive, filePen, folder, folderInput, inbox, octagonAlert, send, star, trash2 } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { MailboxFolder } from '../../store/mailboxes';
import type { MoveTarget } from './mailActions';

const ROLE_ICON: Partial<Record<NonNullable<MailboxFolder['role']>, IconShape>> = {
  inbox, flagged: star, drafts: filePen, sent: send, archive, all: archive, junk: octagonAlert, trash: trash2,
};

export const folderIcon = (role: MailboxFolder['role']): IconShape => (role && ROLE_ICON[role]) || folder;

/** Who opens it: with it the menu is open as long as the holder says so. */
export interface MoveMenuControl {
  open: boolean;
  onOpen(open: boolean): void;
}

export interface MoveMenuProps {
  /** The folders to offer (`moveTargets`), in their order; without one there is no button. */
  folders: readonly MoveTarget[];
  onMove(target: MoveTarget): void;
  /** "Not in {accounts}" for these mailboxes. */
  notIn(accountIds: readonly string[]): string;
  control?: MoveMenuControl | undefined;
  /** The shortcut, as text. */
  keys?: string | undefined;
}

export function MoveMenu({ folders, onMove, notIn, control, keys }: MoveMenuProps) {
  const t = useT();
  const button = useRef<HTMLButtonElement>(null);
  const [own, setOwn] = useState(false);
  const open = control?.open ?? own;
  const setOpen = control?.onOpen ?? setOwn;
  if (folders.length === 0) return null;
  return (
    <span className="menu-layer">
      <IconButton ref={button} icon={folderInput} data-action="move" label={t('mail.actions.move')} aria-haspopup="listbox" aria-expanded={open}
        {...(keys === undefined ? {} : { keys })} onClick={() => setOpen(!open)} />
      <FolderList open={open} opener={button} folders={folders} onClose={() => setOpen(false)} onMove={onMove} notIn={notIn} />
    </span>
  );
}

/** The folders alone, for a bar whose "Move to" is in its More menu (P22.03). */
export function FolderList({ open, opener, folders, onClose, onMove, notIn }: Pick<MoveMenuProps, 'folders' | 'onMove' | 'notIn'> & {
  open: boolean; opener: RefObject<HTMLElement | null>; onClose(): void;
}) {
  const t = useT();
  return (
    <SearchMenu open={open} opener={opener} label={t('mail.actions.move')} placeholder={t('mail.actions.findFolder')} empty={t('mail.actions.noFolder')}
      options={folders.map((f) => ({
        key: f.key, label: f.name, icon: folderIcon(f.role), data: { 'data-folder-target': f.key, 'data-role': f.role ?? 'none' },
        ...(f.missing.length === 0 ? {} : { disabled: true, hint: notIn(f.missing) }),
      }))}
      onClose={onClose}
      onSelect={(key) => {
        const target = folders.find((f) => f.key === key);
        if (target) onMove(target);
      }} />
  );
}

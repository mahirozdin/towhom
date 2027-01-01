// SPDX-License-Identifier: AGPL-3.0-only
// "Move to" (P22.02): a button that opens the folders these messages can go to, by role and then by name, narrowed by typing;
// Enter takes the first. For messages of several mailboxes a folder that one of them does not have is off and says so
// (P24.04). It is a menu and no `select`, so that the command (`V`, the palette) can open it.
// P26.09: on a phone the button opens the same list as a sheet (MoveSheet.tsx), which the workspace draws.
// P26.06: Primary and the user's own folders stand first, the provider's under "Moves in your account". Without a folder of the user it is as before.
import { type RefObject, useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { SearchMenu, type SearchOption } from '../../design/controls/SearchMenu';
import type { IconShape } from '../../design/Icon';
import { archive, filePen, folder, folderInput, inbox as inboxIcon, octagonAlert, send, star, trash2 } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { nameKey } from '../../store/folderFilter';
import { PRIMARY } from '../../store/folderOperations';
import type { MailboxFolder } from '../../store/mailboxes';
import { folderShape } from '../folders/folderLook';
import type { FolderTarget } from '../folders/folderMoves';
import type { MoveTarget } from './mailActions';

const ROLE_ICON: Partial<Record<NonNullable<MailboxFolder['role']>, IconShape>> = {
  inbox: inboxIcon, flagged: star, drafts: filePen, sent: send, archive, all: archive, junk: octagonAlert, trash: trash2,
};

export const folderIcon = (role: MailboxFolder['role']): IconShape => (role && ROLE_ICON[role]) || folder;

/** Who opens it: with it the menu is open as long as the holder says so. */
export interface MoveMenuControl {
  open: boolean;
  onOpen(open: boolean): void;
}

/** What the menu offers of the user's own folders (P26.06); omitted = there are none. */
export interface OwnMoves {
  /** Primary and the user's folders, which stand first. */
  ownTargets?: readonly FolderTarget[] | undefined;
  /** `target`: a folder's ID, or Primary. */
  onMoveTo?: ((target: string) => void) | undefined;
}

export interface MoveMenuProps extends OwnMoves {
  /** The folders to offer (`moveTargets`), in their order; without one there is no button. */
  folders: readonly MoveTarget[];
  onMove(target: MoveTarget): void;
  /** "Not in {accounts}" for these mailboxes. */
  notIn(accountIds: readonly string[]): string;
  /** The mailboxes by address: a provider folder with the name of a user's folder says whose it is. */
  accounts: readonly { accountId: string; address: string }[];
  control?: MoveMenuControl | undefined;
  /** The shortcut, as text. */
  keys?: string | undefined;
  /** The holder shows the list, as a sheet: here is only its button. */
  sheet?: boolean;
}

export function MoveMenu({ control, keys, sheet = false, ...list }: MoveMenuProps) {
  const t = useT();
  const button = useRef<HTMLButtonElement>(null);
  const [own, setOwn] = useState(false);
  const open = control?.open ?? own;
  const setOpen = control?.onOpen ?? setOwn;
  if (list.folders.length + (list.ownTargets?.length ?? 0) === 0) return null;
  return (
    <span className="menu-layer">
      <IconButton ref={button} icon={folderInput} data-action="move" label={t('mail.actions.move')} aria-haspopup={sheet ? 'dialog' : 'listbox'} aria-expanded={open}
        {...(keys === undefined ? {} : { keys })} onClick={() => setOpen(!open)} />
      {sheet ? null : <FolderList {...list} open={open} opener={button} onClose={() => setOpen(false)} />}
    </span>
  );
}

const INBOX = 'to-inbox';

export type MoveList = Omit<MoveMenuProps, 'control' | 'keys' | 'sheet'>;

/** The folders as options, and what choosing one does. */
export function useMoveOptions({ folders, ownTargets: own = [], onMoveTo, accounts, onMove, notIn }: MoveList): { options: SearchOption[]; choose(key: string): void } {
  const t = useT();
  const locale = useLocale();
  const names = new Set(own.flatMap((x) => (x.name === null ? [] : [nameKey(x.name)])));
  const grouped = own.length > 0;
  const inMailbox = (f: MoveTarget) => new Intl.ListFormat(locale, { type: 'conjunction' })
    .format(accounts.filter((a) => f.targets[a.accountId] !== undefined).map((a) => a.address));
  // what is not in the inbox cannot go to Primary: beside that stands the real move that makes it possible
  const inbox = own.some((x) => x.target === PRIMARY && x.reason !== null) ? folders.find((f) => f.role === 'inbox' && f.missing.length === 0) : undefined;
  const options: SearchOption[] = [
    ...own.flatMap(({ target, name, icon, color, reason }): SearchOption[] => [
      {
        key: `own:${target}`, label: name ?? t('mail.tree.primary'), icon: name === null ? inboxIcon : folderShape(icon), ink: color, data: { 'data-folder-move': target },
        ...(name === null ? {} : { group: { label: t('folders.title') } }), ...(reason === null ? {} : { disabled: true, hint: t(`folders.move.off.${reason}`) }),
      },
      ...(name === null && inbox ? [{ key: INBOX, label: t('folders.move.inbox'), icon: inboxIcon, data: { 'data-folder-move': 'inbox' } }] : []),
    ]),
    ...folders.map((f): SearchOption => ({
      key: f.key, label: f.name, icon: folderIcon(f.role), data: { 'data-folder-target': f.key, 'data-role': f.role ?? 'none' },
      ...(grouped ? { group: { label: t('folders.move.account'), line: true } } : {}),
      ...(f.missing.length > 0 ? { disabled: true, hint: notIn(f.missing) } : names.has(nameKey(f.name)) ? { hint: inMailbox(f) } : {}),
    })),
  ];
  const choose = (key: string) => {
    if (key.startsWith('own:')) {
      onMoveTo?.(key.slice('own:'.length));
      return;
    }
    const target = key === INBOX ? inbox : folders.find((f) => f.key === key);
    if (target) onMove(target);
  };
  return { options, choose };
}

/** The folders alone, for a bar whose "Move to" is in its More menu (P22.03). */
export function FolderList({ open, ...list }: MoveList & { open: boolean; opener: RefObject<HTMLElement | null>; onClose(): void }) {
  return open ? <OpenFolderList {...list} /> : null;
}

function OpenFolderList({ opener, onClose, ...list }: MoveList & { opener: RefObject<HTMLElement | null>; onClose(): void }) {
  const t = useT();
  const { options, choose } = useMoveOptions(list);
  return (
    <SearchMenu open opener={opener} label={t('mail.actions.move')} placeholder={t('mail.actions.findFolder')} empty={t('mail.actions.noFolder')}
      options={options} onClose={onClose} onSelect={choose} />
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
// "Move to folder" on a phone (P26.09, docs/product/folders.md "Keyboard, phone and screen reader"): the list of the Move menu as a sheet from the
// lower edge, for ticked messages and for the open one. The messages stand on a card, the options scroll, and Archive, Spam and Trash are three
// buttons in one row. Back, Escape, the close button and a press beside it close it, and nothing moves (Dialog.tsx).
import { useState } from 'react';
import { Dialog } from '../../design/controls/Dialog';
import { IconButton } from '../../design/controls/IconButton';
import { SearchList } from '../../design/controls/SearchMenu';
import { x } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import { type MoveList, useMoveOptions } from '../mail/MoveMenu';
import { MovedCard } from './MovedCard';

/** A finger opens the folders, not the keyboard over them; with a real keyboard the name is typed at once. */
const byFinger = () => typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(pointer: coarse)').matches;

export function MoveSheet({ messages, onClose, ...list }: MoveList & { messages: readonly StoredMessage[]; onClose(): void }) {
  const t = useT();
  const { options, choose } = useMoveOptions(list);
  const [quiet] = useState(byFinger);
  return (
    <Dialog title={t('folders.move.title')} className="move-sheet" described={false} onClose={onClose}>
      <MovedCard messages={messages} className="move-sheet-card" {...(quiet ? { tabIndex: -1, 'data-autofocus': '' } : {})} />
      <SearchList label={t('folders.move.title')} placeholder={t('mail.actions.findFolder')} empty={t('mail.actions.noFolder')} options={options} onClose={onClose} onSelect={choose} />
      <IconButton icon={x} className="move-sheet-close" data-action="move-sheet-close" label={t('folders.close')} tooltip="end" onClick={onClose} />
    </Dialog>
  );
}

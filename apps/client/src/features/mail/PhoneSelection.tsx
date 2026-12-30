// SPDX-License-Identifier: AGPL-3.0-only
// Ticked rows on a phone (P26.09, docs/product/ux.md "Phone"): Clear and the count in place of the list head, and in place of the bar under the
// list the actions, in reach of the thumb. "Move to folder" is the main one; what has no room of its own is in More. Each action stands once.
import { useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { Menu } from '../../design/controls/Menu';
import { Icon } from '../../design/Icon';
import { x } from '../../design/icons/entry';
import { ellipsis, folderInput } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import { ReminderMenu } from '../reminders/Reminders';
import { type BulkBarProps, LeaveButton, useBulkActions } from './MailActions';

export function SelectionHead({ count, onClear }: { count: number; onClear(): void }) {
  const t = useT();
  return (
    <div className="selection-head">
      <IconButton icon={x} data-action="clear-selection" label={t('mail.actions.clear')} onClick={onClear} />
      <span role="status" className="mail-actions-count" data-count="selected">{t('mail.actions.selected', { count })}</span>
    </div>
  );
}

export function SelectionBar({ move, reminders, ...bulk }: Omit<BulkBarProps, 'wide' | 'narrow' | 'onClear'>) {
  const t = useT();
  const { targets, folders, onAction } = bulk;
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { withKeys, canMove, entries, reading } = useBulkActions(bulk);
  return (
    <div className="mail-actions mail-actions-bulk selection-bar" role="toolbar" aria-label={t('mail.actions.toolbar')} data-targets={targets.length}>
      {canMove ? (
        <button type="button" className="btn btn-primary" data-action="move" aria-haspopup="dialog" aria-expanded={move.open} onClick={() => move.onOpen(true)}>
          <Icon of={folderInput} />{t('folders.move.title')}
        </button>
      ) : null}
      <LeaveButton kind="archive" targets={targets} folders={folders} onAction={onAction} keys={withKeys('mail.archive')} tooltip="up" />
      <LeaveButton kind="trash" targets={targets} folders={folders} onAction={onAction} keys={withKeys('mail.trash')} tooltip="up" />
      <IconButton icon={reading.icon} data-action={reading.action} label={reading.label} tooltip="up-end" onClick={reading.run} />
      <span className="menu-layer">
        <IconButton ref={more} icon={ellipsis} data-action="more" label={t('mail.actions.more')} tooltip="up-end" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
        <Menu open={open} onClose={() => setOpen(false)} opener={more} label={t('mail.actions.more')} entries={entries} placement="end" />
        {reminders && reminders.kind !== null ? <ReminderMenu control={reminders} opener={more} /> : null}
      </span>
    </div>
  );
}

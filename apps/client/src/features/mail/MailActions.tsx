// SPDX-License-Identifier: AGPL-3.0-only
// Action bar, result/undo notice and mark-read preference of the mail workspace (P11.06; logic in mailActions.ts).
import { useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { Menu, type MenuItem } from '../../design/controls/Menu';
import { x } from '../../design/icons/entry';
import { alarmClock, archive, ellipsis, folderInput, mail, mailOpen, octagonAlert, star, trash2 } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { MailboxFolder } from '../../store/mailboxes';
import type { CommandId } from '../commands/shortcuts';
import { FolderList, MoveMenu, type MoveMenuControl } from './MoveMenu';
import { useLeaveAfter } from '../shell/useLeaveAfter';
import {
  type ActionRequest, type BatchResult, MARK_READ_PREFERENCES, type MarkReadPreference, type UndoResult, actionLabel,
  destinationFolder, doneCount, failedCount, moveTargets, spamRequest,
} from './mailActions';

export interface ActionBarProps {
  /** The messages the bar acts on. */
  targets: readonly StoredMessage[];
  /** Provider folders of the active mailboxes (the move menu lists those of the targets' mailbox). */
  folders: readonly MailboxFolder[];
  onAction(request: ActionRequest): void;
  /** P22.02: who opens the folder menu (the command does); omitted = only its button. */
  move?: MoveMenuControl | undefined;
  /** The shortcut of that menu, as text. */
  moveKeys?: string | undefined;
}

export function ActionBar({ targets, folders, onAction, move, moveKeys }: ActionBarProps) {
  const t = useT();
  if (targets.length === 0) return null;
  const accounts = new Set(targets.map((m) => m.accountId));
  const single = accounts.size === 1 ? [...accounts][0] : undefined;
  const allSeen = targets.every((m) => m.flags.seen);
  const allFlagged = targets.every((m) => m.flags.flagged);
  const moveTo = moveTargets(targets, folders);
  const spam = spamRequest(targets, folders);
  return (
    <div className="mail-actions" role="toolbar" aria-label={t('mail.actions.toolbar')} data-targets={targets.length}>
      <button type="button" data-action="archive" onClick={() => onAction({ kind: 'archive' })}>{t('mail.actions.archive')}</button>
      <button type="button" data-action="trash" onClick={() => onAction({ kind: 'trash' })}>{t('mail.actions.trash')}</button>
      <button type="button" data-action={allFlagged ? 'unstar' : 'star'} aria-pressed={allFlagged}
        onClick={() => onAction({ kind: 'set_flagged', value: !allFlagged })}>
        {allFlagged ? t('mail.actions.unstar') : t('mail.actions.star')}
      </button>
      <button type="button" data-action={allSeen ? 'unread' : 'read'}
        onClick={() => onAction({ kind: 'set_read', value: !allSeen })}>
        {allSeen ? t('mail.actions.unread') : t('mail.actions.read')}
      </button>
      {spam ? (
        <button type="button" data-action={spam.spam ? 'spam' : 'not-spam'} onClick={() => onAction(spam)}>
          {spam.spam ? t('mail.actions.spam') : t('mail.actions.notSpam')}
        </button>
      ) : null}
      {single === undefined ? null : (
        <MoveMenu folders={moveTo} control={move} keys={moveKeys}
          onMove={(f) => onAction({ kind: 'move', targetFolderId: f.folderId, targetAccountId: single })} />
      )}
    </div>
  );
}

export interface BulkBarProps extends Omit<ActionBarProps, 'move' | 'moveKeys'> {
  /** From 1280 px "Move to" has its own button; below that it is the first item of More. */
  wide: boolean;
  /** A list under 360 px: the count is a number to the eye, and the whole text to a screen reader. */
  narrow: boolean;
  onClear(): void;
  /** Omitted = nothing can be snoozed here. */
  onSnooze?: (() => void) | undefined;
  move: MoveMenuControl;
  keysOf(command: CommandId): string | undefined;
}

/** The bar over ticked rows; it stands in place of the list head (P22.03). */
export function BulkBar({ targets, folders, wide, narrow, onAction, onClear, onSnooze, move, keysOf }: BulkBarProps) {
  const t = useT();
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const accounts = new Set(targets.map((m) => m.accountId));
  const single = accounts.size === 1 ? [...accounts][0] : undefined;
  const allSeen = targets.every((m) => m.flags.seen);
  const allFlagged = targets.every((m) => m.flags.flagged);
  const moveTo = moveTargets(targets, folders);
  const spam = spamRequest(targets, folders);
  const onMove = (f: MailboxFolder) => {
    if (single !== undefined) onAction({ kind: 'move', targetFolderId: f.folderId, targetAccountId: single });
  };
  const withKeys = (command: CommandId) => {
    const keys = keysOf(command);
    return keys === undefined ? {} : { keys };
  };
  const item = (action: string, label: string, icon: MenuItem['icon'] & {}, onSelect: () => void, command?: CommandId): MenuItem =>
    ({ key: action, label, icon, onSelect, data: { 'data-action': action }, ...(command ? withKeys(command) : {}) });
  const entries = [
    ...(!wide && moveTo.length > 0 ? [item('move', t('mail.actions.move'), folderInput, () => move.onOpen(true), 'mail.move')] : []),
    item(allFlagged ? 'unstar' : 'star', allFlagged ? t('mail.actions.unstar') : t('mail.actions.star'), star, () => onAction({ kind: 'set_flagged', value: !allFlagged }), 'mail.star'),
    ...(spam ? [item(spam.spam ? 'spam' : 'not-spam', spam.spam ? t('mail.actions.spam') : t('mail.actions.notSpam'), octagonAlert, () => onAction(spam))] : []),
    ...(onSnooze ? [item('snooze', t('reminders.action.snooze'), alarmClock, onSnooze, 'mail.snooze')] : []),
  ];
  const count = t('mail.actions.selected', { count: targets.length });
  return (
    <div className="mail-actions mail-actions-bulk" role="toolbar" aria-label={t('mail.actions.toolbar')} data-targets={targets.length}>
      <IconButton icon={x} data-action="clear-selection" label={t('mail.actions.clear')} onClick={onClear} />
      {narrow ? <span className="mail-actions-count" aria-hidden="true">{targets.length}</span> : null}
      <span className={narrow ? 'visually-hidden' : 'mail-actions-count'} data-count="selected">{count}</span>
      <span className="spacer" />
      <IconButton icon={archive} data-action="archive" label={t('mail.actions.archive')} {...withKeys('mail.archive')} onClick={() => onAction({ kind: 'archive' })} />
      <IconButton icon={trash2} data-action="trash" label={t('mail.actions.trash')} {...withKeys('mail.trash')} onClick={() => onAction({ kind: 'trash' })} />
      <IconButton icon={allSeen ? mail : mailOpen} data-action={allSeen ? 'unread' : 'read'} label={allSeen ? t('mail.actions.unread') : t('mail.actions.read')} tooltip="end"
        onClick={() => onAction({ kind: 'set_read', value: !allSeen })} />
      {wide ? <MoveMenu folders={moveTo} control={move} keys={keysOf('mail.move')} onMove={onMove} /> : null}
      <span className="menu-layer">
        <IconButton ref={more} icon={ellipsis} data-action="more" label={t('mail.actions.more')} tooltip="end" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
        <Menu open={open} onClose={() => setOpen(false)} opener={more} label={t('mail.actions.more')} entries={entries} placement="end" />
        {wide ? null : <FolderList open={move.open && moveTo.length > 0} opener={more} folders={moveTo} onClose={() => move.onOpen(false)} onMove={onMove} />}
      </span>
    </div>
  );
}

/** The last action's notice: what changed, what did not (partial success), and Undo. */
export type ActionNotice =
  | { phase: 'saving'; request: ActionRequest; total: number }
  | { phase: 'done'; result: BatchResult }
  | { phase: 'undoing'; result: BatchResult }
  | { phase: 'undone'; result: BatchResult; undo: UndoResult };

export interface ActionNoticeProps {
  notice: ActionNotice;
  /** Provider folders of the active mailboxes: a message that could not be undone is named by its folder. */
  folders: readonly MailboxFolder[];
  onUndo(): void;
  onDismiss(): void;
  /** The notice closes itself after this long once settled (default 10 s; 0 = stays). */
  closeAfterMs?: number;
}

export function ActionNoticeBar({ notice, folders, onUndo, onDismiss, closeAfterMs = 10_000 }: ActionNoticeProps) {
  const t = useT();
  const request = notice.phase === 'saving' ? notice.request : notice.result.request;
  const label = t(`mail.actions.result.${actionLabel(request)}`);
  let text: string;
  if (notice.phase === 'saving') text = t('mail.actions.summary', { label, count: notice.total });
  else if (notice.phase === 'undoing') text = t('mail.actions.undoing');
  else if (notice.phase === 'undone') {
    const { undone, notUndone, movingBack, left } = notice.undo;
    // a message the provider may still have in Trash is never called "Undone" (P20.09)
    text = [
      movingBack > 0
        ? notUndone > 0 ? t('mail.actions.undoMovingPartial', { done: undone, total: undone + notUndone })
          : undone === 1 ? t('mail.actions.undoMovingOne') : t('mail.actions.undoMoving', { count: undone })
        : notUndone === 0 ? t('mail.actions.undone')
        : undone === 0 ? t('mail.actions.undoFailed') : t('mail.actions.undoPartial', { done: undone, total: undone + notUndone }),
      ...left.flatMap(({ accountId, count }) => {
        const folder = destinationFolder(request, accountId, folders)?.name;
        if (folder === undefined) return [];
        return [count === 1 ? t('mail.actions.undoLeftOne', { folder }) : t('mail.actions.undoLeft', { count, folder })];
      }),
    ].join(' ');
  }
  else {
    const r = notice.result;
    const failed = failedCount(r);
    text = failed === 0 ? t('mail.actions.summary', { label, count: doneCount(r) })
      : t('mail.actions.partial', {
        label, done: doneCount(r), total: r.total, failed,
        reason: t(`mail.actions.reason.${r.failed[0]?.reason ?? 'error'}`),
      });
  }
  const partial = (notice.phase === 'done' && failedCount(notice.result) > 0) || (notice.phase === 'undone' && notice.undo.notUndone > 0);
  const canUndo = notice.phase === 'done' && notice.result.queued.length > 0;
  // What did not work stays until the user has seen it (P22.02).
  const settled = (notice.phase === 'done' || notice.phase === 'undone') && !partial;
  const leaves = settled && closeAfterMs > 0 ? closeAfterMs : null;
  const card = useRef<HTMLDivElement>(null);
  const { held } = useLeaveAfter(card, leaves, notice, onDismiss);
  return (
    <div className="mail-notice" ref={card} data-notice={notice.phase} data-partial={partial}>
      <p role="status" className="mail-notice-text">{text}</p>
      <IconButton icon={x} data-action="dismiss-notice" label={t('mail.actions.dismiss')} tooltip="end" onClick={onDismiss} />
      {canUndo ? <div className="mail-notice-actions"><button type="button" className="btn btn-quiet" data-action="undo" onClick={onUndo}>{t('mail.actions.undo')}</button></div> : null}
      {leaves === null ? null : <span key={notice.phase} className="mail-notice-time" aria-hidden="true" data-held={held} style={{ animationDuration: `${leaves}ms` }} />}
    </div>
  );
}

export function MarkReadSetting({ value, onChange }: { value: MarkReadPreference; onChange(v: MarkReadPreference): void }) {
  const t = useT();
  return (
    <label className="mark-read-setting">
      <span>{t('mail.markRead.label')}</span>
      <select id="mark-read-preference" value={value}
        onChange={(e) => onChange(MARK_READ_PREFERENCES.find((p) => p === e.currentTarget.value) ?? value)}>
        {MARK_READ_PREFERENCES.map((p) => <option key={p} value={p}>{t(`mail.markRead.${p}`)}</option>)}
      </select>
    </label>
  );
}

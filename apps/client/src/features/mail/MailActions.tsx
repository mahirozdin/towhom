// SPDX-License-Identifier: AGPL-3.0-only
// Action bar, result/undo notice and mark-read preference of the mail workspace (P11.06; logic in mailActions.ts).
import { useRef } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { x } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { MailboxFolder } from '../../store/mailboxes';
import { useLeaveAfter } from '../shell/useLeaveAfter';
import {
  type ActionRequest, type BatchResult, MARK_READ_PREFERENCES, type MarkReadPreference, type UndoResult, actionLabel,
  destinationFolder, doneCount, failedCount, moveTargets, spamRequest,
} from './mailActions';

export interface ActionBarProps {
  /** The messages the bar acts on (the selection, or the open message). */
  targets: readonly StoredMessage[];
  /** Provider folders of the active mailboxes (the move menu lists those of the targets' mailbox). */
  folders: readonly MailboxFolder[];
  /** Shown as "Selected: n" with a clear button when the bar acts on a selection. */
  selection?: { onClear(): void };
  onAction(request: ActionRequest): void;
}

export function ActionBar({ targets, folders, selection, onAction }: ActionBarProps) {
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
      {selection ? (
        <>
          <span className="mail-actions-count" data-count="selected">{t('mail.actions.selected', { count: targets.length })}</span>
          <button type="button" data-action="clear-selection" onClick={selection.onClear}>{t('mail.actions.clear')}</button>
        </>
      ) : null}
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
      {single !== undefined && moveTo.length > 0 ? (
        <label className="mail-actions-move">
          <span>{t('mail.actions.move')}</span>
          <select data-action="move" value="" onChange={(e) => {
            const target = e.currentTarget.value;
            if (target !== '') onAction({ kind: 'move', targetFolderId: target, targetAccountId: single });
          }}>
            <option value="">{t('mail.actions.moveChoose')}</option>
            {moveTo.map((f) => <option key={f.folderId} value={f.folderId}>{f.name}</option>)}
          </select>
        </label>
      ) : null}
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

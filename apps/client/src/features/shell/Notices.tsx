// SPDX-License-Identifier: AGPL-3.0-only
// The one place that says what became of things (P22.02, docs/product/ux.md "Notices"): the newest mail action, deleted
// draft, snooze, follow-up or scheduled message and the outgoing sends, at most two cards. It stands beside the workspace, so it is there on every screen, and in a
// row of the grid of its own, so it covers nothing. The question about notifications waits until no card is there.
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { restFocus } from '../../design/controls/layer';
import { x } from '../../design/icons/entry';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import { DraftNoticeBar } from '../mail/DraftsView';
import { type FolderNotice, backText, failureText as folderFailureText, returnedText, undoneText, unpinnedText } from '../folders/refusals';
import { FOLDER_LIMITS } from '../../store/folderFilter';
import { ActionNoticeBar, noticeRequest } from '../mail/MailActions';
import { useLeaveAfter } from './useLeaveAfter';
import type { MailNotices, ReminderFailure, ReminderNotice } from './useMailNotices';

export interface NoticesProps {
  notices: MailNotices;
  /** How long a settled notice stays (default 10 s; 0 = until dismissed). */
  closeAfterMs?: number | undefined;
  /** The outgoing sends; told whether it shows any. */
  outgoing?(onShown: (shown: boolean) => void): ReactNode;
  /** Opens the list Scheduled. */
  onScheduled(): void;
  /** Opens the draft that was not sent. */
  onDraft(draftId: string): void;
  /** The question about notifications. */
  prompt?: ReactNode;
}

/** "Scheduled for …" with the way to the list that can cancel it (P22.15). */
function ScheduledNotice({ at, closeAfterMs = 10_000, onShow, onDismiss }: { at: number; closeAfterMs?: number | undefined; onShow(): void; onDismiss(): void }) {
  const t = useT();
  const locale = useLocale();
  const card = useRef<HTMLDivElement>(null);
  const leaves = closeAfterMs > 0 ? closeAfterMs : null;
  const { held } = useLeaveAfter(card, leaves, at, onDismiss);
  return (
    <div className="mail-notice" ref={card} data-notice="scheduled">
      <p role="status" className="mail-notice-text">{t('mail.compose.scheduledFor', { time: new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' }).format(at) })}</p>
      <IconButton icon={x} data-action="dismiss-notice" label={t('mail.actions.dismiss')} tooltip="end" onClick={onDismiss} />
      <div className="mail-notice-actions"><button type="button" className="btn btn-quiet" data-action="show-scheduled" onClick={onShow}>{t('mail.compose.scheduledShow')}</button></div>
      {leaves === null ? null : <span className="mail-notice-time" aria-hidden="true" data-held={held} style={{ animationDuration: `${leaves}ms` }} />}
    </div>
  );
}

/** Its composer closed before the message was checked or could go: it was not sent (P22.44). It stays until the user has seen it. */
function NotSentNotice({ onOpen, onDismiss }: { onOpen(): void; onDismiss(): void }) {
  const t = useT();
  return (
    <div className="mail-notice" data-notice="not-sent">
      <p role="status" className="mail-notice-text">{t('mail.compose.notSent')}</p>
      <IconButton icon={x} data-action="dismiss-notice" label={t('mail.actions.dismiss')} tooltip="end" onClick={onDismiss} />
      <div className="mail-notice-actions"><button type="button" className="btn btn-quiet" data-action="open-not-sent" onClick={onOpen}>{t('mail.compose.open')}</button></div>
    </div>
  );
}

const partlyText = (t: Translate, f: ReminderFailure) => t('reminders.actionPartial', { failed: f.count, count: f.total });
/** What did not happen, and why: two sentences (P22.34). */
const failureText = (t: Translate, f: ReminderFailure) => `${t(`reminders.failed.${f.what}`)} ${t(f.offline ? 'reminders.failed.offline' : 'reminders.failed.refused')}`;

/** "Snoozed until …" or "Waiting for a reply until …", and what became of its Undo (P22.17). */
function ReminderNoticeBar({ notice, closeAfterMs = 10_000, onUndo, onDismiss }: { notice: ReminderNotice; closeAfterMs?: number | undefined; onUndo(): void; onDismiss(): void }) {
  const t = useT();
  const locale = useLocale();
  const card = useRef<HTMLDivElement>(null);
  const { phase } = notice;
  // what did not work stays until the user has seen it, as after a mail action
  const leaves = closeAfterMs > 0 && ((phase === 'done' && notice.missed === null) || (phase === 'undone' && notice.notUndone === 0)) ? closeAfterMs : null;
  const { held } = useLeaveAfter(card, leaves, notice, onDismiss);
  const missed = phase === 'done' ? notice.missed : null;
  const text = phase === 'failed' ? failureText(t, notice.failure)
    : phase === 'undoing' ? t('mail.actions.undoing')
    : phase === 'undone' ? notice.notUndone === 0 ? t('mail.actions.undone')
      : notice.undone === 0 ? t('mail.actions.undoFailed') : t('mail.actions.undoPartial', { done: notice.undone, total: notice.undone + notice.notUndone })
      : t(notice.request.kind === 'snooze' ? 'reminders.status.until' : 'reminders.status.waiting', { time: new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' }).format(notice.request.at) });
  return (
    <div className="mail-notice" ref={card} data-notice={phase === 'failed' ? notice.failure.what : notice.request.kind} data-phase={phase}>
      <p role={phase === 'failed' ? 'alert' : 'status'} className="mail-notice-text">{missed ? `${text}. ${partlyText(t, missed)}` : text}</p>
      <IconButton icon={x} data-action="dismiss-notice" label={t('mail.actions.dismiss')} tooltip="end" onClick={onDismiss} />
      {phase === 'done' ? <div className="mail-notice-actions"><button type="button" className="btn btn-quiet" data-action="undo" onClick={onUndo}>{t('mail.actions.undo')}</button></div> : null}
      {leaves === null ? null : <span key={phase} className="mail-notice-time" aria-hidden="true" data-held={held} style={{ animationDuration: `${leaves}ms` }} />}
    </div>
  );
}

const folderText = (t: Translate, notice: FolderNotice): string => {
  switch (notice.phase) {
    case 'failed':
      return folderFailureText(t, notice);
    case 'undone':
      return undoneText(t, notice);
    case 'unpinned':
      return unpinnedText(t, notice);
    case 'returned':
      return returnedText(t, notice);
    case 'pinLate':
      return t('folders.move.pinLate', { folder: notice.name, limit: FOLDER_LIMITS.max_pinned });
    case 'gone':
      return t('folders.goneElsewhere', { folder: notice.name });
    case 'back':
      return backText(t, notice);
    case 'deleted':
      return t('folders.deleted', { folder: notice.name });
  }
};

/** "{folder} deleted" with Undo, or what the server did not do to a folder and why (P25.07); that stays until the user has seen it. */
function FolderNoticeBar({ notice, closeAfterMs = 10_000, onUndo, onDismiss }: { notice: FolderNotice; closeAfterMs?: number | undefined; onUndo(): void; onDismiss(): void }) {
  const t = useT();
  const card = useRef<HTMLDivElement>(null);
  const failed = notice.phase === 'failed' || notice.phase === 'returned';
  const leaves = closeAfterMs > 0 && !failed ? closeAfterMs : null;
  const { held } = useLeaveAfter(card, leaves, notice, onDismiss);
  return (
    <div className="mail-notice" ref={card} data-notice="folder" data-phase={notice.phase}>
      <p role={failed ? 'alert' : 'status'} className="mail-notice-text">{folderText(t, notice)}</p>
      <IconButton icon={x} data-action="dismiss-notice" label={t('mail.actions.dismiss')} tooltip="end" onClick={onDismiss} />
      {notice.phase !== 'deleted' ? null : <div className="mail-notice-actions"><button type="button" className="btn btn-quiet" data-action="undo" onClick={onUndo}>{t('mail.actions.undo')}</button></div>}
      {leaves === null ? null : <span className="mail-notice-time" aria-hidden="true" data-held={held} style={{ animationDuration: `${leaves}ms` }} />}
    </div>
  );
}

export function Notices({ notices, closeAfterMs, outgoing, onScheduled, onDraft, prompt }: NoticesProps) {
  const [sends, setSends] = useState(false);
  const { action, deleted, undoFailed, scheduled, notSent, reminded, folder } = notices;
  // the notice on screen may be older than the last action: its Undo names its own (P22-R0-1)
  const card = action ? (
    <ActionNoticeBar notice={action} folders={notices.folders} onUndo={() => notices.undo(noticeRequest(action))} onDismiss={notices.dismissAction}
      {...(closeAfterMs === undefined ? {} : { closeAfterMs })} />
  ) : deleted.length > 0 || undoFailed ? (
    <DraftNoticeBar deleted={deleted} failed={undoFailed} onUndo={notices.undoDrafts} onDismiss={notices.dismissDrafts} />
  ) : reminded ? (
    <ReminderNoticeBar notice={reminded} closeAfterMs={closeAfterMs} onUndo={() => reminded.phase !== 'failed' && notices.undo(reminded.request)} onDismiss={notices.dismissReminded} />
  ) : folder ? (
    <FolderNoticeBar notice={folder} closeAfterMs={closeAfterMs} onUndo={notices.undoFolder} onDismiss={notices.dismissFolder} />
  ) : scheduled !== null ? (
    <ScheduledNotice at={scheduled} closeAfterMs={closeAfterMs} onDismiss={notices.dismissScheduled} onShow={() => {
      notices.dismissScheduled();
      onScheduled();
    }} />
  ) : notSent !== null ? (
    <NotSentNotice onDismiss={() => notices.dismissNotSent()} onOpen={() => {
      notices.dismissNotSent();
      onDraft(notSent);
    }} />
  ) : null;

  // The focus stays in the page when the button or card that had it goes: on the card, else where the user reads.
  const region = useRef<HTMLDivElement>(null);
  const focused = useRef<Element | null>(null);
  useEffect(() => {
    const last = focused.current;
    if (!last || last.isConnected) return;
    focused.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const next = region.current?.querySelector<HTMLElement>('button');
    if (next) next.focus();
    else restFocus();
  });
  return (
    <div className="shell-notices" ref={region} onFocus={(e) => { focused.current = e.target; }}>
      {outgoing?.(setSends)}
      {card}
      {card || sends ? null : prompt}
    </div>
  );
}

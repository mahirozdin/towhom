// SPDX-License-Identifier: AGPL-3.0-only
// The bar over the open message (P22.04), the bar over ticked rows (P22.03), the result/undo notice and the mark-read
// preference of the mail workspace (P11.06; logic in mailActions.ts).
import { type ReactNode, useRef, useState } from 'react';
import type { ReplyMode } from '../../composer/reply';
import { IconButton } from '../../design/controls/IconButton';
import { Menu, type MenuEntry, type MenuItem } from '../../design/controls/Menu';
import type { IconShape } from '../../design/Icon';
import { arrowLeft, x } from '../../design/icons/entry';
import {
  alarmClock, archive, chevronDown, chevronUp, clock, code, ellipsis, folderInput, forward, list, mail, mailOpen, mailX, octagonAlert, reply, replyAll, star, trash2,
} from '../../design/icons/mail';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { MailboxFolder } from '../../store/mailboxes';
import type { CommandId } from '../commands/shortcuts';
import { roleNames } from './folderNames';
import { FolderList, MoveMenu, type MoveMenuControl, type OwnMoves } from './MoveMenu';
import { ReminderMenu, type ReminderMenuControl } from '../reminders/Reminders';
import type { MessageTools } from './messageTools';
import { useLeaveAfter } from '../shell/useLeaveAfter';
import {
  type ActionRequest, type BatchResult, type MoveTarget, type UndoResult, actionLabel,
  type MoveNames, destinationFolder, doneCount, failedCount, isDraft, moveTargets, movedBy, spamRequest,
} from './mailActions';

/** How much of the reader's bar has room (p22-design.md, P22.04a): what does not stand in it comes first in its More menu. */
export type BarSize = 'full' | 'short' | 'phone';

export interface ActionBarProps extends OwnMoves {
  /** The open message. */
  message: StoredMessage;
  size: BarSize;
  /** Provider folders of the active mailboxes (the move menu lists those of the message's mailbox). */
  folders: readonly MailboxFolder[];
  /** Omitted = nothing can be changed here (a message this device does not hold, a workspace that only reads). */
  onAction?: ((request: ActionRequest) => void) | undefined;
  move: MoveMenuControl;
  /** The mailboxes, by address. */
  accounts?: MoveNames['accounts'];
  /** The user's own addresses (`FolderMoves`): what came from one can go to Sent. */
  ownAddresses?: ReadonlySet<string>;
  /** Omitted = nothing can be snoozed or followed up here. */
  reminders?: ReminderMenuControl | undefined;
  /** What the message offers itself; null while its text is not there. */
  tools: MessageTools | null;
  /** The messages before and after it in the list; null at its ends. */
  onPrevious: (() => void) | null;
  onNext: (() => void) | null;
  onBack(): void;
  keysOf(command: CommandId): string | undefined;
  /** The heading that takes the focus when the message opens on a phone. */
  children?: ReactNode;
}

type Keys = (command: CommandId) => { keys?: string };
const keysProps = (keysOf: (command: CommandId) => string | undefined): Keys => (command) => {
  const keys = keysOf(command);
  return keys === undefined ? {} : { keys };
};
export const item = (action: string, label: string, icon: IconShape, onSelect: () => void, more: Partial<MenuItem> = {}): MenuItem =>
  ({ key: action, label, icon, onSelect, ...more, data: { 'data-action': action } });
/** Groups with a line between them; an empty group has none. */
const grouped = (...groups: readonly MenuItem[][]): MenuEntry[] =>
  groups.filter((g) => g.length > 0).flatMap((g, i): MenuEntry[] => (i === 0 ? g : ['separator', ...g]));

/** The entries for what a message offers itself: in the bar's menu, or in the menu of its own head (MessageReader.tsx). */
export function toolItems(tools: MessageTools, t: Translate): { unsubscribe: MenuItem[]; view: MenuItem[] } {
  return {
    unsubscribe: tools.unsubscribe ? [item('unsubscribe', t('mail.reader.unsubscribe'), mailX, () => tools.run('unsubscribe'))] : [],
    view: [
      item('headers', t('mail.reader.details'), list, () => tools.run('headers'), { toggled: tools.panel === 'headers' }),
      item('source', t(tools.panel === 'source' ? 'mail.reader.hideSource' : 'mail.reader.showSource'), code, () => tools.run('source')),
    ],
  };
}

/** The answers to one message, for the menu in its own head: the bar below the text answers the opened one (P22.35). */
export function answerItems(answer: (mode: ReplyMode) => void, t: Translate): MenuItem[] {
  return [
    item('reply', t('mail.compose.reply'), reply, () => answer('reply')),
    item('reply-all', t('mail.compose.replyAll'), replyAll, () => answer('replyAll')),
    item('forward', t('mail.compose.forward'), forward, () => answer('forward')),
  ];
}

/** Archive or Delete. Where it would change nothing it keeps its place and does nothing: no other button moves under the pointer (P22.32). */
export function LeaveButton({ kind, targets, folders, onAction, keys, tooltip = 'start' }: {
  kind: 'archive' | 'trash'; targets: readonly StoredMessage[]; folders: readonly MailboxFolder[]; onAction(request: ActionRequest): void; keys: { keys?: string }; tooltip?: 'start' | 'up';
}) {
  const t = useT();
  const off = movedBy({ kind }, targets, folders).length === 0;
  return (
    <IconButton icon={kind === 'archive' ? archive : trash2} data-action={kind} label={t(`mail.actions.${kind}`)} tooltip={tooltip} {...keys} {...(off ? { 'aria-disabled': true } : {})}
      onClick={() => (off ? undefined : onAction({ kind }))} />
  );
}

/** The one bar over the open message: each action stands in it or in its More menu, never in both (P22.04). */
export function ActionBar({ message, size, folders, onAction, move, ownTargets, onMoveTo, accounts = [], ownAddresses, reminders, tools, onPrevious, onNext, onBack, keysOf, children }: ActionBarProps) {
  const t = useT();
  const more = useRef<HTMLButtonElement>(null);
  const snooze = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const withKeys = keysProps(keysOf);
  const targets = [message];
  const { seen, flagged } = message.flags;
  const moveTo = moveTargets(targets, folders, undefined, ownAddresses);
  const spam = spamRequest(targets, folders);
  const act = onAction ?? (() => undefined);
  const can = onAction !== undefined;
  const starring = { action: flagged ? 'unstar' : 'star', label: t(flagged ? 'mail.actions.unstar' : 'mail.actions.star'), run: () => act({ kind: 'set_flagged', value: !flagged }) };
  const reading = { action: seen ? 'unread' : 'read', label: t(seen ? 'mail.actions.unread' : 'mail.actions.read'), icon: seen ? mail : mailOpen, run: () => act({ kind: 'set_read', value: !seen }) };
  const offered = tools?.messageId === message.messageId ? toolItems(tools, t) : null;
  const step = (action: 'previous' | 'next', run: (() => void) | null) => ({
    action, icon: action === 'previous' ? chevronUp : chevronDown, label: t(`commands.cmd.${action}`), run, keys: withKeys(`nav.${action}`),
  });
  const steps = [step('previous', onPrevious), step('next', onNext)];
  const entries = grouped(
    size === 'full' || !can ? [] : [
      item(starring.action, starring.label, star, starring.run, withKeys('mail.star')),
      item(reading.action, reading.label, reading.icon, reading.run),
    ],
    size === 'short' ? steps.map((s) => item(s.action, s.label, s.icon, () => s.run?.(), { ...s.keys, disabled: s.run === null })) : [],
    [
      ...(can && reminders && !isDraft(message, folders) ? [item('follow-up', t('reminders.action.followup'), clock, () => reminders.start('followup'))] : []),
      ...(can && spam ? [item(spam.request.spam ? 'spam' : 'not-spam', t(spam.request.spam ? 'mail.actions.spam' : 'mail.actions.notSpam'), octagonAlert, () => act(spam.request))] : []),
      ...(offered?.unsubscribe ?? []),
    ],
    offered?.view ?? [],
    size === 'phone' ? [] : [item('close-reader', t('commands.cmd.back'), arrowLeft, onBack, withKeys('nav.back'))],
  );
  return (
    <header className="reader-bar" data-size={size}>
      {size === 'phone' ? <IconButton icon={arrowLeft} data-action="back" label={t('mail.workspace.back')} onClick={onBack} /> : null}
      {children}
      {size === 'phone' ? <span className="spacer" /> : null}
      <div className={can ? 'mail-actions' : 'reader-tools'} role="toolbar" aria-label={t('mail.actions.toolbar')}>
        {can ? (
          <>
            <LeaveButton kind="archive" targets={targets} folders={folders} onAction={act} keys={withKeys('mail.archive')} />
            <LeaveButton kind="trash" targets={targets} folders={folders} onAction={act} keys={withKeys('mail.trash')} />
            <MoveMenu folders={moveTo} ownTargets={ownTargets} onMoveTo={onMoveTo} accounts={accounts} control={move} sheet={size === 'phone'} keys={keysOf('mail.move')} notIn={() => ''} onMove={(to) => act({ kind: 'move', targets: to.targets })} />
            {reminders ? (
              <span className="menu-layer">
                <IconButton ref={snooze} icon={alarmClock} data-action="snooze" label={t('reminders.action.snooze')} {...withKeys('mail.snooze')}
                  aria-haspopup="menu" aria-expanded={reminders.kind === 'snooze'} onClick={() => (reminders.kind === 'snooze' ? reminders.onClose() : reminders.start('snooze'))} />
                {reminders.kind === 'snooze' ? <ReminderMenu control={reminders} opener={snooze} /> : null}
              </span>
            ) : null}
            {size === 'full' ? (
              <>
                <IconButton icon={star} data-action={starring.action} label={starring.label} pressed={flagged} {...withKeys('mail.star')} onClick={starring.run} />
                <IconButton icon={reading.icon} data-action={reading.action} label={reading.label} onClick={reading.run} />
              </>
            ) : null}
          </>
        ) : null}
        {entries.length > 0 ? (
          <span className="menu-layer">
            <IconButton ref={more} icon={ellipsis} data-action="more" label={t('mail.actions.more')} tooltip="end" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
            <Menu open={open} onClose={() => setOpen(false)} opener={more} label={t('mail.actions.more')} entries={entries} />
            {can && reminders?.kind === 'followup' ? <ReminderMenu control={reminders} opener={more} /> : null}
          </span>
        ) : null}
      </div>
      {size === 'full' ? (
        <>
          <span className="spacer" />
          {steps.map((s) => (
            // not `disabled`: at the end of the list the focus would fall to the page
            <IconButton key={s.action} icon={s.icon} data-action={s.action} label={s.label} tooltip="end" {...s.keys} {...(s.run ? {} : { 'aria-disabled': true })} onClick={() => s.run?.()} />
          ))}
        </>
      ) : null}
    </header>
  );
}

export interface BulkBarProps extends OwnMoves {
  /** The ticked messages. */
  targets: readonly StoredMessage[];
  folders: readonly MailboxFolder[];
  /** The mailboxes in their order, by address: a folder that one of them does not have says so (P24.04). */
  accounts: MoveNames['accounts'];
  /** The user's own addresses (`FolderMoves`): what came from one can go to Sent. */
  ownAddresses?: ReadonlySet<string>;
  onAction(request: ActionRequest): void;
  /** From 1280 px "Move to" has its own button; below that it is the first item of More. */
  wide: boolean;
  /** A list under 360 px: the count is a number to the eye, and the whole text to a screen reader. */
  narrow: boolean;
  onClear(): void;
  /** Omitted = nothing can be snoozed here. */
  onSnooze?: (() => void) | undefined;
  /** The menu of snooze times (P22.04). */
  reminders?: ReminderMenuControl | undefined;
  move: MoveMenuControl;
  keysOf(command: CommandId): string | undefined;
}

/** What the ticked messages offer, for the bar of every width. */
export function useBulkActions({ targets, folders, accounts, ownAddresses, onAction, onSnooze, ownTargets, onMoveTo, keysOf }: Pick<BulkBarProps, 'targets' | 'folders' | 'accounts' | 'ownAddresses' | 'onAction' | 'onSnooze' | 'ownTargets' | 'onMoveTo' | 'keysOf'>) {
  const t = useT();
  const locale = useLocale();
  const allSeen = targets.every((m) => m.flags.seen);
  const allFlagged = targets.every((m) => m.flags.flagged);
  const moveTo = moveTargets(targets, folders, { accounts, roles: roleNames(t) }, ownAddresses);
  const spam = spamRequest(targets, folders);
  const onMove = (to: MoveTarget) => onAction({ kind: 'move', targets: to.targets });
  const notIn = (ids: readonly string[]) => t('mail.actions.notIn', {
    accounts: new Intl.ListFormat(locale, { type: 'conjunction' }).format(ids.map((id) => accounts.find((a) => a.accountId === id)?.address ?? id)),
  });
  const withKeys = keysProps(keysOf);
  const moves = { folders: moveTo, ownTargets, onMoveTo, accounts, onMove, notIn };
  const canMove = moveTo.length + (ownTargets?.length ?? 0) > 0;
  const entries = [
    item(allFlagged ? 'unstar' : 'star', allFlagged ? t('mail.actions.unstar') : t('mail.actions.star'), star, () => onAction({ kind: 'set_flagged', value: !allFlagged }), withKeys('mail.star')),
    ...(spam ? [item(spam.request.spam ? 'spam' : 'not-spam', t(spam.request.spam ? 'mail.actions.spam' : 'mail.actions.notSpam'), octagonAlert, () => onAction(spam.request),
      spam.missing.length === 0 ? {} : { disabled: true, detail: notIn(spam.missing) })] : []),
    ...(onSnooze ? [item('snooze', t('reminders.action.snooze'), alarmClock, onSnooze, withKeys('mail.snooze'))] : []),
  ];
  const reading = { action: allSeen ? 'unread' : 'read', icon: allSeen ? mail : mailOpen, label: t(allSeen ? 'mail.actions.unread' : 'mail.actions.read'), run: () => onAction({ kind: 'set_read', value: !allSeen }) };
  return { withKeys, moves, canMove, entries, reading, count: t('mail.actions.selected', { count: targets.length }) };
}

/** The bar over ticked rows; it stands in place of the list head (P22.03). On a phone it is PhoneSelection.tsx. */
export function BulkBar({ wide, narrow, onClear, reminders, move, ...bulk }: BulkBarProps) {
  const t = useT();
  const { targets, folders, onAction, keysOf } = bulk;
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { withKeys, moves, canMove, entries: others, reading, count } = useBulkActions(bulk);
  const entries = [...(!wide && canMove ? [item('move', t('mail.actions.move'), folderInput, () => move.onOpen(true), withKeys('mail.move'))] : []), ...others];
  return (
    <div className="mail-actions mail-actions-bulk" role="toolbar" aria-label={t('mail.actions.toolbar')} data-targets={targets.length}>
      <IconButton icon={x} data-action="clear-selection" label={t('mail.actions.clear')} onClick={onClear} />
      {narrow ? <span className="mail-actions-count" aria-hidden="true">{targets.length}</span> : null}
      <span className={narrow ? 'visually-hidden' : 'mail-actions-count'} data-count="selected">{count}</span>
      <span className="spacer" />
      <LeaveButton kind="archive" targets={targets} folders={folders} onAction={onAction} keys={withKeys('mail.archive')} />
      <LeaveButton kind="trash" targets={targets} folders={folders} onAction={onAction} keys={withKeys('mail.trash')} />
      <IconButton icon={reading.icon} data-action={reading.action} label={reading.label} tooltip="end" onClick={reading.run} />
      {wide ? <MoveMenu {...moves} control={move} keys={keysOf('mail.move')} /> : null}
      <span className="menu-layer">
        <IconButton ref={more} icon={ellipsis} data-action="more" label={t('mail.actions.more')} tooltip="end" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
        <Menu open={open} onClose={() => setOpen(false)} opener={more} label={t('mail.actions.more')} entries={entries} placement="end" />
        {wide ? null : <FolderList {...moves} open={move.open && canMove} opener={more} onClose={() => move.onOpen(false)} />}
        {reminders && reminders.kind !== null ? <ReminderMenu control={reminders} opener={more} /> : null}
      </span>
    </div>
  );
}

/** The last action's notice: what changed, what did not (partial success), and Undo. */
export type ActionNotice =
  | { phase: 'saving'; request: ActionRequest; total: number }
  | { phase: 'done'; result: BatchResult }
  | { phase: 'undoing'; request: ActionRequest }
  | { phase: 'undone'; result: BatchResult; undo: UndoResult };

/** The action a notice is about. */
export const noticeRequest = (n: ActionNotice): ActionRequest => (n.phase === 'saving' || n.phase === 'undoing' ? n.request : n.result.request);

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
  const request = noticeRequest(notice);
  const label = t(`mail.actions.result.${actionLabel(request)}`);
  let text: string;
  if (notice.phase === 'saving') text = t('mail.actions.summary', { label, count: notice.total });
  else if (notice.phase === 'undoing') text = t('mail.actions.undoing');
  else if (notice.phase === 'undone') {
    const { undone, notUndone, movingBack, left, labelStays = [] } = notice.undo;
    // folders of several mailboxes that read the same are named once (P24.04)
    const names = (accountIds: readonly string[]) => new Set(accountIds.flatMap((id) => destinationFolder(request, id, folders)?.name ?? []));
    const rest = new Map<string, number>();
    for (const { accountId, count } of left) for (const folder of names([accountId])) rest.set(folder, (rest.get(folder) ?? 0) + count);
    // a message the provider may still have in Trash is never called "Undone" (P20.09)
    text = [
      movingBack > 0
        ? notUndone > 0 ? t('mail.actions.undoMovingPartial', { count: undone, total: undone + notUndone })
          : t('mail.actions.undoMoving', { count: undone })
        : notUndone === 0 ? t('mail.actions.undone')
        : undone === 0 ? t('mail.actions.undoFailed') : t('mail.actions.undoPartial', { done: undone, total: undone + notUndone }),
      ...[...rest].map(([folder, count]) => t('mail.actions.undoLeft', { count, folder })),
      ...[...names(labelStays)].map((folder) => t('mail.actions.undoLabelStays', { folder })),
    ].join(' ');
  }
  else {
    const r = notice.result;
    const failed = failedCount(r);
    text = failed === 0 ? t('mail.actions.summary', { label, count: doneCount(r) })
      : t('mail.actions.partial', {
        label, done: doneCount(r), count: r.total, failed,
        reason: t(`mail.actions.reason.${r.failed[0]?.reason ?? 'error'}`),
      });
  }
  const partial = (notice.phase === 'done' && failedCount(notice.result) > 0) || (notice.phase === 'undone' && notice.undo.notUndone + (notice.undo.labelStays?.length ?? 0) > 0);
  const canUndo = notice.phase === 'saving' || (notice.phase === 'done' && notice.result.queued.length > 0);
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


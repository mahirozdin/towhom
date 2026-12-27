// SPDX-License-Identifier: AGPL-3.0-only
// One row of the message list (InboxList.tsx; P22.03): who, what, when and which mailbox. The selection checkbox (P11.06)
// lies over the avatar, before the row button: its area is there all the time, so a touch screen needs no gesture.
// Every prop is a value or a stable callback, so InboxList memoizes the row: an optimistic action (P11-K2, ≤ 50 ms
// feedback) re-renders only the rows it changed, not the whole list.
// The order of the elements is the accessible name: unread, sender, subject, snippet, marks, date, mailbox; the grid of
// design/css/list.ts places them.
import type { ReactNode } from 'react';
import { Avatar } from '../../design/controls/Avatar';
import { Icon, type IconShape } from '../../design/Icon';
import { server } from '../../design/icons/entry';
import { mail, paperclip, refreshCw, star } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import type { StoredMessage } from '../../store/localStore';
import { type RowAccount, RowAccountName } from './rowAccount';
import { Marked, type RowMarks } from './markMatches';
import { rowDate } from './rowDate';

export interface InboxRowProps {
  message: StoredMessage;
  /** Position in the whole list (0-based); the row is placed at index × height. */
  index: number;
  /** The height of every row in px (design rowHeight()). */
  height: number;
  /** Two lines: without the avatar and the snippet. */
  compact: boolean;
  /** The day it is, YYYY-MM-DD (rowDate.ts). */
  today: string;
  /** aria-setsize: the list length, or -1 while more pages exist. */
  setSize: number;
  /** The row is the open message. */
  current: boolean;
  onOpen(message: StoredMessage): void;
  /** Selection checkbox state; undefined = no selection checkbox. */
  checked?: boolean;
  /** `range`: with Shift, the rows from the last one to here (P22.17). */
  onToggle?(message: StoredMessage, range: boolean): void;
  account?(accountId: string): RowAccount | undefined;
  showImportance: boolean;
  rowAside?(message: StoredMessage): ReactNode;
  rowBadge?(message: StoredMessage): string | null;
  /** A list of sent mail or drafts: the row says whom the message goes to, not who wrote it (P22.32). */
  outgoing?: boolean;
  /** The words of the search whose result this is. */
  marks?: RowMarks;
}

/** An icon that means something: its text is for whoever does not see it. */
function Mark({ of, text, filled = false }: { of: IconShape; text: string; filled?: boolean }) {
  return <><Icon of={of} small filled={filled} /><span className="visually-hidden">{text}</span></>;
}

export function InboxRowView({
  message: m, index, height, compact, today, setSize, current, onOpen, checked, onToggle, account, showImportance, rowAside, rowBadge, marks, outgoing = false,
}: InboxRowProps) {
  const t = useT();
  const locale = useLocale();
  /** The headers are on their way (P22.32); `envelopeMissing`: they never come. */
  const loading = m.envelope === null && !m.envelopeMissing && !m.remoteOnly;
  const to = outgoing ? m.recipients : undefined;
  const people = (to ?? [m.envelope?.sender ?? '']).map((raw) => raw.trim()).filter(Boolean);
  const names = people.map((raw) => parseMailbox(raw)).map(({ name, address }) => name || address);
  const sender = names.length === 0 ? t(to ? 'mail.drafts.noRecipient' : 'mail.message.noSender') : to ? t('mail.reader.to', { recipients: names.join(', ') }) : names.join(', ');
  const subject = loading ? t('mail.message.loading') : m.envelope?.subject || t('mail.message.noSubject');
  const badge = rowBadge ? rowBadge(m) : null;
  const date = rowDate(m.receivedAt, today, locale, t);
  const mailbox = account?.(m.accountId);
  const uncertain = showImportance && (m.importance.decision === 'needs_review' || m.importance.decision === 'pending') ? m.importance.decision : null;
  return (
    <li className="inbox-item" aria-setsize={setSize} aria-posinset={index + 1} {...(checked === undefined ? {} : { 'data-checked': checked })}
      style={{ top: index * height, height }}>
      {checked !== undefined && onToggle ? (
        <label className="inbox-select-hit">
          <input type="checkbox" className="inbox-select checkbox" data-select={m.messageId} checked={checked}
            aria-label={t('mail.actions.select', { subject })} onChange={(e) => onToggle(m, (e.nativeEvent as MouseEvent).shiftKey)} />
        </label>
      ) : null}
      <button type="button" className="inbox-row" data-message-id={m.messageId} data-unread={!m.flags.seen}
        data-pending={m.pending} data-flagged={m.flags.flagged} data-account={m.accountId} data-importance={m.importance.decision} {...(loading ? { 'data-loading': true } : {})}
        aria-current={current} onClick={() => onOpen(m)}>
        {compact ? null : <span className="inbox-avatar">{loading || (to && names.length === 0) ? <span className="avatar avatar-nobody" aria-hidden="true"><Icon of={mail} /></span> : <Avatar name={names[0] ?? sender} />}</span>}
        {m.flags.seen ? null : <span className="inbox-unread"><span className="visually-hidden">{t('mail.message.unread')}</span></span>}
        {loading ? (
          <>
            <span className="inbox-sender inbox-line"><span className="visually-hidden">{subject}</span><span className="skeleton-line" /></span>
            <span className="inbox-subject inbox-line"><span className="skeleton-line" /></span>
          </>
        ) : (
          <>
            <span className="inbox-sender" title={people.join(', ') || sender}><Marked text={sender} words={marks?.sender} /></span>
            <span className="inbox-subject" title={subject}><Marked text={subject} words={marks?.subject} /></span>
          </>
        )}
        {!compact && m.envelope?.snippet ? <span className="inbox-snippet"><Marked text={m.envelope.snippet} words={marks?.snippet} /></span> : null}
        <span className="inbox-meta">
          {m.envelope?.hasAttachments ? <span className="inbox-attachment"><Mark of={paperclip} text={t('mail.message.attachment')} /></span> : null}
          {m.flags.flagged ? <span className="inbox-star"><Mark of={star} text={t('mail.message.starred')} filled /></span> : null}
          {m.pending ? <span className="inbox-pending"><Mark of={refreshCw} text={t('mail.message.pending')} /></span> : null}
          {uncertain ? <span className="inbox-importance">{t(`mail.importance.${uncertain}`)}</span> : null}
          {date ? <time className="inbox-date" dateTime={m.receivedAt} title={date.full}>{date.short}</time> : null}
          {badge ? <span className="inbox-source" data-source="server" title={badge}><Mark of={server} text={badge} /></span> : null}
        </span>
        {mailbox ? <RowAccountName account={mailbox} /> : null}
      </button>
      {rowAside ? <span className="inbox-aside">{rowAside(m)}</span> : null}
    </li>
  );
}

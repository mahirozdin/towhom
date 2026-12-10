// SPDX-License-Identifier: AGPL-3.0-only
// One row of the inbox list (InboxList.tsx): the selection checkbox (P11.06), the row button with its mailbox,
// source badge, sender, subject, snippet, star, pending and importance markers, and an optional control beside it.
// Every prop is a value or a stable callback, so InboxList memoizes the row: an optimistic action (P11-K2, ≤ 50 ms
// feedback) re-renders only the rows it changed, not the whole list.
import type { ReactNode } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';

export const ROW_HEIGHT = 64;

export interface InboxRowProps {
  message: StoredMessage;
  /** Position in the whole list (0-based); the row is placed at index × ROW_HEIGHT. */
  index: number;
  /** aria-setsize: the list length, or -1 while more pages exist. */
  setSize: number;
  /** The row is the open message. */
  current: boolean;
  onOpen(message: StoredMessage): void;
  /** Selection checkbox state; undefined = no selection checkbox. */
  checked?: boolean;
  onToggle?(message: StoredMessage): void;
  accountLabel?(accountId: string): string;
  showImportance: boolean;
  rowAside?(message: StoredMessage): ReactNode;
  rowBadge?(message: StoredMessage): string | null;
}

export function InboxRowView({
  message: m, index, setSize, current, onOpen, checked, onToggle, accountLabel, showImportance, rowAside, rowBadge,
}: InboxRowProps) {
  const t = useT();
  const sender = m.envelope?.sender || t('mail.message.noSender');
  const subject = m.envelope?.subject || t('mail.message.noSubject');
  const badge = rowBadge ? rowBadge(m) : null;
  return (
    <li aria-setsize={setSize} aria-posinset={index + 1}
      style={{ position: 'absolute', top: index * ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 0, display: 'flex', alignItems: 'center' }}>
      {checked !== undefined && onToggle ? (
        <input type="checkbox" className="inbox-select" data-select={m.messageId} checked={checked}
          aria-label={t('mail.actions.select', { subject })} onChange={() => onToggle(m)} />
      ) : null}
      <button type="button" className="inbox-row" style={{ flex: '1 1 auto', minWidth: 0 }} data-message-id={m.messageId} data-unread={!m.flags.seen}
        data-pending={m.pending} data-flagged={m.flags.flagged} data-account={m.accountId} data-importance={m.importance.decision}
        aria-current={current} onClick={() => onOpen(m)}>
        {accountLabel ? <span className="inbox-account">{accountLabel(m.accountId)}</span> : null}
        {badge ? <span className="inbox-source" data-source="server">{badge}</span> : null}
        <span className="inbox-sender">{sender}</span>
        <span className="inbox-subject">{subject}</span>
        {m.envelope?.snippet ? <span className="inbox-snippet">{m.envelope.snippet}</span> : null}
        {m.flags.flagged ? <span className="inbox-star">{t('mail.message.starred')}</span> : null}
        {m.pending ? <span className="inbox-pending">{t('mail.message.pending')}</span> : null}
        {showImportance && (m.importance.decision === 'needs_review' || m.importance.decision === 'pending') ? (
          <span className="inbox-importance">{t(`mail.importance.${m.importance.decision}`)}</span>
        ) : null}
      </button>
      {rowAside ? rowAside(m) : null}
    </li>
  );
}

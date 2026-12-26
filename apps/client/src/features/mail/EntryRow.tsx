// SPDX-License-Identifier: AGPL-3.0-only
// A row of a list that is not made of received messages (P22.03): drafts, snoozed and scheduled mail, follow-ups, mail that
// was not sent. It looks like a message row and has its actions beside it. These lists are short: they are not virtualized,
// and a row may grow with its text.
import type { ReactNode } from 'react';
import { useSyncExternalStore } from 'react';
import { currentAppearance, rowHeight, subscribeAppearance } from '../../design/appearance';
import { Avatar } from '../../design/controls/Avatar';
import { Icon } from '../../design/Icon';
import { mail } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { type RowAccount, RowAccountName } from './rowAccount';
import { rowDate, useToday } from './rowDate';

export interface EntryRowProps {
  /** Who: the recipients or the sender. */
  name: string;
  /** `name` is a text in the place of a person: it gets a sign, not initials (P22.18). */
  nobody?: boolean;
  /** Omitted = the device does not know it. */
  subject?: string | undefined;
  /** The third line. */
  line?: ReactNode;
  /** The third line says what state the entry is in: it also shows in compact rows, and whole. */
  state?: boolean;
  /** RFC 3339; shown as in a message row. */
  date?: string | undefined;
  account?: RowAccount | undefined;
  current?: boolean;
  /** Omitted = the row cannot be opened; J and K still go to it (P22.17). */
  onOpen?: (() => void) | undefined;
  className?: string;
  itemClassName?: string;
  /** The buttons stand under the row: they are too wide to stand beside it. */
  below?: boolean;
  /** Hooks and state, on the list item. */
  data?: Readonly<Record<`data-${string}`, string>>;
  /** Buttons after the row. */
  children?: ReactNode;
}

export function EntryRow({ name, nobody = false, subject, line, state = false, date, account, current = false, onOpen, className, itemClassName, below = false, data, children }: EntryRowProps) {
  const t = useT();
  const locale = useLocale();
  const today = useToday();
  const compact = useSyncExternalStore(subscribeAppearance, currentAppearance, currentAppearance).density === 'compact';
  const at = date === undefined ? null : rowDate(date, today, locale, t);
  const classes = ['inbox-row', className].filter(Boolean).join(' ');
  const cells = (
    <>
      {compact ? null : <span className="inbox-avatar">{nobody ? <span className="avatar avatar-nobody" aria-hidden="true"><Icon of={mail} /></span> : <Avatar name={name} />}</span>}
      <span className="inbox-sender" dir="auto" title={name}>{name}</span>
      {subject === undefined ? null : <span className="inbox-subject" dir="auto" title={subject}>{subject}</span>}
      {line && (state || !compact) ? <span className={state ? 'inbox-snippet inbox-state' : 'inbox-snippet'}>{line}</span> : null}
      {at ? <span className="inbox-meta"><time className="inbox-date" dateTime={date} title={at.full}>{at.short}</time></span> : null}
      {account ? <RowAccountName account={account} /> : null}
    </>
  );
  const short = subject === undefined ? { 'data-short': true } : {};
  return (
    <li className={itemClassName ? `inbox-item ${itemClassName}` : 'inbox-item'} {...(below ? { 'data-below': true } : {})} style={{ minHeight: rowHeight() }} {...data}>
      {onOpen ? <button type="button" className={classes} {...short} aria-current={current} onClick={onOpen}>{cells}</button> : <div className={classes} tabIndex={-1} {...short}>{cells}</div>}
      {children ? <span className="inbox-aside">{children}</span> : null}
    </li>
  );
}

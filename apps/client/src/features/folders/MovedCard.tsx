// SPDX-License-Identifier: AGPL-3.0-only
// The messages of a move on a card: who wrote them and the subject, or how many they are (P26.06; in the sheet of a phone since P26.09). Names
// and subjects are the sender's: text, nothing else.
import type { HTMLAttributes, ReactNode } from 'react';
import { Avatar } from '../../design/controls/Avatar';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import type { StoredMessage } from '../../store/localStore';

/** Avatars of several senders. */
const FACES = 3;

/** The name of the sender, and what says that two messages have the same one. */
function senderOf(m: StoredMessage, t: Translate): { key: string; name: string } {
  const { name, address } = parseMailbox(m.envelope?.sender ?? '');
  return { key: address.toLowerCase() || name, name: name || address || t('mail.message.noSender') };
}

export function MovedCard({ messages, children, className = '', ...rest }: { messages: readonly StoredMessage[]; children?: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  const t = useT();
  const locale = useLocale();
  const [first] = messages;
  if (!first) return null;
  const senders = [...new Map(messages.map((m) => senderOf(m, t)).map((s) => [s.key, s.name])).values()];
  const names = new Intl.ListFormat(locale, { type: 'conjunction' }).format(senders);
  const loading = first.envelope === null && !first.envelopeMissing;
  const about = messages.length > 1
    ? senders.length > 1 ? t('folders.move.ofSenders', { count: messages.length, senders: senders.length }) : t('folders.suggest.count', { count: messages.length })
    : loading ? t('mail.message.loading') : first.envelope?.subject || t('mail.message.noSubject');
  return (
    <div {...rest} className={`move-question-card ${className}`.trim()}>
      <span className="move-question-faces">{senders.slice(0, FACES).map((name, i) => <Avatar key={i} name={name} />)}</span>
      <span className="move-question-about">
        <strong dir="auto" title={names}>{names}</strong>
        <span dir="auto" title={about}>{about}</span>
      </span>
      {children}
    </div>
  );
}

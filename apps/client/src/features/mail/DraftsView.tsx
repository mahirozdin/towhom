// SPDX-License-Identifier: AGPL-3.0-only
// The Drafts view (P21.05, UX-04; docs/product/ux.md "Drafts in the shipped app"): the drafts of this device that are
// still being written, of every mailbox, last changed first. A click goes on where the user stopped. A queued send is not
// a draft any more and is not listed. A draft written in another mail program is in the provider's Drafts folder.
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { LocalDraft } from '../../store/drafts';

export interface DraftListProps {
  /** Null while they are read for the first time. */
  drafts: readonly LocalDraft[] | null;
  /** The draft open in the composer. */
  currentId: string | null;
  /** Mailbox names; shown when there is more than one mailbox. */
  accountLabel?(accountId: string): string;
  onOpen(draftId: string): void;
}

/** The recipients as the user typed or chose them. */
export function draftRecipients(d: LocalDraft): string {
  const fields = d.raw ? [d.raw.to, d.raw.cc, d.raw.bcc] : [d.to.join(', '), d.cc.join(', '), (d.bcc ?? []).join(', ')];
  return fields.map((f) => f.split(/[,;\n]/).map((a) => a.trim()).filter(Boolean).join(', ')).filter(Boolean).join(', ');
}

export function DraftList({ drafts, currentId, accountLabel, onOpen }: DraftListProps) {
  const t = useT();
  const locale = useLocale();
  if (drafts === null) return null;
  if (drafts.length === 0) return <p className="inbox-empty">{t('mail.drafts.empty')}</p>;
  const time = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <ul className="draft-list" aria-labelledby="workspace-list-title">
      {drafts.map((d) => (
        <li key={d.draftId} data-draft-id={d.draftId}>
          <button type="button" className="inbox-row draft-row" aria-current={d.draftId === currentId} onClick={() => onOpen(d.draftId)}>
            {accountLabel ? <span className="inbox-account">{accountLabel(d.accountId)}</span> : null}
            <span className="inbox-sender" dir="auto">{draftRecipients(d) || t('mail.drafts.noRecipient')}</span>
            <span className="inbox-subject" dir="auto">{d.subject || t('mail.message.noSubject')}</span>
            <span className="inbox-snippet">{t('mail.drafts.changed', { time: time.format(Date.parse(d.updatedAt)) })}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

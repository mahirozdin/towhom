// SPDX-License-Identifier: AGPL-3.0-only
// The Drafts view (P21.05, UX-04; docs/product/ux.md "Drafts in the shipped app"): the drafts of this device that are
// still being written, of every mailbox, last changed first. A click goes on where the user stopped. A queued send is not
// a draft any more and is not listed. Delete takes a draft from the list at once and can be undone for 10 s; then the
// provider's copy goes to its Trash (sync/draftDeletes.ts). A draft written in another mail program is in the provider's Drafts folder.
import { IconButton } from '../../design/controls/IconButton';
import { x } from '../../design/icons/entry';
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
  onDelete(draft: LocalDraft): void;
}

/** A deleted draft whose Undo is still possible. */
export interface DeletedDraft {
  draftId: string;
  accountId: string;
  /** When its Undo ends (ms). */
  until: number;
  /** Another device's version stays at the provider. */
  conflict: boolean;
}

export interface DraftNoticeProps {
  deleted: readonly DeletedDraft[];
  /** An Undo came too late. */
  failed: boolean;
  onUndo(): void;
  onDismiss(): void;
}

/** "Draft deleted" with Undo, as after a mail action. */
export function DraftNoticeBar({ deleted, failed, onUndo, onDismiss }: DraftNoticeProps) {
  const t = useT();
  const text = failed ? t('mail.actions.undoFailed') : [
    deleted.length > 1 ? t('mail.drafts.deletedMany', { count: deleted.length }) : t('mail.drafts.deleted'),
    ...(deleted.some((d) => d.conflict) ? [t('mail.drafts.deletedConflict')] : []),
  ].join(' ');
  return (
    <div className="mail-notice" data-notice="draft">
      <p role="status" className="mail-notice-text">{text}</p>
      <IconButton icon={x} data-action="dismiss-notice" label={t('mail.actions.dismiss')} tooltip="end" onClick={onDismiss} />
      {failed ? null : <div className="mail-notice-actions"><button type="button" className="btn btn-quiet" data-action="undo" onClick={onUndo}>{t('mail.actions.undo')}</button></div>}
    </div>
  );
}

/** The recipients as the user typed or chose them. */
export function draftRecipients(d: LocalDraft): string {
  const fields = d.raw ? [d.raw.to, d.raw.cc, d.raw.bcc] : [d.to.join(', '), d.cc.join(', '), (d.bcc ?? []).join(', ')];
  return fields.map((f) => f.split(/[,;\n]/).map((a) => a.trim()).filter(Boolean).join(', ')).filter(Boolean).join(', ');
}

export function DraftList({ drafts, currentId, accountLabel, onOpen, onDelete }: DraftListProps) {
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
          <button type="button" data-action="delete-draft" onClick={() => onDelete(d)}
            aria-label={t('mail.drafts.deleteNamed', { subject: d.subject || t('mail.message.noSubject') })}>
            {t('mail.drafts.delete')}
          </button>
        </li>
      ))}
    </ul>
  );
}

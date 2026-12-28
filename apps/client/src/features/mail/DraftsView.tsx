// SPDX-License-Identifier: AGPL-3.0-only
// The Drafts view (P21.05, UX-04; docs/product/ux.md "Drafts in the shipped app"): the drafts of this device that are
// still being written, of every mailbox, last changed first. A click goes on where the user stopped. A queued send is not
// a draft any more and is not listed. Delete takes a draft from the list at once and can be undone for 10 s; then the
// provider's copy goes to its Trash (sync/draftDeletes.ts). A draft written in another mail program is in the provider's Drafts folder.
import { IconButton } from '../../design/controls/IconButton';
import { x } from '../../design/icons/entry';
import { StateView } from '../../design/controls/StateView';
import { filePen, trash2 } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import type { LocalDraft } from '../../store/drafts';
import type { StoredMessage } from '../../store/localStore';
import { EntryList } from './EntryList';
import { EntryRow } from './EntryRow';
import type { RowAccount } from './rowAccount';

export interface DraftListProps {
  /** Null while they are read for the first time. */
  drafts: readonly LocalDraft[] | null;
  /** The draft open in the composer. */
  currentId: string | null;
  /** The mailbox of a draft; shown when there is more than one. */
  account?(accountId: string): RowAccount | undefined;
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

const addressesOf = (list: readonly string[]) => list.map((a) => parseMailbox(a).address.toLowerCase()).sort().join('\n');

const packed = (text: string) => text.replace(/\s+/g, '');

/** Most characters of a snippet; the server ends it before the word that would not fit (contracts/openapi.yaml, `snippet`). */
const SNIPPET_CHARS = 200;

/** What follows `begins` (packed) in `text`: '' = nothing; null = the text does not begin with it. */
function after(text: string, begins: string): string | null {
  if (!packed(text).startsWith(begins)) return null;
  let at = 0;
  for (let left = begins.length; left > 0; at++) if (!/\s/.test(text.charAt(at))) left--;
  return text.slice(at).trim();
}

/**
 * The drafts of this device that a message in the provider's Drafts folder can be a copy of (P22.32): one = it is that draft.
 * Nothing in the copy names it, so the mailbox, the subject and the recipients say it; one that was never saved there has no
 * copy. Where they fit several drafts the beginning of the text decides; several stay when it cannot, and none is a guess.
 * A text that is all of the snippet counts before a longer one, unless the snippet may be the longer one's, cut (P22.38).
 */
export function draftsOf(m: StoredMessage, drafts: readonly LocalDraft[]): readonly LocalDraft[] {
  if (!m.envelope || m.recipients === undefined) return [];
  const subject = m.envelope.subject.trim();
  const to = addressesOf(m.recipients);
  const alike = drafts.filter((d) => d.accountId === m.accountId && d.provider?.revision != null && d.subject.trim() === subject
    && addressesOf(d.to.length > 0 ? d.to : [...d.cc, ...(d.bcc ?? [])]) === to);
  const begins = packed(m.envelope.snippet);
  if (alike.length < 2 || begins === '') return alike; // an empty snippet may only not be known yet
  const begun = alike.filter((d) => after(d.body, begins) !== null);
  const whole = begun.filter((d) => after(d.body, begins) === '');
  const length = [...m.envelope.snippet].length;
  const cut = begun.some((d) => {
    const [next = ''] = (after(d.body, begins) ?? '').split(/\s/, 1);
    return next !== '' && length + 1 + [...next].length > SNIPPET_CHARS;
  });
  if (whole.length === 1 && !cut) return whole;
  return begun.length === 1 ? begun : alike;
}

export function DraftList({ drafts, currentId, account, onOpen, onDelete }: DraftListProps) {
  const t = useT();
  const locale = useLocale();
  if (drafts === null) return null;
  if (drafts.length === 0) return <StateView icon={filePen} title={t('mail.drafts.empty')} className="inbox-empty">{t('mail.drafts.emptyBody')}</StateView>;
  const time = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <EntryList list="drafts" className="draft-list">
      {drafts.map((d) => {
        const subject = d.subject || t('mail.message.noSubject');
        const to = draftRecipients(d);
        return (
          <EntryRow key={d.draftId} data={{ 'data-draft-id': d.draftId }} className="draft-row" name={to || t('mail.drafts.noRecipient')} nobody={to === ''} subject={subject}
            line={t('mail.drafts.changed', { time: time.format(Date.parse(d.updatedAt)) })} date={d.updatedAt} account={account?.(d.accountId)}
            current={d.draftId === currentId} onOpen={() => onOpen(d.draftId)}>
            <IconButton icon={trash2} data-action="delete-draft" label={t('mail.drafts.deleteNamed', { subject })} tooltip="end" onClick={() => onDelete(d)} />
          </EntryRow>
        );
      })}
    </EntryList>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
// "Not sent" (P22.03; docs/product/ux.md "What becomes of a send"): the messages that were not sent, or that nobody knows of
// whether they were, with the reason. They stay until the user acts, over a reload too: "Edit and send again" opens a new
// draft with the same recipients, text and files; Dismiss asks first, because the text goes with it.
import { useContext, useId, useRef, useState } from 'react';
import { OpenDraftsContext } from '../../composer/openDrafts';
import { useT } from '../../i18n/I18nProvider';
import type { LocalDraft } from '../../store/drafts';
import type { MailStoreCaller } from '../../store/mailbox';
import type { FailedSend } from './Composer';
import { draftRecipients } from './DraftsView';
import { EntryList } from './EntryList';
import { EntryRow } from './EntryRow';
import type { RowAccount } from './rowAccount';
import { sendFailure } from './unsent';

export interface UnsentListProps {
  store: MailStoreCaller;
  sends: readonly LocalDraft[];
  /** The mailbox of a row; omitted = there is only one. */
  account?: ((accountId: string) => RowAccount | undefined) | undefined;
  /** Opens the new draft in the composer, which says why the message is back. */
  onEdit(draftId: string, failure: FailedSend): void;
}

export function UnsentList({ store, sends, account, onEdit }: UnsentListProps) {
  const t = useT();
  const id = useId();
  const openDrafts = useContext(OpenDraftsContext);
  const [asking, setAsking] = useState<string | null>(null);
  /** Its question was answered with "Keep": the focus goes back to the button that asked it. */
  const kept = useRef<string | null>(null);
  const keep = (draftId: string) => {
    kept.current = draftId;
    setAsking(null);
  };
  const focusKept = (draftId: string) => (button: HTMLButtonElement | null) => {
    if (!button || kept.current !== draftId) return;
    kept.current = null;
    button.focus();
  };
  const edit = async (d: LocalDraft) => {
    const draft = await store.call('reopenSend', d.draftId).catch(() => null);
    if (draft) onEdit(draft.draftId, { status: d.status === 'failed' ? 'failed' : 'unknown', resultCode: d.resultCode ?? null });
    openDrafts.changed();
  };
  const dismiss = async (d: LocalDraft) => {
    setAsking(null);
    await store.call('dismissSend', d.draftId).catch(() => undefined);
    openDrafts.changed();
  };
  return (
    <EntryList list="unsent">
      {sends.map((d) => {
        const about = `${id}-${d.draftId}`;
        const failed = d.status === 'failed';
        const to = draftRecipients(d);
        return (
          <EntryRow key={d.draftId} below data={{ 'data-send': d.status, 'data-draft-id': d.draftId, 'data-code': d.resultCode ?? '' }}
            name={to || t('mail.drafts.noRecipient')} nobody={to === ''} subject={d.subject || t('mail.message.noSubject')} date={d.updatedAt} account={account?.(d.accountId)}
            state line={<span id={about} className="outgoing-state">{t(failed ? 'mail.outgoing.failed' : 'mail.outgoing.unknown')}{failed ? ` ${t(sendFailure(d.resultCode))}` : ''}</span>}>
            {asking === d.draftId ? (
              <div className="entry-ask" role="alertdialog" aria-label={t('mail.outgoing.dismissTitle')} aria-describedby={`${about}-ask`}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return;
                  e.preventDefault();
                  keep(d.draftId);
                }}>
                <p id={`${about}-ask`}>{t('mail.outgoing.dismissAsk')}</p>
                <button type="button" className="btn btn-quiet" data-action="dismiss-send-cancel" autoFocus onClick={() => keep(d.draftId)}>{t('mail.outgoing.dismissNo')}</button>
                <button type="button" className="btn btn-danger" data-action="dismiss-send-confirm" onClick={() => void dismiss(d)}>{t('mail.outgoing.dismissYes')}</button>
              </div>
            ) : (
              <>
                <button type="button" className="btn btn-secondary" data-action="edit-send" aria-describedby={about} onClick={() => void edit(d)}>{t('mail.outgoing.edit')}</button>
                <button ref={focusKept(d.draftId)} type="button" className="btn btn-quiet" data-action="dismiss-send" aria-describedby={about} onClick={() => setAsking(d.draftId)}>{t('mail.actions.dismiss')}</button>
              </>
            )}
          </EntryRow>
        );
      })}
    </EntryList>
  );
}

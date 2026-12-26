// SPDX-License-Identifier: AGPL-3.0-only
// The question before a sign-out that would delete unsent work (P20.02, ADR-0029): it names the drafts, queued mails and
// waiting mail actions that exist only on this device, and the first of the mails by their subject (P22.02). When they could
// not be counted it asks without numbers. Cancel has the focus; Escape cancels.
import type { UnsentWork } from '../../app/mailRuntimes';
import { Dialog } from '../../design/controls/Dialog';
import { useT } from '../../i18n/I18nProvider';

export interface SignOutQuestionProps {
  /** What the wipe would lose; null = it could not be counted. */
  work: UnsentWork | null;
  onAnswer(signOut: boolean): void;
}

/** How many waiting mails are named. */
const NAMED = 5;

export function SignOutQuestion({ work, onAnswer }: SignOutQuestionProps) {
  const t = useT();
  const waiting = work?.waiting ?? [];
  return (
    <div data-question="sign-out">
      <Dialog role="alertdialog" title={t('session.confirm.title')} onClose={() => onAnswer(false)} actions={
        <>
          <button type="button" className="btn btn-secondary" data-action="sign-out-cancel" data-autofocus="" onClick={() => onAnswer(false)}>{t('session.confirm.cancel')}</button>
          <button type="button" className="btn btn-danger" data-action="sign-out-confirm" onClick={() => onAnswer(true)}>{t('session.confirm.signOut')}</button>
        </>
      }>
        <p>{t(work ? 'session.confirm.body' : 'session.confirm.unknown')}</p>
        {work ? (
          <ul>
            {work.drafts > 0 ? <li data-unsent="drafts">{t('session.confirm.drafts', { count: work.drafts })}</li> : null}
            {work.sends > 0 ? <li data-unsent="sends">{t('session.confirm.sends', { count: work.sends })}</li> : null}
            {work.actions > 0 ? <li data-unsent="actions">{t('session.confirm.actions', { count: work.actions })}</li> : null}
          </ul>
        ) : null}
        {waiting.length > 0 ? (
          <ul className="pending-list">
            {waiting.slice(0, NAMED).map((subject, i) => <li key={i} dir="auto">{subject || t('mail.message.noSubject')}</li>)}
          </ul>
        ) : null}
        {waiting.length > NAMED ? <p>{t('session.confirm.more', { count: waiting.length - NAMED })}</p> : null}
      </Dialog>
    </div>
  );
}

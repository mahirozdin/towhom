// SPDX-License-Identifier: AGPL-3.0-only
// The question before a sign-out that would delete unsent work (P20.02, ADR-0029): it names the drafts, queued mails and
// waiting mail actions that exist only on this device. When they could not be counted it asks without numbers. Cancel
// has the focus; Escape cancels.
import { useEffect, useId, useRef } from 'react';
import type { UnsentWork } from '../../app/mailRuntimes';
import { trapTab } from '../../design/focusTrap';
import { useT } from '../../i18n/I18nProvider';

export interface SignOutQuestionProps {
  /** What the wipe would lose; null = it could not be counted. */
  work: UnsentWork | null;
  onAnswer(signOut: boolean): void;
}

export function SignOutQuestion({ work, onAnswer }: SignOutQuestionProps) {
  const t = useT();
  const id = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    cancel.current?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);
  return (
    <div className="signout-question-backdrop"
      style={{ position: 'fixed', inset: 0, zIndex: 60, display: 'flex', justifyContent: 'center', alignItems: 'flex-start', paddingTop: '12vh' }}>
      <div className="signout-question" role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`}
        data-question="sign-out" style={{ width: 'min(28rem, 92vw)', background: 'var(--color-surface, Canvas)', color: 'var(--color-text, CanvasText)' }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onAnswer(false);
          } else trapTab(e, e.currentTarget);
        }}>
        <h2 id={`${id}-title`}>{t('session.confirm.title')}</h2>
        <div id={`${id}-body`}>
          <p>{t(work ? 'session.confirm.body' : 'session.confirm.unknown')}</p>
          {work ? (
            <ul>
              {work.drafts > 0 ? <li data-unsent="drafts">{t('session.confirm.drafts', { count: work.drafts })}</li> : null}
              {work.sends > 0 ? <li data-unsent="sends">{t('session.confirm.sends', { count: work.sends })}</li> : null}
              {work.actions > 0 ? <li data-unsent="actions">{t('session.confirm.actions', { count: work.actions })}</li> : null}
            </ul>
          ) : null}
        </div>
        <button ref={cancel} type="button" data-action="sign-out-cancel" onClick={() => onAnswer(false)}>{t('session.confirm.cancel')}</button>{' '}
        <button type="button" data-action="sign-out-confirm" onClick={() => onAnswer(true)}>{t('session.confirm.signOut')}</button>
      </div>
    </div>
  );
}

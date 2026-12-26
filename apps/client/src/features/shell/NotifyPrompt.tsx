// SPDX-License-Identifier: AGPL-3.0-only
// "Notify you about new mail?" (P22.02): asked once per device, when the first new message came and nobody chose yet. Only
// its button asks the browser. Either answer is the last word (`notify.asked`), and so is either switch in Settings.
import { useEffect, useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { x } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import type { MailStoreCaller } from '../../store/mailbox';
import { NEW_MAIL_SETTING, NOTIFY_ASKED_SETTING } from '../settings/notificationMode';

export interface NotifyQuestion {
  /** What is announced: every new message while the app is open, or important mail also in the background. */
  body: 'notify.ask.body' | 'onboarding.first.notifyBody';
  /** Asks the browser and turns it on; false = refused. */
  enable(): Promise<boolean>;
  /** The user answered: it is never asked again. */
  answered(): void;
}

export function NotifyPrompt({ store, question }: { store: MailStoreCaller; question: NotifyQuestion }) {
  const t = useT();
  const [step, setStep] = useState<'unknown' | 'ask' | 'asking' | 'refused'>('unknown');
  const refusal = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    Promise.all([store.call('getSetting', NOTIFY_ASKED_SETTING), store.call('getSetting', NEW_MAIL_SETTING)]).then(([asked, on]) => {
      if (live && asked !== true && on == null) setStep('ask');
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store]);
  useEffect(() => {
    if (step === 'refused') refusal.current?.querySelector('button')?.focus();
  }, [step]);
  if (step === 'unknown') return null;
  if (step === 'refused') {
    return (
      <div className="mail-notice" data-notice="notify-refused" ref={refusal}>
        <p role="status" className="mail-notice-text">{t('settings.notifications.push.refused')}</p>
        <IconButton icon={x} data-action="dismiss-notice" label={t('mail.actions.dismiss')} tooltip="end" onClick={question.answered} />
      </div>
    );
  }
  return (
    <section className="mail-prompt" aria-labelledby="notify-ask-title">
      <h2 id="notify-ask-title">{t('notify.ask.title')}</h2>
      <p>{t(question.body)}</p>
      <div>
        <button type="button" className="btn btn-primary" data-action="notify-on" disabled={step === 'asking'} onClick={() => {
          setStep('asking');
          question.enable().catch(() => false).then((on) => (on ? question.answered() : setStep('refused')));
        }}>{t('onboarding.first.notifyAllow')}</button>
        <button type="button" className="btn btn-quiet" data-action="notify-later" disabled={step === 'asking'} onClick={question.answered}>{t('onboarding.notNow')}</button>
      </div>
    </section>
  );
}

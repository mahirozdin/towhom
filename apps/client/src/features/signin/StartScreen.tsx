// SPDX-License-Identifier: AGPL-3.0-only
// What the app shows before it knows whether a session goes on (P20.03, ADR-0029): a neutral line while the start is
// undecided (never the sign-in form), "Try again" when the device's key storage failed for now, and "ToWhom is open in
// another tab" with "Use here" in a tab that is not the active one; `unsaved` = that tab could not save what is being
// written there, so it stays the active one.
import { useT } from '../../i18n/I18nProvider';

export type StartStep = 'starting' | 'retry' | 'elsewhere' | 'unsaved';

export interface StartScreenProps {
  step: StartStep;
  /** Read the stored session again. */
  onRetry(): void;
  /** Go on without it, to the sign-in form. */
  onSignIn(): void;
  /** Take over from the active tab. */
  onUseHere(): void;
}

export function StartScreen({ step, onRetry, onSignIn, onUseHere }: StartScreenProps) {
  const t = useT();
  if (step === 'starting') {
    return <p role="status" data-start="starting">{t('start.opening')}</p>;
  }
  const other = step !== 'retry';
  return (
    <section data-start={step} aria-labelledby="start-title">
      <h1 id="start-title">{t(other ? 'start.elsewhere.title' : 'start.retry.title')}</h1>
      <p>{t(step === 'unsaved' ? 'start.elsewhere.unsaved' : other ? 'start.elsewhere.body' : 'start.retry.body')}</p>
      {other ? (
        <button type="button" onClick={onUseHere}>{t('start.elsewhere.use')}</button>
      ) : (
        <>
          <button type="button" onClick={onRetry}>{t('start.retry.again')}</button>{' '}
          <button type="button" onClick={onSignIn}>{t('start.retry.signIn')}</button>
        </>
      )}
    </section>
  );
}

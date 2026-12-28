// SPDX-License-Identifier: AGPL-3.0-only
// "Reconnect" beside the state of a mailbox in `auth_required` (P20.13, ADR-0033): one password field with the
// preset's app-password help, or the provider's page for an OAuth mailbox. The field is emptied before the request
// leaves. The mailbox then is connecting, so the form goes; when the provider refuses that password too, the form is
// back. Without a recent sign-in the backend asks for one: "Sign in again" ends no session, so nothing local is lost.
import { type FormEvent, useContext, useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Icon } from '../../design/Icon';
import { Dialog } from '../../design/controls/Dialog';
import { refuseForm } from '../../design/controls/Field';
import { externalLink } from '../../design/icons/entry';
import type { ConnectionState } from '../../generated/api';
import { useBack } from '../../design/back';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { normalizeAppPassword } from '../onboarding/gmailFlow';
import { SecretField } from '../onboarding/SecretField';
import { type PresetKey, presetOption } from '../onboarding/presets';
import { ReconnectContext, type ReconnectProblem, reconnectProblem } from './reconnect';

export interface ReconnectMailboxProps {
  accountId: string;
  providerPreset: string;
  state: ConnectionState;
  /** P22.07: the mailbox by its name: the form opens in a dialog that says it, and its button is a full one (Settings). */
  inDialog?: string;
  /** The new password was stored. */
  onRenewed?(): void;
}

export function ReconnectMailbox({ accountId, providerPreset, state, inDialog, onRenewed }: ReconnectMailboxProps) {
  const t = useT();
  const id = useId();
  const reconnector = useContext(ReconnectContext);
  const [open, setOpen] = useState(() => reconnector?.returning(accountId) ?? false);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<MessageKey | null>(null);
  const [problem, setProblem] = useState<ReconnectProblem | 'not_opened' | 'unsaved' | null>(null);
  const place = useRef<HTMLDivElement>(null);
  // The field takes the focus when a password was refused; a problem with a button of its own leaves it where it is.
  const answer = useMemo(() => ({ kind: busy ? 'busy' : problem === null || problem === 'step_up' || problem === 'unsaved' ? 'idle' : 'error' } as const), [busy, problem]);
  // The provider took a password: a refusal some other day starts with the notice again.
  if (state === 'connected' && open) setOpen(false);
  /** The form and its button stand in the same place: the focus goes to what comes. A dialog does that itself. */
  const turn = (on: boolean) => {
    if (inDialog !== undefined) return setOpen(on);
    const parent = place.current?.parentElement;
    flushSync(() => setOpen(on));
    parent?.querySelector<HTMLElement>(`[data-reconnect] ${on ? `:is(input, .btn-primary)` : '[data-action="mailbox-reconnect"]'}`)?.focus();
  };
  const close = () => {
    setSecret('');
    setInvalid(null);
    setProblem(null);
    turn(false);
    reconnector?.forgetReturn();
  };
  // a dialog has its own (P22.44)
  useBack(open && inDialog === undefined && state === 'auth_required' && reconnector !== null && reconnector !== undefined, close);
  if (!reconnector || state !== 'auth_required') return null;

  const preset = presetOption(providerPreset as PresetKey);
  const oauth = preset.method === 'oauth2';
  const fail = (e: unknown) => setProblem(reconnectProblem(e));
  const start = () => {
    setInvalid(null);
    setProblem(null);
    setBusy(true);
  };
  const submit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (busy) return;
    const refuse = (why: MessageKey) => refuseForm(ev.currentTarget, () => setInvalid(why));
    let password = preset.method === 'app_password' ? secret.replace(/\s+/g, '') : secret.trim();
    if (!password) return refuse('onboarding.password.error.secret');
    if (preset.guide === 'gmail') {
      const r = normalizeAppPassword(password);
      if (!r.ok) return refuse(`onboarding.gmail.error.${r.error}`);
      password = r.value;
    }
    setSecret('');
    start();
    reconnector.renew(accountId, preset.method, password).then(() => {
      reconnector.forgetReturn();
      onRenewed?.();
    }, fail).finally(() => setBusy(false));
  };
  const authorize = () => {
    start();
    reconnector.authorize(accountId).then((opened) => setProblem(opened ? null : 'not_opened'), fail).finally(() => setBusy(false));
  };

  const signInAgain = () => {
    void reconnector.signInAgain(accountId).then((left) => setProblem(left ? 'step_up' : 'unsaved'));
  };

  // The button stays behind the dialog, which gives it the focus back.
  const offer = (
      <div className="mailbox-reconnect" data-reconnect="offer" ref={place}>
        <button type="button" className={inDialog === undefined ? 'btn btn-link' : 'btn btn-primary'} data-action="mailbox-reconnect" onClick={() => turn(true)}>{t('mail.reconnect.action')}</button>
      </div>
  );
  if (!open) return offer;
  const form = (
    <>
      <p>{t(oauth ? 'mail.reconnect.introOauth' : 'mail.reconnect.intro')}</p>
      {oauth ? (
        <button type="button" className="btn btn-primary" disabled={busy} onClick={authorize}>{t('onboarding.microsoft.signIn')}</button>
      ) : (
        <form onSubmit={submit} noValidate>
          {preset.guide === 'gmail' ? (
            <ol className="steps">
              <li><div><b>{t('onboarding.gmail.steps.open')}</b></div></li>
              <li><div><b>{t('onboarding.gmail.steps.name')}</b></div></li>
              <li><div><b>{t('onboarding.gmail.steps.copy')}</b><span className="muted">{t('onboarding.gmail.steps.copyHint')}</span></div></li>
            </ol>
          ) : preset.method === 'app_password' ? <p>{t(`onboarding.password.${preset.key as 'icloud'}.steps`)}</p> : null}
          {preset.passwordPage ? (
            <a className="btn btn-secondary" href={preset.passwordPage} target="_blank" rel="noopener noreferrer"><Icon of={externalLink} />{t('onboarding.password.open')}</a>
          ) : null}
          <SecretField id={`${id}-secret`} label={t(preset.method === 'app_password' ? 'onboarding.password.appLabel' : 'onboarding.password.label')}
            error={invalid ? t(invalid) : null} value={secret} onChange={setSecret} busy={answer} />
          <button type="submit" className="btn btn-primary" aria-disabled={busy}>{t(busy ? 'mail.reconnect.saving' : 'mail.reconnect.submit')}</button>
        </form>
      )}
      {problem ? (
        <p role="alert">
          {t(problem === 'not_opened' ? 'onboarding.connect.problem.not_opened' : `mail.reconnect.problem.${problem}`)}
        </p>
      ) : null}
      {problem === 'step_up' || problem === 'unsaved' ? (
        <button type="button" className="btn btn-secondary" data-action="sign-in-again" onClick={signInAgain}>{t('mail.reconnect.signInAgain')}</button>
      ) : null}
    </>
  );
  const cancel = <button type="button" className="btn btn-quiet" onClick={close}>{t('mail.reconnect.cancel')}</button>;
  if (inDialog !== undefined) {
    return (
      <>
      {offer}
      <Dialog title={t('mail.reconnect.action')} busy={busy} described={false} onClose={close} actions={cancel}>
        <div className="mailbox-reconnect" data-reconnect="open">
          <p><b dir="auto">{inDialog}</b></p>
          {form}
        </div>
      </Dialog>
      </>
    );
  }
  return (
    <div className="mailbox-reconnect" data-reconnect="open" ref={place} role="group" aria-label={t('mail.reconnect.action')}>
      {form}
      {cancel}
    </div>
  );
}

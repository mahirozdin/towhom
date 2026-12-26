// SPDX-License-Identifier: AGPL-3.0-only
// The guides of onboarding step 3 for one provider each (P12.06, P22.06b; docs/product/ux.md#onboarding-flow). A guide gets the
// address from the step, so the way back keeps it; a password lives only in its field until the connect request carries it to
// the backend vault, and is gone from the page with that request.
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { Field, refuseForm } from '../../design/controls/Field';
import { Notice } from '../../design/controls/Notice';
import { check, chevronRight, copy, externalLink, shieldCheck } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { ConnectMailboxProps } from './ConnectMailbox';
import { ConnectButton, Problem, Screen, StorageNote, type Busy } from './Screen';
import { SecretField } from './SecretField';
import { type GmailState, answersOf, initialGmail, stepGmail } from './gmailFlow';
import { type MailboxCallback, connectMailbox, connectProblem, connectionState, startMailboxSignIn } from './mailboxConnect';
import { type PresetOption, presetForAddress } from './presets';

export interface GuideProps {
  preset: PresetOption;
  email: string;
  onEmail(value: string): void;
  busy: Busy;
  /** Takes away what the last try said. */
  onQuiet(): void;
  onSubmit(email: string, secret: string): void;
  onBack(): void;
}

/** A rough shape only: the backend decides (it accepts internationalized domains such as şirket.com.tr). */
export const looksLikeAddress = (v: string): boolean => presetForAddress(v) !== null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());

export function EmailField({ id, value, onChange, error, readOnly = false }: {
  id: string; value: string; onChange?(value: string): void; error?: string | null; readOnly?: boolean;
}) {
  const t = useT();
  return (
    <Field id={id} label={t('onboarding.connect.address')} error={error}>
      {(input) => (
        <input {...input} className="input" type="email" autoComplete="email" autoCapitalize="off" spellCheck={false} value={value} readOnly={readOnly}
          onChange={(e) => onChange?.(e.target.value)} />
      )}
    </Field>
  );
}

/** A page of the provider, in a new tab. */
export function PageLink({ href, textKey, quiet = false }: { href: string; textKey: MessageKey; quiet?: boolean }) {
  const t = useT();
  return <a className={quiet ? 'btn btn-link' : 'btn btn-secondary'} href={href} target="_blank" rel="noopener noreferrer"><Icon of={externalLink} />{t(textKey)}</a>;
}

/** The message for a Workspace admin; where the surface cannot copy, the text is selected for the member to copy. */
function AdminMessage({ text, copyText }: { text: string; copyText: ConnectMailboxProps['copyText'] }) {
  const t = useT();
  const box = useRef<HTMLParagraphElement>(null);
  const [copied, setCopied] = useState(false);
  const take = async () => {
    const done = await (copyText?.(text) ?? Promise.resolve(false)).catch(() => false);
    setCopied(done);
    if (!done && box.current) globalThis.getSelection()?.selectAllChildren(box.current);
  };
  return (
    <div className="panel">
      <div className="field">
        <span className="field-legend">{t('onboarding.gmail.blockedAdmin.messageLabel')}</span>
        <p className="copy-box" data-admin-message ref={box}>{text}</p>
      </div>
      <div className="page-actions">
        <button type="button" className="btn btn-secondary" data-action="copy-admin-message" onClick={() => void take()}><Icon of={copied ? check : copy} />{t('onboarding.copy')}</button>
        <span role="status" className="field-hint">{copied ? t('onboarding.copied') : null}</span>
      </div>
    </div>
  );
}

const SECURITY = 'https://myaccount.google.com/security';
const TWO_STEP = 'https://myaccount.google.com/signinoptions/twosv';

/** The guided Gmail / Google Workspace flow (gmailFlow.ts; G-08): one question per screen, dead ends included. */
export function GmailGuide({ preset, email, onEmail, busy, onQuiet, onSubmit, onBack, copyText }: GuideProps & Pick<ConnectMailboxProps, 'copyText'>) {
  const t = useT();
  const [s, setS] = useState<GmailState>(initialGmail);
  const [secret, setSecret] = useState('');
  const act = (e: Parameters<typeof stepGmail>[1], form?: HTMLFormElement) => {
    const next = stepGmail(s, e);
    if (next.screen === 'ready' && next.secret) {
      setS({ ...s, error: null });
      setSecret('');
      onSubmit(next.email, next.secret);
      return;
    }
    if (next.screen !== s.screen) setSecret('');
    onQuiet();
    if (form && next.error) refuseForm(form, () => setS(next));
    else setS(next);
  };
  const submit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (busy.kind === 'busy') return;
    act(s.screen === 'email' ? { type: 'email', value: email } : { type: 'submit', value: secret }, ev.currentTarget);
  };
  const back = { go: () => (s.history.length > 0 ? act({ type: 'back' }) : onBack()) };
  const { screen } = s;
  const answer = (a: string) => t(`onboarding.gmail.answer.${screen}.${a}` as MessageKey);
  // Only a Workspace admin can forbid it: on a personal account the answer would lead nowhere.
  const answers = answersOf(screen).filter((a) => a !== 'cannot' || s.kind === 'workspace');
  const error = s.error ? t(`onboarding.gmail.error.${s.error}`) : null;
  const other = <button type="button" className="btn btn-primary" onClick={onBack}>{t('onboarding.connect.change')}</button>;
  const restart = <button type="button" className="btn btn-link" onClick={() => act({ type: 'answer', value: 'restart' })}>{t('onboarding.restart')}</button>;
  const [first, ...rest] = answers;
  const actions = (
    <div className="page-actions">
      {first === undefined ? other : <button type="button" className="btn btn-primary" onClick={() => act({ type: 'answer', value: first })}>{answer(first)}</button>}
      {rest.map((a) => <button key={a} type="button" className="btn btn-link" onClick={() => act({ type: 'answer', value: a })}>{answer(a)}</button>)}
      {screen === 'missingAppPasswords' || first === undefined ? restart : null}
    </div>
  );
  const lead = screen === 'createPassword' || screen === 'enterPassword' ? null : t(`onboarding.gmail.${screen}.body` as MessageKey);
  return (
    <Screen title={t(`onboarding.gmail.${screen}.title` as MessageKey)} lead={lead} back={back} screen={screen} data={{ 'data-guide': 'gmail', 'data-screen': screen }}>
      {screen === 'email' ? (
        <form className="panel" onSubmit={submit} noValidate>
          <EmailField id="gmail-email" value={email} onChange={onEmail} error={error} />
          <div className="page-actions"><button type="submit" className="btn btn-primary">{t('onboarding.continue')}</button></div>
        </form>
      ) : screen === 'advancedProtection' || screen === 'twoStep' ? (
        <>
          <div className="onboarding-answers">
            {answers.map((a) => (
              <button key={a} type="button" className="btn btn-secondary" onClick={() => act({ type: 'answer', value: a })}>{answer(a)}<Icon of={chevronRight} /></button>
            ))}
          </div>
          <div className="page-actions"><PageLink quiet href={SECURITY} textKey="onboarding.gmail.link.security" /></div>
        </>
      ) : screen === 'createPassword' ? (
        <>
          <div className="panel">
            <ol className="steps">
              <li>
                <div>
                  <b>{t('onboarding.gmail.steps.open')}</b>
                  <span className="muted">{t('onboarding.gmail.steps.openHint')}</span>
                  <PageLink href={preset.passwordPage ?? SECURITY} textKey="onboarding.gmail.link.appPasswords" />
                </div>
              </li>
              <li><div><b>{t('onboarding.gmail.steps.name')}</b></div></li>
              <li><div><b>{t('onboarding.gmail.steps.copy')}</b><span className="muted">{t('onboarding.gmail.steps.copyHint')}</span></div></li>
            </ol>
          </div>
          {actions}
        </>
      ) : screen === 'enterPassword' || screen === 'ready' ? (
        <>
          <StorageNote preset={preset.key} />
          <form className="panel" onSubmit={submit} noValidate>
            <Problem busy={busy} action={busy.kind === 'error' && busy.problem === 'refused'
              ? <button type="button" className="btn btn-link" data-action="show-steps" onClick={() => act({ type: 'back' })}>{t('onboarding.showSteps')}</button> : null} />
            <EmailField id="gmail-address" value={s.email} readOnly />
            <SecretField id="gmail-secret" label={t('onboarding.gmail.enterPassword.label')} hint={t('onboarding.secret.spaces')} error={error}
              value={secret} onChange={setSecret} busy={busy} />
            <ConnectButton busy={busy} />
          </form>
        </>
      ) : (
        <>
          {screen === 'blockedAdmin' ? <AdminMessage text={t('onboarding.gmail.blockedAdmin.message', { account: s.email })} copyText={copyText} /> : null}
          {screen === 'enableTwoStep' ? <div className="page-actions"><PageLink href={TWO_STEP} textKey="onboarding.gmail.link.twoStep" /></div> : null}
          {screen === 'missingAppPasswords' ? <div className="page-actions"><PageLink href={SECURITY} textKey="onboarding.gmail.link.security" /></div> : null}
          {actions}
        </>
      )}
    </Screen>
  );
}

/** iCloud, Yahoo, Fastmail, Thundermail: where to create the password, the note, then the fields. */
export function PasswordGuide({ preset, email, onEmail, busy, onQuiet, onSubmit, onBack }: GuideProps) {
  const t = useT();
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<'address' | 'secret' | null>(null);
  const app = preset.method === 'app_password';
  const submit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (busy.kind === 'busy') return;
    const refuse = (why: typeof error) => refuseForm(ev.currentTarget, () => setError(why));
    const s = secret.trim();
    onQuiet();
    if (!looksLikeAddress(email)) return refuse('address');
    if (!s) return refuse('secret');
    setError(null);
    setSecret('');
    onSubmit(email, app ? s.replace(/\s+/g, '') : s);
  };
  return (
    <Screen title={t(`onboarding.password.${preset.key as 'icloud'}.title`)} lead={t(`onboarding.password.${preset.key as 'icloud'}.steps`)} back={{ go: onBack }}
      data={{ 'data-guide': 'password', 'data-preset': preset.key }}>
      {preset.passwordPage ? <div className="page-actions"><PageLink href={preset.passwordPage} textKey="onboarding.password.open" /></div> : null}
      <StorageNote preset={preset.key} />
      <form className="panel" onSubmit={submit} noValidate>
        <Problem busy={busy} />
        <EmailField id="password-email" value={email} onChange={onEmail} error={error === 'address' ? t('onboarding.password.error.address') : null} readOnly={busy.kind === 'busy'} />
        <SecretField id="password-secret" label={t(app ? 'onboarding.password.appLabel' : 'onboarding.password.label')}
          error={error === 'secret' ? t('onboarding.password.error.secret') : null} value={secret} onChange={setSecret} busy={busy} />
        <ConnectButton busy={busy} />
      </form>
    </Screen>
  );
}

/** The account a Microsoft sign-in was started for. */
export interface Waiting {
  accountId: string;
  email: string;
}

/** Outlook.com / Microsoft 365: sign in at Microsoft outside the app, then wait for the server's state. */
export function MicrosoftGuide({ preset, email, onEmail, waiting, onWaiting, onBack, props }: Pick<GuideProps, 'preset' | 'email' | 'onEmail' | 'onBack'> & {
  /** Kept over the way back: the same address goes on with the account the server already has. */
  waiting: Waiting | null;
  onWaiting(w: Waiting): void;
  props: ConnectMailboxProps;
}) {
  const t = useT();
  const { api, openExternal, redirectUri, pending, callback, pollMs = 3000, onConnected } = props;
  const [busy, setBusy] = useState<Busy>({ kind: 'idle' });
  const [invalid, setInvalid] = useState(false);
  /** Microsoft's page was opened from this screen. */
  const [opened, setOpened] = useState(false);
  const accountId = opened && waiting ? waiting.accountId : null;
  const done = useRef(false);
  const connected = useCallback((id: string) => {
    if (done.current) return;
    done.current = true;
    onConnected({ accountId: id, preset: preset.key, address: email.trim() });
  }, [onConnected, preset.key, email]);

  const [seen, setSeen] = useState<MailboxCallback | null>(null);
  /** Whether the server says that the mailbox is connected; it goes on by itself when it is. */
  const check = useCallback(async (id: string) => {
    const there = (await connectionState(api, id)) !== 'auth_required';
    if (there) connected(id);
    return there;
  }, [api, connected]);
  // The check by itself says nothing: it runs again soon.
  const look = useCallback((id: string) => void check(id).catch(() => undefined), [check]);

  useEffect(() => {
    if (!accountId) return;
    const timer = setInterval(() => look(accountId), pollMs);
    return () => clearInterval(timer);
  }, [accountId, pollMs, look]);

  // A redirect for this account: success is confirmed by the server's state; an error is shown until the next try.
  const fresh = callback && accountId && callback.accountId === accountId && callback !== seen ? callback : null;
  useEffect(() => {
    if (fresh && !fresh.error && accountId) look(accountId);
  }, [fresh, accountId, look]);
  const shown: Busy = fresh?.error && busy.kind !== 'busy' ? { kind: 'error', problem: fresh.error } : busy;
  const working = shown.kind === 'busy';

  /** "I finished signing in" was pressed, and Microsoft has not confirmed it (P22.19). */
  const [notYet, setNotYet] = useState(false);
  const press = useRef(0);
  const finished = async (id: string) => {
    const mine = ++press.current;
    setNotYet(false);
    setBusy({ kind: 'idle' });
    const answer = await check(id).then((there): Busy | null => (there ? { kind: 'idle' } : null), (e: unknown): Busy => ({ kind: 'error', problem: connectProblem(e) }));
    if (mine !== press.current) return;
    if (answer) setBusy(answer);
    else setNotYet(true);
  };

  const signIn = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (working) return;
    if (!looksLikeAddress(email)) return refuseForm(ev.currentTarget, () => setInvalid(true));
    press.current++;
    setNotYet(false);
    setInvalid(false);
    setSeen(callback ?? null);
    setBusy({ kind: 'busy' });
    try {
      const address = email.trim();
      let id = waiting?.email === address ? waiting.accountId : null;
      if (!id) {
        const r = await connectMailbox(api, { preset, email });
        id = r.account.account_id;
        onWaiting({ accountId: id, email: address });
        if (r.next === 'none') return connected(id);
      } else if ((await connectionState(api, id)) !== 'auth_required') return connected(id);
      const url = await startMailboxSignIn(api, id, redirectUri, pending);
      const shows = await openExternal(url);
      setOpened(shows);
      setBusy(shows ? { kind: 'idle' } : { kind: 'error', problem: 'not_opened' });
    } catch (e) {
      setBusy({ kind: 'error', problem: connectProblem(e) });
    }
  };

  return (
    <Screen title={t(`onboarding.microsoft.${preset.key as 'outlook_com'}.title`)} lead={t(accountId ? 'onboarding.microsoft.waiting' : 'onboarding.microsoft.body')}
      back={{ go: onBack }} data={{ 'data-guide': 'microsoft', 'data-preset': preset.key, 'data-waiting': accountId ? 'microsoft' : undefined }}>
      <Notice icon={shieldCheck} role="note">{t('onboarding.microsoft.note')}{preset.key === 'microsoft_365' ? <> {t('onboarding.microsoft.admin')}</> : null}</Notice>
      <form className="panel" onSubmit={(e) => void signIn(e)} noValidate>
        <Problem busy={shown} />
        <EmailField id="ms-email" value={email} onChange={onEmail} readOnly={accountId !== null || working} error={invalid ? t('onboarding.password.error.address') : null} />
        <div className="page-actions">
          {accountId ? <button type="button" className="btn btn-primary" onClick={() => void finished(accountId)}>{t('onboarding.microsoft.check')}</button> : null}
          <button type="submit" className={accountId ? 'btn btn-link' : 'btn btn-primary'} aria-disabled={working}>
            {t(accountId ? 'onboarding.microsoft.again' : 'onboarding.microsoft.signIn')}
          </button>
        </div>
        <p role="status" className="field-hint">{accountId && notYet && shown.kind !== 'error' ? t('onboarding.microsoft.notYet') : null}</p>
      </form>
    </Screen>
  );
}

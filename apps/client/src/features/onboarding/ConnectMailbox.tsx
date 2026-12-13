// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding step 3 — connect a mailbox (P12.06, blueprint §3.2 step 3, §7.2–§7.3; docs/product/ux.md#onboarding-flow).
//   * a preset picker: Gmail, Google Workspace, Outlook.com, Microsoft 365, iCloud Mail, Yahoo Mail, Fastmail and
//     "Other (IMAP/JMAP)";
//   * Gmail / Workspace: the guided app-password flow (gmailFlow.ts; G-08), dead ends included;
//   * Outlook.com / Microsoft 365: "Sign in with Microsoft" opens the provider page outside the app; ToWhom never shows
//     a password field for them; the result is the account's connection state on the server;
//   * iCloud / Yahoo / Fastmail: where to create the app-specific password, then the field;
//   * Other: the address decides — a known provider domain moves to that preset; a custom domain offers Google
//     Workspace / Microsoft 365, and says that this server cannot detect other servers yet (TODO P12.12);
//   * before any password field: the plain-language note on what the backend stores and what it does not (I-10).
// The secret lives only in the input until the connect request carries it to the backend vault.
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { KeyValueStorage } from '../../session/serverAddress';
import { type GmailState, answersOf, initialGmail, stepGmail } from './gmailFlow';
import {
  type ConnectProblem,
  type MailboxCallback,
  type OAuthError,
  type OnboardingApi,
  connectMailbox,
  connectProblem,
  connectionState,
  startMailboxSignIn,
} from './mailboxConnect';
import { PICKER, type PresetKey, type PresetOption, presetForAddress, presetOption } from './presets';

export interface ConnectedMailbox {
  accountId: string;
  preset: PresetKey;
}

export interface ConnectMailboxProps {
  api: OnboardingApi;
  /** Opens the provider's sign-in page outside the app (PlatformAdapter.openExternalLink); false = not opened. */
  openExternal(url: string): Promise<boolean>;
  /** The surface's exact redirect URI (PlatformAdapter.authRedirectUri). */
  redirectUri: string;
  /** Per-tab storage for the pending mailbox sign-in. */
  pending?: KeyValueStorage | undefined;
  /** The latest mailbox sign-in redirect this surface received (shells; the web gets it in another tab). */
  callback?: MailboxCallback | null;
  /** How often a Microsoft sign-in is checked on the server while waiting (ms). */
  pollMs?: number;
  onConnected(m: ConnectedMailbox): void;
}

type Busy = { kind: 'idle' } | { kind: 'busy' } | { kind: 'error'; problem: ConnectProblem | OAuthError | 'not_opened' };

function Problem({ busy }: { busy: Busy }) {
  const t = useT();
  return (
    <div role="status" aria-live="polite">
      {busy.kind === 'busy' && <p>{t('onboarding.connect.connecting')}</p>}
      {busy.kind === 'error' && <p role="alert">{t(`onboarding.connect.problem.${busy.problem}`)}</p>}
    </div>
  );
}

function StorageNote({ preset }: { preset: PresetKey }) {
  const t = useT();
  return (
    <aside className="onboarding-note" aria-labelledby="onboarding-note-title" data-note="credential">
      <h3 id="onboarding-note-title">{t('onboarding.note.title')}</h3>
      <p>{t('onboarding.note.body')}</p>
      <ul>
        <li>{t('onboarding.note.device')}</li>
        <li>{t('onboarding.note.logs')}</li>
        <li>{t('onboarding.note.decrypt')}</li>
        <li>{t(preset === 'gmail' || preset === 'google_workspace' ? 'onboarding.note.revokeGoogle' : 'onboarding.note.revoke')}</li>
        <li>{t('onboarding.note.disconnect')}</li>
      </ul>
    </aside>
  );
}

/** The guided Gmail / Google Workspace flow. */
function GmailGuide({ preset, initialEmail, onSubmit, busy }: { preset: PresetOption; initialEmail: string; onSubmit(email: string, secret: string): void; busy: Busy }) {
  const t = useT();
  const [s, setS] = useState<GmailState>(initialGmail);
  const [email, setEmail] = useState(initialEmail);
  const [secret, setSecret] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [s.screen]);
  const act = (e: Parameters<typeof stepGmail>[1]) => {
    const next = stepGmail(s, e);
    if (next.screen === 'ready' && next.secret) {
      setSecret('');
      onSubmit(next.email, next.secret);
      setS({ ...next, screen: 'enterPassword', secret: null, history: s.history });
      return;
    }
    setS(next);
  };
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (s.screen === 'email') act({ type: 'email', value: email });
    else act({ type: 'submit', value: secret });
  };
  const screen = s.screen === 'ready' ? 'enterPassword' : s.screen;
  return (
    <section className="onboarding-guide" data-guide="gmail" data-screen={screen} aria-labelledby="gmail-title">
      <h2 id="gmail-title" ref={heading} tabIndex={-1}>{t(`onboarding.gmail.${screen}.title`)}</h2>
      {screen === 'email' && (
        <form onSubmit={submit}>
          <p>{t('onboarding.gmail.email.body')}</p>
          <label htmlFor="gmail-email">{t('onboarding.connect.address')}</label>
          <input id="gmail-email" type="email" autoComplete="email" value={email} aria-invalid={s.error !== null}
            onChange={(e) => setEmail(e.target.value)} />
          <button type="submit">{t('onboarding.continue')}</button>
        </form>
      )}
      {screen !== 'email' && screen !== 'enterPassword' && <p>{t(`onboarding.gmail.${screen}.body`)}</p>}
      {(screen === 'enableTwoStep' || screen === 'createPassword' || screen === 'advancedProtection' || screen === 'twoStep' || screen === 'missingAppPasswords') && (
        <p>
          <a href={screen === 'createPassword' ? preset.passwordPage : screen === 'enableTwoStep' ? 'https://myaccount.google.com/signinoptions/twosv' : 'https://myaccount.google.com/security'}
            target="_blank" rel="noopener noreferrer">{t(`onboarding.gmail.link.${screen === 'createPassword' ? 'appPasswords' : screen === 'enableTwoStep' ? 'twoStep' : 'security'}`)}</a>
        </p>
      )}
      {screen === 'blockedAdmin' && <p data-admin-message>{t('onboarding.gmail.blockedAdmin.message', { account: s.email })}</p>}
      {screen === 'storageNote' && <StorageNote preset={preset.key} />}
      {screen === 'enterPassword' && (
        <form onSubmit={submit}>
          <StorageNote preset={preset.key} />
          <p>{t('onboarding.gmail.enterPassword.body')}</p>
          <label htmlFor="gmail-secret">{t('onboarding.gmail.enterPassword.label')}</label>
          <input id="gmail-secret" type="password" autoComplete="off" spellCheck={false} value={secret}
            aria-invalid={s.error !== null} onChange={(e) => setSecret(e.target.value)} />
          <button type="submit" disabled={busy.kind === 'busy'}>{t('onboarding.connect.submit')}</button>
        </form>
      )}
      {s.error && <p role="alert">{t(`onboarding.gmail.error.${s.error}`)}</p>}
      <div className="onboarding-answers">
        {answersOf(s.screen).map((a) => (
          <button key={a} type="button" onClick={() => act({ type: 'answer', value: a })}>
            {t(`onboarding.gmail.answer.${s.screen}.${a}` as Parameters<typeof t>[0])}
          </button>
        ))}
        {(screen === 'blockedAdvancedProtection' || screen === 'blockedAdmin' || screen === 'missingAppPasswords') && (
          <button type="button" onClick={() => act({ type: 'answer', value: 'restart' })}>{t('onboarding.restart')}</button>
        )}
        {s.history.length > 0 && <button type="button" onClick={() => act({ type: 'back' })}>{t('onboarding.back')}</button>}
      </div>
      <Problem busy={busy} />
    </section>
  );
}

/** iCloud, Yahoo, Fastmail, Thundermail: where to create the password, the note, then the fields. */
function PasswordGuide({ preset, initialEmail, onSubmit, busy }: { preset: PresetOption; initialEmail: string; onSubmit(email: string, secret: string): void; busy: Busy }) {
  const t = useT();
  const [email, setEmail] = useState(initialEmail);
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<'address' | 'secret' | null>(null);
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    const s = secret.trim();
    if (presetForAddress(email) === null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setError('address');
    if (!s) return setError('secret');
    setError(null);
    setSecret('');
    onSubmit(email, preset.method === 'app_password' ? s.replace(/\s+/g, '') : s);
  };
  return (
    <section className="onboarding-guide" data-guide="password" data-preset={preset.key} aria-labelledby="password-title">
      <h2 id="password-title">{t(`onboarding.password.${preset.key as 'icloud'}.title`)}</h2>
      <p>{t(`onboarding.password.${preset.key as 'icloud'}.steps`)}</p>
      {preset.passwordPage && (
        <p><a href={preset.passwordPage} target="_blank" rel="noopener noreferrer">{t('onboarding.password.open')}</a></p>
      )}
      <form onSubmit={submit}>
        <StorageNote preset={preset.key} />
        <label htmlFor="password-email">{t('onboarding.connect.address')}</label>
        <input id="password-email" type="email" autoComplete="email" value={email} aria-invalid={error === 'address'}
          onChange={(e) => setEmail(e.target.value)} />
        <label htmlFor="password-secret">{t(preset.method === 'app_password' ? 'onboarding.password.appLabel' : 'onboarding.password.label')}</label>
        <input id="password-secret" type="password" autoComplete="off" spellCheck={false} value={secret}
          aria-invalid={error === 'secret'} onChange={(e) => setSecret(e.target.value)} />
        <button type="submit" disabled={busy.kind === 'busy'}>{t('onboarding.connect.submit')}</button>
      </form>
      {error && <p role="alert">{t(`onboarding.password.error.${error}`)}</p>}
      <Problem busy={busy} />
    </section>
  );
}

/** Outlook.com / Microsoft 365: sign in at Microsoft outside the app, then wait for the server's state. */
function MicrosoftGuide({ preset, initialEmail, props }: { preset: PresetOption; initialEmail: string; props: ConnectMailboxProps }) {
  const t = useT();
  const { api, openExternal, redirectUri, pending, callback, pollMs = 3000, onConnected } = props;
  const [email, setEmail] = useState(initialEmail);
  const [busy, setBusy] = useState<Busy>({ kind: 'idle' });
  const [accountId, setAccountId] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const done = useRef(false);

  const [seen, setSeen] = useState<MailboxCallback | null>(null);
  const check = useCallback(async (id: string) => {
    try {
      const state = await connectionState(api, id);
      if (state !== 'auth_required' && !done.current) {
        done.current = true;
        onConnected({ accountId: id, preset: preset.key });
      }
    } catch {
      // Keep waiting; the user can check again.
    }
  }, [api, onConnected, preset.key]);

  useEffect(() => {
    if (!accountId) return;
    const timer = setInterval(() => void check(accountId), pollMs);
    return () => clearInterval(timer);
  }, [accountId, pollMs, check]);

  // A redirect for this account: success is confirmed by the server's state; an error is shown until the next try.
  const fresh = callback && accountId && callback.accountId === accountId && callback !== seen ? callback : null;
  useEffect(() => {
    if (fresh && !fresh.error && accountId) void check(accountId);
  }, [fresh, accountId, check]);
  const shown: Busy = fresh?.error && busy.kind !== 'busy' ? { kind: 'error', problem: fresh.error } : busy;

  const signIn = async (ev?: FormEvent) => {
    ev?.preventDefault();
    if (presetForAddress(email) === null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setInvalid(true);
    setInvalid(false);
    setSeen(callback ?? null);
    setBusy({ kind: 'busy' });
    try {
      let id = accountId;
      if (!id) {
        const r = await connectMailbox(api, { preset, email });
        id = r.account.account_id;
        setAccountId(id);
        if (r.next === 'none') {
          done.current = true;
          onConnected({ accountId: id, preset: preset.key });
          return;
        }
      }
      const url = await startMailboxSignIn(api, id, redirectUri, pending);
      const opened = await openExternal(url);
      setBusy(opened ? { kind: 'idle' } : { kind: 'error', problem: 'not_opened' });
    } catch (e) {
      setBusy({ kind: 'error', problem: connectProblem(e) });
    }
  };

  return (
    <section className="onboarding-guide" data-guide="microsoft" data-preset={preset.key} aria-labelledby="ms-title">
      <h2 id="ms-title">{t(`onboarding.microsoft.${preset.key as 'outlook_com'}.title`)}</h2>
      <p>{t('onboarding.microsoft.body')}</p>
      <p>{t('onboarding.microsoft.note')}</p>
      {preset.key === 'microsoft_365' && <p>{t('onboarding.microsoft.admin')}</p>}
      <form onSubmit={(e) => void signIn(e)}>
        <label htmlFor="ms-email">{t('onboarding.connect.address')}</label>
        <input id="ms-email" type="email" autoComplete="email" value={email} readOnly={accountId !== null}
          aria-invalid={invalid} onChange={(e) => setEmail(e.target.value)} />
        <button type="submit" disabled={shown.kind === 'busy'}>
          {t(accountId ? 'onboarding.microsoft.again' : 'onboarding.microsoft.signIn')}
        </button>
      </form>
      {invalid && <p role="alert">{t('onboarding.password.error.address')}</p>}
      {accountId && (
        <div data-waiting="microsoft">
          <p>{t('onboarding.microsoft.waiting')}</p>
          <button type="button" onClick={() => void check(accountId)}>{t('onboarding.microsoft.check')}</button>
        </div>
      )}
      <Problem busy={shown} />
    </section>
  );
}

/** Other (IMAP/JMAP): the address picks a known provider, or the custom-domain choices. */
function OtherGuide({ onPreset }: { onPreset(key: PresetKey, email: string): void }) {
  const t = useT();
  const [email, setEmail] = useState('');
  const [result, setResult] = useState<'idle' | 'invalid' | 'custom'>('idle');
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setResult('invalid');
    const known = presetForAddress(email);
    if (known) return onPreset(known, email.trim());
    setResult('custom');
  };
  return (
    <section className="onboarding-guide" data-guide="other" data-result={result} aria-labelledby="other-title">
      <h2 id="other-title">{t('onboarding.other.title')}</h2>
      <p>{t('onboarding.other.body')}</p>
      <form onSubmit={submit}>
        <label htmlFor="other-email">{t('onboarding.connect.address')}</label>
        <input id="other-email" type="email" autoComplete="email" value={email} aria-invalid={result === 'invalid'}
          onChange={(e) => { setEmail(e.target.value); setResult('idle'); }} />
        <button type="submit">{t('onboarding.continue')}</button>
      </form>
      {result === 'invalid' && <p role="alert">{t('onboarding.password.error.address')}</p>}
      {result === 'custom' && (
        <div role="status">
          <p>{t('onboarding.other.custom')}</p>
          <button type="button" onClick={() => onPreset('google_workspace', email.trim())}>{t('onboarding.preset.google_workspace')}</button>
          <button type="button" onClick={() => onPreset('microsoft_365', email.trim())}>{t('onboarding.preset.microsoft_365')}</button>
          <p>{t('onboarding.other.unavailable')}</p>
        </div>
      )}
    </section>
  );
}

export function ConnectMailbox(props: ConnectMailboxProps) {
  const t = useT();
  const { api, onConnected } = props;
  const [choice, setChoice] = useState<{ preset: PresetOption; email: string } | null>(null);
  const [busy, setBusy] = useState<Busy>({ kind: 'idle' });

  const submitSecret = async (preset: PresetOption, email: string, secret: string) => {
    setBusy({ kind: 'busy' });
    try {
      const r = await connectMailbox(api, { preset, email, secret });
      setBusy({ kind: 'idle' });
      onConnected({ accountId: r.account.account_id, preset: preset.key });
    } catch (e) {
      setBusy({ kind: 'error', problem: connectProblem(e) });
    }
  };

  if (!choice) {
    return (
      <section className="onboarding-connect" data-connect="pick" aria-labelledby="connect-title">
        <h2 id="connect-title">{t('onboarding.connect.title')}</h2>
        <p>{t('onboarding.connect.body')}</p>
        <ul className="onboarding-presets">
          {PICKER.map((p) => (
            <li key={p.key}>
              <button type="button" data-preset={p.key} onClick={() => setChoice({ preset: p, email: '' })}>
                {t(`onboarding.preset.${p.key as 'gmail'}`)}
              </button>
            </li>
          ))}
        </ul>
      </section>
    );
  }
  const { preset, email } = choice;
  const back = (
    <button type="button" className="onboarding-change" onClick={() => { setChoice(null); setBusy({ kind: 'idle' }); }}>
      {t('onboarding.connect.change')}
    </button>
  );
  const key = `${preset.key}:${email}`;
  return (
    <div className="onboarding-connect" data-connect={preset.key}>
      {back}
      {preset.guide === 'gmail' && (
        <GmailGuide key={key} preset={preset} initialEmail={email} busy={busy} onSubmit={(e, s) => void submitSecret(preset, e, s)} />
      )}
      {preset.guide === 'app_password' && (
        <PasswordGuide key={key} preset={preset} initialEmail={email} busy={busy} onSubmit={(e, s) => void submitSecret(preset, e, s)} />
      )}
      {preset.guide === 'microsoft' && <MicrosoftGuide key={key} preset={preset} initialEmail={email} props={props} />}
      {preset.guide === 'other' && <OtherGuide onPreset={(k, e) => setChoice({ preset: presetOption(k), email: e })} />}
    </div>
  );
}

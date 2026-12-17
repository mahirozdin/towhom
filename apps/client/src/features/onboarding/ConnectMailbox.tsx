// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding step 3 — connect a mailbox (P12.06, blueprint §3.2 step 3, §7.2–§7.3; docs/product/ux.md#onboarding-flow).
//   * a preset picker: Gmail, Google Workspace, Outlook.com, Microsoft 365, iCloud Mail, Yahoo Mail, Fastmail and
//     "Other (IMAP/JMAP)";
//   * Gmail / Workspace: the guided app-password flow (gmailFlow.ts; G-08), dead ends included;
//   * Outlook.com / Microsoft 365: "Sign in with Microsoft" opens the provider page outside the app; ToWhom never shows
//     a password field for them; the result is the account's connection state on the server;
//   * iCloud / Yahoo / Fastmail: where to create the app-specific password, then the field;
//   * Other: a known provider domain moves to that preset; otherwise the backend's autodiscovery (P12.12) proposes a
//     preset (Workspace / Microsoft 365 by MX) or IMAP / JMAP servers, which the user checks — and confirms when a host
//     is outside the address domain or guessed — in the manual settings form (otherServers.ts) before the password;
//   * before any password field: the plain-language note on what the backend stores and what it does not (I-10).
// The secret lives only in the input until the connect request carries it to the backend vault.
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { AccountDiscovery, AccountServers, MailProtocol } from '../../generated/api';
import { useT } from '../../i18n/I18nProvider';
import type { KeyValueStorage } from '../../session/serverAddress';
import { type GmailState, answersOf, initialGmail, stepGmail } from './gmailFlow';
import {
  type ConnectInput,
  type ConnectProblem,
  type DiscoveryProblem,
  type MailboxCallback,
  type OAuthError,
  type OnboardingApi,
  connectMailbox,
  connectProblem,
  connectionState,
  discoverServers,
  discoveryProblem,
  startMailboxSignIn,
} from './mailboxConnect';
import { type FormError, type FormField, type ServerForm, blankForm, formFromDiscovery, serversOf } from './otherServers';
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

type OtherResult = 'idle' | 'invalid' | 'discovering' | 'found' | 'manual';

/**
 * Other (IMAP/JMAP): a known provider domain opens its preset at once; anything else asks the backend's autodiscovery
 * (P12.12). A preset it finds (Workspace / Microsoft 365 by MX) opens that preset; IMAP or JMAP servers fill the
 * settings form, which the user checks (and confirms when a host is outside the address domain or guessed) before the
 * password is sent. When discovery gives nothing, the same form is filled in by hand.
 */
function OtherGuide({ api, busy, onPreset, onSubmit }: {
  api: OnboardingApi;
  busy: Busy;
  onPreset(key: PresetKey, email: string): void;
  onSubmit(email: string, secret: string, protocol: MailProtocol, servers: AccountServers): void;
}) {
  const t = useT();
  const [email, setEmail] = useState('');
  const [result, setResult] = useState<OtherResult>('idle');
  const [found, setFound] = useState<AccountDiscovery | null>(null);
  const [problem, setProblem] = useState<DiscoveryProblem | null>(null);
  const [form, setForm] = useState<ServerForm>(blankForm);
  const [confirmed, setConfirmed] = useState(false);
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<{ field: FormField | 'secret' | 'confirm'; error: FormError | 'secret' | 'confirm' } | null>(null);
  const settingsHeading = useRef<HTMLHeadingElement>(null);
  // Each lookup and each address edit takes a new number; an answer whose number is no longer current belongs to an
  // address the user has since changed and is dropped (P12.22), so old servers never receive the new password.
  const lookup = useRef(0);
  const showSettings = result === 'found' || result === 'manual';
  useEffect(() => {
    if (showSettings) settingsHeading.current?.focus();
  }, [showSettings]);

  const lookUp = async (ev: FormEvent) => {
    ev.preventDefault();
    const address = email.trim();
    // A rough shape check only: the backend decides (it accepts internationalized domains such as şirket.com.tr).
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return setResult('invalid');
    const known = presetForAddress(address);
    if (known) return onPreset(known, address);
    const ticket = ++lookup.current;
    setResult('discovering');
    setProblem(null);
    setError(null);
    setConfirmed(false);
    try {
      const d = await discoverServers(api, address);
      if (ticket !== lookup.current) return;
      if (d.result === 'preset') {
        const key = d.provider_preset as PresetKey | undefined;
        if (key && PICKER.some((p) => p.key === key && p.key !== 'other')) return onPreset(key, address);
        setFound(null);
        setForm(blankForm());
        return setResult('manual');
      }
      setFound(d);
      setForm(formFromDiscovery(d));
      setResult('found');
    } catch (e) {
      if (ticket !== lookup.current) return;
      const p = discoveryProblem(e);
      if (p === 'address') return setResult('invalid');
      setProblem(p);
      setFound(null);
      setForm(blankForm());
      setResult('manual');
    }
  };

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    const r = serversOf(form);
    if (!r.ok) return setError({ field: r.field, error: r.error });
    if (found?.confirm && !confirmed) return setError({ field: 'confirm', error: 'confirm' });
    const s = secret.trim();
    if (!s) return setError({ field: 'secret', error: 'secret' });
    setError(null);
    setSecret('');
    onSubmit(email.trim(), s, r.protocol, r.servers);
  };

  const set = (k: keyof ServerForm) => (e: { target: { value: string } }) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
    setError(null);
  };
  const invalid = (field: FormField) => error?.field === field;
  const security = (id: string, k: 'imapSecurity' | 'smtpSecurity') => (
    <>
      <label htmlFor={id}>{t('onboarding.other.security')}</label>
      <select id={id} value={form[k]} onChange={set(k)}>
        <option value="implicit_tls">{t('onboarding.other.security.implicit_tls')}</option>
        <option value="starttls">{t('onboarding.other.security.starttls')}</option>
      </select>
    </>
  );
  const errorText = error
    ? error.error === 'secret'
      ? t('onboarding.password.error.secret')
      : t(`onboarding.other.error.${error.error}`)
    : null;

  return (
    <section className="onboarding-guide" data-guide="other" data-result={result} aria-labelledby="other-title">
      <h2 id="other-title">{t('onboarding.other.title')}</h2>
      <p>{t('onboarding.other.body')}</p>
      <form onSubmit={(e) => void lookUp(e)}>
        <label htmlFor="other-email">{t('onboarding.connect.address')}</label>
        <input id="other-email" type="email" autoComplete="email" value={email} aria-invalid={result === 'invalid'}
          onChange={(e) => { lookup.current += 1; setEmail(e.target.value); setResult('idle'); setFound(null); }} />
        <button type="submit" disabled={result === 'discovering'}>{t('onboarding.continue')}</button>
      </form>
      <div role="status" aria-live="polite">
        {result === 'discovering' && <p>{t('onboarding.other.detecting')}</p>}
      </div>
      {result === 'invalid' && <p role="alert">{t('onboarding.password.error.address')}</p>}
      {showSettings && (
        <div data-settings={found ? found.source : 'manual'}>
          <h3 id="other-settings-title" ref={settingsHeading} tabIndex={-1}>{t('onboarding.other.settings')}</h3>
          <p>{found ? t(`onboarding.other.found.${found.source as 'srv'}`) : t(problem === 'signed_out' || problem === 'busy' ? `onboarding.connect.problem.${problem}` : 'onboarding.other.manual')}</p>
          {(!found || found.source === 'guess') && (
            <div className="onboarding-answers">
              <p>{t('onboarding.other.custom')}</p>
              <button type="button" onClick={() => onPreset('google_workspace', email.trim())}>{t('onboarding.preset.google_workspace')}</button>
              <button type="button" onClick={() => onPreset('microsoft_365', email.trim())}>{t('onboarding.preset.microsoft_365')}</button>
            </div>
          )}
          <form onSubmit={submit} aria-labelledby="other-settings-title">
            <label htmlFor="other-protocol">{t('onboarding.other.protocol')}</label>
            <select id="other-protocol" value={form.protocol} onChange={set('protocol')}>
              <option value="imap">{t('onboarding.other.protocol.imap')}</option>
              <option value="jmap">{t('onboarding.other.protocol.jmap')}</option>
            </select>
            {form.protocol === 'imap' ? (
              <>
                <fieldset>
                  <legend>{t('onboarding.other.incoming')}</legend>
                  <label htmlFor="other-imap-host">{t('onboarding.other.host')}</label>
                  <input id="other-imap-host" type="text" inputMode="url" autoCapitalize="off" spellCheck={false}
                    value={form.imapHost} aria-invalid={invalid('imapHost')} onChange={set('imapHost')} />
                  <label htmlFor="other-imap-port">{t('onboarding.other.port')}</label>
                  <input id="other-imap-port" type="text" inputMode="numeric" value={form.imapPort}
                    aria-invalid={invalid('imapPort')} onChange={set('imapPort')} />
                  {security('other-imap-security', 'imapSecurity')}
                </fieldset>
                <fieldset>
                  <legend>{t('onboarding.other.outgoing')}</legend>
                  <label htmlFor="other-smtp-host">{t('onboarding.other.host')}</label>
                  <input id="other-smtp-host" type="text" inputMode="url" autoCapitalize="off" spellCheck={false}
                    value={form.smtpHost} aria-invalid={invalid('smtpHost')} onChange={set('smtpHost')} />
                  <label htmlFor="other-smtp-port">{t('onboarding.other.port')}</label>
                  <input id="other-smtp-port" type="text" inputMode="numeric" value={form.smtpPort}
                    aria-invalid={invalid('smtpPort')} onChange={set('smtpPort')} />
                  {security('other-smtp-security', 'smtpSecurity')}
                </fieldset>
              </>
            ) : (
              <fieldset>
                <legend>{t('onboarding.other.jmapServer')}</legend>
                <label htmlFor="other-jmap-host">{t('onboarding.other.host')}</label>
                <input id="other-jmap-host" type="text" inputMode="url" autoCapitalize="off" spellCheck={false}
                  value={form.jmapHost} aria-invalid={invalid('jmapHost')} onChange={set('jmapHost')} />
                <label htmlFor="other-jmap-port">{t('onboarding.other.portOptional')}</label>
                <input id="other-jmap-port" type="text" inputMode="numeric" value={form.jmapPort}
                  aria-invalid={invalid('jmapPort')} onChange={set('jmapPort')} />
              </fieldset>
            )}
            {found?.confirm && (
              <div data-confirm="servers">
                <p>{t('onboarding.other.confirmNote')}</p>
                <input id="other-confirm" type="checkbox" checked={confirmed} aria-invalid={error?.field === 'confirm'}
                  onChange={(e) => { setConfirmed(e.target.checked); setError(null); }} />
                <label htmlFor="other-confirm">{t('onboarding.other.confirm')}</label>
              </div>
            )}
            <StorageNote preset="other" />
            <label htmlFor="other-secret">{t('onboarding.password.label')}</label>
            <input id="other-secret" type="password" autoComplete="off" spellCheck={false} value={secret}
              aria-invalid={error?.field === 'secret'} onChange={(e) => { setSecret(e.target.value); setError(null); }} />
            <button type="submit" disabled={busy.kind === 'busy'}>{t('onboarding.connect.submit')}</button>
          </form>
          {errorText && <p role="alert">{errorText}</p>}
          <Problem busy={busy} />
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

  const submitSecret = async (preset: PresetOption, email: string, secret: string, servers?: ConnectInput['servers']) => {
    setBusy({ kind: 'busy' });
    try {
      const r = await connectMailbox(api, { preset, email, secret, ...(servers ? { servers } : {}) });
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
      {preset.guide === 'other' && (
        <OtherGuide api={api} busy={busy} onPreset={(k, e) => { setBusy({ kind: 'idle' }); setChoice({ preset: presetOption(k), email: e }); }}
          onSubmit={(e, s, protocol, servers) => void submitSecret(preset, e, s, { protocol, servers })} />
      )}
    </div>
  );
}

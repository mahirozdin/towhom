// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in screen (P6.06, UX onboarding step 1, ADR-0013): the server address control sits top right; empty means
// the official cloud. After a successful capability handshake the instance identity is shown and sign-in
// continues in the system browser — the product-account password is never collected here.
// P12.07: before continuing the user can say this is a public or shared computer ("public computer" mode, ADR-0002).
// P16.10: on a self-hosted server an optional setup code field takes the one-time admin bootstrap code of a fresh
// instance (owner decision KR42); it is passed to the server's sign-in only and never stored.
// P20.02: the screen says why the last session ended, and offers to delete mail data a closed session left here.
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { ServerNotRemembered } from '../../session/connect';
import { HandshakeError, type ServerIdentity } from '../../session/handshake';
import { ServerAddressError } from '../../session/serverAddress';

export type SignInState =
  | { readonly step: 'idle' }
  | { readonly step: 'checking' }
  | { readonly step: 'verified'; readonly server: ServerIdentity }
  | { readonly step: 'error'; readonly message: MessageKey };

/** The catalogue key for a failed connect attempt. */
export function errorMessage(e: unknown): MessageKey {
  if (e instanceof ServerAddressError) return `signin.error.${e.problem}`;
  if (e instanceof HandshakeError) return `signin.error.${e.problem}`;
  if (e instanceof ServerNotRemembered) return 'signin.error.not_remembered';
  return 'signin.error.unreachable';
}

export interface SignInViewProps {
  state: SignInState;
  address: string;
  onAddressChange(value: string): void;
  onConnect(): void;
  onContinue(server: ServerIdentity): void;
  /** "Public computer" choice (P12.07); omitted = the choice is not offered. */
  publicComputer?: boolean;
  onPublicComputerChange?(value: boolean): void;
  /** Setup code of a fresh self-hosted server (P16.10); omitted = the field is not offered. */
  setupCode?: string;
  onSetupCodeChange?(value: string): void;
}

/** Stateless view (rendered in tests for every state). */
export function SignInView({
  state, address, onAddressChange, onConnect, onContinue, publicComputer, onPublicComputerChange, setupCode, onSetupCodeChange,
}: SignInViewProps) {
  const t = useT();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onConnect();
  };
  return (
    <section className="signin" aria-labelledby="signin-title" data-signin={state.step}>
      <form className="signin-server" onSubmit={submit}>
        <label htmlFor="signin-server-address">{t('signin.server.label')}</label>
        <input
          id="signin-server-address"
          type="url"
          inputMode="url"
          autoComplete="url"
          spellCheck={false}
          value={address}
          placeholder={t('signin.server.placeholder')}
          aria-describedby="signin-server-hint"
          aria-invalid={state.step === 'error'}
          onChange={(e) => onAddressChange(e.target.value)}
        />
        <button type="submit" disabled={state.step === 'checking'}>
          {t('signin.server.check')}
        </button>
        <p id="signin-server-hint">{t('signin.server.hint')}</p>
      </form>
      <h1 id="signin-title">{t('signin.title')}</h1>
      <div role="status" aria-live="polite">
        {state.step === 'checking' && <p>{t('signin.server.checking')}</p>}
        {state.step === 'error' && <p role="alert">{t(state.message)}</p>}
        {state.step === 'verified' && (
          <p data-instance-official={state.server.official}>
            {state.server.official
              ? t('signin.server.official')
              : t('signin.server.custom', { name: state.server.name })}{' '}
            {t('signin.server.version', { version: state.server.apiVersion })}
          </p>
        )}
      </div>
      {state.step === 'verified' && (
        <>
          {onPublicComputerChange && (
            <p>
              <label>
                <input
                  type="checkbox"
                  data-signin="public-computer"
                  checked={!!publicComputer}
                  aria-describedby="signin-public-hint"
                  onChange={(e) => onPublicComputerChange(e.target.checked)}
                />{' '}
                {t('signin.public.label')}
              </label>
              <span id="signin-public-hint"> {t('signin.public.hint')} {t('signin.public.stay')}</span>
            </p>
          )}
          {onSetupCodeChange && !state.server.official && (
            <p>
              <label htmlFor="signin-setup-code">{t('signin.setup.label')}</label>{' '}
              <input
                id="signin-setup-code"
                data-signin="setup-code"
                type="text"
                autoComplete="one-time-code"
                spellCheck={false}
                maxLength={128}
                value={setupCode ?? ''}
                aria-describedby="signin-setup-hint"
                onChange={(e) => onSetupCodeChange(e.target.value)}
              />
              <span id="signin-setup-hint"> {t('signin.setup.hint')}</span>
            </p>
          )}
          <button type="button" onClick={() => onContinue(state.server)}>
            {t('signin.continue')}
          </button>
          <p>{t('signin.browserNote')}</p>
        </>
      )}
    </section>
  );
}

/** "Remove data from this device" (P20.02, ADR-0029): deletes the mail data ended sessions left here, after a question. */
export function LeftBehindData({ available, remove }: { available: boolean; remove(): Promise<boolean> }) {
  const t = useT();
  const [step, setStep] = useState<'idle' | 'confirm' | 'working' | 'done' | 'failed'>('idle');
  if (!available && step !== 'done') return null;
  return (
    <div className="signin-left-behind" data-left-behind={step}>
      {step === 'done' ? null : <p>{t('signin.data.body')}</p>}
      {step === 'confirm' ? (
        <div role="alertdialog" aria-label={t('signin.data.confirmTitle')}>
          <p>{t('signin.data.confirmBody')}</p>
          <button type="button" autoFocus onClick={() => setStep('idle')}>{t('signin.data.cancel')}</button>{' '}
          <button type="button" data-action="local-data-remove-confirm" onClick={() => {
            setStep('working');
            remove().then((ok) => setStep(ok ? 'done' : 'failed'), () => setStep('failed'));
          }}>{t('signin.data.confirm')}</button>
        </div>
      ) : step === 'done' ? null : (
        <button type="button" data-action="local-data-remove" disabled={step === 'working'} onClick={() => setStep('confirm')}>
          {t('signin.data.remove')}
        </button>
      )}
      <div role="status" aria-live="polite">
        {step === 'done' ? <p>{t('signin.data.done')}</p> : null}
        {step === 'failed' ? <p>{t('signin.data.failed')}</p> : null}
      </div>
    </div>
  );
}

export interface SignInScreenProps {
  initialAddress: string;
  /** Check `initialAddress` once on mount (the page reloaded for it, P16 review r1). */
  autoConnect?: boolean;
  connect(input: string): Promise<ServerIdentity>;
  /**
   * Continues in the system browser; `publicComputer` is the user's "public computer" choice (P12.07),
   * `bootstrapCode` the setup code of a fresh self-hosted server (P16.10).
   */
  signIn(server: ServerIdentity, opts?: { publicComputer: boolean; bootstrapCode?: string }): void;
  /** Why the last sign-in failed after the browser returned (shown until the user acts). */
  initialError?: MessageKey | undefined;
  /** Why the last session ended (P20.02). */
  notice?: MessageKey | undefined;
  /** Mail data of an ended session is still on this device, and how to delete it (P20.02). */
  leftBehind?: boolean;
  removeLocalData?: (() => Promise<boolean>) | undefined;
}

export function SignInScreen({ initialAddress, autoConnect = false, connect, signIn, initialError, notice, leftBehind = false, removeLocalData }: SignInScreenProps) {
  const t = useT();
  const [address, setAddress] = useState(initialAddress);
  const [publicComputer, setPublicComputer] = useState(false);
  const [setupCode, setSetupCode] = useState('');
  const [state, setState] = useState<SignInState>(
    initialError ? { step: 'error', message: initialError } : { step: 'idle' },
  );
  // Token of the handshake whose answer may still decide the screen (P6.12): editing the address or starting a
  // newer check moves it on, so a late answer for an address the user has left is dropped, never shown.
  const current = useRef(0);
  const run = () => {
    const token = ++current.current;
    setState({ step: 'checking' });
    connect(address).then(
      (server) => {
        if (token === current.current) setState({ step: 'verified', server });
      },
      (e: unknown) => {
        if (token === current.current) setState({ step: 'error', message: errorMessage(e) });
      },
    );
  };
  const started = useRef(false);
  useEffect(() => {
    if (!autoConnect || started.current) return;
    started.current = true;
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the address the page was reloaded for
  }, []);
  return (
    <>
    {notice ? <p className="signin-ended" role="status" data-session-ended={notice}>{t(notice)}</p> : null}
    <SignInView
      state={state}
      address={address}
      onAddressChange={(v) => {
        current.current++;
        setAddress(v);
        setState({ step: 'idle' });
      }}
      onConnect={run}
      onContinue={(server) =>
        signIn(server, server.official || !setupCode.trim() ? { publicComputer } : { publicComputer, bootstrapCode: setupCode.trim() })}
      publicComputer={publicComputer}
      onPublicComputerChange={setPublicComputer}
      setupCode={setupCode}
      onSetupCodeChange={setSetupCode}
    />
    {removeLocalData ? <LeftBehindData available={leftBehind} remove={removeLocalData} /> : null}
    </>
  );
}

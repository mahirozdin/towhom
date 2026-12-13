// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in screen (P6.06, UX onboarding step 1, ADR-0013): the server address control sits top right; empty means
// the official cloud. After a successful capability handshake the instance identity is shown and sign-in
// continues in the system browser — the product-account password is never collected here.
// P12.07: before continuing the user can say this is a public or shared computer ("public computer" mode, ADR-0002).
import { type FormEvent, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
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
}

/** Stateless view (rendered in tests for every state). */
export function SignInView({ state, address, onAddressChange, onConnect, onContinue, publicComputer, onPublicComputerChange }: SignInViewProps) {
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
              <span id="signin-public-hint"> {t('signin.public.hint')}</span>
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

export interface SignInScreenProps {
  initialAddress: string;
  connect(input: string): Promise<ServerIdentity>;
  /** Continues in the system browser; `publicComputer` is the user's "public computer" choice (P12.07). */
  signIn(server: ServerIdentity, opts?: { publicComputer: boolean }): void;
  /** Why the last sign-in failed after the browser returned (shown until the user acts). */
  initialError?: MessageKey | undefined;
}

export function SignInScreen({ initialAddress, connect, signIn, initialError }: SignInScreenProps) {
  const [address, setAddress] = useState(initialAddress);
  const [publicComputer, setPublicComputer] = useState(false);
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
  return (
    <SignInView
      state={state}
      address={address}
      onAddressChange={(v) => {
        current.current++;
        setAddress(v);
        setState({ step: 'idle' });
      }}
      onConnect={run}
      onContinue={(server) => signIn(server, { publicComputer })}
      publicComputer={publicComputer}
      onPublicComputerChange={setPublicComputer}
    />
  );
}

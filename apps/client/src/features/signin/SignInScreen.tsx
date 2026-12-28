// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in screen (P6.06, UX onboarding steps 1 and 2, ADR-0013, ADR-0035): one column with the server, the "public
// computer" choice and one button. "Continue in your browser" runs the capability handshake and goes on in the system
// browser with its answer; the product-account password is never collected here. "Change" opens the server address
// (empty = the official cloud). A server this device has not verified before is shown first, with the field for its setup code.
// P12.07: before continuing the user can say this is a public or shared computer ("public computer" mode, ADR-0002).
// P16.10: on a self-hosted server an optional setup code field takes the one-time admin bootstrap code of a fresh
// instance (owner decision KR42); it is passed to the server's sign-in only and never stored.
// P22.37: on the web the server the page comes from is asked for its name when the screen opens; until it answered it is
// called by its host, never the official cloud. A server whose name stood here was shown first.
// P20.02: the screen says why the last session ended, and offers to delete mail data a closed session left here.
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { Dialog } from '../../design/controls/Dialog';
import { Field } from '../../design/controls/Field';
import { Notice } from '../../design/controls/Notice';
import { circleCheck, lock, server as serverIcon } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { ServerElsewhere, ServerNotRemembered } from '../../session/connect';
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
  if (e instanceof ServerElsewhere) return 'signin.error.elsewhere';
  if (e instanceof ServerNotRemembered) return 'signin.error.not_remembered';
  return 'signin.error.unreachable';
}

/** The session ended by itself and its mail is still here, locked (P20.02). */
const EXPIRED: MessageKey = 'signin.expired.body';

/** What the screen knows of the server the page comes from. */
export interface OwnServer {
  readonly host: string;
  readonly step: 'asking' | 'answered' | 'silent';
  readonly server: ServerIdentity | null;
}

export interface SignInViewProps {
  state: SignInState;
  /** The address as typed; empty = the build's own server. */
  address: string;
  /** The address form is open instead of the summary. */
  editing?: boolean;
  onEdit?: (() => void) | undefined;
  onAddressChange(value: string): void;
  onConnect(): void;
  onContinue(): void;
  /** The name of the build's own server when this device knows it as self-hosted. */
  defaultServer?: string | null;
  /** The build's own server where the page comes from it (P22.37); `server` as it answered. */
  own?: OwnServer | undefined;
  /** "Public computer" choice (P12.07); omitted = the choice is not offered. */
  publicComputer?: boolean;
  onPublicComputerChange?(value: boolean): void;
  /** Setup code of a fresh self-hosted server (P16.10); omitted = the field is not offered. */
  setupCode?: string;
  onSetupCodeChange?(value: string): void;
  /** The field is open; before a check it is behind "I have a setup code". Default: after a check. */
  setupOpen?: boolean;
  onSetupOpen?(): void;
  /** Why the last session ended (P20.02). */
  notice?: MessageKey | undefined;
}

function ServerSummary({ state, address, defaultServer, own, onEdit }: Pick<SignInViewProps, 'state' | 'address' | 'defaultServer' | 'own' | 'onEdit'>) {
  const t = useT();
  const verified = state.step === 'verified' ? state.server : null;
  /** The page's own server, as long as nothing else is chosen or checked. */
  const from = !verified && address === '' && !defaultServer ? own : undefined;
  const known = verified ?? from?.server ?? null;
  const official = known ? known.official : address === '' && !defaultServer && !from;
  const host = known ? new URL(known.endpoint.httpBase).host : from ? from.host : address.replace(/^https?:\/\//i, '');
  const name = official ? t('signin.server.official')
    : known || defaultServer ? t('signin.server.custom', { name: known?.name ?? defaultServer ?? '' }) : host;
  const hint = official ? t('signin.server.own') : from?.step === 'asking' ? t('signin.server.checking') : name === host ? '' : host;
  return (
    <div className="signin-server">
      <div className="signin-server-summary" {...(verified ? { 'data-state': 'verified', 'data-instance-official': verified.official } : from ? { 'data-own-server': from.step } : {})}>
        <Icon of={verified ? circleCheck : serverIcon} />
        <div>
          <b id="signin-server-name" dir="auto">{name}</b>
          {hint ? <span className="field-hint">{hint}</span> : null}
        </div>
        <button type="button" className="btn btn-link" data-action="server-change" aria-describedby="signin-server-name" onClick={onEdit}>
          {t('signin.server.change')}
        </button>
      </div>
    </div>
  );
}

/** Stateless view (rendered in tests for every state). */
export function SignInView({
  state, address, editing = false, onEdit, onAddressChange, onConnect, onContinue, defaultServer = null, own, publicComputer, onPublicComputerChange,
  setupCode, onSetupCodeChange, setupOpen = state.step === 'verified', onSetupOpen, notice,
}: SignInViewProps) {
  const t = useT();
  const checking = state.step === 'checking';
  const expired = notice === EXPIRED;
  const selfHosted = state.step === 'verified' ? !state.server.official : address !== '' || defaultServer !== null || own?.server?.official === false;
  /** What an empty address stands for here; null = the official cloud. */
  const home = defaultServer ?? (own && !own.server?.official ? own.server?.name ?? own.host : null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!checking) onConnect();
  };
  return (
    <section className="signin" aria-labelledby="signin-title" data-signin={state.step}>
      <div {...(expired ? { 'data-session-ended': notice, role: 'status' } : {})}>
        <h1 id="signin-title">{t(expired ? 'signin.expired.title' : 'signin.title')}</h1>
        <p className="lead">{t(expired ? EXPIRED : 'signin.browserNote')}</p>
      </div>
      {editing ? (
        <form className="signin-server" onSubmit={submit} noValidate>
          <Field id="signin-server-address" label={t('signin.server.label')}
            hint={state.step === 'error' ? null : home === null ? t('signin.server.hint') : t('signin.server.hintOwn', { name: home })} error={state.step === 'error' ? t(state.message) : null}>
            {(input) => (
              <input {...input} className="input" type="url" inputMode="url" autoComplete="url" autoCapitalize="off" spellCheck={false}
                value={address} placeholder={home === null ? t('signin.server.official') : defaultServer !== null || own?.server ? t('signin.server.custom', { name: home }) : home} onChange={(e) => onAddressChange(e.target.value)} />
            )}
          </Field>
          <button type="submit" className="btn btn-secondary" aria-disabled={checking}>
            {t(checking ? 'signin.server.checking' : 'signin.server.check')}
          </button>
        </form>
      ) : <ServerSummary state={state} address={address} defaultServer={defaultServer} own={own} onEdit={onEdit} />}
      <div role="status" className="visually-hidden">{checking ? t('signin.server.checking') : null}</div>
      {expired ? <Notice icon={lock} role="note">{t('signin.expired.note')}</Notice>
        : notice ? <div data-session-ended={notice}><Notice>{t(notice)}</Notice></div> : null}
      {!editing && state.step === 'error' ? <Notice tone="danger">{t(state.message)}</Notice> : null}
      {editing ? null : (
        <>
          {onSetupCodeChange && selfHosted && !expired ? setupOpen ? (
            <Field id="signin-setup-code" label={t('signin.setup.label')} hint={t('signin.setup.hint')}>
              {(input) => (
                <input {...input} className="input" data-signin="setup-code" type="text" autoComplete="one-time-code" spellCheck={false}
                  maxLength={128} value={setupCode ?? ''} onChange={(e) => onSetupCodeChange(e.target.value)} />
              )}
            </Field>
          ) : (
            <button type="button" className="btn btn-link signin-more" data-action="setup-code" onClick={onSetupOpen}>{t('signin.setup.have')}</button>
          ) : null}
          {onPublicComputerChange ? (
            <div className="check-row">
              <input id="signin-public" className="checkbox" type="checkbox" data-signin="public-computer" checked={!!publicComputer}
                aria-describedby="signin-public-hint" onChange={(e) => onPublicComputerChange(e.target.checked)} />
              <span>
                <label htmlFor="signin-public">{t('signin.public.label')}</label>
                <span id="signin-public-hint" className="field-hint">{t('signin.public.hint')} {t('signin.public.stay')}</span>
              </span>
            </div>
          ) : null}
          <button type="button" className="btn btn-primary btn-block" data-action="signin-continue" aria-disabled={checking}
            onClick={() => { if (!checking) onContinue(); }}>
            {t(checking ? 'signin.server.checking' : 'signin.continue')}
          </button>
        </>
      )}
    </section>
  );
}

/** "Remove data from this device" (P20.02, ADR-0029): deletes the mail data ended sessions left here, after a question. */
export function LeftBehindData({ available, said = false, remove }: {
  available: boolean;
  /** The screen already says that there is mail here. */
  said?: boolean;
  remove(): Promise<boolean>;
}) {
  const t = useT();
  const [step, setStep] = useState<'idle' | 'confirm' | 'working' | 'done' | 'failed'>('idle');
  const result = useRef<HTMLDivElement>(null);
  // The button that opened the question is gone with the data.
  useEffect(() => {
    if (step === 'done') result.current?.focus();
  }, [step]);
  if (!available && step !== 'done') return null;
  return (
    <div className="signin-left-behind" data-left-behind={step}>
      {step === 'done' ? null : (
        <>
          {said ? null : <p className="field-hint">{t('signin.data.body')}</p>}
          <button type="button" className="btn btn-link" data-action="local-data-remove" aria-disabled={step === 'working'}
            onClick={() => { if (step !== 'working') setStep('confirm'); }}>{t('signin.data.remove')}</button>
        </>
      )}
      {step === 'confirm' ? (
        <Dialog role="alertdialog" title={t('signin.data.confirmTitle')} onClose={() => setStep('idle')} actions={
          <>
            <button type="button" className="btn btn-secondary" data-autofocus="" onClick={() => setStep('idle')}>{t('signin.data.cancel')}</button>
            <button type="button" className="btn btn-danger" data-action="local-data-remove-confirm" onClick={() => {
              setStep('working');
              remove().then((ok) => setStep(ok ? 'done' : 'failed'), () => setStep('failed'));
            }}>{t('signin.data.confirm')}</button>
          </>
        }>
          <p>{t('signin.data.confirmBody')}</p>
        </Dialog>
      ) : null}
      <div role="status" ref={result} tabIndex={-1}>
        {step === 'done' ? <p>{t('signin.data.done')}</p> : null}
        {step === 'failed' ? <p>{t('signin.data.failed')}</p> : null}
      </div>
    </div>
  );
}

export interface SignInScreenProps {
  /** The address this device verified last; empty = the build's own server. */
  initialAddress: string;
  /** The name of the build's own server when this device knows it as self-hosted (ServerAddressStore.defaultServer). */
  defaultServer?: string | null;
  /** Where the page comes from its own server (web): its host, and who it is. The answer is only shown, never kept (P22.37). */
  own?: { host: string; ask(signal: AbortSignal): Promise<ServerIdentity> } | undefined;
  /** Open the form with `initialAddress` and check it once on mount (the page reloaded for it, P16 review r1). */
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

export function SignInScreen({ initialAddress, defaultServer = null, own, autoConnect = false, connect, signIn, initialError, notice, leftBehind = false, removeLocalData }: SignInScreenProps) {
  const [address, setAddress] = useState(initialAddress);
  const [known] = useState(defaultServer);
  // Another server and one this device knows are named already, and with them this one is asked nothing (I-12).
  const [home, setHome] = useState<OwnServer | undefined>(() => (
    own && initialAddress === '' && defaultServer === null && !autoConnect ? { host: own.host, step: 'asking', server: null } : undefined));
  const question = useRef(own);
  const asks = home !== undefined;
  useEffect(() => {
    if (!asks || !question.current) return undefined;
    const end = new AbortController();
    const show = (step: 'answered' | 'silent', server: ServerIdentity | null) => {
      if (!end.signal.aborted) setHome((h) => h && { ...h, step, server });
    };
    question.current.ask(end.signal).then((server) => show('answered', server), () => show('silent', null));
    return () => end.abort();
  }, [asks]);
  const [editing, setEditing] = useState(autoConnect);
  const [publicComputer, setPublicComputer] = useState(false);
  const [setupCode, setSetupCode] = useState('');
  const [setupOpen, setSetupOpen] = useState(false);
  const [state, setState] = useState<SignInState>(
    initialError ? { step: 'error', message: initialError } : { step: 'idle' },
  );
  const column = useRef<HTMLDivElement>(null);
  const goOn = (server: ServerIdentity) =>
    signIn(server, server.official || !setupCode.trim() ? { publicComputer } : { publicComputer, bootstrapCode: setupCode.trim() });
  // Token of the handshake whose answer may still decide the screen (P6.12): editing the address or starting a
  // newer check moves it on, so a late answer for an address the user has left is dropped, never shown or used.
  const current = useRef(0);
  const run = (then: 'show' | 'goOn') => {
    const token = ++current.current;
    setState({ step: 'checking' });
    connect(address).then(
      (server) => {
        if (token !== current.current) return;
        setState({ step: 'verified', server });
        setEditing(false);
        // Until the form is used the address is the saved one; the build's own server may be new to this device.
        const seen = server.official || address !== '' || known === server.name || home?.server?.name === server.name;
        if (then === 'goOn' && seen) goOn(server);
        else setSetupOpen(true);
      },
      (e: unknown) => {
        if (token !== current.current) return;
        setState({ step: 'error', message: errorMessage(e) });
        setEditing(true);
      },
    );
  };
  const started = useRef(false);
  useEffect(() => {
    if (!autoConnect || started.current) return;
    started.current = true;
    run('show');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the address the page was reloaded for
  }, []);
  // The form and the summary replace each other: the focus goes to what comes next.
  const shown = useRef(editing);
  useEffect(() => {
    if (shown.current === editing) return;
    shown.current = editing;
    column.current?.querySelector<HTMLElement>(editing ? '#signin-server-address' : '[data-action="signin-continue"]')?.focus();
  }, [editing]);
  const edit = (value: string) => {
    current.current++;
    setAddress(value);
    setState({ step: 'idle' });
    setSetupOpen(false);
    setEditing(true);
  };
  return (
    <div className="signin-column" ref={column}>
      <SignInView
        state={state}
        address={address}
        editing={editing}
        onEdit={() => edit(address)}
        onAddressChange={edit}
        onConnect={() => run('show')}
        onContinue={() => (state.step === 'verified' ? goOn(state.server) : run('goOn'))}
        defaultServer={known}
        own={home}
        publicComputer={publicComputer}
        onPublicComputerChange={setPublicComputer}
        setupCode={setupCode}
        onSetupCodeChange={setSetupCode}
        setupOpen={setupOpen || (address === '' && home?.server?.official === false)}
        onSetupOpen={() => setSetupOpen(true)}
        notice={notice}
      />
      {removeLocalData ? <LeftBehindData available={leftBehind} said={notice === EXPIRED} remove={removeLocalData} /> : null}
    </div>
  );
}

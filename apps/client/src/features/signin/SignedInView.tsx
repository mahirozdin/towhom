// SPDX-License-Identifier: AGPL-3.0-only
// Signed in (P6 review r1): the product session exists. Everything here is behind the app lock gate (P12.07).
// P22.02: one screen at a time, `data-screen`: onboarding, mail or settings (docs/product/ux.md "Screens of the signed-in
// app"). An account on this device opens the mail; without one onboarding shows once the account list has answered, and
// until then the app says that it is opening. That decides only the first screen: onboarding stays until it is finished or
// left, although the account enters the store while it still needs the screen. After that only "Add account" opens it, or
// the removal of the last account. An account list that keeps failing locks nobody out: after a while Settings (devices,
// approvals) and "Add account" are offered too.
import { type ReactNode, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AuthPage } from './AuthPage';
import { AppLockGate } from '../security/AppLockGate';
import type { AppLockStore } from '../security/deviceSecurity';
import { useBack } from '../../design/back';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { ServerIdentity } from '../../session/handshake';
import type { OnboardingProps } from '../onboarding/Onboarding';
import type { Back } from '../onboarding/Screen';
import type { Shell, ShellScreen } from '../shell/shell';

/** Its own chunk (P22.01): only a member without a connected mailbox needs it (entry bundle budget, §16.1). */
const Onboarding = lazy(() => import('../onboarding/Onboarding').then((m) => ({ default: m.Onboarding })));

/** What the app gives onboarding; the shell adds the server, the way back and the way out. */
export type SignedInOnboarding = Omit<OnboardingProps, 'onFinish' | 'server' | 'onSignOut' | 'back'>;

/** How long the app opens before it says that this takes long and offers what works without the account list. */
const SLOW_MS = 10_000;

export interface SignedInViewProps {
  server: ServerIdentity;
  onSignOut(): void;
  /** Left from the app lock screen (P20.02): the session ends, its local data stays. Default `onSignOut`. */
  onLockout?: (() => void) | undefined;
  /** The open question before a sign-out that would delete unsent work (P20.02); behind the app lock gate. */
  question?: ReactNode;
  /** The session was restored after a reload (P20.03): it starts behind the app lock when one is set. */
  startLocked?: boolean;
  onUnlocked?(): void;
  /** A sign-in that failed while this session went on (P20.03), until dismissed. */
  notice?: MessageKey | null;
  onDismissNotice?(): void;
  /** Onboarding steps 3 and 4. */
  onboarding?: SignedInOnboarding | undefined;
  /** The app lock of this server; omitted in "public computer" mode. */
  appLock?: AppLockStore | undefined;
  /** How many mailboxes this session has; null = not known yet. */
  accounts: number | null;
  /** The mail area (P10.14, `src/app/mailArea.tsx`): present once the session's local store is open. */
  mail?: ((shell: Shell) => ReactNode) | undefined;
}

function Opening({ onSignOut, waited = false, onSettings, onAddAccount }: {
  onSignOut(): void;
  /** The user comes back to this screen: it has waited already, and takes the focus. */
  waited?: boolean;
  onSettings?: (() => void) | undefined;
  onAddAccount?: (() => void) | undefined;
}) {
  const t = useT();
  const [slow, setSlow] = useState(waited);
  const actions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (waited) actions.current?.querySelector('button')?.focus();
  }, [waited]);
  useEffect(() => {
    const h = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(h);
  }, []);
  return (
    <div className="lock-screen shell-opening" data-opening={slow ? 'slow' : 'now'}>
      <p role="status">{t('start.opening')}{slow ? <> {t('shell.opening.slow')}</> : null}</p>
      {slow ? (
        <div className="page-actions" ref={actions}>
          {onSettings ? <button type="button" className="btn btn-secondary" data-action="settings" onClick={onSettings}>{t('shell.openSettings')}</button> : null}
          {onAddAccount ? <button type="button" className="btn btn-secondary" data-action="add-account" onClick={onAddAccount}>{t('settings.addAccount')}</button> : null}
          <button type="button" className="btn btn-quiet" data-action="sign-out" onClick={onSignOut}>{t('session.signOut')}</button>
        </div>
      ) : null}
    </div>
  );
}

export function SignedInView({ server, onSignOut, onLockout, question, startLocked = false, onUnlocked, notice, onDismissNotice, onboarding, appLock, accounts, mail }: SignedInViewProps) {
  const t = useT();
  const [lockRevision, setLockRevision] = useState(0);
  const [place, setPlace] = useState<'mail' | 'settings'>('mail');
  /** Why onboarding is on screen: there is no mailbox, or one more is added; null = it is not. */
  const [flow, setFlow] = useState<'first' | 'add' | null>(null);
  /** It was finished, but the account is not on this device yet. */
  const [finished, setFinished] = useState(false);
  /** How often the member went on to the inbox from there. */
  const [inbox, setInbox] = useState(0);
  if (accounts === 0 && flow === null && !finished) setFlow('first');
  if (accounts !== null && accounts > 0 && finished) setFinished(false);
  /** Settings or "Add account" was opened although the account list had not answered. */
  const [waited, setWaited] = useState(false);
  const ready = mail !== undefined && (accounts === null ? place === 'settings' : accounts > 0);
  const screen: ShellScreen | null = flow !== null ? 'onboarding' : ready ? place : null;

  const show = useCallback((to: 'mail' | 'settings') => setPlace(to), []);
  const addAccount = useCallback(() => setFlow('add'), []);
  const lockChanged = useCallback(() => setLockRevision((r) => r + 1), []);
  const backToSettings = useMemo<Back>(() => ({
    label: 'shell.backToSettings',
    go: () => {
      setFlow(null);
      setPlace('settings');
    },
  }), []);
  // Settings stays under "Add account"; a screen of onboarding with a way back has its own (Screen.tsx).
  useBack(place === 'settings' && flow !== 'first', () => (flow === 'add' ? backToSettings.go() : setPlace('mail')));
  const [stood] = useState<NonNullable<Shell['stood']>>(() => ({ mail: null }));
  const canAdd = onboarding !== undefined;
  const shell = useMemo<Shell | null>(() => (screen === null ? null
    : { screen, show, inbox, stood, ...(canAdd ? { addAccount } : {}), signOut: onSignOut, lockChanged }), [screen, show, inbox, stood, canAdd, addAccount, onSignOut, lockChanged]);
  const opening = <Opening onSignOut={onSignOut} />;
  const openAnyway = (go: () => void) => () => {
    setWaited(true);
    go();
  };
  return (
    <AppLockGate store={appLock} onLockout={onLockout ?? onSignOut} revision={lockRevision}
      startLocked={startLocked} {...(onUnlocked ? { onUnlocked } : {})}>
      <section className="signed-in" aria-labelledby="signed-in-title" data-session="signed-in" {...(screen === null ? {} : { 'data-screen': screen })}>
        <p id="signed-in-title" className="visually-hidden" data-instance-official={server.official}>
          {server.official ? t('session.signedIn.official') : t('session.signedIn.custom', { name: server.name })}
        </p>
        {question}
        {notice ? (
          <div className="notice shell-problem" role="status" data-signin-notice={notice}>
            <div>{t(notice)}</div>
            <button type="button" className="btn btn-link" onClick={onDismissNotice}>{t('session.notice.dismiss')}</button>
          </div>
        ) : null}
        {flow !== null ? (
          <div className="onboarding-screen">
            {onboarding ? (
              <Suspense fallback={opening}>
                <Onboarding {...onboarding} server={server.official ? t('signin.server.official') : server.name} onSignOut={onSignOut}
                  back={flow === 'add' ? backToSettings : undefined} onFinish={() => {
                    setFlow(null);
                    setPlace('mail');
                    setFinished(true);
                    setInbox((n) => n + 1);
                  }} />
              </Suspense>
            ) : (
              <AuthPage end={<button type="button" className="btn btn-quiet" data-action="sign-out" onClick={onSignOut}>{t('session.signOut')}</button>}>
                <p className="page-text">{t('session.noMailbox')}</p>
              </AuthPage>
            )}
          </div>
        ) : null}
        {/* While one more mailbox is added the mail area stays, so that the way back leads to the same place. */}
        {shell !== null && flow !== 'first' && ready ? <Suspense fallback={flow === null ? opening : null}>{mail(shell)}</Suspense> : null}
        {screen === null ? (
          <Opening onSignOut={onSignOut} waited={waited} onSettings={mail && accounts === null ? openAnyway(() => setPlace('settings')) : undefined}
            onAddAccount={canAdd && accounts === null ? openAnyway(addAccount) : undefined} />
        ) : null}
      </section>
    </AppLockGate>
  );
}

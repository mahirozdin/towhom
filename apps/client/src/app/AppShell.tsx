// SPDX-License-Identifier: AGPL-3.0-only
// App shell (P6.07): without a session the sign-in screen (P6.06), with one the basic mail screen (inbox, reader,
// plain composer) over the opened local profile. P6 review r1: a completed product sign-in (tokens from the
// backend token endpoint, P6.11) without a mail session yet shows who is signed in and a sign-out; the mail
// session itself needs a connected mailbox account (P8). P12.06: the signed-in view runs onboarding (steps 3–6) when
// `onboarding` is given; a tab that only received a mailbox sign-in redirect (web: the provider page opened in a new
// tab) says it can be closed. P12.07: the signed-in view gets the device security wiring (`security`). P14.03: and the
// approval queue (`approvals`). P10.14: and the mail area once the session's store is open (`mail`). P22.02: the signed-in
// view shows one screen at a time; the devices and the approval queue are in the mail area's Settings.
import { type ReactNode, Suspense, lazy } from 'react';
import { AuthPage } from '../features/signin/AuthPage';
import { SignInScreen, type SignInScreenProps } from '../features/signin/SignInScreen';
import { type SignedInOnboarding, SignedInView } from '../features/signin/SignedInView';
import type { AppLockStore } from '../features/security/deviceSecurity';
import type { Shell } from '../features/shell/shell';
import { useT } from '../i18n/I18nProvider';
import type { MessageKey } from '../i18n';
import type { ServerIdentity } from '../session/handshake';
import type { BodySource, MailStoreCaller } from '../store/mailbox';

// The basic mail screen of a mailbox session: its own chunk (shares its parts with the mail area; entry budget, §16.1).
const MailScreen = lazy(() => import('../features/mail/MailScreen').then((m) => ({ default: m.MailScreen })));

export interface MailSession {
  store: MailStoreCaller;
  accountId: string;
  bodySource: BodySource;
}

export interface AppShellProps {
  session: MailSession | null;
  /** The signed-in product session's server, when sign-in completed. */
  signedIn?: ServerIdentity | null;
  /** Why the last sign-in failed after the browser returned. */
  signInError?: MessageKey | null;
  initialAddress: string;
  /** The name of the build's own server when this device knows it as self-hosted (P22.06). */
  defaultServer?: string | null;
  /** The server the page comes from, on the web (P22.37). */
  ownServer?: SignInScreenProps['own'];
  /** What the page says above the sign-in: how to delete an account, or that a consent request waits. */
  above?: ReactNode;
  /** Check `initialAddress` at once (the page reloaded for it, P16 review r1). */
  autoConnect?: boolean;
  connect(input: string): Promise<ServerIdentity>;
  signIn(server: ServerIdentity, opts?: { publicComputer: boolean }): void;
  signOut?(): void;
  /** Ends the session from the app lock screen, keeping its local data (P20.02). */
  lockOut?(): void;
  /** The session was restored after a reload (P20.03): the signed-in view starts behind the app lock. */
  startLocked?: boolean;
  onUnlocked?(): void;
  /** Dismisses `signInError` while signed in (a sign-in that failed and left the session as it was). */
  dismissNotice?(): void;
  /** The open question before a sign-out that would delete unsent work (P20.02). */
  signOutQuestion?: ReactNode;
  /** Why the last session ended, on the sign-in screen (P20.02). */
  sessionEnded?: MessageKey | null;
  /** Removes the mail data left on this device; `leftBehind` says whether there is any (P20.02). */
  removeLocalData?(): Promise<boolean>;
  leftBehind?: boolean;
  /** The app lock the signed-in view is behind (P12.07). */
  appLock?: AppLockStore | undefined;
  /** How many mailboxes the session has; null = not known yet (P22.02). */
  accounts?: number | null;
  /** The mail area for the signed-in view (P10.14): workspace with Screener and action views, custom boxes, Settings. */
  mail?: ((shell: Shell) => ReactNode) | undefined;
  /** Onboarding wiring for the signed-in view (P12.06). */
  onboarding?: SignedInOnboarding | undefined;
  /** This tab only received a mailbox sign-in redirect and has no session of its own. */
  mailboxReturned?: boolean;
}

function MailboxReturned() {
  const t = useT();
  return (
    <AuthPage>
      <section className="signin" data-mailbox-callback="returned" aria-labelledby="mailbox-returned-title">
        <div>
          <h1 id="mailbox-returned-title">{t('onboarding.callback.title')}</h1>
          <p className="lead">{t('onboarding.callback.body')}</p>
        </div>
      </section>
    </AuthPage>
  );
}

export function AppShell({ session, signedIn, signInError, initialAddress, defaultServer, ownServer, above, autoConnect, connect, signIn, signOut, lockOut, startLocked, onUnlocked, dismissNotice, signOutQuestion, sessionEnded, removeLocalData, leftBehind, onboarding, mailboxReturned, appLock, accounts = null, mail }: AppShellProps) {
  if (session) {
    return (
      <Suspense fallback={null}>
        <MailScreen store={session.store} accountId={session.accountId} bodySource={session.bodySource} />
      </Suspense>
    );
  }
  if (signedIn) return <SignedInView server={signedIn} onSignOut={() => signOut?.()} onLockout={lockOut} question={signOutQuestion} startLocked={startLocked ?? false} {...(onUnlocked ? { onUnlocked } : {})} notice={signInError ?? null} {...(dismissNotice ? { onDismissNotice: dismissNotice } : {})} onboarding={onboarding} appLock={appLock} accounts={accounts} mail={mail} />;
  if (mailboxReturned) return <MailboxReturned />;
  return (
    <AuthPage>
    {above}
    <SignInScreen
      key={signInError ?? ''}
      initialAddress={initialAddress}
      defaultServer={defaultServer ?? null}
      own={ownServer}
      autoConnect={autoConnect ?? false}
      connect={connect}
      signIn={signIn}
      initialError={signInError ?? undefined}
      notice={sessionEnded ?? undefined}
      leftBehind={leftBehind ?? false}
      removeLocalData={removeLocalData}
    />
    </AuthPage>
  );
}

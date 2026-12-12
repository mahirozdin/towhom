// SPDX-License-Identifier: AGPL-3.0-only
// App shell (P6.07): without a session the sign-in screen (P6.06), with one the basic mail screen (inbox, reader,
// plain composer) over the opened local profile. P6 review r1: a completed product sign-in (tokens from the
// backend token endpoint, P6.11) without a mail session yet shows who is signed in and a sign-out; the mail
// session itself needs a connected mailbox account (P8).
import { MailScreen } from '../features/mail/MailScreen';
import { SignInScreen } from '../features/signin/SignInScreen';
import { SignedInView } from '../features/signin/SignedInView';
import type { MessageKey } from '../i18n';
import type { ServerIdentity } from '../session/handshake';
import type { BodySource, MailStoreCaller } from '../store/mailbox';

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
  connect(input: string): Promise<ServerIdentity>;
  signIn(server: ServerIdentity): void;
  signOut?(): void;
}

export function AppShell({ session, signedIn, signInError, initialAddress, connect, signIn, signOut }: AppShellProps) {
  if (session) return <MailScreen store={session.store} accountId={session.accountId} bodySource={session.bodySource} />;
  if (signedIn) return <SignedInView server={signedIn} onSignOut={() => signOut?.()} />;
  return (
    <SignInScreen
      key={signInError ?? ''}
      initialAddress={initialAddress}
      connect={connect}
      signIn={signIn}
      initialError={signInError ?? undefined}
    />
  );
}

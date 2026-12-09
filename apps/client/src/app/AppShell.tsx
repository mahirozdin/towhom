// SPDX-License-Identifier: AGPL-3.0-only
// App shell (P6.07): without a session the sign-in screen (P6.06), with one the basic mail screen (inbox, reader,
// plain composer) over the opened local profile. A session needs the backend token endpoints (TODO P6.11); until
// then the shell always shows sign-in.
import { MailScreen } from '../features/mail/MailScreen';
import { SignInScreen } from '../features/signin/SignInScreen';
import type { ServerIdentity } from '../session/handshake';
import type { BodySource, MailStoreCaller } from '../store/mailbox';

export interface MailSession {
  store: MailStoreCaller;
  accountId: string;
  bodySource: BodySource;
}

export interface AppShellProps {
  session: MailSession | null;
  initialAddress: string;
  connect(input: string): Promise<ServerIdentity>;
  signIn(server: ServerIdentity): void;
}

export function AppShell({ session, initialAddress, connect, signIn }: AppShellProps) {
  if (session) return <MailScreen store={session.store} accountId={session.accountId} bodySource={session.bodySource} />;
  return <SignInScreen initialAddress={initialAddress} connect={connect} signIn={signIn} />;
}

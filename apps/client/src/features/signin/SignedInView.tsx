// SPDX-License-Identifier: AGPL-3.0-only
// Signed in, no mailbox on this device yet (P6 review r1): the product session exists (tokens in memory), but the
// mail screen needs a connected mailbox account and its local profile, which come with the mailbox endpoints
// (P8). The user sees which server they are signed in to and can sign out.
import { useT } from '../../i18n/I18nProvider';
import type { ServerIdentity } from '../../session/handshake';

export interface SignedInViewProps {
  server: ServerIdentity;
  onSignOut(): void;
}

export function SignedInView({ server, onSignOut }: SignedInViewProps) {
  const t = useT();
  return (
    <section className="signed-in" aria-labelledby="signed-in-title" data-session="signed-in">
      <h1 id="signed-in-title" data-instance-official={server.official}>
        {server.official ? t('session.signedIn.official') : t('session.signedIn.custom', { name: server.name })}
      </h1>
      <p>{t('session.noMailbox')}</p>
      <button type="button" onClick={onSignOut}>
        {t('session.signOut')}
      </button>
    </section>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
// Signed in (P6 review r1): the product session exists (tokens in memory). The user sees which server they are signed
// in to and can sign out. P12.06: below that runs onboarding steps 3–6 (connect a mailbox, first inbox, Important /
// All Inbox, optional AI) when the app hands in the onboarding wiring; after it ends another mailbox can be connected.
// The mail screen itself opens with a mailbox session (AppShell).
import { useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { ServerIdentity } from '../../session/handshake';
import { Onboarding, type OnboardingProps } from '../onboarding/Onboarding';

export interface SignedInViewProps {
  server: ServerIdentity;
  onSignOut(): void;
  /** Onboarding steps 3–6 (without onFinish); absent = only the signed-in notice. */
  onboarding?: Omit<OnboardingProps, 'onFinish'> | undefined;
  /** A mailbox finished onboarding. */
  onMailboxReady?(accountId: string): void;
}

export function SignedInView({ server, onSignOut, onboarding, onMailboxReady }: SignedInViewProps) {
  const t = useT();
  const [round, setRound] = useState(0);
  const [done, setDone] = useState(false);
  return (
    <section className="signed-in" aria-labelledby="signed-in-title" data-session="signed-in">
      <h1 id="signed-in-title" data-instance-official={server.official}>
        {server.official ? t('session.signedIn.official') : t('session.signedIn.custom', { name: server.name })}
      </h1>
      <button type="button" onClick={onSignOut}>
        {t('session.signOut')}
      </button>
      {!onboarding ? (
        <p>{t('session.noMailbox')}</p>
      ) : done ? (
        <div data-onboarding="done">
          <h2>{t('onboarding.done.title')}</h2>
          <p>{t('onboarding.done.body')}</p>
          <button type="button" onClick={() => { setDone(false); setRound((r) => r + 1); }}>{t('onboarding.done.another')}</button>
        </div>
      ) : (
        <Onboarding key={round} {...onboarding} onFinish={(m) => { setDone(true); onMailboxReady?.(m.accountId); }} />
      )}
    </section>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
// Signed in (P6 review r1): the product session exists (tokens in memory). The user sees which server they are signed
// in to and can sign out. P12.06: below that runs onboarding steps 3–6 (connect a mailbox, first inbox, Important /
// All Inbox, optional AI) when the app hands in the onboarding wiring; after it ends another mailbox can be connected.
// P12.07: with `security` the view lists the signed-in devices, offers the app lock (or the public computer note)
// and sits behind the app lock gate.
// P14.03: with `approvals` the view shows the approval queue (UX-16), also behind the app lock gate.
// P10.14: with `mail` (the session's store is open) the view shows the mail area: the workspace with the Screener and
// the action views, and the custom boxes screen (SignedInMail), also behind the app lock gate.
import { type ReactNode, useState } from 'react';
import { ApprovalQueue, type ApprovalQueueProps } from '../approvals/ApprovalQueue';
import { AppLockGate, DeviceSecurity, type DeviceSecurityProps } from '../security/DeviceSecurity';
import { useT } from '../../i18n/I18nProvider';
import type { ServerIdentity } from '../../session/handshake';
import { Onboarding, type OnboardingProps } from '../onboarding/Onboarding';

export interface SignedInViewProps {
  server: ServerIdentity;
  onSignOut(): void;
  /** Left from the app lock screen (P20.02): the session ends, its local data stays. Default `onSignOut`. */
  onLockout?: (() => void) | undefined;
  /** The open question before a sign-out that would delete unsent work (P20.02); behind the app lock gate. */
  question?: ReactNode;
  /** Onboarding steps 3–6 (without onFinish); absent = only the signed-in notice. */
  onboarding?: Omit<OnboardingProps, 'onFinish'> | undefined;
  /** A mailbox finished onboarding. */
  onMailboxReady?(accountId: string): void;
  /** Device security (P12.07): sessions, app lock, public computer mode; `onSignedOut` there = revoked here. */
  security?: DeviceSecurityProps | undefined;
  /** The approval queue (P14.03): agent send requests waiting for the member's decision. */
  approvals?: ApprovalQueueProps | undefined;
  /** The mail area (P10.14, `src/app/mailArea.tsx`): present once the session's local store is open. */
  mail?: ReactNode;
}

export function SignedInView({ server, onSignOut, onLockout, question, onboarding, onMailboxReady, security, approvals, mail }: SignedInViewProps) {
  const t = useT();
  const [round, setRound] = useState(0);
  const [done, setDone] = useState(false);
  const [lockRevision, setLockRevision] = useState(0);
  return (
    <AppLockGate store={security?.appLock} onLockout={onLockout ?? onSignOut} revision={lockRevision}>
    <section className="signed-in" aria-labelledby="signed-in-title" data-session="signed-in">
      <h1 id="signed-in-title" data-instance-official={server.official}>
        {server.official ? t('session.signedIn.official') : t('session.signedIn.custom', { name: server.name })}
      </h1>
      <button type="button" onClick={onSignOut}>
        {t('session.signOut')}
      </button>
      {question}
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
      {mail}
      {approvals && <ApprovalQueue {...approvals} />}
      {security && (
        <DeviceSecurity
          {...security}
          onLockChanged={() => { setLockRevision((r) => r + 1); security.onLockChanged?.(); }}
        />
      )}
    </section>
    </AppLockGate>
  );
}

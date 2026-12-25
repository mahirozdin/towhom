// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding after sign-in (P12.06, blueprint §3.2; docs/product/ux.md#onboarding-flow). Steps 1–2 (server address
// and sign-in) are the sign-in screen (P6.06); this walks steps 3–6 with "Step n of 6" (5 without AI):
//   3. connect a mailbox (ConnectMailbox.tsx);
//   4. first usable inbox: the inbox opens at once — the newest page never waits for history; the server's history
//      coverage is shown while it grows; the offline scope and notifications are asked here, in context, and both can
//      be skipped; a refused password is replaced here too (P20.13);
//   5. Important and All Inbox, the first category explanation, VIP senders, and that mail awaiting classification is
//      always shown as such, never hidden;
//   6. optional AI: BYOK (Settings) or the plan's AI trial, with the data-transfer consent as an explicit choice.
//      Nothing is sent automatically (I-08); skipping leaves AI off.
// P21.11 (ADR-0030): on a server that does not sort mail step 5 introduces All Inbox only, and without AI there is no
// step 6; nothing here promises what the server lacks.
import { useEffect, useRef, useState } from 'react';
import type { Backfill, ConnectionState } from '../../generated/api';
import { useT } from '../../i18n/I18nProvider';
import { OFFLINE_SCOPES, type OfflineScope } from '../../store/offlineScope';
import { type ConnectMailboxProps, type ConnectedMailbox, ConnectMailbox } from './ConnectMailbox';
import { ReconnectMailbox } from '../mailboxes/ReconnectMailbox';
import { aiTrialDays, chooseHistory, coveragePercent, firstInboxState } from './mailboxConnect';

/** The number of the last step. */
export const lastStep = (ai: boolean): 5 | 6 => (ai ? 6 : 5);

export interface FirstInboxProps {
  api: ConnectMailboxProps['api'];
  mailbox: ConnectedMailbox;
  /** The surface's default offline scope (defaultOfflineScope). */
  defaultScope: OfflineScope;
  /** Applies the chosen scope on this device too (LocalStore), when a profile is open. */
  onOfflineScope?(accountId: string, scope: OfflineScope): void;
  /** Whether this surface can show notifications (PlatformAdapter capability). */
  notificationsAvailable: boolean;
  /** P21.09: the server does not sort mail: every new message is announced, and only while the app is open. */
  announcesNewMail?: boolean;
  /** Asks the OS permission (PlatformAdapter.notify asks first); true when granted. */
  enableNotifications(): Promise<boolean>;
  pollMs?: number;
  onContinue(): void;
}

export function FirstInbox({ api, mailbox, defaultScope, onOfflineScope, notificationsAvailable, announcesNewMail = false, enableNotifications, pollMs = 3000, onContinue }: FirstInboxProps) {
  const t = useT();
  const [state, setState] = useState<ConnectionState | 'arriving' | null>(null);
  const [renewals, setRenewals] = useState(0);
  const [backfill, setBackfill] = useState<Backfill | null>(null);
  const [scope, setScope] = useState<OfflineScope>(defaultScope);
  const [scopeSaved, setScopeSaved] = useState<'idle' | 'saved' | 'failed'>('idle');
  const [notify, setNotify] = useState<'ask' | 'on' | 'refused' | 'later'>('ask');

  useEffect(() => {
    const ctrl = new AbortController();
    const load = () => {
      firstInboxState(api, mailbox.accountId, ctrl.signal).then((s) => !ctrl.signal.aborted && setState(s), () => {});
      api.getBackfill({ accountId: mailbox.accountId, signal: ctrl.signal }).then((b) => !ctrl.signal.aborted && setBackfill(b), () => {});
    };
    load();
    const timer = setInterval(load, pollMs);
    return () => {
      ctrl.abort();
      clearInterval(timer);
    };
  }, [api, mailbox.accountId, pollMs, renewals]); // a renewal drops an answer still on its way

  const pct = backfill ? coveragePercent(backfill) : null;
  return (
    <section className="onboarding-first" data-step="first-inbox" aria-labelledby="first-title">
      <h2 id="first-title">{t('onboarding.first.title')}</h2>
      <p>{t('onboarding.first.body')}</p>
      <div role="status" aria-live="polite" data-connection={state ?? 'unknown'}>
        <p>{t(`onboarding.first.state.${state ?? 'unknown'}`)}</p>
        {pct !== null ? (
          <>
            <progress max={100} value={pct} aria-label={t('onboarding.first.coverageLabel')} />
            <p data-coverage={pct}>{t(pct === 100 ? 'onboarding.first.coverageDone' : 'onboarding.first.coverage', { percent: pct })}</p>
          </>
        ) : (
          <p data-coverage="none">{t('onboarding.first.coverageNone')}</p>
        )}
      </div>
      <ReconnectMailbox accountId={mailbox.accountId} providerPreset={mailbox.preset}
        state={state === null || state === 'arriving' ? 'pending' : state} onRenewed={() => {
          setState('pending');
          setRenewals((n) => n + 1);
        }} />

      <fieldset className="onboarding-scope">
        <legend>{t('onboarding.first.scopeTitle')}</legend>
        <p>{t('onboarding.first.scopeBody')}</p>
        <label htmlFor="onboarding-scope">{t('mail.health.scope')}</label>
        <select id="onboarding-scope" value={String(scope)} onChange={(e) => {
          const v = e.target.value === 'full' ? 'full' : (Number(e.target.value) as OfflineScope);
          setScope(v);
          setScopeSaved('idle');
        }}>
          {OFFLINE_SCOPES.map((s) => (
            <option key={String(s)} value={String(s)}>{t(`mail.health.scopeOption.${s}`)}</option>
          ))}
        </select>
        <button type="button" onClick={() => {
          chooseHistory(api, mailbox.accountId, scope).then(
            (b) => {
              setBackfill(b);
              onOfflineScope?.(mailbox.accountId, scope);
              setScopeSaved('saved');
            },
            () => setScopeSaved('failed'),
          );
        }}>{t('onboarding.first.scopeSave')}</button>
        {scopeSaved === 'saved' && <p role="status">{t('onboarding.first.scopeSaved')}</p>}
        {scopeSaved === 'failed' && <p role="alert">{t('onboarding.first.scopeFailed')}</p>}
      </fieldset>

      <fieldset className="onboarding-notify" data-notify={notificationsAvailable ? notify : 'unavailable'}>
        <legend>{t('onboarding.first.notifyTitle')}</legend>
        {!notificationsAvailable ? (
          <p>{t('onboarding.first.notifyUnavailable')}</p>
        ) : notify === 'ask' ? (
          <>
            <p>{t(announcesNewMail ? 'onboarding.first.notifyBodyOpen' : 'onboarding.first.notifyBody')}</p>
            <button type="button" onClick={() => void enableNotifications().then((ok) => setNotify(ok ? 'on' : 'refused'), () => setNotify('refused'))}>
              {t('onboarding.first.notifyAllow')}
            </button>
            <button type="button" onClick={() => setNotify('later')}>{t('onboarding.notNow')}</button>
          </>
        ) : (
          <p role="status">{t(`onboarding.first.notify.${notify}`)}</p>
        )}
      </fieldset>

      <button type="button" className="onboarding-next" onClick={onContinue}>{t('onboarding.first.open')}</button>
    </section>
  );
}

export function InboxIntro({ classification, last, onContinue }: { classification: boolean; last: boolean; onContinue(): void }) {
  const t = useT();
  const next = <button type="button" className="onboarding-next" onClick={onContinue}>{t(last ? 'onboarding.finish' : 'onboarding.continue')}</button>;
  if (!classification) {
    return (
      <section className="onboarding-intro" data-step="intro" aria-labelledby="intro-title">
        <h2 id="intro-title">{t('onboarding.intro.allTitle')}</h2>
        <p>{t('onboarding.intro.allOnly')}</p>
        {next}
      </section>
    );
  }
  return (
    <section className="onboarding-intro" data-step="intro" aria-labelledby="intro-title">
      <h2 id="intro-title">{t('onboarding.intro.title')}</h2>
      <h3>{t('onboarding.intro.importantTitle')}</h3>
      <p>{t('onboarding.intro.important')}</p>
      <h3>{t('onboarding.intro.allTitle')}</h3>
      <p>{t('onboarding.intro.all')}</p>
      <h3>{t('onboarding.intro.categoryTitle')}</h3>
      <p>{t('onboarding.intro.category')}</p>
      <h3>{t('onboarding.intro.vipTitle')}</h3>
      <p>{t('onboarding.intro.vip')}</p>
      <h3>{t('onboarding.intro.pendingTitle')}</h3>
      <p>{t('onboarding.intro.pending')}</p>
      {next}
    </section>
  );
}

export function AiSetup({ api, classification, onFinish }: { api: ConnectMailboxProps['api']; classification: boolean; onFinish(): void }) {
  const t = useT();
  const [consent, setConsent] = useState<boolean | null>(null);
  const [trial, setTrial] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    api.getAiConsent({ signal: ctrl.signal }).then((c) => !ctrl.signal.aborted && setConsent(c.granted), () => {});
    api.getEntitlements({ signal: ctrl.signal }).then((e) => !ctrl.signal.aborted && setTrial(aiTrialDays(e)), () => {});
    return () => ctrl.abort();
  }, [api]);
  const change = (granted: boolean) => {
    setFailed(false);
    api.setAiConsent({ idempotencyKey: crypto.randomUUID(), body: { granted } }).then((c) => setConsent(c.granted), () => setFailed(true));
  };
  return (
    <section className="onboarding-ai" data-step="ai" data-consent={consent === null ? 'unknown' : String(consent)} aria-labelledby="ai-title">
      <h2 id="ai-title">{t('onboarding.ai.title')}</h2>
      <p>{t(classification ? 'onboarding.ai.body' : 'onboarding.ai.bodyNoSorting')}</p>
      <h3>{t('onboarding.ai.byokTitle')}</h3>
      <p>{t('onboarding.ai.byok')}</p>
      <h3>{t('onboarding.ai.trialTitle')}</h3>
      <p data-trial={trial ?? 'none'}>{trial !== null ? t('onboarding.ai.trial', { days: trial }) : t('onboarding.ai.noTrial')}</p>
      <h3>{t('onboarding.ai.consentTitle')}</h3>
      <p>{t('ai.consent.text')}</p>
      <button type="button" aria-pressed={consent === true} onClick={() => change(consent !== true)}>
        {t(consent === true ? 'ai.consent.withdraw' : 'ai.consent.allow')}
      </button>
      {failed && <p role="alert">{t('ai.consent.failed')}</p>}
      <p>{t('onboarding.ai.nothingSent')}</p>
      <button type="button" className="onboarding-next" onClick={onFinish}>
        {t(consent === true ? 'onboarding.finish' : 'onboarding.ai.skip')}
      </button>
    </section>
  );
}

export interface OnboardingProps extends Omit<ConnectMailboxProps, 'onConnected'>, Omit<FirstInboxProps, 'mailbox' | 'onContinue' | 'api'> {
  /** The server sorts mail (its `classification` flag). */
  classification: boolean;
  /** The server offers AI (its `ai` flag). */
  ai: boolean;
  /** A mailbox was connected (step 3 → 4; P20.05): the app looks for it at once instead of after the flow. */
  onConnected?(mailbox: ConnectedMailbox): void;
  /** The flow ended (after the last step); the mailbox that was connected. */
  onFinish(mailbox: ConnectedMailbox): void;
}

type Stage = { step: 3 } | { step: 4 | 5 | 6; mailbox: ConnectedMailbox };

export function Onboarding(props: OnboardingProps) {
  const t = useT();
  const [stage, setStage] = useState<Stage>({ step: 3 });
  const heading = useRef<HTMLParagraphElement>(null);
  useEffect(() => heading.current?.focus(), [stage.step]);
  return (
    <div className="onboarding" data-onboarding-step={stage.step}>
      <p ref={heading} tabIndex={-1} className="onboarding-progress">{t('onboarding.step', { n: stage.step, total: lastStep(props.ai) })}</p>
      {stage.step === 3 && <ConnectMailbox {...props} onConnected={(mailbox) => {
        setStage({ step: 4, mailbox });
        props.onConnected?.(mailbox);
      }} />}
      {stage.step === 4 && (
        <FirstInbox {...props} mailbox={stage.mailbox} onContinue={() => setStage({ step: 5, mailbox: stage.mailbox })} />
      )}
      {stage.step === 5 && (
        <InboxIntro classification={props.classification} last={!props.ai}
          onContinue={() => (props.ai ? setStage({ step: 6, mailbox: stage.mailbox }) : props.onFinish(stage.mailbox))} />
      )}
      {stage.step === 6 && <AiSetup api={props.api} classification={props.classification} onFinish={() => props.onFinish(stage.mailbox)} />}
    </div>
  );
}

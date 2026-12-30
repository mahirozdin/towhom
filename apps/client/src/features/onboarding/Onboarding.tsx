// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding after sign-in (P12.06, blueprint §3.2 as changed by ADR-0035; docs/product/ux.md#onboarding-flow). Steps 1 and 2
// (server and sign-in) are the sign-in screen (P6.06); this has the two that are left of "Step n of 4":
//   3. connect a mailbox (ConnectMailbox.tsx);
//   4. first sync: the inbox opens at once — the newest page never waits for history; the mailbox's state and the server's
//      history coverage are shown while it grows; a refused password is replaced here too (P20.13); one more mailbox can be
//      connected while this one syncs. It asks for the name recipients see (P22.36), which nobody has to give: the field is
//      empty, because the server knows no name of the member.
// Where the server sorts mail or offers AI, step 4 links to a page on each. They are never required, and nothing is sent to a
// model without the explicit choice there (I-08).
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { onboardingCss } from '../../design/css/onboarding';
import { circleAlert, circleCheck, loaderCircle } from '../../design/icons/entry';
import { installStyles } from '../../design/install';
import type { Backfill, ConnectionState } from '../../generated/api';
import { useT } from '../../i18n/I18nProvider';
import { SenderNameForm } from '../settings/SenderNameForm';
import { type SenderProblem, nameProblem } from '../settings/senderAliases';
import { ReconnectMailbox } from '../mailboxes/ReconnectMailbox';
import { type ConnectMailboxProps, type ConnectedMailbox, ConnectMailbox } from './ConnectMailbox';
import { type Back, HeadContext, type OnboardingHead, Screen } from './Screen';
import { aiTrialDays, coveragePercent, firstInboxState } from './mailboxConnect';

installStyles('onboarding', onboardingCss);

type Api = ConnectMailboxProps['api'];

function OpenInbox({ onOpen }: { onOpen(): void }) {
  const t = useT();
  return <button type="button" className="btn btn-primary" data-action="open-inbox" onClick={onOpen}>{t('onboarding.first.open')}</button>;
}

function Stage({ state, title, children }: { state: 'done' | 'now' | 'problem'; title: string; children: ReactNode }) {
  return (
    <li data-state={state}>
      <Icon of={state === 'done' ? circleCheck : state === 'now' ? loaderCircle : circleAlert} {...(state === 'now' ? { className: 'spin' } : {})} />
      <div><b dir="auto">{title}</b>{children}</div>
    </li>
  );
}

/** The name recipients see with one mailbox. */
interface RecipientName {
  /** What the member typed; absent = nothing yet. */
  typed?: string;
  /** What the server has. */
  saved?: string;
  busy?: boolean;
  problem?: SenderProblem | 'bad_name' | null;
}

export interface NameQuestion extends RecipientName {
  onType(name: string): void;
  onSave(): void;
  /** The server said which name the mailbox has. */
  onKnown(name: string): void;
}

/** Asked once, never needed (P22.36). */
function NameField({ api, mailbox, name }: { api: Api; mailbox: ConnectedMailbox; name: NameQuestion }) {
  const t = useT();
  const { typed, saved = '', busy = false, problem = null } = name;
  const known = useRef(name.onKnown);
  useEffect(() => {
    known.current = name.onKnown;
  });
  useEffect(() => {
    const ctrl = new AbortController();
    api.listSenderAddresses({ accountId: mailbox.accountId, signal: ctrl.signal }).then((l) => {
      const own = l.addresses.find((a) => a.source === 'account')?.name;
      if (own && !ctrl.signal.aborted) known.current(own);
    }, () => undefined);
    return () => ctrl.abort();
  }, [api, mailbox.accountId]);
  return (
    <div className="panel" data-part="recipient-name">
      <SenderNameForm address={mailbox.address} saved={saved} value={typed ?? saved} onChange={name.onType} busy={busy} onSave={name.onSave} />
      <p role="status">{saved !== '' && (typed ?? saved).trim() === saved ? t('settings.senders.notice.named', { address: mailbox.address }) : null}</p>
      {problem ? <p role="alert" className="field-error" data-sender-problem={problem}>{t(`settings.senders.problem.${problem}`)}</p> : null}
    </div>
  );
}

export interface FirstInboxProps {
  name: NameQuestion;
  api: Api;
  mailbox: ConnectedMailbox;
  pollMs?: number;
  /** Links to the pages that this server has something to say on. */
  more?: ReactNode;
  onOpen(): void;
  onAnother(): void;
}

export function FirstInbox({ api, mailbox, name, pollMs = 3000, more, onOpen, onAnother }: FirstInboxProps) {
  const t = useT();
  const [state, setState] = useState<ConnectionState | 'arriving' | null>(null);
  const [renewals, setRenewals] = useState(0);
  const [backfill, setBackfill] = useState<Backfill | null>(null);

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

  const works = state === 'connected' || state === 'arriving';
  /** Nothing comes from this mailbox before the member does something. */
  const stopped = state === 'auth_required' || state === 'disabled';
  const pct = backfill ? coveragePercent(backfill) : null;
  return (
    <Screen step={4} title={t(works ? 'onboarding.done.title' : stopped ? 'onboarding.first.stopped' : 'onboarding.first.title')} lead={stopped ? null : t('onboarding.first.body')} screen="first-inbox" data={{ 'data-step': 'first-inbox' }}>
      <div className="page-actions">
        <OpenInbox onOpen={onOpen} />
        <button type="button" className="btn btn-link" data-action="connect-another" onClick={onAnother}>{t('onboarding.done.another')}</button>
      </div>
      <div className="panel">
        <ul className="sync-stages">
          <Stage state={works ? 'done' : state === null || state === 'pending' ? 'now' : 'problem'} title={mailbox.address}>
            <span role="status" className="muted" data-connection={state ?? 'unknown'}>{t(`onboarding.first.state.${state ?? 'unknown'}`)}</span>
          </Stage>
          {/* Only while the server loads older mail by a plan: without one there is no percentage to show. */}
          {pct === null ? null : (
            <Stage state={pct === 100 ? 'done' : 'now'} title={t('onboarding.first.coverageLabel')}>
              <span className="muted" data-coverage={pct}>{t(pct === 100 ? 'onboarding.first.coverageDone' : 'onboarding.first.coverage', { percent: pct })}</span>
              <progress className="progress" max={100} value={pct} aria-label={t('onboarding.first.coverageLabel')} />
            </Stage>
          )}
        </ul>
        <ReconnectMailbox accountId={mailbox.accountId} providerPreset={mailbox.preset}
          state={state === null || state === 'arriving' ? 'pending' : state} onRenewed={() => {
            setState('pending');
            setRenewals((n) => n + 1);
          }} />
      </div>
      {stopped ? null : <NameField api={api} mailbox={mailbox} name={name} />}
      {more}
    </Screen>
  );
}

interface PageProps {
  back: Back;
  onOpen(): void;
}

/** What a server that sorts mail does with it. */
export function InboxIntro({ back, onOpen }: PageProps) {
  const t = useT();
  return (
    <Screen step={4} title={t('onboarding.intro.title')} back={back} data={{ 'data-step': 'intro' }}>
      <div className="panel onboarding-text">
        <h2>{t('mail.tree.primary')}</h2>
        <p>{t('onboarding.intro.primary')}</p>
        <h2>{t('onboarding.intro.importantTitle')}</h2>
        <p>{t('onboarding.intro.important')}</p>
        <h2>{t('onboarding.intro.allTitle')}</h2>
        <p>{t('onboarding.intro.all')}</p>
        <h2>{t('onboarding.intro.categoryTitle')}</h2>
        <p>{t('onboarding.intro.category')}</p>
        <h2>{t('onboarding.intro.vipTitle')}</h2>
        <p>{t('onboarding.intro.vip')}</p>
        <h2>{t('onboarding.intro.pendingTitle')}</h2>
        <p>{t('onboarding.intro.pending')}</p>
      </div>
      <div className="page-actions"><OpenInbox onOpen={onOpen} /></div>
    </Screen>
  );
}

export function AiSetup({ api, classification, back, onOpen }: PageProps & { api: Api; classification: boolean }) {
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
    <Screen step={4} title={t('onboarding.ai.title')} lead={t(classification ? 'onboarding.ai.body' : 'onboarding.ai.bodyNoSorting')} back={back}
      data={{ 'data-step': 'ai', 'data-consent': consent === null ? 'unknown' : String(consent) }}>
      <div className="panel onboarding-text">
        <h2>{t('onboarding.ai.byokTitle')}</h2>
        <p>{t('onboarding.ai.byok')}</p>
        <h2>{t('onboarding.ai.trialTitle')}</h2>
        <p data-trial={trial ?? 'none'}>{trial !== null ? t('onboarding.ai.trial', { days: trial }) : t('onboarding.ai.noTrial')}</p>
        <h2>{t('onboarding.ai.consentTitle')}</h2>
        <p>{t('ai.consent.text')}</p>
        <div className="page-actions">
          <button type="button" className="btn btn-secondary" aria-pressed={consent === true} onClick={() => change(consent !== true)}>
            {t(consent === true ? 'ai.consent.withdraw' : 'ai.consent.allow')}
          </button>
        </div>
        {failed && <p role="alert">{t('ai.consent.failed')}</p>}
        <p>{t('onboarding.ai.nothingSent')}</p>
      </div>
      <div className="page-actions"><OpenInbox onOpen={onOpen} /></div>
    </Screen>
  );
}

export interface OnboardingProps extends Omit<ConnectMailboxProps, 'onConnected'>, OnboardingHead {
  /** The server sorts mail (its `classification` flag). */
  classification: boolean;
  /** The server offers AI (its `ai` flag). */
  ai: boolean;
  /** A mailbox was connected (step 3 → 4; P20.05): the app looks for it at once instead of after the flow. */
  onConnected?(mailbox: ConnectedMailbox): void;
  /** Where the way back from step 3 leads when the member already has mail; omitted = "Sign out" is the way out. */
  back?: Back | undefined;
  /** How long the way to the inbox waits for a typed name to be saved (tests). */
  nameWaitMs?: number;
  /** The member opens the inbox; the mailbox that was connected last. */
  onFinish(mailbox: ConnectedMailbox): void;
}

type Place = { at: 'mailbox'; before?: ConnectedMailbox } | { at: 'sync' | 'intro' | 'ai'; mailbox: ConnectedMailbox };

/** [PROPOSED] */
const NAME_WAIT_MS = 3000;

export function Onboarding({ classification, ai, onConnected, back, nameWaitMs = NAME_WAIT_MS, onFinish, server, onSignOut, ...connect }: OnboardingProps) {
  const t = useT();
  const [place, setPlace] = useState<Place>({ at: 'mailbox' });
  const head = useMemo(() => ({ server, onSignOut }), [server, onSignOut]);
  // by account: what is typed stays over the other pages and mailboxes, and is saved on the way to the inbox at the latest
  const [names, setNames] = useState<ReadonlyMap<string, RecipientName>>(new Map());
  const putName = (accountId: string, change: RecipientName) => setNames((all) => new Map(all).set(accountId, { ...all.get(accountId), ...change }));
  const saveName = async (accountId: string) => {
    const name = names.get(accountId)?.typed?.trim();
    if (name === undefined || name === (names.get(accountId)?.saved ?? '')) return;
    putName(accountId, { busy: true, problem: null });
    await connect.api.setSenderName({ accountId, idempotencyKey: crypto.randomUUID(), body: { name } })
      .then(() => putName(accountId, { busy: false, saved: name }), (e: unknown) => putName(accountId, { busy: false, problem: nameProblem(e) }));
  };
  const finishing = useRef(false);
  const finish = async (mailbox: ConnectedMailbox) => {
    if (finishing.current) return;
    const open = [...names].filter(([, n]) => n.typed !== undefined && n.typed.trim() !== (n.saved ?? '')).map(([id]) => saveName(id));
    if (open.length > 0) {
      finishing.current = true;
      await Promise.race([Promise.all(open), new Promise((r) => setTimeout(r, nameWaitMs))]);
      finishing.current = false;
    }
    onFinish(mailbox);
  };
  const screen = () => {
    if (place.at === 'mailbox') {
      const { before } = place;
      return (
        <ConnectMailbox {...connect} back={before ? { go: () => setPlace({ at: 'sync', mailbox: before }) } : back} onConnected={(mailbox) => {
          setPlace({ at: 'sync', mailbox });
          onConnected?.(mailbox);
        }} />
      );
    }
    const { mailbox } = place;
    const page = { back: { go: () => setPlace({ at: 'sync', mailbox }) }, onOpen: () => void finish(mailbox) };
    if (place.at === 'intro') return <InboxIntro {...page} />;
    if (place.at === 'ai') return <AiSetup {...page} api={connect.api} classification={classification} />;
    const link = (at: 'intro' | 'ai') => (
      <button type="button" className="btn btn-link" data-action={`onboarding-${at}`} onClick={() => setPlace({ at, mailbox })}>{t(`onboarding.${at}.title`)}</button>
    );
    return (
      <FirstInbox api={connect.api} mailbox={mailbox} name={{
        ...names.get(mailbox.accountId),
        onType: (typed) => putName(mailbox.accountId, { typed, problem: null }),
        onSave: () => void saveName(mailbox.accountId),
        onKnown: (saved) => putName(mailbox.accountId, { saved }),
      }} {...(connect.pollMs === undefined ? {} : { pollMs: connect.pollMs })}
        onOpen={page.onOpen} onAnother={() => setPlace({ at: 'mailbox', before: mailbox })}
        more={classification || ai ? <div className="page-actions">{classification ? link('intro') : null}{ai ? link('ai') : null}</div> : null} />
    );
  };
  return <HeadContext value={head}>{screen()}</HeadContext>;
}

// SPDX-License-Identifier: AGPL-3.0-only
// Settings › Accounts (P22.07): every connected mailbox with its state and last sync, "Add account" and the default sender;
// "Manage" opens one of them with
//   - its sign-in; a mailbox whose provider refused it offers "Reconnect" (P20.13), in a dialog, here and in the list;
//   - its offline window on this device (OfflineScopeList.tsx); a wider one also asks the server for the older mail;
//   - its sender name and addresses (P12.21, SenderAliases.tsx);
//   - Disconnect, confirmed in a dialog that names the drafts and waiting mails that go with the copy on this device (P21.05);
//     the backend runs the §9.2 cascade (step-up protected), then this device drops its copy; nothing changes at the provider.
import { type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { OpenDraftsContext } from '../../composer/openDrafts';
import { DEFAULT_SENDER_SETTING } from '../../composer/sendFrom';
import { AccountDot } from '../../design/controls/Avatar';
import { Dialog } from '../../design/controls/Dialog';
import { Badge } from '../../design/controls/Notice';
import { Icon } from '../../design/Icon';
import { arrowLeft } from '../../design/icons/entry';
import { plus } from '../../design/icons/mail';
import type { ConnectionState, CredentialMethod } from '../../generated/api';
import type { MessageKey } from '../../i18n';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { isUnsent } from '../../store/drafts';
import type { MailboxAccount } from '../../store/importance';
import type { MailStoreCaller } from '../../store/mailbox';
import type { MailboxScope, SyncHealthRecord } from '../../store/offlineScope';
import { OfflineScopeList } from '../mail/OfflineScopeList';
import { relativeTime } from '../mail/syncHealth';
import { ReconnectMailbox } from '../mailboxes/ReconnectMailbox';
import { type PresetKey, presetOption } from '../onboarding/presets';
import { SenderAliases } from './SenderAliases';
import { Row, Section } from './parts';
import type { SenderAliasSource } from './senderAliases';
import { type AccountDisconnector, type DisconnectOutcome, type HistoryChooser, disconnectOutcome } from './settings';

export interface AccountsData {
  accounts: readonly MailboxAccount[];
  scopes: readonly MailboxScope[];
  synced: readonly SyncHealthRecord[];
}

export interface AccountSettingsProps {
  store: MailStoreCaller;
  /** Null while this device reads them. */
  data: AccountsData | null;
  loadFailed: boolean;
  label(id: string): string;
  /** The mailbox that is managed; null = the list. */
  open: string | null;
  onOpen(id: string | null): void;
  disconnect: AccountDisconnector | undefined;
  history: HistoryChooser | undefined;
  senders: SenderAliasSource | undefined;
  onAddAccount: (() => void) | undefined;
  now: (() => Date) | undefined;
  /** This device's store changed. */
  onChanged(): void;
}

const STATE_KEYS: Record<ConnectionState, MessageKey> = {
  pending: 'settings.mailboxes.state.pending',
  connected: 'settings.mailboxes.state.connected',
  degraded: 'settings.mailboxes.state.degraded',
  auth_required: 'settings.mailboxes.state.auth_required',
  disabled: 'settings.mailboxes.state.disabled',
};

const METHOD: Record<CredentialMethod, MessageKey> = {
  app_password: 'onboarding.method.appPassword', oauth2: 'onboarding.method.microsoft', password: 'onboarding.method.password',
};

function State({ of }: { of: ConnectionState }) {
  const t = useT();
  return <span className="mailbox-state"><Badge tone={of === 'connected' ? 'success' : of === 'auth_required' || of === 'degraded' ? 'warning' : 'neutral'}>{t(STATE_KEYS[of])}</Badge></span>;
}

export function AccountSettings(props: AccountSettingsProps) {
  const { data, label, open, onOpen, onChanged } = props;
  const t = useT();
  const locale = useLocale();
  const [removed, setRemoved] = useState<string | null>(null);
  const opened = useRef<string | null>(null);
  const page = useRef<HTMLDivElement>(null);
  // The account that opens takes the focus; on the way back the button it was opened with. The row of a mailbox that was
  // removed can still be there for a moment: the heading of the page takes the focus instead (P22.19).
  useEffect(() => {
    const before = opened.current;
    opened.current = open;
    if (open === before) return;
    if (open !== null) page.current?.querySelector<HTMLElement>('#settings-account-title')?.focus();
    else if (before !== null) {
      const row = removed === null ? page.current?.querySelector<HTMLElement>(`[data-account-id="${before}"] [data-action="account-manage"]`) : null;
      (row ?? document.getElementById('settings-title'))?.focus();
    }
  }, [open, removed]);
  const at = (props.now ?? (() => new Date()))();
  const accounts = data?.accounts ?? [];
  const chosen = accounts.findIndex((a) => a.accountId === open);
  const account = accounts[chosen];
  const lastSync = (id: string): string => {
    const iso = data?.synced.find((r) => r.accountId === id)?.lastSuccessAt ?? null;
    return t('settings.account.lastSync', { when: iso === null ? t('mail.health.never') : relativeTime(iso, at, locale) ?? t('mail.health.justNow') });
  };

  return (
    <div className="settings-page-body" ref={page}>
      {props.loadFailed ? <p role="alert" className="settings-problem">{t('settings.loadFailed')}</p> : null}
      {account ? (
        <OneAccount key={account.accountId} {...props} account={account} index={chosen} synced={lastSync(account.accountId)} onRemoved={() => {
          setRemoved(label(account.accountId));
          onOpen(null);
          onChanged();
        }} />
      ) : data ? (
        <>
          <Section id="mailboxes" title={t('settings.mailboxes.title')}>
            {removed !== null ? <p role="status">{t('settings.mailboxes.disconnected', { mailbox: removed })}</p> : null}
            {accounts.length === 0 ? <p>{t('settings.mailboxes.none')}</p> : null}
            <ul className="settings-mailboxes settings-rows">
              {accounts.map((a, i) => {
                const scope = data.scopes.find((s) => s.accountId === a.accountId)?.scope;
                return (
                  <li key={a.accountId} data-account-id={a.accountId} data-state={a.connectionState}>
                    <Row title={<><AccountDot index={i} /><span dir="auto">{label(a.accountId)}</span></>}
                      hint={[
                        t(`onboarding.preset.${presetOption(a.providerPreset as PresetKey).key}`), lastSync(a.accountId),
                        ...(scope === undefined ? [] : [t('settings.account.offline', { window: t(`mail.health.scopeOption.${scope}`) })]),
                      ].join(' · ')}>
                      <State of={a.connectionState} />
                      <ReconnectMailbox accountId={a.accountId} providerPreset={a.providerPreset} state={a.connectionState} inDialog={label(a.accountId)} />
                      <button type="button" className="btn btn-secondary" data-action="account-manage" aria-label={t('settings.manageNamed', { mailbox: label(a.accountId) })}
                        onClick={() => {
                          setRemoved(null);
                          onOpen(a.accountId);
                        }}>{t('settings.manage')}</button>
                    </Row>
                  </li>
                );
              })}
            </ul>
            {props.onAddAccount ? (
              <button type="button" className="btn btn-secondary settings-add" data-action="add-account" onClick={props.onAddAccount}><Icon of={plus} />{t('settings.addAccount')}</button>
            ) : null}
          </Section>
          {accounts.length > 0 ? <DefaultSender store={props.store} accounts={accounts} label={label} /> : null}
        </>
      ) : null}
    </div>
  );
}

function OneAccount({ account, index, synced, onRemoved, ...p }: AccountSettingsProps & { account: MailboxAccount; index: number; synced: string; onRemoved(): void }) {
  const t = useT();
  const { accountId, providerPreset, connectionState } = account;
  const name = p.label(accountId);
  const scopes = p.data?.scopes.filter((s) => s.accountId === accountId) ?? [];
  return (
    <div className="settings-page-body settings-account" data-account-id={accountId} data-state={connectionState}>
      <button type="button" className="btn btn-link settings-all" data-action="accounts-all" onClick={() => p.onOpen(null)}><Icon of={arrowLeft} />{t('settings.allAccounts')}</button>
      <section className="settings-group" id="settings-mailboxes" data-section="mailboxes" aria-labelledby="settings-account-title">
        <h2 id="settings-account-title" tabIndex={-1}><AccountDot index={index} /><span dir="auto">{name}</span></h2>
        <Row title={t('settings.account.signIn')} hint={[t(METHOD[presetOption(providerPreset as PresetKey).method]), synced].join(' · ')}>
          <State of={connectionState} />
          <ReconnectMailbox accountId={accountId} providerPreset={providerPreset} state={connectionState} inDialog={name} />
        </Row>
      </section>
      <Section id="offline" title={t('settings.offline.title')}>
        <OfflineScopeList store={p.store} scopes={scopes} label={() => t('mail.health.scope')} hint={t('mail.health.scopeNote')} onChanged={p.onChanged}
          {...(p.history ? { onWider: p.history } : {})} {...(p.now ? { now: p.now } : {})} />
      </Section>
      {p.senders && connectionState !== 'disabled' ? (
        <Section id="senders" title={t('settings.senders.title')}>
          <SenderAliases source={p.senders} accounts={[{ accountId, label: name }]} />
        </Section>
      ) : null}
      {p.disconnect ? <Disconnect store={p.store} accountId={accountId} name={name} disconnect={p.disconnect} onRemoved={onRemoved} /> : null}
    </div>
  );
}

/** What a disconnect deletes from this device besides cached mail (P21.05). */
interface MailboxWork {
  drafts: number;
  /** Mails the user sent that have not left the device. */
  sends: number;
}

type DisconnectStep =
  | { readonly step: 'idle' }
  /** `work`: what goes with the device's copy; null = it could not be counted, absent = it is being counted. */
  | { readonly step: 'confirm' | 'working'; readonly work?: MailboxWork | null }
  | { readonly step: 'done'; readonly outcome: Exclude<DisconnectOutcome, 'disconnected'> };

/** How long the confirmation waits for the count before it says that it could not check. */
const COUNT_TIMEOUT_MS = 3000;

function Disconnect({ store, accountId, name, disconnect, onRemoved }: {
  store: MailStoreCaller; accountId: string; name: string; disconnect: AccountDisconnector; onRemoved(): void;
}) {
  const t = useT();
  const [state, setState] = useState<DisconnectStep>({ step: 'idle' });
  const openDrafts = useContext(OpenDraftsContext);
  const ask = async () => {
    setState({ step: 'confirm' });
    let late: ReturnType<typeof setTimeout> | undefined;
    // The composer closed when Settings opened; its last save counts too.
    const count = openDrafts.closed().then(() => store.call('listDrafts', accountId)).then((all): MailboxWork => {
      const drafts = all.filter((d) => d.status === 'draft').length;
      return { drafts, sends: all.filter(isUnsent).length };
    }).catch(() => null);
    const work = await Promise.race([count, new Promise<null>((res) => { late = setTimeout(() => res(null), COUNT_TIMEOUT_MS); })]);
    clearTimeout(late);
    // answered or cancelled meanwhile: nothing to show any more
    setState((s) => (s.step === 'confirm' ? { step: 'confirm', work } : s));
  };
  const run = async (work: MailboxWork | null) => {
    setState({ step: 'working', work });
    let outcome: DisconnectOutcome;
    try {
      await disconnect(accountId);
      outcome = 'disconnected';
    } catch (e) {
      outcome = disconnectOutcome(e);
    }
    if (outcome !== 'disconnected') {
      setState({ step: 'done', outcome });
      return;
    }
    // The backend no longer holds the mailbox: drop this device's copy too (a failure here only leaves rows behind
    // that the next sync no longer refreshes).
    await store.call('purgeAccount', accountId).catch(() => undefined);
    onRemoved();
  };
  const asking = state.step === 'confirm' || state.step === 'working' ? state : null;
  const lost = asking?.work && asking.work.drafts + asking.work.sends > 0 ? asking.work : null;
  const keep = () => setState({ step: 'idle' });
  return (
    <section className="settings-group" aria-labelledby="settings-disconnect-title">
      <h2 id="settings-disconnect-title">{t('settings.mailboxes.confirmYes')}</h2>
      <Row title={t('settings.mailboxes.disconnect')} hint={t('settings.data.delete.provider')} after={state.step === 'done' ? (
        <p role="alert" className="settings-problem">
          {t(`settings.mailboxes.problem.${state.outcome}`)}{' '}
          <button type="button" className="btn btn-link" data-action="mailbox-disconnect-dismiss" onClick={keep}>{t('settings.dismiss')}</button>
        </p>
      ) : null}>
        <button type="button" className="btn btn-danger" data-action="mailbox-disconnect" onClick={() => void ask()}>{t('settings.mailboxes.disconnect')}</button>
      </Row>
      {asking ? (
        <Dialog role="alertdialog" title={t('settings.mailboxes.confirmTitle', { mailbox: name })} busy={asking.step === 'working'} onClose={keep} actions={
          <>
            <button type="button" className="btn btn-secondary" data-autofocus="" data-action="mailbox-disconnect-cancel" disabled={asking.step === 'working'} onClick={keep}>
              {t('settings.mailboxes.confirmNo')}
            </button>
            <button type="button" className="btn btn-danger" data-action="mailbox-disconnect-confirm" disabled={asking.step === 'working' || asking.work === undefined}
              onClick={() => void run(asking.work ?? null)}>
              {asking.step === 'working' ? t('settings.mailboxes.disconnecting') : t('settings.mailboxes.confirmYes')}
            </button>
          </>
        }>
          <p>{t('settings.mailboxes.confirm')}</p>
          {asking.work === null ? <p>{t('settings.mailboxes.confirm.unknown')}</p> : null}
          {lost ? (
            <Lost>
              {lost.drafts > 0 ? <li data-unsent="drafts">{t('session.confirm.drafts', { count: lost.drafts })}</li> : null}
              {lost.sends > 0 ? <li data-unsent="sends">{t('session.confirm.sends', { count: lost.sends })}</li> : null}
            </Lost>
          ) : null}
        </Dialog>
      ) : null}
    </section>
  );
}

function Lost({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <>
      <p>{t('settings.mailboxes.confirm.lost')}</p>
      <ul className="pending-list">{children}</ul>
    </>
  );
}

/** The mailbox a new message starts from (`newMessageSender`). */
function DefaultSender({ store, accounts, label }: { store: MailStoreCaller; accounts: readonly MailboxAccount[]; label(id: string): string }) {
  const t = useT();
  const id = 'settings-default-sender';
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const sending = accounts.filter((a) => a.connectionState !== 'disabled');
  useEffect(() => {
    let live = true;
    store.call('getSetting', DEFAULT_SENDER_SETTING).then((v) => live && setChosen(typeof v === 'string' ? v : null), () => undefined);
    return () => {
      live = false;
    };
  }, [store]);
  const choose = (next: string | null) => {
    const before = chosen;
    setChosen(next);
    setFailed(false);
    store.call('setSetting', DEFAULT_SENDER_SETTING, next).catch(() => {
      setChosen(before);
      setFailed(true);
    });
  };
  return (
    <section className="settings-group" aria-labelledby="settings-default-title">
      <h2 id="settings-default-title">{t('settings.defaultSender')}</h2>
      <Row title={t('settings.defaultSender.new')} hint={t('settings.defaultSender.hint')} htmlFor={id} hintId={`${id}-hint`}
        after={failed ? <p role="alert" className="settings-problem">{t('settings.notSaved')}</p> : null}>
        <select id={id} className="input" aria-describedby={`${id}-hint`} disabled={chosen === undefined}
          value={sending.some((a) => a.accountId === chosen) ? chosen ?? '' : ''} onChange={(e) => choose(e.currentTarget.value === '' ? null : e.currentTarget.value)}>
          <option value="">{t('settings.defaultSender.last')}</option>
          {sending.map((a) => <option key={a.accountId} value={a.accountId}>{label(a.accountId)}</option>)}
        </select>
      </Row>
    </section>
  );
}

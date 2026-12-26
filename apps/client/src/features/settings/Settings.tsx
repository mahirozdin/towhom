// SPDX-License-Identifier: AGPL-3.0-only
// Settings (P12.05, UX-12; docs/product/ux.md). One screen, one section per area, each under its own heading:
//   - server: the server this device uses (official or custom, with the I-12 note) and a checked switch to another
//     one — switching signs out here and signs in there; each server keeps its own local data (ADR-0002, E03);
//   - mailboxes: every connected mailbox with its state and Disconnect, confirmed first; the backend runs the §9.2
//     cascade (step-up protected), then this device drops the mailbox's local copy; nothing changes at the provider;
//     the confirmation names the drafts and waiting mails that go with that copy (P21.05);
//     a mailbox whose provider refused the sign-in offers "Reconnect" (P20.13, features/mailboxes);
//   - sender addresses (P12.21, SenderAliases.tsx): per mailbox the From addresses — a JMAP mailbox's provider
//     identities, an IMAP/SMTP mailbox's aliases, added and verified once by a test message (shown with a
//     SenderAliasSource);
//   - offline cache scope per mailbox (OfflineScopeList.tsx, shared with the sync health details);
//   - notifications: how notifications reach this device on this server (push, tray, degraded or only while open;
//     P16.05, notificationMode.ts), new mail while the app is open (P21.09), a switch for background push on this device (P10.13: the permission prompt comes
//     from that click), and sender and subject on the lock screen only with the member's opt-in (default off);
//   - AI: the AI processing consent (allow / withdraw, also with AI off) and the models this server offers, managed
//     or with the member's own key (BYOK); with a ByokSource the member's own keys (P12.11, AccountData.tsx: added
//     with consent, never shown again, removable at once);
//   - privacy: what stays blocked or out of training by design, and the product telemetry opt-in (P17.15: aggregate
//     usage counts only, never mail, subject or sender; default off; shown with a TelemetryConsentSource);
//   - agent access (P14.06, UX-15): the developer settings — agent tokens and scopes, MCP connection instructions,
//     webhooks with secret rotation and the delivery log (features/developer/DeveloperSettings.tsx); shown only
//     with a DeveloperSource, i.e. when the REST façade is available (ADR-0020);
//   - your data (P12.11, AccountData.tsx): download what ToWhom stores about the member, and delete the account
//     (ADR-0015 retention rule stated, confirmed, step-up protected; this device signs out afterwards);
//   - plan: the plan and credit panel (P15.06).
// P21.11 (ADR-0030): a server that does not sort mail, or has no AI, is said so once each. Without AI only what the member
// gave earlier is here: an AI consent to withdraw, a key to remove.
// P22.02: the signed-in devices with the app lock, and the approval queue, are here and nowhere else; the menu leads back to
// the mail and signs out, and the mailboxes offer "Add account".
// P22.03: what the mail does on this device (mark as read, the Screener) and the working hours left the sidebar and is a section here; P22.07 gives it
// its page.
// Signatures (P12.01) and working hours (P12.04) add their sections here when their backends exist.
import { type FormEvent, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { AiConsent, ConnectionState, Model } from '../../generated/api';
import { type ServerIdentity, offers } from '../../session/handshake';
import { addressText } from '../../session/serverAddress';
import type { MailboxAccount } from '../../store/importance';
import { isUnsent } from '../../store/drafts';
import type { MailStoreCaller } from '../../store/mailbox';
import { OpenDraftsContext } from '../../composer/openDrafts';
import type { MailboxScope } from '../../store/offlineScope';
import type { AiSource } from '../ai/aiPanel';
import { DeveloperSettings } from '../developer/DeveloperSettings';
import type { DeveloperSource } from '../developer/developerSettings';
import { ReconnectMailbox } from '../mailboxes/ReconnectMailbox';
import { MarkReadSetting } from '../mail/MailActions';
import { UNDO_SEND_CHOICES, UNDO_SEND_SETTING, undoSendSeconds } from '../../composer/undoSend';
import { MARK_READ_SETTING, type MarkReadPreference, markReadPreference } from '../mail/mailActions';
import { OfflineScopeList } from '../mail/OfflineScopeList';
import { ScreenerSetting } from '../mail/Screener';
import { WorkingHoursEditor } from '../reminders/Reminders';
import type { RemindersSource, WorkingHoursView } from '../../sync/reminders';
import { PlanPanel } from '../plan/PlanPanel';
import { Icon } from '../../design/Icon';
import { arrowLeft } from '../../design/icons/entry';
import { ApprovalQueue, type ApprovalQueueProps } from '../approvals/ApprovalQueue';
import { DeviceSecurity, type DeviceSecurityProps } from '../security/DeviceSecurity';
import type { PlanSource } from '../plan/planPanel';
import { errorMessage } from '../signin/SignInScreen';
import type { PlatformCapabilities } from '../../platform/adapter';
import { type NewMailSwitch, notificationMode } from './notificationMode';
import { AccountData, ByokKeys } from './AccountData';
import { SenderAliases } from './SenderAliases';
import type { SenderAliasSource } from './senderAliases';
import type { AccountDataSource, ByokSource } from './accountData';
import type { AccountDeletion } from '../../generated/api';
import type { PushEnableOutcome, PushRegistrar } from '../../sync/push';
import {
  type AccountDisconnector, type DisconnectOutcome, type NotificationPreviewSource, type TelemetryConsentSource, disconnectOutcome,
} from './settings';

export interface ReadingOptions {
  markRead: boolean;
  screener: boolean;
  /** Working hours (P12.04); omitted = no such setting. */
  hours?: Pick<RemindersSource, 'workingHours' | 'setWorkingHours'>;
}

export interface SettingsProps {
  store: MailStoreCaller;
  /** The server this device is signed in to. */
  server: ServerIdentity;
  /** Verifies another server address without remembering it (connectToServer with remember: false). */
  checkServer(input: string): Promise<ServerIdentity>;
  /**
   * Switches to a verified server: sign out here, then sign in there. A rejection (P16.28: the surface could not keep
   * the server) is shown as the check's error and nothing changed.
   */
  onSwitchServer(server: ServerIdentity): void | Promise<void>;
  /** Mailbox labels by account ID (default: the provider preset). */
  labels?: ReadonlyMap<string, string>;
  /** Disconnects a mailbox at the backend (`createAccountDisconnector`); omitted = no Disconnect button. */
  disconnect?: AccountDisconnector;
  /** This surface's capability flags (`PlatformAdapter.capabilities`); omitted = the delivery mode is not shown. */
  surface?: Pick<PlatformCapabilities, 'webPush' | 'nativePush' | 'tray'>;
  /** Notification preview consent (`createNotificationPreviewSource`, P10.13); omitted = the server does not offer it. */
  notifications?: NotificationPreviewSource;
  /** Background push on this device (`createPushRegistrar`, P10.13); omitted or unavailable = no switch. */
  push?: Pick<PushRegistrar, 'available' | 'enable' | 'disable'>;
  /** P21.09: new mail while the app is open; omitted = this surface shows none, or the server sorts mail. */
  newMail?: NewMailSwitch;
  /** AI consent and models (`createAiSource`); omitted = AI is not offered by this server. */
  ai?: Pick<AiSource, 'consent' | 'setConsent' | 'listModels'>;
  /** Agent access (`createDeveloperSource`, UX-15); omitted = no agent access section. */
  developer?: DeveloperSource;
  /** Plan and credits (`createPlanSource`); omitted = no plan section. */
  plan?: PlanSource;
  /** P12.21: the mailboxes' sender addresses (`createSenderAliasSource`); omitted = no sender address section. */
  senders?: SenderAliasSource;
  /** The member's own model keys (`createByokSource`, P12.11); omitted = no key management. */
  byok?: ByokSource;
  /** Product telemetry choice (`createTelemetryConsentSource`, P17.15); omitted = no telemetry switch. */
  telemetry?: TelemetryConsentSource;
  /** Export and account deletion (`createAccountDataSource`, P12.11); omitted = no "Your data" section. */
  accountData?: AccountDataSource;
  /** Saves the export file (default: a browser download). */
  saveFile?(fileName: string, text: string): void;
  /** The account deletion was requested: every session is revoked, so the app signs out. */
  onAccountDeleted?(result: AccountDeletion): void;
  now?: () => Date;
  /** P20.13: bumped when a sync changed the store, so a mailbox's state is the current one while Settings is open. */
  refreshKey?: number;
  /** Called after Settings changed the local store (a mailbox removed, a scope saved). */
  onChanged?(): void;
  /** The signed-in devices and the app lock (P12.07); omitted = no such section. */
  security?: DeviceSecurityProps | undefined;
  /** P22.03: how mail is read here: the choice when a message counts as read, and the Screener switch; omitted = no such section. */
  reading?: ReadingOptions | undefined;
  /** Agent send requests that wait for the member (P14.03, I-08); omitted = no such section. */
  approvals?: ApprovalQueueProps | undefined;
  /** Back to the mail (P22.02). */
  onBack?(): void;
  onSignOut?(): void;
  /** Connects one more mailbox. */
  onAddAccount?(): void;
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="settings-section" id={`settings-${id}`} data-section={id} aria-labelledby={`settings-${id}-title`}>
      <h2 id={`settings-${id}-title`}>{title}</h2>
      {children}
    </section>
  );
}

export function Settings(props: SettingsProps) {
  const t = useT();
  const { store, labels, onChanged, refreshKey } = props;
  const classification = offers(props.server, 'classification');
  const ai = offers(props.server, 'ai');
  const [accounts, setAccounts] = useState<MailboxAccount[] | null>(null);
  const [scopes, setScopes] = useState<MailboxScope[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let live = true;
    void Promise.all([store.call('listAccounts'), store.call('listOfflineScopes')]).then(([a, s]) => {
      if (!live) return;
      setAccounts(a);
      setScopes(s);
      setLoadFailed(false);
    }, () => live && setLoadFailed(true));
    return () => {
      live = false;
    };
  }, [store, reload, refreshKey]);

  const changed = useCallback(() => {
    setReload((n) => n + 1);
    onChanged?.();
  }, [onChanged]);
  const label = (id: string) => labels?.get(id) ?? accounts?.find((a) => a.accountId === id)?.providerPreset ?? id;

  const sections: { id: string; title: MessageKey }[] = [
    { id: 'server', title: 'settings.server.title' },
    { id: 'mailboxes', title: 'settings.mailboxes.title' },
    ...(props.senders ? [{ id: 'senders', title: 'settings.senders.title' as MessageKey }] : []),
    ...(props.reading ? [{ id: 'reading', title: 'settings.page.reading' as MessageKey }] : []),
    { id: 'offline', title: 'settings.offline.title' },
    { id: 'notifications', title: 'settings.notifications.title' },
    { id: 'ai', title: 'settings.ai.title' },
    ...(props.security ? [{ id: 'devices', title: 'security.title' as MessageKey }] : []),
    ...(props.approvals ? [{ id: 'approvals', title: 'approvals.title' as MessageKey }] : []),
    ...(props.developer ? [{ id: 'developer', title: 'settings.developer.title' as MessageKey }] : []),
    { id: 'privacy', title: 'settings.privacy.title' },
    ...(props.accountData ? [{ id: 'data', title: 'settings.data.title' as MessageKey }] : []),
  ];

  return (
    <div className="settings" aria-labelledby="settings-title">
      {props.onBack ? (
        <button type="button" className="btn btn-quiet" data-action="settings-back" onClick={props.onBack}><Icon of={arrowLeft} />{t('shell.backToMail')}</button>
      ) : null}
      <h1 id="settings-title" tabIndex={-1}>{t('settings.title')}</h1>
      <nav aria-label={t('settings.nav')}>
        <ul>
          {sections.map((s) => <li key={s.id}><a href={`#settings-${s.id}`}>{t(s.title)}</a></li>)}
          {props.plan ? <li><a href="#plan-panel-title">{t('plan.title')}</a></li> : null}
        </ul>
        {props.onSignOut ? <button type="button" className="btn btn-secondary" data-action="sign-out" onClick={props.onSignOut}>{t('session.signOut')}</button> : null}
      </nav>
      <Section id="server" title={t('settings.server.title')}>
        <ServerSettings server={props.server} checkServer={props.checkServer} onSwitchServer={props.onSwitchServer} />
      </Section>
      <Section id="mailboxes" title={t('settings.mailboxes.title')}>
        {classification ? null : <p data-classification="off">{t('settings.sorting.off')}</p>}
        {loadFailed ? <p role="alert">{t('settings.loadFailed')}</p> : null}
        {accounts ? (
          <MailboxSettings store={store} accounts={accounts} label={label} disconnect={props.disconnect} onChanged={changed} />
        ) : null}
        {props.onAddAccount ? <button type="button" className="btn btn-secondary" data-action="add-account" onClick={props.onAddAccount}>{t('settings.addAccount')}</button> : null}
      </Section>
      {props.senders ? (
        <Section id="senders" title={t('settings.senders.title')}>
          {accounts ? (
            <SenderAliases source={props.senders}
              accounts={accounts.filter((a) => a.connectionState !== 'disabled').map((a) => ({ accountId: a.accountId, label: label(a.accountId) }))} />
          ) : null}
        </Section>
      ) : null}
      {props.reading ? (
        <Section id="reading" title={t('settings.page.reading')}>
          <ReadingSettings store={store} {...props.reading} onChanged={onChanged} />
        </Section>
      ) : null}
      <Section id="offline" title={t('settings.offline.title')}>
        <p>{t('mail.health.scopeNote')}</p>
        {scopes ? <OfflineScopeList store={store} scopes={scopes} label={label} {...(props.now ? { now: props.now } : {})} onChanged={changed} /> : null}
      </Section>
      <Section id="notifications" title={t('settings.notifications.title')}>
        {props.surface ? <NotificationModeNote server={props.server} surface={props.surface} /> : null}
        {props.push?.available ? <PushOnThisDevice push={props.push} /> : null}
        {props.newMail ? <NewMailSetting source={props.newMail} /> : null}
        <NotificationSettings source={props.notifications} />
      </Section>
      <Section id="ai" title={t('settings.ai.title')}>
        {ai ? <AiSettings source={props.ai} byok={props.byok} /> : <AiNotOffered source={props.ai} byok={props.byok} />}
      </Section>
      {props.security ? <div id="settings-devices" data-section="devices"><DeviceSecurity {...props.security} /></div> : null}
      {props.approvals ? <div id="settings-approvals" data-section="approvals"><ApprovalQueue {...props.approvals} /></div> : null}
      {props.developer ? (
        <Section id="developer" title={t('settings.developer.title')}>
          <p>{t('settings.developer.intro')}</p>
          <DeveloperSettings source={props.developer} server={props.server}
            accounts={(accounts ?? []).map((a) => ({ id: a.accountId, label: label(a.accountId) }))}
            {...(props.now ? { now: props.now } : {})} />
        </Section>
      ) : null}
      <Section id="privacy" title={t('settings.privacy.title')}>
        <p>{t('settings.privacy.remoteImages')}</p>
        <p>{t('settings.privacy.noTraining')}</p>
        <p>{t(ai ? 'settings.privacy.choices' : 'settings.privacy.choicesNoAi')}</p>
        {props.telemetry ? <TelemetrySettings source={props.telemetry} /> : null}
      </Section>
      {props.accountData ? (
        <Section id="data" title={t('settings.data.title')}>
          <AccountData source={props.accountData} {...(props.saveFile ? { save: props.saveFile } : {})}
            {...(props.onAccountDeleted ? { onDeleted: props.onAccountDeleted } : {})} />
        </Section>
      ) : null}
      {props.plan ? <PlanPanel source={props.plan} classification={classification} ai={ai} {...(accounts ? { mailboxCount: accounts.length } : {})} /> : null}
    </div>
  );
}

/** All are read from this device; the lists follow the Screener as soon as they are read again. */
function ReadingSettings({ store, markRead, screener, hours, onChanged }: ReadingOptions & { store: MailStoreCaller; onChanged: (() => void) | undefined }) {
  const t = useT();
  const [choice, setChoice] = useState<MarkReadPreference | null>(null);
  const [on, setOn] = useState<boolean | null>(null);
  const [undo, setUndo] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    store.call('getSetting', MARK_READ_SETTING).then((v) => live && setChoice(markReadPreference(v)), () => undefined);
    store.call('getSetting', UNDO_SEND_SETTING).then((v) => live && setUndo(undoSendSeconds(v)), () => undefined);
    store.call('getScreener').then((v) => live && setOn(v.enabled), () => undefined);
    return () => {
      live = false;
    };
  }, [store]);
  // the form waits until they were read for them, so that it never saves over what is stored
  const [working, setWorking] = useState<WorkingHoursView | null>(null);
  useEffect(() => {
    if (!hours) return undefined;
    let live = true;
    hours.workingHours().then((h) => live && setWorking(h), () => undefined);
    return () => {
      live = false;
    };
  }, [hours]);
  const choose = (v: MarkReadPreference) => {
    setChoice(v);
    void store.call('setSetting', MARK_READ_SETTING, v).catch(() => undefined);
  };
  const turn = (next: boolean) => {
    setOn(next);
    void store.call('setScreener', next).then((v) => {
      setOn(v.enabled);
      onChanged?.();
    }, () => setOn(!next));
  };
  return (
    <>
      {markRead && choice !== null ? <MarkReadSetting value={choice} onChange={choose} /> : null}
      {screener && on !== null ? <ScreenerSetting on={on} onChange={turn} /> : null}
      {undo !== null ? (
        <div className="field">
          <label htmlFor="settings-undo-send">{t('mail.compose.undoWindow')}</label>
          <select id="settings-undo-send" className="input" value={undo} onChange={(e) => {
            const seconds = undoSendSeconds(Number(e.currentTarget.value));
            setUndo(seconds);
            void store.call('setSetting', UNDO_SEND_SETTING, seconds).catch(() => undefined);
          }}>
            {[...new Set([...UNDO_SEND_CHOICES, undo])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{t('mail.compose.undoWindowOption', { seconds: s })}</option>)}
          </select>
        </div>
      ) : null}
      {hours && working ? <WorkingHoursEditor value={working} onSave={(input) => hours.setWorkingHours(input).then(() => undefined)} /> : null}
    </>
  );
}

type CheckState =
  | { readonly step: 'idle' }
  | { readonly step: 'checking' }
  | { readonly step: 'verified'; readonly server: ServerIdentity }
  | { readonly step: 'error'; readonly message: MessageKey };

function serverName(t: ReturnType<typeof useT>, s: ServerIdentity): string {
  return s.official ? t('settings.server.official') : t('settings.server.custom', { name: s.name });
}

function ServerSettings({ server, checkServer, onSwitchServer }: Pick<SettingsProps, 'server' | 'checkServer' | 'onSwitchServer'>) {
  const t = useT();
  const [address, setAddress] = useState('');
  const [state, setState] = useState<CheckState>({ step: 'idle' });
  // Only the latest check may decide the screen (as on the sign-in screen, P6.12).
  const current = useRef(0);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const token = ++current.current;
    setState({ step: 'checking' });
    checkServer(address).then(
      (s) => token === current.current && setState({ step: 'verified', server: s }),
      (err: unknown) => token === current.current && setState({ step: 'error', message: errorMessage(err) }),
    );
  };
  const same = state.step === 'verified' && state.server.instanceId === server.instanceId;
  return (
    <>
      <p data-current-server={server.official ? 'official' : 'custom'}>
        {serverName(t, server)}
        {server.official ? null : <>{' '}<span dir="ltr">{addressText(server.address)}</span></>}
      </p>
      {server.official ? null : <p>{t('settings.server.customNote')}</p>}
      <form className="settings-server" onSubmit={submit}>
        <label htmlFor="settings-server-address">{t('settings.server.change')}</label>
        <input id="settings-server-address" type="url" inputMode="url" autoComplete="url" spellCheck={false} value={address}
          placeholder={t('signin.server.placeholder')} aria-describedby="settings-server-hint" aria-invalid={state.step === 'error'}
          onChange={(e) => {
            current.current++;
            setAddress(e.target.value);
            setState({ step: 'idle' });
          }} />
        <button type="submit" disabled={state.step === 'checking'}>{t('signin.server.check')}</button>
        <p id="settings-server-hint">{t('signin.server.hint')}</p>
      </form>
      <div role="status" aria-live="polite">
        {state.step === 'checking' ? <p>{t('signin.server.checking')}</p> : null}
        {state.step === 'error' ? <p role="alert">{t(state.message)}</p> : null}
        {state.step === 'verified' ? (
          <p data-checked-server={state.server.official ? 'official' : 'custom'}>
            {same ? t('settings.server.same') : serverName(t, state.server)}
          </p>
        ) : null}
      </div>
      {state.step === 'verified' && !same ? (
        <>
          <p>{t('settings.server.switchNote')}</p>
          <button type="button" data-action="server-switch" onClick={() => {
            const token = current.current;
            void Promise.resolve()
              .then(() => onSwitchServer(state.server))
              .catch((err: unknown) => token === current.current && setState({ step: 'error', message: errorMessage(err) }));
          }}>
            {t('settings.server.switch')}
          </button>
        </>
      ) : null}
    </>
  );
}

type DisconnectStep =
  /** `work`: what goes with the device's copy; null = it could not be counted, absent = it is being counted. */
  | { readonly step: 'confirm' | 'working'; readonly work?: MailboxWork | null }
  | { readonly step: 'done'; readonly outcome: Exclude<DisconnectOutcome, 'disconnected'> };

/** What a disconnect deletes from this device besides cached mail (P21.05). */
interface MailboxWork {
  drafts: number;
  /** Mails the user sent that have not left the device. */
  sends: number;
}

/** How long the confirmation waits for the count before it says that it could not check. */
const COUNT_TIMEOUT_MS = 3000;

const STATE_KEYS: Record<ConnectionState, MessageKey> = {
  pending: 'settings.mailboxes.state.pending',
  connected: 'settings.mailboxes.state.connected',
  degraded: 'settings.mailboxes.state.degraded',
  auth_required: 'settings.mailboxes.state.auth_required',
  disabled: 'settings.mailboxes.state.disabled',
};

function MailboxSettings({ store, accounts, label, disconnect, onChanged }: {
  store: MailStoreCaller;
  accounts: readonly MailboxAccount[];
  label(id: string): string;
  disconnect: AccountDisconnector | undefined;
  onChanged(): void;
}) {
  const t = useT();
  const [steps, setSteps] = useState<Readonly<Record<string, DisconnectStep>>>({});
  const [removed, setRemoved] = useState<string | null>(null);
  const setStep = (id: string, s: DisconnectStep | null) =>
    setSteps((m) => (s ? { ...m, [id]: s } : Object.fromEntries(Object.entries(m).filter(([k]) => k !== id))));

  const openDrafts = useContext(OpenDraftsContext);
  const ask = async (a: MailboxAccount) => {
    setStep(a.accountId, { step: 'confirm' });
    let late: ReturnType<typeof setTimeout> | undefined;
    // The composer closed when Settings opened; its last save counts too.
    const count = openDrafts.closed().then(() => store.call('listDrafts', a.accountId)).then((all): MailboxWork => {
      const drafts = all.filter((d) => d.status === 'draft').length;
      return { drafts, sends: all.filter(isUnsent).length };
    }).catch(() => null);
    const work = await Promise.race([count, new Promise<null>((res) => { late = setTimeout(() => res(null), COUNT_TIMEOUT_MS); })]);
    clearTimeout(late);
    // answered or cancelled meanwhile: nothing to show any more
    setSteps((m) => (m[a.accountId]?.step === 'confirm' ? { ...m, [a.accountId]: { step: 'confirm', work } } : m));
  };

  const run = async (a: MailboxAccount) => {
    if (!disconnect) return;
    setStep(a.accountId, { step: 'working' });
    let outcome: DisconnectOutcome;
    try {
      await disconnect(a.accountId);
      outcome = 'disconnected';
    } catch (e) {
      outcome = disconnectOutcome(e);
    }
    if (outcome !== 'disconnected') {
      setStep(a.accountId, { step: 'done', outcome });
      return;
    }
    // The backend no longer holds the mailbox: drop this device's copy too (a failure here only leaves rows behind
    // that the next sync no longer refreshes).
    const name = label(a.accountId);
    await store.call('purgeAccount', a.accountId).catch(() => undefined);
    setStep(a.accountId, null);
    setRemoved(name);
    onChanged();
  };

  return (
    <>
      {removed !== null ? <p role="status">{t('settings.mailboxes.disconnected', { mailbox: removed })}</p> : null}
      {accounts.length === 0 ? <p>{t('settings.mailboxes.none')}</p> : null}
      <ul className="settings-mailboxes">
        {accounts.map((a) => {
          const step = steps[a.accountId];
          return (
            <li key={a.accountId} data-account-id={a.accountId} data-state={a.connectionState}>
              <span dir="auto">{label(a.accountId)}</span>{' '}
              <span className="mailbox-state">{t(STATE_KEYS[a.connectionState])}</span>
              <ReconnectMailbox accountId={a.accountId} providerPreset={a.providerPreset} state={a.connectionState} />
              {disconnect && step === undefined ? (
                <button type="button" data-action="mailbox-disconnect" onClick={() => void ask(a)}>
                  {t('settings.mailboxes.disconnect')}
                </button>
              ) : null}
              {step?.step === 'confirm' || step?.step === 'working' ? (
                <div role="alertdialog" aria-label={t('settings.mailboxes.confirmTitle', { mailbox: label(a.accountId) })}>
                  <p>{t('settings.mailboxes.confirm')}</p>
                  {step.work === null ? <p>{t('settings.mailboxes.confirm.unknown')}</p> : null}
                  {step.work && step.work.drafts + step.work.sends > 0 ? (
                    <>
                      <p>{t('settings.mailboxes.confirm.lost')}</p>
                      <ul>
                        {step.work.drafts > 0 ? <li data-unsent="drafts">{t('session.confirm.drafts', { count: step.work.drafts })}</li> : null}
                        {step.work.sends > 0 ? <li data-unsent="sends">{t('session.confirm.sends', { count: step.work.sends })}</li> : null}
                      </ul>
                    </>
                  ) : null}
                  <button type="button" data-action="mailbox-disconnect-confirm" disabled={step.step === 'working' || step.work === undefined} onClick={() => void run(a)}>
                    {step.step === 'working' ? t('settings.mailboxes.disconnecting') : t('settings.mailboxes.confirmYes')}
                  </button>
                  <button type="button" data-action="mailbox-disconnect-cancel" disabled={step.step === 'working'} onClick={() => setStep(a.accountId, null)}>
                    {t('settings.mailboxes.confirmNo')}
                  </button>
                </div>
              ) : null}
              {step?.step === 'done' ? (
                <p role="alert">
                  {t(`settings.mailboxes.problem.${step.outcome}`)}{' '}
                  <button type="button" data-action="mailbox-disconnect-dismiss" onClick={() => setStep(a.accountId, null)}>
                    {t('settings.dismiss')}
                  </button>
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function NotificationModeNote({ server, surface }: { server: ServerIdentity; surface: NonNullable<SettingsProps['surface']> }) {
  const t = useT();
  const mode = notificationMode(server, surface);
  return <p data-push-mode={mode}>{t(`settings.notifications.mode.${mode}`)}</p>;
}

/**
 * Turning background push on asks the browser for permission at that moment (a user action in context, never on
 * load); the subscription is registered with the backend. Turning it off removes it there and in the browser.
 */
function PushOnThisDevice({ push }: { push: NonNullable<SettingsProps['push']> }) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'busy' | PushEnableOutcome | 'off' | 'offFailed'>('idle');
  const enable = () => {
    setState('busy');
    push.enable().then(setState, () => setState('failed'));
  };
  const disable = () => {
    setState('busy');
    push.disable().then(() => setState('off'), () => setState('offFailed'));
  };
  return (
    <div data-push-device={state}>
      <button type="button" onClick={enable} disabled={state === 'busy'}>{t('settings.notifications.push.enable')}</button>
      <button type="button" onClick={disable} disabled={state === 'busy'}>{t('settings.notifications.push.disable')}</button>
      {state === 'enabled' ? <p role="status">{t('settings.notifications.push.enabled')}</p> : null}
      {state === 'off' ? <p role="status">{t('settings.notifications.push.off')}</p> : null}
      {state === 'refused' ? <p role="alert">{t('settings.notifications.push.refused')}</p> : null}
      {state === 'failed' || state === 'unavailable' || state === 'offFailed'
        ? <p role="alert">{t('settings.notifications.push.failed')}</p> : null}
    </div>
  );
}

/** P21.09: the click asks for the permission, as with background push. */
function NewMailSetting({ source }: { source: NewMailSwitch }) {
  const t = useT();
  const [on, setOn] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<'refused' | 'failed' | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let live = true;
    source.get().then((v) => live && setOn(v), () => live && setProblem('failed'));
    return () => {
      live = false;
    };
  }, [source]);
  const choose = (wanted: boolean) => {
    setSaving(true);
    setProblem(null);
    source.set(wanted).then((v) => {
      setOn(v);
      if (wanted && !v) setProblem('refused');
    }, () => setProblem('failed')).finally(() => setSaving(false));
  };
  return (
    <>
      <label>
        <input type="checkbox" name="notify-new-mail" checked={on === true} disabled={on === null || saving}
          aria-describedby="settings-new-mail-hint" onChange={(e) => choose(e.currentTarget.checked)} />
        {t('settings.notifications.newMail')}
      </label>
      <p id="settings-new-mail-hint">{t('settings.notifications.newMailHint')}</p>
      {problem ? <p role="alert">{t(`settings.notifications.push.${problem}`)}</p> : null}
    </>
  );
}

type Loadable<T> = { readonly step: 'loading' } | { readonly step: 'failed' } | { readonly step: 'ready'; readonly value: T };

function NotificationSettings({ source }: { source: NotificationPreviewSource | undefined }) {
  const t = useT();
  const [state, setState] = useState<Loadable<boolean>>({ step: 'loading' });
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => {
    if (!source) return undefined;
    const ctl = new AbortController();
    source.get(ctl.signal).then(
      (v) => !ctl.signal.aborted && setState({ step: 'ready', value: v === true }),
      () => !ctl.signal.aborted && setState({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source]);

  const choose = (allowed: boolean) => {
    if (!source) return;
    setSaving(true);
    setSaveFailed(false);
    source.set(allowed).then(
      (v) => setState({ step: 'ready', value: v === true }),
      () => setSaveFailed(true),
    ).finally(() => setSaving(false));
  };

  return (
    <>
      <p>{t('settings.notifications.default')}</p>
      {!source ? <p data-notifications="unavailable">{t('settings.notifications.unavailable')}</p> : null}
      {source && state.step === 'failed' ? <p role="alert">{t('settings.notifications.failed')}</p> : null}
      {source && state.step === 'ready' ? (
        <label>
          <input type="checkbox" name="notification-previews" checked={state.value} disabled={saving}
            aria-describedby="settings-previews-hint" onChange={(e) => choose(e.currentTarget.checked)} />
          {t('settings.notifications.previews')}
        </label>
      ) : null}
      {source ? <p id="settings-previews-hint">{t('settings.notifications.previewsHint')}</p> : null}
      {saveFailed ? <p role="alert">{t('settings.notifications.failed')}</p> : null}
    </>
  );
}

function TelemetrySettings({ source }: { source: TelemetryConsentSource }) {
  const t = useT();
  const [state, setState] = useState<Loadable<boolean>>({ step: 'loading' });
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => {
    const ctl = new AbortController();
    source.get(ctl.signal).then(
      (v) => !ctl.signal.aborted && setState({ step: 'ready', value: v === true }),
      () => !ctl.signal.aborted && setState({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source]);

  const choose = (optedIn: boolean) => {
    setSaving(true);
    setSaveFailed(false);
    source.set(optedIn).then(
      (v) => setState({ step: 'ready', value: v === true }),
      () => setSaveFailed(true),
    ).finally(() => setSaving(false));
  };

  return (
    <div className="settings-telemetry" data-telemetry={state.step}>
      {state.step === 'failed' ? <p role="alert">{t('settings.privacy.telemetry.failed')}</p> : null}
      {state.step === 'ready' ? (
        <label>
          <input type="checkbox" name="product-telemetry" checked={state.value} disabled={saving}
            aria-describedby="settings-telemetry-hint" onChange={(e) => choose(e.currentTarget.checked)} />
          {t('settings.privacy.telemetry.label')}
        </label>
      ) : null}
      <p id="settings-telemetry-hint">{t('settings.privacy.telemetry.hint')}</p>
      {saveFailed ? <p role="alert">{t('settings.privacy.telemetry.failed')}</p> : null}
    </div>
  );
}

/**
 * A server without AI (P21.11): one look for what the member gave earlier, so that it can be taken back. What cannot be
 * read is not shown: this server has no use for it, and the next visit asks again.
 */
function AiNotOffered({ source, byok }: { source: SettingsProps['ai']; byok: ByokSource | undefined }) {
  const t = useT();
  const [consent, setConsent] = useState<'none' | 'granted' | 'saving' | 'failed' | 'withdrawn'>('none');
  const outcome = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!source) return undefined;
    const ctl = new AbortController();
    source.consent(ctl.signal).then((c) => !ctl.signal.aborted && c.granted && setConsent('granted'), () => undefined);
    return () => ctl.abort();
  }, [source]);
  useEffect(() => {
    if (consent === 'withdrawn') outcome.current?.focus(); // the button is gone
  }, [consent]);
  const withdraw = () => {
    setConsent('saving');
    source?.setConsent(false).then((c) => setConsent(c.granted ? 'failed' : 'withdrawn'), () => setConsent('failed'));
  };
  return (
    <>
      <p data-ai="unavailable">{t('settings.ai.unavailable')}</p>
      {consent === 'withdrawn' ? <p role="status" tabIndex={-1} ref={outcome} data-ai-consent="not_granted">{t('settings.ai.notAllowed')}</p>
        : consent === 'none' ? null : (
          <>
            {consent === 'failed' ? <p role="alert">{t('ai.consent.failed')}</p> : null}
            <p data-ai-consent="granted">{t('settings.ai.allowed')}</p>
            <button type="button" data-action="ai-withdraw" disabled={consent === 'saving'} onClick={withdraw}>{t('ai.consent.withdraw')}</button>
          </>
        )}
      {byok ? <ByokKeys source={byok} providers={[]} removeOnly /> : null}
    </>
  );
}

function AiSettings({ source, byok }: { source: SettingsProps['ai']; byok: ByokSource | undefined }) {
  const t = useT();
  const [consent, setConsent] = useState<Loadable<AiConsent>>({ step: 'loading' });
  const [models, setModels] = useState<Model[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => {
    if (!source) return undefined;
    const ctl = new AbortController();
    source.consent(ctl.signal).then(
      (c) => !ctl.signal.aborted && setConsent({ step: 'ready', value: c }),
      () => !ctl.signal.aborted && setConsent({ step: 'failed' }),
    );
    source.listModels(ctl.signal).then(
      (l) => !ctl.signal.aborted && setModels(l.models.filter((m) => m.available)),
      () => !ctl.signal.aborted && setModels(null),
    );
    return () => ctl.abort();
  }, [source]);

  if (!source) return <p data-ai="unavailable">{t('settings.ai.unavailable')}</p>;
  const choose = (granted: boolean) => {
    setSaving(true);
    setSaveFailed(false);
    source.setConsent(granted).then(
      (c) => setConsent({ step: 'ready', value: c }),
      () => setSaveFailed(true),
    ).finally(() => setSaving(false));
  };
  return (
    <>
      <p>{t('ai.consent.text')}</p>
      {consent.step === 'failed' || saveFailed ? <p role="alert">{t('ai.consent.failed')}</p> : null}
      {consent.step === 'ready' ? (
        <>
          <p data-ai-consent={consent.value.granted ? 'granted' : 'not_granted'}>
            {consent.value.granted ? t('settings.ai.allowed') : t('settings.ai.notAllowed')}
          </p>
          <button type="button" data-action={consent.value.granted ? 'ai-withdraw' : 'ai-allow'} disabled={saving}
            onClick={() => choose(!consent.value.granted)}>
            {consent.value.granted ? t('ai.consent.withdraw') : t('ai.consent.allow')}
          </button>
        </>
      ) : null}
      <h3>{t('settings.ai.models')}</h3>
      {models === null ? null : models.length === 0 ? <p>{t('settings.ai.noModels')}</p> : (
        <ul className="settings-models">
          {models.map((m) => (
            <li key={m.model_id} data-model-id={m.model_id} data-source={m.source}>
              <span dir="auto">{m.display_name}</span>{' '}
              <span>{m.source === 'byok' ? t('settings.ai.source.byok') : t('settings.ai.source.managed')}</span>
            </li>
          ))}
        </ul>
      )}
      <p>{t('settings.ai.byokNote')}</p>
      {byok ? (
        <ByokKeys source={byok}
          providers={[...new Set((models ?? []).filter((m) => m.source === 'byok').map((m) => m.provider))]} />
      ) : null}
    </>
  );
}

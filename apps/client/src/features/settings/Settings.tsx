// SPDX-License-Identifier: AGPL-3.0-only
// Settings (P12.05, UX-12; docs/product/ux.md). P22.07: a menu with nine pages, one page at a time; a page asks its sources
// when it opens. A switch saves at once and goes back with a reason when it is refused; a text field has its own Save.
//   - Accounts (AccountSettings.tsx): the mailboxes, one of them with its sign-in, offline window, sender addresses and
//     Disconnect, "Add account", the default sender;
//   - Appearance and language (AppearanceSettings.tsx);
//   - Reading and writing (ReadingSettings.tsx): mark as read, the Screener, the undo delay, the shortcuts;
//   - Signature (SignatureSettings.tsx), one per mailbox;
//   - Notifications (NotificationSettings.tsx), with the working hours;
//   - Privacy and data (PrivacySettings.tsx, AccountData.tsx): what stays blocked or out of training by design, the product
//     telemetry opt-in (P17.15), AI consent, models and own keys (BYOK, P12.11), the export and the account deletion;
//   - Devices and lock (P12.07, features/security);
//   - Agent access: the approval queue first (P14.03), then tokens, MCP and webhooks (UX-15, features/developer; ADR-0020);
//   - Server (ServerSettings.tsx): the server in use, the switch to another one, and the plan (P15.06). A server that does not
//     sort mail is said so here (P21.11, ADR-0030).
// On a phone (P22.08) the menu is a screen of its own (`data-stage`), and a page leads back to it.
// `data-section` marks what a page holds; no section is on two pages. Sign out is at the end of the menu.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useBack } from '../../design/back';
import { Icon, type IconShape } from '../../design/Icon';
import { arrowLeft, server as serverIcon, shieldCheck } from '../../design/icons/entry';
import { bell, bookOpen, bot, logOut, mail, monitorSmartphone, palette, signature } from '../../design/icons/mail';
import type { AccountDeletion } from '../../generated/api';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n/I18nProvider';
import type { PlatformCapabilities } from '../../platform/adapter';
import { type ServerIdentity, offers } from '../../session/handshake';
import type { MailStoreCaller } from '../../store/mailbox';
import type { RemindersSource } from '../../sync/reminders';
import type { AiSource } from '../ai/aiPanel';
import { ApprovalQueue, type ApprovalQueueProps } from '../approvals/ApprovalQueue';
import { DeveloperSettings } from '../developer/DeveloperSettings';
import type { DeveloperSource } from '../developer/developerSettings';
import { PlanPanel } from '../plan/PlanPanel';
import type { PlanSource } from '../plan/planPanel';
import { DeviceSecurity, type DeviceSecurityProps } from '../security/DeviceSecurity';
import { AccountData } from './AccountData';
import { AccountSettings, type AccountsData } from './AccountSettings';
import { AppearanceSettings, type AppearanceStorage } from './AppearanceSettings';
import { NotificationSettings, type PushSwitch } from './NotificationSettings';
import { AiNotOffered, AiSettings, TelemetrySettings } from './PrivacySettings';
import { type ReadingOptions, ReadingSettings } from './ReadingSettings';
import { ServerSettings } from './ServerSettings';
import { SignatureSettings, type TypedSignatures } from './SignatureSettings';
import { paneLayout } from '../mail/layout';
import { useWidth } from '../mail/useWidth';
import type { AccountDataSource, ByokSource } from './accountData';
import type { NewMailSwitch } from './notificationMode';
import { Row, Section } from './parts';
import type { SenderAliasSource } from './senderAliases';
import type { AccountDisconnector, HistoryChooser, NotificationPreviewSource, TelemetryConsentSource } from './settings';

export type { ReadingOptions } from './ReadingSettings';

export const SETTINGS_PAGES = ['accounts', 'appearance', 'reading', 'signature', 'notifications', 'privacy', 'devices', 'agents', 'server'] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];

const PAGE: Record<SettingsPage, { icon: IconShape; title: MessageKey }> = {
  accounts: { icon: mail, title: 'settings.page.accounts' },
  appearance: { icon: palette, title: 'settings.page.appearance' },
  reading: { icon: bookOpen, title: 'settings.page.reading' },
  signature: { icon: signature, title: 'mail.compose.signature' },
  notifications: { icon: bell, title: 'settings.notifications.title' },
  privacy: { icon: shieldCheck, title: 'settings.page.privacy' },
  devices: { icon: monitorSmartphone, title: 'settings.page.devices' },
  agents: { icon: bot, title: 'settings.developer.title' },
  server: { icon: serverIcon, title: 'settings.server.title' },
};

const ONLY_UNDO: ReadingOptions = { markRead: false, screener: false };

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
  /** P22.07: asks the server for the mail of a wider offline window (`createHistoryChooser`); omitted = only this device changes. */
  history?: HistoryChooser;
  /** This surface's capability flags (`PlatformAdapter.capabilities`); omitted = the delivery mode is not shown. */
  surface?: Pick<PlatformCapabilities, 'webPush' | 'nativePush' | 'tray'>;
  /** Puts a text on the clipboard (PlatformAdapter.copyText); omitted = the text is selected instead. */
  copyText?(text: string): Promise<boolean>;
  /** Notification preview consent (`createNotificationPreviewSource`, P10.13); omitted = the server does not offer it. */
  notifications?: NotificationPreviewSource;
  /** Background push on this device (`createPushRegistrar`, P10.13); omitted or unavailable = no switch. */
  push?: PushSwitch;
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
  /** What the mail does on this device, and its shortcuts; omitted = only the undo delay. */
  reading?: ReadingOptions | undefined;
  /** Working hours (P12.04); omitted = no such setting. */
  hours?: Pick<RemindersSource, 'workingHours' | 'setWorkingHours'> | undefined;
  /** P22.07: where the appearance is kept; omitted or null = nowhere (a public computer). */
  appearance?: AppearanceStorage;
  /** The page to open (default: the accounts), and the one the user chose. */
  page?: SettingsPage;
  onPage?(page: SettingsPage): void;
  /** Signatures typed and not saved when Settings was left, and told of every change (P22.19); omitted = they go with Settings. */
  signatures?: TypedSignatures;
  onSignatures?(change: (s: TypedSignatures) => TypedSignatures): void;
  /** Agent requests that wait for the member; null = not known. */
  waiting?: number | null;
  /** Told how many wait whenever the queue was read or decided. */
  onWaiting?(count: number): void;
  /** Agent send requests that wait for the member (P14.03, I-08); omitted = no such section. */
  approvals?: ApprovalQueueProps | undefined;
  /** Back to the mail (P22.02). */
  onBack?(): void;
  onSignOut?(): void;
  /** Connects one more mailbox. */
  onAddAccount?(): void;
}

export function Settings(props: SettingsProps) {
  const t = useT();
  const { store, labels, onChanged, refreshKey, onPage } = props;
  const [data, setData] = useState<AccountsData | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [chosen, setChosen] = useState<SettingsPage>(props.page ?? 'accounts');
  const [account, setAccount] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const [signatures, setSignatures] = useState<TypedSignatures>(props.signatures ?? {});
  // P22.08: a phone shows the list of pages first, then one page alone
  const phone = paneLayout(useWidth()) === 'one';
  const [stage, setStage] = useState<'nav' | 'section'>('nav');
  const menu = useRef<HTMLElement>(null);
  const [left, setLeft] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    void Promise.all([store.call('listAccounts'), store.call('listOfflineScopes'), store.call('listSyncHealth')]).then(([accounts, scopes, synced]) => {
      if (!live) return;
      setData({ accounts, scopes, synced });
      setLoadFailed(false);
    }, () => live && setLoadFailed(true));
    return () => {
      live = false;
    };
  }, [store, reload, refreshKey]);
  // The page that comes starts at its top and takes the focus; the one that is there first gets it from the shell.
  useEffect(() => {
    if (turn === 0) return;
    if (content.current) content.current.scrollTop = 0;
    heading.current?.focus();
  }, [turn]);
  useEffect(() => {
    if (left > 0) menu.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
  }, [left]);

  const changed = useCallback(() => {
    setReload((n) => n + 1);
    onChanged?.();
  }, [onChanged]);
  const accounts = data?.accounts ?? [];
  const label = (id: string) => labels?.get(id) ?? accounts.find((a) => a.accountId === id)?.providerPreset ?? id;
  const there = (p: SettingsPage) => (p === 'devices' ? props.security !== undefined : p === 'agents' ? props.approvals !== undefined || props.developer !== undefined : true);
  const pages = SETTINGS_PAGES.filter(there);
  const page = there(chosen) ? chosen : 'accounts';
  const go = (to: SettingsPage) => {
    setChosen(to);
    setAccount(null);
    setStage('section');
    setTurn((n) => n + 1);
    onPage?.(to);
  };
  const waiting = props.waiting ?? 0;
  const toPages = () => {
    setStage('nav');
    setLeft((n) => n + 1);
  };
  useBack(phone && stage === 'section', toPages);
  useBack(account !== null, () => setAccount(null));

  return (
    <div className="settings" data-stage={stage}>
      {phone && stage === 'section' ? null : <nav className="settings-nav" aria-label={t('settings.nav')} ref={menu}>
        {phone ? <h1 id="settings-title" className="visually-hidden" tabIndex={-1}>{t('shell.openSettings')}</h1> : null}
        {props.onBack ? <button type="button" className="btn btn-quiet" data-action="settings-back" onClick={props.onBack}><Icon of={arrowLeft} />{t('shell.backToMail')}</button> : null}
        <ul className="tree-items">
          {pages.map((p) => (
            <li key={p}>
              <button type="button" className="tree-item" data-settings-page={p} {...(p === page ? { 'aria-current': 'page' as const } : {})} onClick={() => go(p)}>
                <Icon of={PAGE[p].icon} />
                <span className="tree-name">{t(PAGE[p].title)}</span>
                {p === 'agents' && waiting > 0 ? (
                  <><span className="tree-count" data-count={waiting} aria-hidden="true">{waiting}</span><span className="visually-hidden">{t('approvals.pendingCount', { count: waiting })}</span></>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
        <span className="spacer" />
        {props.onSignOut ? <button type="button" className="btn btn-quiet" data-action="sign-out" onClick={props.onSignOut}><Icon of={logOut} />{t('session.signOut')}</button> : null}
      </nav>}
      {phone && stage === 'nav' ? null : <div className="settings-content" ref={content}>
        {phone ? (
          <button type="button" className="btn btn-quiet settings-up" data-action="settings-pages" onClick={toPages}><Icon of={arrowLeft} />{t('shell.backToSettings')}</button>
        ) : null}
        <div className="settings-page" data-page={page} role="region" aria-labelledby="settings-title">
          <h1 id="settings-title" tabIndex={-1} ref={heading}>{t(PAGE[page].title)}</h1>
          {page === 'accounts' ? (
            <AccountSettings store={store} data={data} loadFailed={loadFailed} label={label} open={account} onOpen={setAccount} disconnect={props.disconnect}
              history={props.history} senders={props.senders} onAddAccount={props.onAddAccount} now={props.now} onChanged={changed} />
          ) : page === 'appearance' ? <AppearanceSettings storage={props.appearance ?? null} />
            : page === 'reading' ? <ReadingSettings store={store} {...(props.reading ?? ONLY_UNDO)} onChanged={onChanged} />
              : page === 'signature' ? (data ? <SignatureSettings store={store} accounts={accounts} label={label} typed={signatures} onTyped={(change) => {
                setSignatures(change);
                props.onSignatures?.(change);
              }} /> : null)
                : page === 'notifications' ? <NotificationSettings server={props.server} surface={props.surface} previews={props.notifications} push={props.push} newMail={props.newMail} hours={props.hours} />
                  : page === 'privacy' ? <PrivacyPage {...props} />
                    : page === 'devices' ? (props.security ? <div data-section="devices"><DeviceSecurity {...props.security} /></div> : null)
                      : page === 'agents' ? <AgentPage {...props} accounts={accounts.map((a) => ({ id: a.accountId, label: label(a.accountId) }))} />
                        : <ServerPage {...props} mailboxes={data ? accounts.length : null} />}
        </div>
      </div>}
    </div>
  );
}

function PrivacyPage(props: SettingsProps) {
  const t = useT();
  const ai = offers(props.server, 'ai');
  return (
    <>
      <Section id="privacy" title={t('settings.privacy.title')}>
        <div className="settings-rows">
          <Row title={t('settings.privacy.images')} hint={t('settings.privacy.remoteImages')} />
          <Row title={t('settings.privacy.training')} hint={t('settings.privacy.noTraining')} />
          {props.telemetry ? <TelemetrySettings source={props.telemetry} /> : null}
        </div>
      </Section>
      <Section id="ai" title={t('settings.ai.title')}>
        {ai ? <AiSettings source={props.ai} byok={props.byok} /> : <AiNotOffered source={props.ai} byok={props.byok} />}
      </Section>
      {props.accountData ? (
        <Section id="data" title={t('settings.data.title')}>
          <AccountData source={props.accountData} {...(props.saveFile ? { save: props.saveFile } : {})} {...(props.onAccountDeleted ? { onDeleted: props.onAccountDeleted } : {})} />
        </Section>
      ) : null}
    </>
  );
}

function AgentPage(props: Omit<SettingsProps, 'accounts'> & { accounts: readonly { id: string; label: string }[] }) {
  const t = useT();
  return (
    <>
      {props.approvals ? <div data-section="approvals"><ApprovalQueue {...props.approvals} {...(props.onWaiting ? { onWaiting: props.onWaiting } : {})} /></div> : null}
      {props.developer ? (
        <Section id="developer" title={t('settings.developer.tools')}>
          <DeveloperSettings source={props.developer} server={props.server} accounts={props.accounts} {...(props.now ? { now: props.now } : {})} {...(props.copyText ? { copyText: props.copyText } : {})} />
        </Section>
      ) : null}
    </>
  );
}

function ServerPage(props: SettingsProps & { mailboxes: number | null }) {
  const t = useT();
  const classification = offers(props.server, 'classification');
  return (
    <>
      <Section id="server" title={t('settings.server.current')}>
        <ServerSettings server={props.server} checkServer={props.checkServer} onSwitchServer={props.onSwitchServer} />
        {classification ? null : <p className="settings-text" data-classification="off">{t('settings.sorting.off')}</p>}
      </Section>
      {props.plan ? <PlanPanel source={props.plan} classification={classification} ai={offers(props.server, 'ai')} {...(props.mailboxes === null ? {} : { mailboxCount: props.mailboxes })} /> : null}
    </>
  );
}

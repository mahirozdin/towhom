// SPDX-License-Identifier: AGPL-3.0-only
// The signed-in app's mail area (P10.14, P10 review r1): once the session's local store is open (the mail runtimes,
// src/app/mailRuntimes.ts) the signed-in view hands two of its screens to it (P22.02, `shell`):
//   - mail: the mail workspace (P11.02) with the Screener (P10.06, `screener`) and the action views (P10.07,
//     `actionViews`: Action Required, Awaiting Reply, Possibly missed with their one-action correction); in its place the
//     custom boxes (P10.05, UX-07) while they are open from the mail tree's Library group (P10.11);
//   - settings (P12.13, ADR-0020): the Settings screen (UX-12) over the same store, with the production sources the app
//     hands in (`settings`), the device list and the approval queue; without them there is no way to Settings.
// Behind another screen the workspace stays with its state (React `<Activity>`): the open message, the ticks, the search and
// the rows are there on the way back, while its effects are off, so no key, timer or request of it runs. Only the composer
// is closed before (MailWorkspace `leaveTo`).
// P22.02: beside them, on every screen, the notices say what became of an action and what becomes of a send (P21.06), and
// ask once about notifications; what can still be undone is kept here for them.
// The app builds the production sources over the session's backend client, acting in the organization the store was
// opened for (src/app/mailArea.tsx, loaded on demand: entry bundle budget, blueprint §16.1). Every decision here is
// view state at the backend and in the store: nothing moves, deletes or flags mail at the provider (I-07).
import { Activity, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useBack } from '../../design/back';
import { Icon } from '../../design/Icon';
import { arrowLeft } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import { OpenDraftsContext } from '../../composer/openDrafts';
import type { WorkspaceCommands } from '../commands/useWorkspaceCommands';
import type { BodySource, MailStoreCaller } from '../../store/mailbox';
import type { SmartBoxSource } from '../../sync/smartBoxes';
import type { UserFolderSource } from '../../sync/userFolders';
import { RemainingBoxes, useRemainingBoxes } from '../boxes/RemainingBoxes';
import { SmartBoxes } from '../boxes/SmartBoxes';
import { useFolderRefusals } from '../folders/refusals';
import type { WorkspaceReminders } from '../reminders/Reminders';
import { useMailboxAddresses } from '../mailboxes/mailboxAddresses';
import { Settings, type SettingsPage, type SettingsProps } from '../settings/Settings';
import type { TypedSignatures } from '../settings/SignatureSettings';
import { useWaitingApprovals } from '../approvals/useWaitingApprovals';
import { absentCommands } from '../commands/shortcuts';
import { Notices } from '../shell/Notices';
import { NotifyPrompt, type NotifyQuestion } from '../shell/NotifyPrompt';
import type { Shell } from '../shell/shell';
import { useMailNotices } from '../shell/useMailNotices';
import type { SenderChoices } from '../settings/senderAliases';
import type { AttachmentServices } from './attachmentFiles';
import { mailboxLabels } from './ImportantInbox';
import type { RemoteContentSources } from './MessageReader';
import type { AttachmentLister } from './replyContext';
import { OutgoingBar } from './OutgoingBar';
import { MailWorkspace, type MailWorkspaceProps, type WorkspaceActions, type WorkspaceActionViews, type WorkspaceArrivals, type WorkspaceHealth, type WorkspaceScreener, type WorkspaceSearch } from './MailWorkspace';

export interface SignedInMailProps {
  /** Which screen shows, and the ways to another one (P22.02). */
  shell: Shell;
  /** The session's open local store. */
  store: MailStoreCaller;
  /** Message bodies through the backend (`createBodySource`). */
  bodySource: BodySource;
  /** P21.11: the server sorts mail (its `classification` flag); without it nothing here promises that (ADR-0030). */
  classification: boolean;
  /** The attachments of one message through the backend (`createAttachmentLister`), for a forward. */
  listAttachments?: AttachmentLister;
  /** P21.04: attachment bytes through the backend and the surface's save dialog; omitted = unavailable. */
  attachmentFiles?: AttachmentServices;
  /** P21.04: remote images and unsubscribe through the backend; omitted = unavailable. */
  remoteContent?: RemoteContentSources;
  /** Bumped by the mail runtimes whenever a run changed what the lists show. */
  refreshKey?: number;
  /** P20.05: runs the mail runtimes now (a Send was queued, a draft deleted), or that mailbox's. */
  kick?(accountId?: string): void;
  /** P20.08: told which messages are on screen, the open one first. */
  onVisible?(messageIds: readonly string[]): void;
  /** P21.02: mail actions (archive, delete, move, star, read, undo); omitted = read-only views. */
  actions?: WorkspaceActions;
  /** P21.10: the command palette, shortcuts and row swipes for this surface's keyboard; omitted = none of them. */
  commands?: WorkspaceCommands;
  /** P21.02: the sync health line (mail runtimes, storage status); omitted = not shown. */
  health?: WorkspaceHealth;
  /** P21.03: search over the lists (server search, headers of results not on this device); omitted = no search form. */
  search?: WorkspaceSearch;
  /** Screener decisions (`createScreenerDecider`). */
  screener: WorkspaceScreener;
  /** Action view corrections (`createTaskCorrector`); omitted = no action views (the server does not sort mail). */
  actionViews?: WorkspaceActionViews;
  /** Custom boxes (`createSmartBoxSource`). */
  smartBoxes: SmartBoxSource;
  /** P25.07: the user's own folders (`createUserFolderSource`); omitted = the server keeps none. */
  userFolders?: UserFolderSource;
  /** P12.10: snooze, follow-up, scheduled sends and working hours (`createRemindersSource`); omitted = none. */
  reminders?: WorkspaceReminders;
  /** P12.21: the composer's From choices (`createSenderAliasSource`); omitted = From is the account's own address. */
  senders?: SenderChoices;
  /** P21.05: the composer saves by itself, also to the provider's Drafts; omitted = only "Save draft". */
  drafts?: NonNullable<MailWorkspaceProps['drafts']>;
  /** P21.09: new mail notifications: a click shows the Mail section and opens the message. */
  arrivals?: WorkspaceArrivals;
  /** P22.02: ask about notifications now (new mail came and something would announce it here); omitted = no question. */
  notifyQuestion?: NotifyQuestion;
  /** P12.13: the Settings screen's sources and callbacks (everything but the store); omitted = no Settings entry. */
  settings?: Omit<SettingsProps, 'store' | 'labels'>;
}

/** P10.11: the mail tree's Library group: Drafts (P21.05, shown by the workspace) and the Custom boxes section. */
const LIBRARY = ['drafts', 'boxes'] as const;
const WITHOUT_BOXES = ['drafts'] as const;

export function SignedInMail({ shell, store, bodySource, classification, listAttachments, attachmentFiles, remoteContent, refreshKey, kick, onVisible, actions, commands, health, search, screener, actionViews, smartBoxes, userFolders, reminders, senders, drafts, arrivals, notifyQuestion, settings }: SignedInMailProps) {
  const t = useT();
  const { screen, show, signOut, lockChanged } = shell;
  const [boxesOpen, setBoxesOpen] = useState(false);
  const section = screen === 'mail' && boxesOpen ? 'boxes' : screen;
  const showMail = useCallback(() => {
    setBoxesOpen(false);
    show('mail');
  }, [show]);
  useBack(boxesOpen, showMail);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [list, setList] = useState<'unsent' | 'scheduled' | null>(null);
  const openInMail = useCallback((id: string) => {
    setDraftId(id);
    showMail();
  }, [showMail]);
  const showList = useCallback((name: 'unsent' | 'scheduled') => {
    setList(name);
    showMail();
  }, [showMail]);
  const showUnsent = useCallback(() => showList('unsent'), [showList]);
  const showScheduled = useCallback(() => showList('scheduled'), [showList]);
  // Without a decision model only boxes from before are here, to be deleted; the section stays until the user leaves it.
  const remaining = useRemainingBoxes(smartBoxes, !classification, refreshKey);
  const hasBoxes = classification || (remaining.boxes?.length ?? 0) > 0;
  const wanted = arrivals?.wanted ?? null;
  const [asked, setAsked] = useState(wanted);
  if (wanted !== asked) {
    setAsked(wanted);
    if (wanted) setBoxesOpen(false);
  }
  useEffect(() => {
    if (wanted) show('mail');
  }, [wanted, show]);
  // P21.12: a mailbox has the same name in every section
  const { accounts, addresses } = useMailboxAddresses(store, senders, refreshKey);
  const labels = useMemo(() => mailboxLabels(accounts, t, addresses), [accounts, t, addresses]);
  const reopen = useMemo(() => ({ draftId, list, done: () => {
    setDraftId(null);
    setList(null);
  } }), [draftId, list]);
  const openDrafts = useContext(OpenDraftsContext);
  const notices = useMailNotices({ store, openDrafts, onQueued: actions?.onQueued });
  useFolderRefusals(userFolders, notices.folderTold);
  const openBoxes = useCallback(() => setBoxesOpen(true), []);
  const library = useMemo(() => ({ entries: hasBoxes ? LIBRARY : WITHOUT_BOXES, open: openBoxes }), [hasBoxes, openBoxes]);
  const openSettings = useCallback(() => show('settings'), [show]);
  // the page stays chosen while the app is open
  const [page, setPage] = useState<SettingsPage>('accounts');
  const [signatures, setSignatures] = useState<TypedSignatures>({});
  const [waiting, setWaiting] = useWaitingApprovals(settings?.approvals?.approvals, settings?.approvals?.now);
  const devices = settings?.security;
  const security = useMemo(() => devices && ({ ...devices, onLockChanged: lockChanged }), [devices, lockChanged]);
  // The screen that comes gets the focus; the workspace takes it back itself.
  useEffect(() => {
    if (section === 'settings') {
      if (!document.activeElement?.closest('.settings')) document.getElementById('settings-title')?.focus();
    }
    else if (section === 'boxes') document.querySelector<HTMLElement>('[data-action="boxes-back"]')?.focus();
  }, [section]);
  return (
    <div className="signed-in-mail" data-mail-section={section}>
      <Activity mode={section === 'mail' ? 'visible' : 'hidden'}>
        <MailWorkspace
          store={store}
          bodySource={bodySource}
          {...(listAttachments ? { listAttachments } : {})}
          {...(attachmentFiles ? { attachmentFiles } : {})}
          {...(remoteContent ? { remoteContent } : {})}
          screener={screener}
          classification={classification}
          {...(actionViews ? { actionViews } : {})}
          library={library}
          notices={notices}
          {...(shell.stood ? { stood: shell.stood } : {})}
          {...(shell.inbox === undefined ? {} : { inboxTurn: shell.inbox })}
          {...(settings ? { onSettings: openSettings, waiting } : {})}
          {...(reminders ? { reminders } : {})}
          {...(userFolders ? { userFolders } : {})}
          {...(senders ? { senders } : {})}
          addresses={addresses}
          {...(drafts ? { drafts } : {})}
          reopen={reopen}
          {...(arrivals ? { arrivals } : {})}
          {...(refreshKey === undefined ? {} : { refreshKey })}
          {...(kick ? { kick } : {})}
          {...(onVisible ? { onVisible } : {})}
          {...(actions ? { actions } : {})}
          {...(commands ? { commands } : {})}
          {...(health ? { health } : {})}
          {...(search ? { search } : {})}
        />
      </Activity>
      {section === 'settings' && settings ? (
        <div className="settings-screen">
          <Settings store={store} labels={labels} {...settings} {...(security ? { security } : {})} {...(refreshKey === undefined ? {} : { refreshKey })}
            reading={{ markRead: actions !== undefined, screener: screener !== undefined, commands, absent: absentCommands(classification, userFolders !== undefined) }}
            {...(reminders ? { hours: reminders.source } : {})} page={page} onPage={setPage} signatures={signatures} onSignatures={setSignatures} waiting={waiting} onWaiting={setWaiting}
            onBack={showMail} onSignOut={signOut} {...(shell.addAccount ? { onAddAccount: shell.addAccount } : {})} />
        </div>
      ) : null}
      {section === 'boxes' ? (
        <div className="boxes-screen">
          <header className="screen-head">
            <button type="button" className="btn btn-quiet" data-action="boxes-back" onClick={showMail}><Icon of={arrowLeft} />{t('shell.backToMail')}</button>
          </header>
          {classification ? <SmartBoxes source={smartBoxes} store={store} /> : <RemainingBoxes {...remaining} />}
        </div>
      ) : null}
      <Notices notices={notices} closeAfterMs={actions?.noticeMs} onScheduled={showScheduled} onDraft={openInMail}
        outgoing={(onShown) => <OutgoingBar store={store} onOpen={openInMail} onUnsent={showUnsent} onShown={onShown} {...(refreshKey === undefined ? {} : { refreshKey })} {...(kick ? { kick } : {})} />}
        prompt={notifyQuestion ? <NotifyPrompt store={store} question={notifyQuestion} /> : null} />
    </div>
  );
}

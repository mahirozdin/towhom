// SPDX-License-Identifier: AGPL-3.0-only
// The signed-in app's mail area (P10.14, P10 review r1): once the session's local store is open (the mail runtimes,
// src/app/mailRuntimes.ts) the signed-in view shows a section switch between
//   - Mail: the mail workspace (P11.02) with the Screener (P10.06, `screener`) and the action views (P10.07,
//     `actionViews`: Action Required, Awaiting Reply, Possibly missed with their one-action correction);
//   - Custom boxes: the smart boxes screen (P10.05, UX-07), also opened from the mail tree's Library group (P10.11);
//   - Settings (P12.13, ADR-0020): the Settings screen (UX-12) over the same store, with the production sources the
//     app hands in (`settings`); without them there is no Settings entry.
// P21.06: above the sections the outgoing bar says what becomes of a send, in every section.
// The app builds the production sources over the session's backend client, acting in the organization the store was
// opened for (src/app/mailArea.tsx, loaded on demand: entry bundle budget, blueprint §16.1). Every decision here is
// view state at the backend and in the store: nothing moves, deletes or flags mail at the provider (I-07).
import { useCallback, useMemo, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { WorkspaceCommands } from '../commands/useWorkspaceCommands';
import type { BodySource, MailStoreCaller } from '../../store/mailbox';
import type { SmartBoxSource } from '../../sync/smartBoxes';
import { RemainingBoxes, useRemainingBoxes } from '../boxes/RemainingBoxes';
import { SmartBoxes } from '../boxes/SmartBoxes';
import type { WorkspaceReminders } from '../reminders/Reminders';
import { useMailboxAddresses } from '../mailboxes/mailboxAddresses';
import { Settings, type SettingsProps } from '../settings/Settings';
import type { SenderChoices } from '../settings/senderAliases';
import type { AttachmentServices } from './attachmentFiles';
import { mailboxLabels } from './ImportantInbox';
import type { RemoteContentSources } from './MessageReader';
import type { AttachmentLister } from './replyContext';
import { OutgoingBar } from './OutgoingBar';
import { MailWorkspace, type MailWorkspaceProps, type WorkspaceActions, type WorkspaceActionViews, type WorkspaceArrivals, type WorkspaceHealth, type WorkspaceScreener, type WorkspaceSearch } from './MailWorkspace';

export interface SignedInMailProps {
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
  /** P12.10: snooze, follow-up, scheduled sends and working hours (`createRemindersSource`); omitted = none. */
  reminders?: WorkspaceReminders;
  /** P12.21: the composer's From choices (`createSenderAliasSource`); omitted = From is the account's own address. */
  senders?: SenderChoices;
  /** P21.05: the composer saves by itself, also to the provider's Drafts; omitted = only "Save draft". */
  drafts?: NonNullable<MailWorkspaceProps['drafts']>;
  /** P21.09: new mail notifications: a click shows the Mail section and opens the message. */
  arrivals?: WorkspaceArrivals;
  /** P12.13: the Settings screen's sources and callbacks (everything but the store); omitted = no Settings entry. */
  settings?: Omit<SettingsProps, 'store' | 'labels'>;
}

type Section = 'mail' | 'boxes' | 'settings';

/** P10.11: the mail tree's Library group: Drafts (P21.05, shown by the workspace) and the Custom boxes section. */
const LIBRARY = ['drafts', 'boxes'] as const;
const WITHOUT_BOXES = ['drafts'] as const;

export function SignedInMail({ store, bodySource, classification, listAttachments, attachmentFiles, remoteContent, refreshKey, kick, onVisible, actions, commands, health, search, screener, actionViews, smartBoxes, reminders, senders, drafts, arrivals, settings }: SignedInMailProps) {
  const t = useT();
  const [section, setSection] = useState<Section>('mail');
  const [draftId, setDraftId] = useState<string | null>(null);
  const openInMail = useCallback((id: string) => {
    setDraftId(id);
    setSection('mail');
  }, []);
  // Without a decision model only boxes from before are here, to be deleted; the section stays until the user leaves it.
  const remaining = useRemainingBoxes(smartBoxes, !classification, refreshKey);
  const hasBoxes = classification || (remaining.boxes?.length ?? 0) > 0;
  const wanted = arrivals?.wanted ?? null;
  const [asked, setAsked] = useState(wanted);
  if (wanted !== asked) {
    setAsked(wanted);
    if (wanted) setSection('mail');
  }
  // P21.12: a mailbox has the same name in every section
  const { accounts, addresses } = useMailboxAddresses(store, senders, refreshKey);
  const labels = useMemo(() => mailboxLabels(accounts, t, addresses), [accounts, t, addresses]);
  const reopen = useMemo(() => ({ draftId, done: () => setDraftId(null) }), [draftId]);
  return (
    <div className="signed-in-mail" data-mail-section={section}>
      <nav className="mail-sections" aria-label={t('session.nav.label')}>
        <button type="button" aria-pressed={section === 'mail'} onClick={() => setSection('mail')}>{t('session.nav.mail')}</button>
        {hasBoxes || section === 'boxes' ? (
          <button type="button" aria-pressed={section === 'boxes'} onClick={() => setSection('boxes')}>{t('session.nav.boxes')}</button>
        ) : null}
        {settings ? (
          <button type="button" aria-pressed={section === 'settings'} onClick={() => setSection('settings')}>{t('session.nav.settings')}</button>
        ) : null}
      </nav>
      <OutgoingBar store={store} onOpen={openInMail} {...(refreshKey === undefined ? {} : { refreshKey })} {...(kick ? { kick } : {})} />
      {section === 'mail' ? (
        <MailWorkspace
          store={store}
          bodySource={bodySource}
          {...(listAttachments ? { listAttachments } : {})}
          {...(attachmentFiles ? { attachmentFiles } : {})}
          {...(remoteContent ? { remoteContent } : {})}
          screener={screener}
          classification={classification}
          {...(actionViews ? { actionViews } : {})}
          library={{ entries: hasBoxes ? LIBRARY : WITHOUT_BOXES, open: () => setSection('boxes') }}
          {...(reminders ? { reminders } : {})}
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
      ) : section === 'settings' && settings ? (
        <Settings store={store} labels={labels} {...settings} {...(refreshKey === undefined ? {} : { refreshKey })} />
      ) : !classification ? (
        <RemainingBoxes {...remaining} />
      ) : (
        <SmartBoxes source={smartBoxes} store={store} />
      )}
    </div>
  );
}

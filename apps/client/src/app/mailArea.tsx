// SPDX-License-Identifier: AGPL-3.0-only
// The signed-in app's mail area with its production sources (P10.14): the session's backend client builds the body
// source, the Screener decider, the task corrector and the custom box source, all acting in the organization the
// session's store was opened for; SignedInMail (features/mail) shows them. The app loads this module as its own chunk
// once the store is open, so the workspace stays out of the entry bundle (budget, blueprint §16.1).
// P12.10: the reminders source (`createRemindersSource`: snooze, follow-up, scheduled sends, working hours) with
// `pushAvailable` from the surface's and the server's capabilities (src/sync/push.ts), so the workspace shows the
// Snoozed / Scheduled / Follow-ups panel and the composer's Send later.
// P12.13 (ADR-0020, ADR-0022): with `settings` the area offers the Settings screen over the same store with every
// production source in the same organization — mailbox Disconnect, notification preview consent and background push
// on this device, AI consent and models, the member's own keys, agent access, the member's data and the plan; the
// server check / switch and the sign-out after an account deletion come from the session (src/app/App.tsx).
// P21.02: `actions` (archive, delete, move, star, read, undo): once queued, the mailbox's runtime sends them at once.
// P21.04: `surface` is this surface's one adapter for the area: push, Settings and saving an attachment. Attachment bytes,
// remote images and unsubscribe come through the backend only (I-03).
// P21.07: the sender addresses are read once per mailbox for the composer, and its own address is kept for offline use
// (src/sync/accountIdentity.ts); a change made in Settings is seen by the next composer.
// P21.03: `search`: the server search and the headers of a result this device does not hold.
// P21.05: `drafts`: the composer saves by itself, on this device and through the backend's draft endpoints.
// P21.09: `arrivals`: a clicked new-mail notification opens its message; Settings gets this device's switch for them.
// P22.02: `shell`: the screens; Settings has the device list and the approval queue.
// P21.10: `commands`: the palette and the shortcuts, written and read for this surface's keyboard.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ApiClient } from '../generated/api';
import { useT } from '../i18n/I18nProvider';
import { mailCss } from '../design/css/mail';
import { installStyles } from '../design/install';
import type { WorkspaceCommands } from '../features/commands/useWorkspaceCommands';
import type { WorkspaceActions, WorkspaceArrivals, WorkspaceHealth } from '../features/mail/MailWorkspace';
import { SignedInMail } from '../features/mail/SignedInMail';
import { createDeveloperSource } from '../features/developer/developerSettings';
import { createPlanSource } from '../features/plan/planPanel';
import { NEW_MAIL_SETTING, NOTIFY_ASKED_SETTING, type NewMailSwitch, announcesNewMail } from '../features/settings/notificationMode';
import type { SettingsProps } from '../features/settings/Settings';
import { createAccountDataSource, createByokSource } from '../features/settings/accountData';
import { createSenderAliasSource } from '../features/settings/senderAliases';
import { createAccountDisconnector, createHistoryChooser, createTelemetryConsentSource } from '../features/settings/settings';
import type { NotifyQuestion } from '../features/shell/NotifyPrompt';
import type { Shell } from '../features/shell/shell';
import type { MailStoreCaller } from '../store/mailbox';
import type { PlatformAdapter } from '../platform/adapter';
import { type ServerIdentity, offers } from '../session/handshake';
import { webStorage } from '../session/webStorage';
import { createAccountIdentities } from '../sync/accountIdentity';
import { createAiSource } from '../sync/ai';
import { createEnvelopeReader } from '../sync/envelopes';
import { createNotificationPreviewSource, createPushRegistrar, pushAvailable } from '../sync/push';
import type { FolderResults, MailHints } from '../sync/hints';
import { createRemindersSource } from '../sync/reminders';
import { createRemoteImageSource, createUnsubscribeSource } from '../sync/remoteContent';
import { createScreenerDecider } from '../sync/screener';
import { createServerSearchSource } from '../sync/search';
import { createSmartBoxSource } from '../sync/smartBoxes';
import { createAttachmentLister, createAttachmentSource, createBodySource } from '../sync/streams';
import { createTaskCorrector } from '../sync/taskCorrection';
import { createUserFolderSource } from '../sync/userFolders';

/** This profile asked the browser to keep its storage (P25.06). */
const KEEP_ASKED_SETTING = 'storage.keep_asked';

/**
 * Asks the browser once per profile not to clear the store by itself (ADR-0037 measure 5): with folders a cleared store costs
 * minutes, because every message is read and tested again. Whatever it answers, it is not asked twice.
 */
function askToKeepStorage(store: MailStoreCaller, surface: Pick<PlatformAdapter, 'requestPersistentStorage'>): () => void {
  let asked: Promise<unknown> | null = null;
  return () => {
    asked ??= (async () => {
      if (await store.call('getSetting', KEEP_ASKED_SETTING) === true) return;
      await store.call('setSetting', KEEP_ASKED_SETTING, true);
      await surface.requestPersistentStorage();
    })().catch(() => undefined);
  };
}

// Before the area renders: this module is loaded right before it (P22.01).
installStyles('mail', mailCss);

export interface MailAreaProps {
  /** Which screen shows, and the ways to another one (P22.02). */
  shell: Shell;
  /** The session's backend client. */
  api: ApiClient;
  /** The organization the session's store was opened for (`GET /v1/me`). */
  organizationId: string;
  /** The session's open local store. */
  store: MailStoreCaller;
  /** P21.11: what the server says it offers (its latest handshake): without `classification` nothing here sorts mail (ADR-0030). */
  features: ServerIdentity['features'];
  /** Bumped by the mail runtimes whenever a run changed what the lists show. */
  refreshKey: number;
  /** P21.18: what the mail runtimes noticed beside the list (reminders load again on it). */
  hints?: MailHints;
  /** P20.05: runs the mail runtimes now (a Send was queued); P21.02: with an account ID, that mailbox's (a mail action). */
  kick?(accountId?: string): void;
  /** P25.05: sends what the user did with their folders (it was just queued); `now`: also what waits for its next try (P25.08). */
  kickFolders?(now?: boolean): void;
  /** P25.07: what the server did with it. */
  folderResults?: FolderResults;
  /** P20.08: told which messages are on screen, the open one first (their previews are fetched first). */
  onVisible?(messageIds: readonly string[]): void;
  /** P21.02: the mail runtimes and the storage status of this surface, for the sync health line. */
  health: WorkspaceHealth;
  /** P21.09: what a clicked notification opens, and which inbox is on screen. */
  arrivals?: WorkspaceArrivals;
  /** P22.02: new mail came in this session; what the button of the question about notifications does. */
  notifyAsk?: { enable(): Promise<boolean> };
  /** This surface: capability flags, notifications, push for Settings, and the save dialog of an attachment (P21.04). */
  surface: Pick<PlatformAdapter, 'capabilities' | 'subscribePush' | 'unsubscribePush' | 'pushSubscribed' | 'devicePlatform' | 'appleBrowser' | 'saveFile' | 'copyText' | 'requestPersistentStorage' | 'notify' | 'notificationsDenied'>;
  /** P21.05: a public computer: its drafts are gone with the page, and the composer says so. */
  publicComputer?: boolean;
  /** P12.10: what decides whether the server can push to this device; omitted = no push. */
  push?: {
    server: Pick<ServerIdentity, 'webPush' | 'vapidPublicKey'>;
    publicComputer: boolean;
  };
  /** P12.13: what Settings takes from the session; omitted = no Settings entry. */
  settings?: MailAreaSettings;
  /** P12.13: Settings' server switch (sign out here, sign in there); required for the Settings entry. */
  onSwitchServer?: SettingsProps['onSwitchServer'];
  /** P12.13: an account deletion was requested (every session revoked): the app signs out. */
  onAccountDeleted?: SettingsProps['onAccountDeleted'];
}

/** The session's part of Settings (P12.13); the area builds the backend sources itself. */
export interface MailAreaSettings extends Pick<SettingsProps, 'server' | 'checkServer' | 'onChanged' | 'saveFile' | 'security' | 'approvals'> {
  /** This device's ID (the push registration is per device). */
  deviceId: string;
  /** A "public computer" session: never subscribes to push (P12.07). */
  publicComputer: boolean;
  /** Prepares the surface before the first subscription (the web registers its service worker). */
  preparePush?(): Promise<unknown>;
}

export function MailArea({ shell, api, organizationId, store, features, refreshKey, hints, kick, kickFolders, folderResults, onVisible, health, arrivals, notifyAsk, surface, publicComputer = false, push, settings, onSwitchServer, onAccountDeleted }: MailAreaProps) {
  const classification = offers({ features }, 'classification');
  const canPush = push ? pushAvailable(surface, push.server, push.publicComputer) : false;
  const identities = useMemo(() => createAccountIdentities(store, createSenderAliasSource(api, { organizationId })), [store, api, organizationId]);
  // the member comes from onboarding, where a mailbox got its name (P22.36)
  const { inbox } = shell;
  useEffect(() => {
    if (inbox) identities.forget();
  }, [identities, inbox]);
  const sources = useMemo(() => {
    const o = { organizationId };
    return {
      bodySource: createBodySource(api, o),
      listAttachments: createAttachmentLister(api, o),
      attachmentFiles: {
        source: createAttachmentSource(api, o),
        // An opaque type: nothing on the way renders or runs the file.
        save: (name: string, bytes: Uint8Array) => surface.saveFile(name, new Blob([bytes.slice().buffer], { type: 'application/octet-stream' })),
      },
      remoteContent: { images: createRemoteImageSource(api, o), unsubscribe: createUnsubscribeSource(api, o) },
      search: { server: createServerSearchSource(api, o), envelope: createEnvelopeReader(api, o) },
      screener: { decide: createScreenerDecider(api, o) },
      ...(classification ? { actionViews: { correct: createTaskCorrector(api, o) } } : {}),
      smartBoxes: createSmartBoxSource(api, o),
      reminders: { source: createRemindersSource(api, o), pushAvailable: canPush, ...(hints ? { hints } : {}) },
      senders: identities.choices,
      drafts: { api, organizationId, temporary: publicComputer },
    };
  }, [api, organizationId, canPush, surface, publicComputer, identities, classification, hints]);
  const withFolders = offers({ features }, 'user_folders');
  const folders = useMemo(() => (withFolders ? createUserFolderSource(store, () => kickFolders?.(), {
    onRetry: () => kickFolders?.(true), temporary: publicComputer,
    history: (folderId, cursor) => api.listFolderOperations({ organizationId, folderId, ...(cursor === undefined ? {} : { cursor }) }),
    ...(publicComputer ? {} : { onUsed: askToKeepStorage(store, surface) }), ...(folderResults ? { results: folderResults } : {}),
  }) : undefined), [api, organizationId, store, withFolders, kickFolders, publicComputer, surface, folderResults]);
  const actions = useMemo<WorkspaceActions>(() => ({ onQueued: (accountIds) => accountIds.forEach((id) => kick?.(id)) }), [kick]);
  const commands = useMemo<WorkspaceCommands>(() => {
    const device = surface.devicePlatform();
    return device === 'web' && surface.appleBrowser?.() ? { device: 'macos', web: true } : { device };
  }, [surface]);
  const t = useT();
  // P22.02: either answer to the question, and either switch in Settings, is the last word on this device.
  const [notifyAnswered, setNotifyAnswered] = useState(false);
  const answered = useCallback(() => {
    setNotifyAnswered(true);
    void store.call('setSetting', NOTIFY_ASKED_SETTING, true).catch(() => undefined);
  }, [store]);
  const notifyQuestion = useMemo<NotifyQuestion | undefined>(() => {
    // something has to announce mail here: this app on a server that does not sort, or the server's push
    if (!notifyAsk || notifyAnswered || !surface.capabilities.notifications || (classification && !canPush) || surface.notificationsDenied?.()) return undefined;
    return { body: classification ? 'onboarding.first.notifyBody' : 'notify.ask.body', enable: notifyAsk.enable, answered };
  }, [notifyAsk, notifyAnswered, surface, classification, canPush, answered]);
  const newMail = useMemo<NewMailSwitch>(() => ({
    get: async () => (await store.call('getSetting', NEW_MAIL_SETTING)) === true,
    async set(on) {
      answered();
      const now = on && await surface.notify({ title: t('onboarding.first.notifyShown') });
      await store.call('setSetting', NEW_MAIL_SETTING, now);
      return now;
    },
  }), [store, surface, t, answered]);
  const settingsProps = useMemo<Omit<SettingsProps, 'store' | 'labels'> | undefined>(() => {
    if (!settings || !onSwitchServer) return undefined;
    const o = { organizationId };
    const { deviceId, publicComputer: shared, preparePush, ...session } = settings;
    const push = createPushRegistrar({
      api, adapter: surface, server: settings.server, deviceId, publicComputer: shared, organizationId,
      ...(preparePush ? { prepare: preparePush } : {}),
    });
    return {
      ...session,
      onSwitchServer,
      ...(onAccountDeleted ? { onAccountDeleted } : {}),
      surface: surface.capabilities,
      copyText: (text) => surface.copyText(text),
      appearance: shared ? null : webStorage('localStorage') ?? null,
      disconnect: createAccountDisconnector(api, o),
      history: createHistoryChooser(api, o),
      notifications: createNotificationPreviewSource(api, o),
      push: {
        available: push.available,
        active: push.active,
        enable: () => {
          answered();
          return push.enable();
        },
        disable: () => {
          answered();
          return push.disable();
        },
      },
      ...(surface.capabilities.notifications && announcesNewMail(settings.server) ? { newMail } : {}),
      ai: createAiSource(api, o),
      byok: createByokSource(api, o),
      senders: identities.settings,
      developer: createDeveloperSource(api, o),
      accountData: createAccountDataSource(api, o),
      telemetry: createTelemetryConsentSource(api, o),
      plan: createPlanSource(api, organizationId),
    };
  }, [api, organizationId, surface, settings, onSwitchServer, onAccountDeleted, identities, newMail, answered]);
  return <SignedInMail shell={shell} store={store} classification={classification} refreshKey={refreshKey} actions={actions} commands={commands} health={health} {...(kick ? { kick } : {})} {...(onVisible ? { onVisible } : {})} {...(arrivals ? { arrivals } : {})} {...(notifyQuestion ? { notifyQuestion } : {})} {...sources} {...(folders ? { userFolders: folders } : {})} {...(settingsProps ? { settings: settingsProps } : {})} />;
}

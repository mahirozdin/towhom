// SPDX-License-Identifier: AGPL-3.0-only
// Mail runtimes of the shipped app (P8.33, docs/architecture/sync.md "Offline commands"): once a product session
// exists the app opens that session's local store (the organization's profile on the verified server; a "public
// computer" session in memory only, ADR-0022) and starts one MailRuntime per mailbox account found there, with the
// browser's `online` event as the reconnect hint. So a Send pressed offline (a `pending_send` draft in the store) and
// pending outbox actions leave on the first run with a connection — the periodic tick, the `online` event — instead
// of waiting for a harness that only tests construct. The accounts are the store's active (not disabled) mailboxes;
// a local draft always belongs to one of the store's accounts. Every pass first seeds the store from the backend's
// account list (`GET /v1/accounts`, P8 review r1), so a fresh profile — a first sign-in on this device, any sign-in
// after the sign-out wipe — starts syncing the accounts connected elsewhere or just now in onboarding; without a
// connection (or on an older server) the pass goes on with what the store already holds.
// The organization comes from `GET /v1/me`; when that fails (no connection) the bootstrap retries on the next
// `online` event or tick, and every hint and tick also rescans the accounts. `stop()` (unmount, another session)
// stops every runtime, removes the listeners and closes the store; `stop('signOut')` (the user ended the session: a
// sign-out here or from another device, an account deletion; P20.02, never an expired session) instead wipes it — rows purged, profile keys dropped, the file deleted — the
// ADR-0002 sign-out default (P8 review r1).
// P10.13: a push wake-up (the service worker forwards it, `wakeUps`) is one more hint: decoded, deduplicated by event
// ID, then a pass plus a delta run of every account's runtime (the change feed carries the truth, never the push).
// P10.14: `organizationId` names the organization the store was opened for, so the app's mail views act in it.
// P8.35: every persistent profile a session opens is recorded (`profiles`, src/store/knownProfiles.ts); a session that
// never learned its organization (offline after a reload) wipes on sign-out every profile recorded for its server, each
// opened by its stored key, so cached mail and keys never outlive the sign-out. A "public computer" session neither
// records nor wipes persistent profiles.
// P8.36: a profile opened before that record existed is named nowhere, and its file name is a hash, so it cannot be
// tied to a server; the same offline sign-out therefore also wipes every persistent profile on the device that no
// record names (keys dropped, file deleted, `wipeProfiles`) — a recorded profile of another server stays. The local
// store is a rebuildable cache (ADR-0002), so an unrecorded cache of another server is wiped rather than kept; a
// profile of another server still holding a draft, a queued send or an outbox action is kept (P8 review r1: that work
// exists only here). P8.38: every profile is stamped with its server, so an unrecorded profile stamped with this
// server is wiped even with such work; one from before the stamp cannot be tied to a server and is wiped too (KR45).
// P20.05 (ADR-0032): a pass that added, hid or changed an account tells the UI (`onChange`); an account the backend no
// longer lists is hidden with its data kept and its runtime stops. `kick()` (a mailbox connected or disconnected here, a
// queued Send) starts every runtime and one account pass at once. `stop()` lets the envelope fills end before the store
// closes.
// P20.03 (ADR-0029): a restored session names its organization itself (`organizationId`): its store opens and the stored
// accounts run without waiting for the network; `GET /v1/me` confirms it in the background, and when the server names
// another organization that profile is closed (kept) and the other one opened.
// P21.09: with `live` one socket per session (src/sync/live.ts) says which mailbox changed: its runtime runs at once. The
// periodic runs stay as the fallback. With `newMail` what a run brought into an inbox is announced (src/app/newMail.ts).
// P25.05: the queue of the user's own folders belongs to the user, not to a mailbox: one dispatcher per open profile runs with
// every pass, on `online`, when a feed says the folders changed and after something was queued (`kickFolders`). A server that
// does not name `user_folders` gets no request, and the store is told, so that folders kept from before hold nothing out of Primary.
// P25.06: one scanner per open profile tests the mail against the filters of these folders (src/sync/folderScan.ts): after every
// change of the mail, the folders or a filter.
// P26.21: `retryNow` is the button "Retry now": the same as a connection that came back, for a surface that did not say so.
// P20.18: a wipe is marked in the record first (`KnownProfiles.mark`) and only its success forgets the profile. A marked
// profile is wiped before it is opened; `finishWipes` wipes all of them (at the app's start, and when a session ended
// before this module was loaded).
import type { AccountSummary, ApiClient } from '../generated/api';
import { offers, profileFor, type ServerIdentity } from '../session/handshake';
import { openSessionStore, type LocalStoreClient } from '../store/client';
import { type LocalProfile, profileKey } from '../store/profile';
import { type KnownProfiles, markWipe } from '../store/knownProfiles';
import type { MailboxAccount } from '../store/importance';
import { BLOCKING_STATES } from '../store/outboxApply';
import type { QueuedFolderOp } from '../store/userFolders';
import type { OpenDrafts } from '../composer/openDrafts';
import { onlyOnThisDevice } from '../store/drafts';
import { type DraftCopyStore, withoutCopy } from '../features/mail/draftCopies';
import type { DraftApi } from '../sync/drafts';
import type { EnvelopeApi } from '../sync/envelopes';
import type { SyncApi } from '../sync/engine';
import type { BodySource, MailStoreCaller } from '../store/mailbox';
import { LiveChannel, type LiveOptions } from '../sync/live';
import type { MailHint } from '../sync/hints';
import type { OutboxApi } from '../sync/outbox';
import { FolderOpDispatcher, type FolderOpResult, type UserFolderApi } from '../sync/userFolders';
import { FolderScanner } from '../sync/folderScan';
import { createWakeUpHandler, parseWakeUp, type WakeUpSource } from '../sync/push';
import { type NewMailHost, NewMailNotifier, type NewMailStore } from './newMail';
import { NEW_MAIL_SETTING } from '../features/settings/notificationMode';
import { type ConnectivityEvents, MailRuntime, type MailRuntimeOptions, type RuntimeStoreCaller } from '../sync/runtime';

/** The store the app's runtimes use (the store Worker client, or a test double). */
export type MailRuntimeStore = Pick<LocalStoreClient, 'open' | 'close' | 'signOut'> & Partial<Pick<LocalStoreClient, 'wipeProfiles'>> & RuntimeStoreCaller & NewMailStore & DraftCopyStore & {
  call(method: 'listAccounts'): Promise<MailboxAccount[]>;
  call(method: 'applyAccountList', accounts: readonly AccountSummary[]): Promise<boolean>;
  call(method: 'listFolderOps'): Promise<QueuedFolderOp[]>;
};

export type MailRuntimeApi = SyncApi & OutboxApi & DraftApi & EnvelopeApi & Pick<ApiClient, 'getMe' | 'listAccounts'> & Partial<Pick<ApiClient, 'deleteDraft' | 'getNotificationPreviews'> & UserFolderApi>;

export interface MailRuntimesOptions {
  api: MailRuntimeApi;
  store: MailRuntimeStore;
  server: ServerIdentity;
  publicComputer: boolean;
  /** P21.05: the page's open composers: the runtimes save the drafts that none of them holds. */
  openDrafts?: OpenDrafts;
  /** Connectivity hints (`window` in the app). */
  connectivity?: ConnectivityEvents;
  /** The session whose token every request carries (P26.21): `retryNow` ends the pause of its refresh. */
  session?: { retryNow(): Promise<void> };
  /** The live channel's connection (P21.09); omitted = the periodic runs alone. */
  live?: Pick<LiveOptions, 'endpoint' | 'token' | 'webSocket' | 'page'>;
  /** Announces new mail while the app is open (P21.09); omitted = nothing is announced. */
  newMail?: NewMailHost;
  /** Push wake-ups of this device (the platform adapter, P10.13). */
  wakeUps?: WakeUpSource;
  /** Run period of each runtime and of the bootstrap retry (default 30 s). */
  intervalMs?: number;
  timers?: MailRuntimeOptions['timers'];
  /** Called after a run or an account pass changed what the user sees. */
  onChange?(): void;
  /** P25.05: whether the server keeps folders, by its latest handshake; omitted = as `server` says. */
  userFolders?(): boolean;
  /** P25.05: what the server did with an operation on the user's folders. */
  onFolderResult?(result: FolderOpResult): void;
  /** P21.18: what concerns the views beside the list (src/sync/hints.ts). */
  onHint?(hint: MailHint): void;
  /** The device's record of persistent profiles (P8.35; the app: `localStorage`). Without it only an opened or known profile is wiped. */
  profiles?: KnownProfiles;
  /** The organization the session record names (P20.03): opened at once, verified later. */
  organizationId?: string;
  /**
   * The profile the mail views may use: called once its store is open and its accounts run, and with null when it is
   * closed because the server named another organization.
   */
  onProfile?(organizationId: string | null): void;
  /** P21.02: the runtimes of the session, whenever a mailbox got one or lost it (the sync health view). */
  onRuntimes?(runtimes: readonly MailRuntime[]): void;
  /**
   * P22.02: how many mailboxes the session has: at once when the store holds some, else once the backend answered. Also
   * told when the store cannot open, so that a mailbox can be connected there.
   */
  onAccounts?(count: number): void;
  /** The previous session's `closed` on the same store: this one opens the store only after it settled. */
  after?: Promise<unknown>;
}

export interface MailRuntimes {
  /** Settles after the first pass that opened the store and started the runtimes found (or on `stop()`). */
  readonly ready: Promise<readonly MailRuntime[]>;
  readonly runtimes: readonly MailRuntime[];
  /** The organization of the store's profile (`GET /v1/me`, or the session record's); null until it is known. */
  readonly organizationId: string | null;
  /**
   * Settles once `stop()` was called and the store, if this session opened it, was closed (or wiped); false when
   * something `stop` had to wipe may still be on the device (P20.18: it stays marked).
   */
  readonly closed: Promise<boolean>;
  /**
   * Runs every runtime now and, beside them, one account pass; settles with the pass. With an account that has a
   * runtime (P21.02: a mail action was queued there), only that runtime and no pass. Never rejects.
   */
  kick(accountId?: string): Promise<void>;
  /**
   * "Retry now" (P26.21): what a connection that came back does, without its event. The session is renewed first, then the account
   * pass, every mailbox and the queue of folders run; settles with them. One at a time: a call meanwhile gets the same run.
   */
  retryNow(): Promise<void>;
  /** Sends what the user did with their folders (P25.05): it was just queued. `now`: the user wants no more waiting (P25.08). */
  kickFolders(now?: boolean): void;
  /** Envelopes are being fetched, or a scan of the user's folders runs (P25.06): the numbers are not final and change often. */
  readonly filling: boolean;
  /** The messages on screen now (P20.08): each account's runtime fills their previews first. */
  showing(messageIds: readonly string[]): void;
  /**
   * Stops every runtime. `close` (default: unmount, a session change) keeps the local cache; `signOut` (the session
   * ended) wipes it (ADR-0002: sign-out deletes the local cache by default), opening the session's profile first when
   * the organization is known but the store was not open yet, and every recorded profile of the server when it is not.
   * `everyProfile: false` (P20.02: the session was ended from another device) skips that last rule: the user did not
   * ask for it here, and those profiles may be another user's.
   */
  stop(mode?: 'close' | 'signOut', o?: { everyProfile?: boolean }): void;
}

/** What a wipe of the open store would lose (P20.02): it exists only on this device. */
export interface UnsentWork {
  /** Those the provider's Drafts lack (P22.47), as this device last read them (P22 review r1). */
  drafts: number;
  /** Mails the user sent that no provider is known to have accepted: queued, on their way, not sent or uncertain (P21.06). */
  sends: number;
  /** Mail actions the backend has not accepted yet, the deletion of a draft too (P21.05), and waiting changes of folders (P25.05). */
  actions: number;
  /** The subjects of `sends` (P22.02); omitted = not read. */
  waiting?: readonly string[];
}

export { createBodySource } from '../sync/streams';

/** Counts the unsent work of every account of the open store; `read` reads the copies in the provider's Drafts. */
export async function unsentWork(store: MailRuntimeStore, read?: BodySource): Promise<UnsentWork> {
  const [drafts, actions, folders] = await Promise.all([store.call('listDrafts'), store.call('listActions'), store.call('listFolderOps')]);
  const now = Date.now();
  const written = drafts.filter((d) => d.status === 'draft');
  // the last save says only what was there then: what counts is that the copy is still there
  const gone = await withoutCopy(store, written.filter((d) => !onlyOnThisDevice(d, now)), read);
  const sends = drafts.filter((d) => d.status !== 'draft' && onlyOnThisDevice(d, now));
  return {
    drafts: written.filter((d) => onlyOnThisDevice(d, now)).length + gone.length,
    sends: sends.length,
    waiting: sends.map((d) => d.subject),
    actions: drafts.filter((d) => d.status === 'deleted').length + actions.filter((a) => BLOCKING_STATES.includes(a.state)).length + folders.length,
  };
}

/**
 * Whether leaving the page would lose something of a store that is in memory only (a public computer, P21.05): a draft
 * the provider does not have as it is now, a mail that has not left, or an action or change of folders that the backend has
 * not accepted.
 */
export async function onlyInThisPage(store: MailRuntimeStore): Promise<boolean> {
  const [drafts, actions, folders] = await Promise.all([store.call('listDrafts'), store.call('listActions'), store.call('listFolderOps')]);
  return folders.length > 0 || drafts.some((d) => d.status === 'deleted' || onlyOnThisDevice(d, Date.now()))
    || actions.some((a) => BLOCKING_STATES.includes(a.state));
}

/** Wipes one persistent profile, opened by its stored key; its record goes only when that worked. No store may be open. */
async function wipeProfile(store: MailRuntimeStore, profiles: KnownProfiles, profile: LocalProfile, stopped: () => boolean = () => true): Promise<void> {
  await openPatiently(store, profile, false, stopped);
  await store.signOut('delete');
  profiles.forget(profile);
}

/** Finishes every marked wipe (P20.18); false when one failed: it stays marked. No store of a session may be open. */
export async function finishWipes(store: MailRuntimeStore, profiles: KnownProfiles): Promise<boolean> {
  let complete = true;
  for (const profile of profiles.marked()) {
    try {
      await wipeProfile(store, profiles, profile, () => false);
    } catch {
      complete = false;
    }
  }
  return complete;
}

/**
 * Deletes every recorded profile of the servers, each opened by its stored key, then (P8.36) the profiles of those
 * servers that no record names. False when a recorded one could not be deleted; it stays recorded. No store of a
 * session may be open.
 */
async function wipeServers(store: MailRuntimeStore, profiles: KnownProfiles, instanceIds: readonly string[]): Promise<boolean> {
  let complete = true;
  for (const profile of profiles.all().filter((p) => instanceIds.includes(p.instanceId))) {
    try {
      await wipeProfile(store, profiles, profile);
    } catch {
      complete = false; // This one stays recorded; the others are still wiped.
    }
  }
  if (store.wipeProfiles) {
    const keep = await Promise.all(profiles.all().map((p) => profileKey(p)));
    for (const instanceId of instanceIds) await store.wipeProfiles(keep, instanceId).catch(() => undefined);
  }
  return complete;
}

/** "Remove data from this device" on the sign-in screen (P20.02): every recorded profile, of every server. */
export function wipeDevice(store: MailRuntimeStore, profiles: KnownProfiles): Promise<boolean> {
  return wipeServers(store, profiles, [...new Set(profiles.all().map((p) => p.instanceId))]);
}

const DEFAULT_INTERVAL_MS = 30_000;
/** How long the end of a session waits for a draft save on its way to the provider. */
const SAVE_END_MS = 1500;
/** Pauses between tries to open the store: the page before this one may hold its files a moment longer (P20.03). */
const OPEN_RETRY_MS = [250, 500, 1000, 2000];

/** Opens a store, trying again after each pause until `stopped`. */
async function openPatiently(store: MailRuntimeStore, profile: LocalProfile, publicComputer: boolean, stopped: () => boolean): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await openSessionStore(store, profile, { publicComputer });
      return;
    } catch (e) {
      const pause = OPEN_RETRY_MS[i];
      if (stopped() || pause === undefined) throw e;
      await new Promise((res) => { setTimeout(res, pause); });
      if (stopped()) throw e;
    }
  }
}

/**
 * Opens the session's store and keeps one runtime per account running. The bootstrap (`GET /v1/me`, store open) and
 * the account scan repeat on every `online` hint and tick until `stop()`: a failed bootstrap (no connection) is retried,
 * and an account the backend lists later (connected in onboarding or on another device) gets its runtime.
 */
export function startMailRuntimes(o: MailRuntimesOptions): MailRuntimes {
  const timers = o.timers ?? globalThis;
  const interval = o.intervalMs ?? DEFAULT_INTERVAL_MS;
  /** Replaced, never changed in place, so a view that holds it sees that a mailbox came or went (P21.02). */
  let runtimes: readonly MailRuntime[] = [];
  /** Fills of runtimes that were stopped on the way: each may still write once. */
  const ending: Promise<void>[] = [];
  let organizationId: string | null = o.organizationId ?? null;
  /** The server named this organization in this session. */
  let verified = false;
  let announced: string | null = null;
  let stopped = false;
  let opened = false;
  /** Ends the runtimes' access to the profile that is about to close: a run on the wire never writes into the next one. */
  let detach: () => void = () => undefined;
  let profileStore = o.store;
  let live: LiveChannel | null = null;
  let notifier: NewMailNotifier | null = null;
  let folders: FolderOpDispatcher | null = null;
  const withFolders = o.userFolders ?? (() => offers(o.server, 'user_folders'));
  /** The dispatcher of the open profile, while the server keeps folders. */
  const foldersNow = (): FolderOpDispatcher | null => (folders && withFolders() ? folders : null);
  /** What the open profile was told last of whether the server keeps folders. */
  let kept: boolean | null = null;
  let scanner: FolderScanner | null = null;
  const onChange = (): void => {
    notifier?.changed();
    o.onChange?.();
    void scanner?.run();
  };
  /** Without folders on the server those of this device decide no list: Primary has all of the inbox. */
  const tellKept = (): void => {
    const now = withFolders();
    if (!folders || kept === now) return;
    kept = now;
    (profileStore as unknown as MailStoreCaller).call('setFoldersKept', now).then((changed) => {
      if (changed) onChange();
    }, () => { kept = null; }); // the next kick tells it again
  };
  let pass: Promise<boolean> | null = null;
  let again = false;
  let settle: (r: readonly MailRuntime[]) => void = () => undefined;
  const ready = new Promise<readonly MailRuntime[]>((res) => { settle = res; });
  let markClosed: (done: boolean) => void = () => undefined;
  const closed = new Promise<boolean>((res) => { markClosed = res; });

  const openStore = async (org: string): Promise<void> => {
    if (opened) return;
    const profile = profileFor(o.server, org);
    if (!o.publicComputer && o.profiles?.marked().some((p) => p.instanceId === profile.instanceId && p.organizationId === org)) {
      // An earlier session's wipe is not finished: this one never shows what that one had to delete.
      await wipeProfile(o.store, o.profiles, profile, () => stopped);
    }
    await openPatiently(o.store, profile, o.publicComputer, () => stopped);
    opened = true;
    let live = true;
    detach = () => { live = false; };
    const call = o.store.call.bind(o.store) as (...args: unknown[]) => Promise<unknown>;
    profileStore = {
      call: (...args: unknown[]) => (live ? call(...args) : Promise.reject(new Error('this profile was closed'))),
    } as unknown as MailRuntimeStore;
    if (!o.publicComputer) o.profiles?.remember(profile);
  };

  const setRuntimes = (now: readonly MailRuntime[]): void => {
    if (now.length === runtimes.length && now.every((rt, i) => rt === runtimes[i])) return;
    runtimes = now;
    live?.watch(now.map((rt) => rt.health.accountId));
    if (stopped) return;
    o.onRuntimes?.(runtimes);
    o.onHint?.('accounts');
  };

  const stopRuntimes = (gone: readonly MailRuntime[]): void => {
    for (const rt of gone) {
      rt.stop();
      ending.push(rt.fillEnded());
    }
    setRuntimes(runtimes.filter((rt) => !gone.includes(rt)));
  };

  const byAccount = (accountId: string): MailRuntime | undefined => runtimes.find((rt) => rt.health.accountId === accountId);

  /** The live channel of the organization whose profile is open. */
  const openChannel = (organization: string): void => {
    if (live || !o.live) return;
    const store = profileStore;
    live = new LiveChannel({
      ...o.live,
      organizationId: organization,
      cursor: async (accountId) => {
        const state = await store.call('getSyncState', accountId);
        return state?.phase === 'live' ? state.cursor : null;
      },
      changed: (accountId) => void byAccount(accountId)?.kick(),
      reset: async (accountId) => byAccount(accountId)?.reset(),
      ...(o.connectivity ? { connectivity: o.connectivity } : {}),
    });
  };

  const endOrganization = (): void => {
    live?.stop();
    notifier?.stop();
    live = null;
    notifier = null;
    folders?.stop();
    folders = null;
    kept = null;
    scanner?.stop();
    scanner = null;
  };

  const openFolders = (organization: string): void => {
    if (folders || !o.api.listUserFolders) return;
    folders = new FolderOpDispatcher({
      api: o.api as UserFolderApi, store: profileStore as unknown as MailStoreCaller, organizationId: organization, onChange,
      ...(o.onFolderResult ? { onResult: o.onFolderResult } : {}),
    });
    scanner = new FolderScanner({ store: profileStore as unknown as MailStoreCaller, onChange: () => o.onChange?.() });
    tellKept();
    void scanner.run();
    void foldersNow()?.wake(); // a start waits for no backoff of the page before it
  };

  /** Starts a runtime for every stored account that has none yet; stops the runtime of one that is gone. */
  const scan = async (org: string, answered: boolean): Promise<void> => {
    const accounts = await o.store.call('listAccounts');
    if (stopped) return;
    stopRuntimes(runtimes.filter((rt) => !accounts.some((a) => a.accountId === rt.health.accountId)));
    openChannel(org);
    openFolders(org);
    if (o.newMail) notifier ??= new NewMailNotifier({ host: o.newMail, store: profileStore, api: o.api, organizationId: org, setting: NEW_MAIL_SETTING });
    const added: MailRuntime[] = [];
    for (const { accountId } of accounts) {
      if (runtimes.some((rt) => rt.health.accountId === accountId)) continue;
      const rt = new MailRuntime({
        api: o.api,
        store: profileStore,
        accountId,
        organizationId: org,
        intervalMs: interval,
        ...(o.openDrafts ? { openDrafts: o.openDrafts } : {}),
        ...(o.connectivity ? { connectivity: o.connectivity } : {}),
        ...(o.timers ? { timers: o.timers } : {}),
        onChange,
        ...(o.onHint ? { onHint: o.onHint } : {}),
        onFolders: () => void foldersNow()?.refresh(),
        onArrived: (messageIds) => void notifier?.arrived(accountId, messageIds),
      });
      rt.subscribe(() => {
        if (rt.health.status === 'online') live?.ready(accountId);
      });
      added.push(rt);
    }
    setRuntimes([...runtimes, ...added]);
    for (const rt of added) void rt.start();
    if (accounts.length > 0 || answered) o.onAccounts?.(accounts.length);
    if (announced !== org) {
      announced = org;
      o.onProfile?.(org);
    }
  };

  /** One bootstrap + scan; true when the store is open and every account found has its runtime. */
  const once = async (): Promise<boolean> => {
    await o.after?.catch(() => undefined);
    if (stopped) return true;
    if (organizationId !== null && !verified) {
      // Restored session: the cached mail first, whatever the network does.
      await openStore(organizationId);
      if (stopped) return true;
      await scan(organizationId, false);
      settle(runtimes);
    }
    if (!verified) {
      const me = await o.api.getMe();
      if (stopped) return true;
      const moved = organizationId !== null && organizationId !== me.organization_id;
      organizationId = me.organization_id; // at once: a sign-out from here on is about this organization
      if (moved) {
        endOrganization();
        stopRuntimes([...runtimes]);
        announced = null;
        o.onProfile?.(null);
        await Promise.all(ending);
        detach();
        await o.store.close();
        opened = false;
      }
      verified = true;
    }
    const org = organizationId as string;
    if (stopped) return true;
    const list = () => o.api.listAccounts({ organizationId: org }).catch(() => null);
    try {
      await openStore(org);
    } catch (e) {
      const known = stopped ? null : await list();
      if (known && !stopped) o.onAccounts?.(known.accounts.filter((a) => a.connection_state !== 'disabled').length);
      throw e;
    }
    if (stopped) return true;
    // P22 review r2: the session has its store from here on, so Settings (devices, approvals) never waits for the list.
    if (announced !== org) await scan(org, false);
    if (stopped) return true;
    const listed = await list();
    if (stopped) return true;
    // Revision-guarded: a summary older than what the change feed already stored changes nothing. A failed list says
    // nothing about the stored accounts.
    if (listed && await o.store.call('applyAccountList', listed.accounts)) onChange();
    if (stopped) return true;
    await scan(org, listed !== null);
    return true;
  };

  /** Single-flight: a hint during a pass runs one more pass after it. */
  const run = (): Promise<boolean> => {
    if (pass) {
      again = true;
      return pass;
    }
    pass = (async () => {
      for (;;) {
        again = false;
        const ok = await once().catch(() => false);
        if (!again || stopped) return ok;
      }
    })().then((ok) => {
      pass = null;
      if (ok || stopped) settle(runtimes);
      return ok;
    });
    return pass;
  };

  const onTick = (): void => {
    if (stopped) return;
    void run();
    void foldersNow()?.run();
  };
  const onOnline = (): void => {
    if (stopped) return;
    void run();
    void foldersNow()?.wake();
  };
  const timer = timers.setInterval(onTick, interval);
  o.connectivity?.addEventListener('online', onOnline);
  const kick = async (accountId?: string): Promise<void> => {
    if (stopped) return;
    const one = accountId === undefined ? undefined : byAccount(accountId);
    if (one) {
      void one.kick();
      return;
    }
    for (const rt of runtimes) void rt.kick(); // user work never waits for the pass; a new account's runtime starts itself
    void foldersNow()?.run();
    await run();
  };
  let retrying: Promise<void> | null = null;
  const retryNow = (): Promise<void> => {
    retrying ??= (async () => {
      await o.session?.retryNow().catch(() => undefined);
      if (stopped) return;
      live?.wake();
      await Promise.all([run(), foldersNow()?.wake(), ...runtimes.map((rt) => rt.retryNow())]);
    })().finally(() => { retrying = null; });
    return retrying;
  };
  const onWake = createWakeUpHandler(() => void kick());
  const stopWakeUps = o.wakeUps?.onPushWakeUp((payload) => {
    const w = parseWakeUp(payload);
    if (w) onWake(w);
  });
  void run();

  return {
    ready,
    get runtimes() {
      return runtimes;
    },
    get organizationId() {
      return organizationId;
    },
    closed,
    kick,
    retryNow,
    kickFolders(now = false) {
      tellKept();
      void scanner?.run();
      void (now ? foldersNow()?.wake() : foldersNow()?.run());
    },
    get filling() {
      return runtimes.some((rt) => rt.fills) || scanner?.running === true;
    },
    showing(messageIds) {
      for (const rt of runtimes) rt.showing(messageIds);
    },
    stop(mode = 'close', { everyProfile = true } = {}) {
      if (stopped) return;
      stopped = true;
      timers.clearInterval(timer as never);
      o.connectivity?.removeEventListener('online', onOnline);
      stopWakeUps?.();
      endOrganization();
      for (const rt of runtimes) rt.stop();
      settle(runtimes);
      // Marked before anything is waited for: a page that closes meanwhile leaves the wipe to the next start.
      if (mode === 'signOut' && !o.publicComputer && o.profiles) markWipe(o.profiles, o.server.instanceId, organizationId, everyProfile);
      const end = async (): Promise<boolean> => {
        await (pass ?? Promise.resolve(true));
        await Promise.all([...ending, ...runtimes.map((rt) => rt.fillEnded())]);
        // The text left in a composer that just closed, and the revision a save on its way reaches: without it the next
        // save would be refused as a change from elsewhere (P21.05). A slow answer is not waited for long.
        if (o.openDrafts) {
          let late: ReturnType<typeof setTimeout> | undefined;
          await o.openDrafts.closed();
          await Promise.race([o.openDrafts.idle(), new Promise((res) => { late = setTimeout(res, SAVE_END_MS); })]);
          clearTimeout(late);
        }
        detach();
        if (mode === 'signOut') {
          if (organizationId !== null) {
            const profile = profileFor(o.server, organizationId);
            if (!opened) {
              await openSessionStore(o.store, profile, { publicComputer: o.publicComputer });
              opened = true;
            }
            await o.store.signOut('delete');
            if (!o.publicComputer) o.profiles?.forget(profile);
          } else if (everyProfile && !o.publicComputer && o.profiles) {
            // The organization was never learned: wipe every persistent profile of this server.
            return wipeServers(o.store, o.profiles, [o.server.instanceId]);
          }
        } else if (opened) {
          await o.store.close();
        }
        return true;
      };
      void end().catch(() => mode !== 'signOut').then(markClosed);
    },
  };
}

// SPDX-License-Identifier: AGPL-3.0-only
// Application root.
// P4.05: the start page checks the backend once and exposes the result as data-backend (verify:smoke).
// P6.03: through the backend-only network layer (src/sync/network.ts, I-03).
// P6 review r1: the check goes to the saved server address (custom → never the official backend, I-12).
// P6.07: mounts the app shell (sign-in until a session exists, then inbox / reader / composer).
// P6 review r1: product sign-in end to end — the authorize request carries this device's ID and platform, the
// redirect the surface delivers is redeemed at the saved server's token endpoint, and the session's tokens stay in
// memory; a refused refresh or sign-out returns to the sign-in screen.
// P6 review r2: the callback verifies the server the pending login was started against (the address setting is
// shared by every tab of the origin and may have changed meanwhile), without changing that setting.
// P6.14: a pending login from before r2 (no address) is verified against its own instanceId, not the shared setting.
// P12.06: the signed-in view runs onboarding over the session's backend client; a redirect naming an account_id is a
// mailbox sign-in (never a product sign-in): with a session it is handed to the onboarding flow, without one (the web
// tab the provider page opened in) the tab says it can be closed.
// P12.07: sign-out revokes this session at the backend (`DELETE /v1/sessions/current`, best effort) before the tokens
// are dropped; the signed-in view lists the devices and offers the app lock; a "public computer" sign-in (chosen on
// the sign-in screen, carried in the pending-login storage) uses a one-off device ID and offers no app lock.
// P12.08: <html lang> and dir follow the resolved UI language.
// P8.33: a signed-in session starts the mail runtimes (src/app/mailRuntimes.ts) over the session's backend client and
// local store, with the window's `online` event as reconnect hint, so queued sends and actions leave once the
// connection returns; sign-out and unmount stop them.
// P8 review r1: a session the user signed out wipes its local store (ADR-0002 sign-out default; which ends wipe:
// P20.02 below); unmount or a session change only closes it. The runtimes module (sync engine, outbox, drafts)
// is a separate chunk loaded once the app starts, so it stays out of the entry bundle budget (blueprint §16.1); a
// failed load (no connection) is retried on the next `online` hint. P8.35: the persistent profiles opened on this
// device are recorded in `localStorage`, so a session that never learned its organization still wipes on sign-out.
// P20.02 (ADR-0029): why the session ended decides what happens to that store (`SessionEnd`, `wipesStore`): only the
// user's decision wipes it — a sign-out here (after a question when unsent work would be lost), a sign-out of this device
// from another one (401 `session_revoked`), an account deletion. An expired session, the lock screen and a new sign-in
// finishing meanwhile only close it. The sign-in screen says why, and offers to delete a store left behind.
// P10.13: the onboarding "Turn on notifications" button subscribes this device to Web Push (the browser asks for
// permission then) and registers the subscription in the session's organization when the server offers it; the
// runtimes reconcile on every push wake-up the service worker forwards (`wakeUps`). A public computer never subscribes.
// P10.14: once the runtimes opened the session's store, the signed-in view gets the mail area (`mail`): the workspace
// with the Screener and the action views, and the custom boxes screen, acting in the store's organization; a runtime
// run that changed what the user sees bumps its refresh key. The area goes away when the session's runtimes stop.
// P12.13 (ADR-0020, ADR-0022): the mail area offers Settings with the session's parts: the server check (verified,
// never remembered) and the switch (remembers the new address, signs out here, starts sign-in there), this device's
// ID and public computer choice for the push switch, a refresh after Settings changed the store, and the sign-out
// (store wiped) once an account deletion was requested. The store Settings uses is the one the runtimes opened with
// `openSessionStore(…, { publicComputer })`.
// P16 review r2: the startup probe of a page reloaded for a chosen server goes to that server (I-12).
// P16.13 (store checklist S-04): the public account-deletion link (ACCOUNT_DELETION_PATH, given in the Play listing)
// shows what deleting does and its steps above the sign-in while nobody is signed in; deleting is Settings' flow.
// P14.19: the MCP consent screen (MCP_CONSENT_PATH = the operator's TOWHOM_MCP_CONSENT_URL): the `request` ID is kept in
// this tab's session storage across the sign-in; once signed in the consent screen replaces the app until the member
// approves or denies (the browser then goes to the client redirect) or leaves a request that is gone.
// P20.18: the profiles an ending wipes are marked before anything else goes; what is left of a wipe (it failed, the page
// closed, the runtimes module never loaded) is finished at the next start, and "removed" is said only when it is true.
// P20.03 (ADR-0029): the session goes on after a reload from the device's sealed record (src/session/sessionRecord.ts):
// the store opens and the cached mail shows without waiting for the network, behind the app lock when one is set. Only
// one tab of the origin is active (src/platform/activeTab.ts); another one offers "Use here".
// P20.05 (ADR-0032): a mailbox connected in onboarding, a change in Settings (a mailbox disconnected) and a queued Send
// kick the runtimes, so the mailbox list and the send never wait for the 30 s tick.
// P21.02: a queued mail action kicks the runtime of its mailbox, so archive, delete and the rest leave at once;
// the sync health line reads the runtimes and the surface's storage status.
// P20.13 (ADR-0033): `reconnector` replaces a refused mailbox password from the mail tree, Settings and onboarding. When
// the backend asks for a recent sign-in, "Sign in again" saves the open composers and starts the normal sign-in without
// ending this session: a sign-out would wipe the local work (P20.02); the sign-in that finishes replaces the session.
// P21.09: the runtimes get the session's live channel (new mail without a 30 s wait); `webSocket` is its test seam.
// New mail is announced while the app is open when the server does not sort mail (`NewMailHost`, src/app/newMail.ts).
// P22.01: the appearance stored on this device (src/design/appearance.ts) applies from the first render; its language wins
// over the browser's, and a change of it touches neither the store nor the mail runtimes.
// P22.02: `accounts` is how many mailboxes the runtimes found: it decides whether the mail or onboarding is the first screen.
// The device list and the approval queue go to Settings with the mail area's settings.
import { type ReactNode, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { applyAppearance, currentAppearance, readAppearance, subscribeAppearance } from '../design/appearance';
import { I18nProvider, useLoadedLocale } from '../i18n/I18nProvider';
import { type MessageKey, resolveLocale, translate } from '../i18n';
import { applyDocumentLanguage } from '../i18n/document';
import { NEW_MAIL_SETTING, NOTIFY_ASKED_SETTING, announcesNewMail } from '../features/settings/notificationMode';
import type { ListOnScreen } from '../features/mail/MailWorkspace';
import type { SignedInOnboarding } from '../features/signin/SignedInView';
import type { DeviceSecurityProps } from '../features/security/DeviceSecurity';
import type { ApprovalQueueProps } from '../features/approvals/ApprovalQueue';
import type { Shell } from '../features/shell/shell';
import type { MailStoreCaller } from '../store/mailbox';
import { createApprovalsSource } from '../features/approvals/approvalQueue';
import {
  AppLockStore, createSessionsSource, publicComputerChosen, publicDeviceIdentity, rememberPublicComputer,
} from '../features/security/deviceSecurity';
import { type MailboxCallback, parseMailboxCallback, startMailboxSignIn } from '../features/onboarding/mailboxConnect';
import { type PlatformAdapter, platform } from '../platform';
import { PageReloadRequired, connectToServer, keepBackend } from '../session/connect';
import { HandshakeError, type ServerIdentity, offers } from '../session/handshake';
import { type SignedIn, deviceIdentity, finishSignIn, resumeSession, signInProblem } from '../session/productSession';
import { type SessionRead, type SessionRecord, SessionRecords, type StoredSession } from '../session/sessionRecord';
import {
  type KeyValueStorage, type ServerAddress, ServerAddressStore, addressText, endpointFor, parseServerAddress,
} from '../session/serverAddress';
import { webStorage } from '../session/webStorage';
import { type SessionEnd, beginSignIn, pendingServerAddress, wipesStore } from '../session/signIn';
import { createTokenEndpoint } from '../session/tokenEndpoint';
import { startLocalStoreWorker } from '../store/client';
import { knownProfiles, markWipe } from '../store/knownProfiles';
import { FolderResults, MailHints } from '../sync/hints';
import { type WebSocketCtor, createBackendClient } from '../sync/network';
import type { ConnectivityEvents } from '../sync/runtime';
import type { MailRuntimeStore, MailRuntimes, UnsentWork } from './mailRuntimes';
import type { MailAreaSettings } from './mailArea';
import { AccountDeletionInfo } from '../features/settings/AccountDeletionInfo';
import { captureConsentRequest, createMcpConsentSource, forgetConsentRequest } from '../features/mcp/mcpConsent';
import { SignOutQuestion } from '../features/signin/SignOutQuestion';
import { StartScreen, type StartStep } from '../features/signin/StartScreen';
import { AppLockGate } from '../features/security/AppLockGate';
import { OpenDrafts, OpenDraftsContext } from '../composer/openDrafts';
import { ReconnectContext, createReconnector } from '../features/mailboxes/reconnect';
import { isAccountDeletionPath } from '../features/settings/accountData';
import { AppShell } from './AppShell';
import { type BackendStatus, checkConfiguredBackend } from './backendStatus';
import { followKeyboard } from './keyboardInset';

/** The mail area (P10.14): its own chunk, loaded once the session's store is open (entry bundle budget, §16.1). */
const MailArea = lazy(() => import('./mailArea').then((m) => ({ default: m.MailArea })));

/** The MCP consent screen (P14.19): its own chunk, loaded only for a consent request (entry bundle budget, §16.1). */
const McpConsent = lazy(() => import('../features/mcp/McpConsent').then((m) => ({ default: m.McpConsent })));
const McpConsentSignIn = lazy(() => import('../features/mcp/McpConsent').then((m) => ({ default: m.McpConsentSignIn })));

/** The web service worker (src/sw.ts, served at the app root so its scope is the whole app). */
const SERVICE_WORKER_URL = '/sw.js';

/** The official backend's instance ID (REST base) on this page; undefined when it cannot be resolved here. */
function officialInstanceId(pageOrigin: string): string | undefined {
  try {
    return endpointFor({ kind: 'official' }, pageOrigin).httpBase;
  } catch {
    return undefined;
  }
}

/** The sign-in screen's message for a failed completion. */
export function signInErrorMessage(e: unknown): MessageKey {
  const p = signInProblem(e);
  switch (p) {
    case 'denied':
    case 'not_confirmed':
    case 'expired':
    case 'rejected':
    case 'unreachable':
      return `signin.error.${p}`;
    default:
      return 'signin.error.failed';
  }
}

export interface AppProps {
  /** The surface (tests); default the detected one. */
  adapter?: PlatformAdapter;
  /** Fetch for the backend calls (tests); default the global one. */
  fetch?: typeof fetch;
  /** The live channel's socket (tests); default the global one, none when `fetch` is replaced. */
  webSocket?: WebSocketCtor;
  /**
   * The local store the mail runtimes use (tests); default the store Worker, started once per app when the surface
   * has Workers. Without a store no runtime starts.
   */
  localStore?: () => MailRuntimeStore | undefined;
  /** Connectivity hints of the mail runtimes (tests); default the window. */
  connectivity?: ConnectivityEvents;
  /**
   * Register the service worker on start so it precaches the app shell (P16.12); default a production build (the dev
   * server's worker caches nothing). Surfaces without a service worker ignore it.
   */
  appShell?: boolean;
  /** Sends the browser to an MCP client's redirect after the consent decision (tests); default `location.assign`. */
  navigate?: (url: string) => void;
  /** Reloads the page once the surface admitted a server origin (tests); default `location.reload`. */
  reload?: () => void;
}

/**
 * The server address typed on the sign-in screen while the page reloads for it (P16 review r1, sessionStorage of the
 * tab): the reloaded page puts it back in the field and checks it again by itself, once.
 */
export const CONNECT_RESUME_KEY = 'towhom.connect.resume';

/** The given connectivity hints, else the page's own (`window`); undefined where there are none. */
function connectivityHints(given: ConnectivityEvents | undefined): ConnectivityEvents | undefined {
  const events = given ?? (globalThis as unknown as Partial<ConnectivityEvents>);
  return typeof events.addEventListener === 'function' ? events as ConnectivityEvents : undefined;
}

type RuntimesModule = typeof import('./mailRuntimes');
let runtimesModule: Promise<RuntimesModule> | null = null;
/** The mail runtimes chunk, loaded once; a failed load is forgotten so the next call tries again. */
function loadRuntimes(): Promise<RuntimesModule> {
  runtimesModule ??= import('./mailRuntimes').catch((e: unknown) => {
    runtimesModule = null;
    throw e;
  });
  return runtimesModule;
}

function defaultLocalStore(surface: PlatformAdapter): MailRuntimeStore | undefined {
  if (typeof Worker === 'undefined') return undefined;
  return startLocalStoreWorker(surface.keyStore()) as unknown as MailRuntimeStore;
}

/** The sign-in screen's line about the session that just ended; null when the user ended it here. What a wipe did follows. */
function endedMessage(end: SessionEnd, publicComputer: boolean): MessageKey | null {
  if (end === 'expired') return publicComputer ? 'signin.ended.expiredPublic' : 'signin.expired.body';
  if (end === 'revoked') return 'signin.ended.revoking';
  return end === 'lockout' ? 'signin.ended.lockout' : null;
}

/** How the last session of this page ended (P20.18). */
interface Ended {
  end: SessionEnd;
  instanceId: string;
  organizationId: string | null;
  publicComputer: boolean;
}

/** Whether a wiping end left mail data of its session here, or data that may be its (the organization was never learned). */
function leftOf({ instanceId, organizationId, publicComputer }: Ended): boolean {
  const recorded = knownProfiles(webStorage('localStorage')).organizations(instanceId);
  return !publicComputer && (organizationId === null ? recorded.length > 0 : recorded.includes(organizationId));
}

/** Kicks the mail runtimes of the current session (P20.05); without one it does nothing. */
class RuntimeKick {
  private current: MailRuntimes | null = null;

  use(runtimes: MailRuntimes | null): void {
    this.current = runtimes;
  }

  /** The organization the current runtimes work for. */
  get organizationId(): string | null {
    return this.current?.organizationId ?? null;
  }

  /** Every mailbox, or the one a mail action was queued for (P21.02). */
  readonly kick = (accountId?: string): void => void this.current?.kick(accountId);

  /** "Retry now" (P26.21). */
  readonly retryNow = async (): Promise<void> => this.current?.retryNow();

  /** The user's own folders (P25.05). */
  readonly kickFolders = (now?: boolean): void => this.current?.kickFolders(now);

  /** The numbers of the sidebar change often now (P25.06). */
  readonly filling = (): boolean => this.current?.filling === true;

  /** P20.08: the messages on screen now. */
  readonly showing = (messageIds: readonly string[]): void => this.current?.showing(messageIds);

  /** P26.02: the list on screen that new mail can come into, with its account filter, or null. */
  list: ListOnScreen | null = null;
  readonly showingList = (list: ListOnScreen | null): void => {
    this.list = list;
  };
}

const NO_FEATURES: readonly string[] = [];
const NO_WORK: UnsentWork = { drafts: 0, sends: 0, actions: 0 };
/** How long a sign-out waits for the count of unsent work before it asks without one. */
const COUNT_TIMEOUT_MS = 3000;

export function App({
  adapter, fetch: fetchFn, webSocket, localStore, connectivity, appShell = import.meta.env.PROD, navigate, reload,
}: AppProps = {}) {
  const surface = useMemo(() => adapter ?? platform(), [adapter]);
  // Before the first child renders: the list computes its row height from it.
  useState(() => {
    if (globalThis.document) applyAppearance(globalThis.document.documentElement, readAppearance(webStorage('localStorage')));
  });
  useEffect(followKeyboard, []);
  // P16.12: the app-shell cache lives in the push service worker; registering it is not a push subscription.
  useEffect(() => {
    if (appShell) surface.registerServiceWorker(SERVICE_WORKER_URL).catch(() => undefined);
  }, [appShell, surface]);
  const [backend, setBackend] = useState<BackendStatus>('checking');
  const addresses = useMemo(() => new ServerAddressStore(webStorage('localStorage')), []);
  const pending = useMemo(() => webStorage('sessionStorage'), []);
  // P20.03: where the session outlives the page; null = this surface cannot keep keys, so nothing is stored.
  const records = useMemo(() => (surface.capabilities.secureKeyStorage ? new SessionRecords(surface.keyStore()) : null), [surface]);
  const openDrafts = useMemo(() => new OpenDrafts(), []);
  const mailHints = useMemo(() => new MailHints(), []);
  const folderResults = useMemo(() => new FolderResults(), []);
  const [startStep, setStartStep] = useState<StartStep | 'ready'>(() => (records || surface.activeTab ? 'starting' : 'ready'));
  const start = useRef(startStep);
  const setStep = useCallback((step: StartStep | 'ready') => {
    start.current = step;
    setStartStep(step);
  }, []);
  const actions = useRef<{ retry(): void; useHere(): void }>({ retry: () => undefined, useHere: () => undefined });
  const [startLocked, setStartLocked] = useState(false);
  // P20.16: this tab let go for another one and shows none of the session it may still hold.
  const [aside, setAside] = useState(false);
  // The identity a restored session's background handshake returned; the record's until then.
  const [checkedServer, setCheckedServer] = useState<ServerIdentity | null>(null);
  const [signedIn, setSignedIn] = useState<SignedIn | null>(null);
  const [publicComputer, setPublicComputer] = useState(false);
  const [signInError, setSignInError] = useState<MessageKey | null>(null);
  const session = useRef<SignedIn | null>(null);
  // Why the session ended (null on unmount): decides whether its store is wiped or just closed (P20.02).
  const sessionEnd = useRef<Ended | null>(null);
  const runner = useMemo(() => new RuntimeKick(), []);
  // The organization a session's runtimes opened, also after they stopped (a tab set aside).
  const learned = useRef<{ session: SignedIn; organizationId: string } | null>(null);
  const [endedNotice, setEndedNotice] = useState<MessageKey | null>(null);
  const endSession = useCallback((end: SessionEnd, shared: boolean) => {
    const ending = session.current;
    if (ending) {
      const { instanceId } = ending.server;
      const organizationId = runner.organizationId
        ?? (learned.current?.session === ending ? learned.current.organizationId : ending.organizationId ?? null);
      // P20.18: first of all, so that a wipe that does not get to its end is finished at the next start.
      if (wipesStore(end) && !shared) markWipe(knownProfiles(webStorage('localStorage')), instanceId, organizationId, end !== 'revoked');
      // P20.03: the record ends with the session; a replacing sign-in writes its own.
      if (end !== 'replaced') void records?.remove(instanceId);
      sessionEnd.current = { end, instanceId, organizationId, publicComputer: shared };
    }
    session.current = null;
    setSignedIn(null);
    setEndedNotice(endedMessage(end, shared));
  }, [records, runner]);
  // P8.33: one store client per app (a Worker per sign-in would outlive its session), opened per session.
  const store = useRef<MailRuntimeStore | null | undefined>(undefined);
  // Settles once no session uses the store; false when a wipe asked for before that failed (P20.18).
  const storeClosed = useRef<Promise<boolean>>(Promise.resolve(true));
  const localStoreClient = useCallback((): MailRuntimeStore | null => {
    if (store.current === undefined) store.current = (localStore ? localStore() : defaultLocalStore(surface)) ?? null;
    return store.current;
  }, [localStore, surface]);
  // P20.02: mail data an ended session left on this device (known once the last session's store was closed or wiped).
  const [leftBehind, setLeftBehind] = useState(false);
  /** Finishes the wipes earlier sessions left marked (P20.18); a session signed in meanwhile opens its store after it. */
  const finishMarked = useCallback((): void => {
    const profiles = knownProfiles(webStorage('localStorage'));
    const client = profiles.marked().length > 0 ? localStoreClient() : null;
    if (!client) return;
    const wipe = storeClosed.current.then(loadRuntimes).then((m) => m.finishWipes(client, profiles)).catch(() => false);
    storeClosed.current = wipe;
    void wipe.then(() => setLeftBehind(profiles.all().length > 0));
  }, [localStoreClient]);
  const [mailboxCallback, setMailboxCallback] = useState<MailboxCallback | null>(null);
  const [mailboxReturned, setMailboxReturned] = useState(false);
  // Read during render: absent when rendered outside a browser (static markup).
  const pageOrigin = globalThis.location?.origin ?? '';
  const deletionPage = isAccountDeletionPath(globalThis.location?.pathname);
  // P14.19: the pending MCP consent request of this tab (from the consent URL, or kept across the sign-in).
  const [consentRequest, setConsentRequest] = useState(() => captureConsentRequest(pending, globalThis.location?.href));
  // P16 review r1: an address this tab reloaded for (read once; cleared after the first render).
  const [resumeAddress] = useState(() => {
    try {
      return pending?.getItem(CONNECT_RESUME_KEY) ?? null;
    } catch {
      return null;
    }
  });
  // P16.26: the reloaded page checks that address by itself once; the first check consumes it. The form remounts
  // later (a sign-in callback error keys it), and a remounted form must not check again and replace that error.
  const [resumeCheck, setResumeCheck] = useState(() => resumeAddress !== null);
  useEffect(() => {
    try {
      pending?.removeItem(CONNECT_RESUME_KEY);
    } catch {
      // storage refused: the address is only offered again
    }
  }, [pending]);
  const connect = useCallback(
    async (input: string) => {
      setResumeCheck(false);
      try {
        const verified = await connectToServer(input, {
          store: addresses,
          pageOrigin,
          admit: (origin) => surface.admitBackend(origin),
          remembered: (origin) => surface.rememberBackend(origin),
          ...(fetchFn ? { fetch: fetchFn } : {}),
        });
        if (verified.address.kind === 'official') addresses.saveDefaultServer(verified.official ? null : verified.name);
        return verified;
      } catch (e) {
        // The surface admitted the origin for the next load: reload once and check it there. An address the page
        // was already reloaded for fails here instead (no reload loop).
        if (!(e instanceof PageReloadRequired) || input === resumeAddress || !pending) throw e;
        try {
          pending.setItem(CONNECT_RESUME_KEY, input);
        } catch {
          throw e;
        }
        (reload ?? (() => globalThis.location.reload()))();
        return new Promise<never>(() => undefined);
      }
    },
    [addresses, pageOrigin, fetchFn, surface, pending, resumeAddress, reload],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    // I-12: the saved server address decides which backend is asked; a custom one means never the official backend.
    // P16 review r2: a page reloaded for a server the user just chose asks that server, never the saved (possibly
    // official) one; an address that does not parse reads as down without sending anything.
    let target: ServerAddress | null = addresses.load();
    if (resumeAddress !== null) {
      try {
        target = parseServerAddress(resumeAddress);
      } catch {
        target = null;
      }
    }
    const probe = target === null
      ? Promise.resolve('down' as const)
      : checkConfiguredBackend(target, { pageOrigin, signal: ctrl.signal, ...(fetchFn ? { fetch: fetchFn } : {}) });
    void probe.then((s) => {
      if (!ctrl.signal.aborted) setBackend(s);
    });
    return () => ctrl.abort();
  }, [addresses, pageOrigin, fetchFn, resumeAddress]);

  // P20.03 (ADR-0029): the start. This tab first becomes the origin's active one, then a sign-in callback it was loaded
  // for is redeemed, else the stored session goes on; until that is decided the screen is neutral. A tab that is not (or
  // no longer) the active one uses neither session nor store.
  useEffect(() => {
    let live = true;
    const step = () => start.current;
    const hints = connectivityHints(connectivity);
    const net = fetchFn ? { fetch: fetchFn } : {};
    /** The session's store is in memory only (a public computer): closing it deletes what is in it. */
    let inMemory = false;
    /** P20.16: a session without a record, kept after this tab let go until another tab holds the lock. */
    let kept: SignedIn | null = null;
    const tokenEndpoint = (server: ServerIdentity) => createTokenEndpoint(createBackendClient(server.endpoint, net));

    /** Redeems a sign-in callback; settles when the session is in use or the error is shown. */
    const complete = (url: string, storage: KeyValueStorage): Promise<void> => {
      // P12.16: this sign-in's session, so its sign-out (e.g. a slow revoke settling later) ends only itself.
      let mine: SignedIn | null = null;
      let shared = false;
      return finishSignIn(url, {
        connect: () => {
          const saved = addressText(addresses.load());
          return connectToServer(pendingServerAddress(storage, officialInstanceId(pageOrigin), saved) ?? saved, {
            store: addresses,
            pageOrigin,
            remember: false,
            ...net,
          });
        },
        tokenEndpoint,
        pending: storage,
        ...(hints ? { connectivity: hints } : {}),
        record: (server) => (publicComputerChosen(storage) ? undefined : records?.create(server)),
        onSignedOut: (end) => {
          if (mine !== null && session.current === mine) endSession(end, shared);
        },
      }).then(
        (s) => {
          mine = s;
          shared = publicComputerChosen(storage);
          rememberPublicComputer(storage, false);
          const { instanceId } = s.server;
          const before = session.current;
          before?.tokens.signOut('replaced');
          // A public computer keeps no record, also not the one of the session before it (ADR-0029).
          if (shared) void records?.remove(instanceId);
          if (before && before.server.instanceId !== instanceId) void records?.remove(before.server.instanceId);
          new AppLockStore(webStorage('localStorage'), instanceId).clearWrong();
          if (!live) {
            s.tokens.suspend(); // the page went away meanwhile: the next start continues from the record
            return;
          }
          session.current = s;
          inMemory = shared;
          setSignInError(null);
          setEndedNotice(null);
          setPublicComputer(shared);
          setStartLocked(false);
          setSignedIn(s);
        },
        (e: unknown) => {
          if (live) setSignInError(signInErrorMessage(e));
        },
      );
    };

    /** Continues the stored session: cached mail at once; handshake and refresh follow in the background. */
    const resume = (stored: StoredSession, record: SessionRecord, server: ServerIdentity): void => {
      const s: SignedIn = resumeSession({ ...stored, server }, record, {
        tokenEndpoint,
        ...(hints ? { connectivity: hints } : {}),
        onSignedOut: (end) => {
          if (session.current === s) endSession(end, false);
        },
      });
      session.current = s;
      inMemory = false;
      setPublicComputer(false);
      setStartLocked(true);
      setSignedIn(s);
      const check = (): void => {
        hints?.removeEventListener('online', check);
        if (!live || session.current !== s) return;
        connectToServer(addressText(server.address), { store: addresses, pageOrigin, remember: false, ...net }).then((now) => {
          if (session.current !== s || now.instanceId !== server.instanceId) return;
          setCheckedServer(now);
          void record.save({ server: now });
        }, (e: unknown) => {
          if (!live || session.current !== s) return;
          if (e instanceof HandshakeError && e.problem === 'incompatible') setSignInError('signin.error.incompatible');
          else hints?.addEventListener('online', check);
        });
      };
      check();
    };

    /** The stored session of the configured server only: a record never goes to another one (I-12). */
    const restore = async (): Promise<void> => {
      let stored: SessionRead = { state: 'none' };
      const address = addresses.load();
      // A page reloaded for a server the user just chose on the sign-in form goes on there.
      if (records && resumeAddress === null) {
        try {
          const endpoint = endpointFor(address, pageOrigin);
          stored = await records.read(endpoint.httpBase);
          if (!live || session.current || step() !== 'starting') return;
          if (stored.state === 'session') {
            const { server } = stored.session;
            resume(stored.session, stored.record, { ...server, address, endpoint, official: address.kind === 'official' && server.official });
          }
        } catch {
          // An address that cannot be used here has no session either.
        }
      }
      setStep(stored.state === 'unavailable' ? 'retry' : 'ready');
    };

    /** Sign-in callbacks wait here until this tab is the active one. */
    let active = false;
    let callback: string | null = null;
    let redeeming: Promise<void> = Promise.resolve();
    const redeem = (url: string): void => {
      if (pending) redeeming = redeeming.then(() => complete(url, pending));
    };
    /** Runs once this tab is the active one, and again on "Try again". */
    const begin = async (): Promise<void> => {
      active = true;
      // This tab holds the lock and no store is open, except a public computer's in memory: closing that would empty it.
      if (!session.current || !inMemory) finishMarked();
      if (callback !== null) redeem(callback);
      callback = null;
      setStep('starting');
      if (kept !== null && session.current === kept) {
        setStartLocked(true); // as after a restore: an app lock that is set asks first
        setSignedIn(kept);
      }
      kept = null;
      setAside(false);
      await redeeming;
      if (!live || step() !== 'starting') return;
      if (session.current) setStep('ready');
      else await restore();
      if (!live || mailbox === null || step() === 'retry') return;
      if (session.current) setMailboxCallback(mailbox);
      else setMailboxReturned(true);
      mailbox = null;
    };

    /** Stops using session and store here; settles once the store is closed and the record is written. */
    const leave = async (): Promise<void> => {
      kept = null;
      setAside(false);
      session.current?.tokens.suspend();
      session.current = null;
      sessionEnd.current = null;
      setSignedIn(null);
      await storeClosed.current;
      await store.current?.close().catch(() => undefined);
      await records?.settled();
    };
    const tab = surface.activeTab?.({
      onTakeOver: async (closing) => {
        // The text is only in this page, or the other tab stopped waiting for a slow save: this one goes on.
        if (!(await openDrafts.saveAll()) || !closing()) return false;
        // Everything is saved at this moment only: the composers close now, before anything else is waited for.
        flushSync(() => {
          setAside(true);
          if (!inMemory) setSignedIn(null);
          setStep('elsewhere');
        });
        active = false;
        await redeeming;
        const only = session.current;
        if (!only || only.record) {
          await leave();
          return true;
        }
        // No record: this page alone can go on with the session. It is dropped once another tab holds the lock.
        kept = only;
        if (!inMemory) {
          setSignedIn(null);
          await storeClosed.current;
          await store.current?.close().catch(() => undefined);
        }
        return true;
      },
      onWithdrawn: () => {
        // The other tab gave up just as the save ended: the mail opens here again, the text is in its draft.
        if (live) void begin();
      },
      onTaken: () => {
        if (kept) void leave();
      },
      onLost: () => {
        active = false;
        void leave();
        setStep('elsewhere');
      },
      onDeliver: (url) => {
        const returned = typeof url === 'string' ? parseMailboxCallback(url, pending) : null;
        if (returned && session.current) setMailboxCallback(returned);
      },
    }) ?? null;

    // A mailbox-connect redirect: the page's own (it came before the start) or one a running app received.
    let started = false;
    let mailboxPage: string | null = null;
    let mailbox: MailboxCallback | null = null;
    const stop = surface.onAuthCallback((url) => {
      if (parseMailboxCallback(url)) {
        if (!started) {
          mailboxPage = url;
          return;
        }
        const returned = parseMailboxCallback(url, pending);
        if (session.current) setMailboxCallback(returned);
        else if (step() === 'starting') mailbox = returned;
        else setMailboxReturned(true);
        return;
      }
      if (active) redeem(url);
      else callback = url;
    });
    // One turn later: a callback the page was loaded on has been delivered then.
    void Promise.resolve().then(async () => {
      if (!live) return;
      started = true;
      if (mailboxPage !== null) {
        // The tab the provider's page opened in: it hands the result over and never takes the session.
        void tab?.deliver(mailboxPage);
        setMailboxReturned(true);
        setStep('ready');
        return;
      }
      if (!tab || await tab.start()) await begin();
      else if (live) setStep('elsewhere');
    });
    actions.current = {
      retry: () => void begin(),
      useHere: () => {
        setStep('starting');
        void tab?.takeOver().then((taken) => {
          if (!live || taken === 'stopped') return;
          if (taken === 'kept') setStep('unsaved');
          else void begin();
        });
      },
    };
    return () => {
      live = false;
      stop();
      const left = leave();
      void left.then(() => tab?.stop());
    };
  }, [surface, pending, addresses, pageOrigin, fetchFn, connectivity, endSession, finishMarked, records, resumeAddress, openDrafts, setStep]);

  const chosenLocale = useSyncExternalStore(subscribeAppearance, currentAppearance, currentAppearance).locale;
  const browserLocale = useMemo(() => resolveLocale(globalThis.navigator?.languages ?? []), []);
  const locale = useLoadedLocale(chosenLocale ?? browserLocale);
  // The running mail runtimes read it here: as a dependency of their effect it would close and reopen the store.
  const localeNow = useRef(locale);
  useEffect(() => {
    localeNow.current = locale;
  }, [locale]);
  // P12.08: <html lang/dir> follow the UI language (screen-reader pronunciation, mirrored layout for RTL scripts).
  useEffect(() => {
    if (globalThis.document) applyDocumentLanguage(globalThis.document.documentElement, locale);
  }, [locale]);
  const api = useMemo(() => (signedIn
    ? createBackendClient(signedIn.server.endpoint, {
      // P12 review r1: refresh through the session (600 s access TTL), never a sync read that expires silently.
      session: signedIn.tokens,
      ...(fetchFn ? { fetch: fetchFn } : {}),
    })
    : null), [signedIn, fetchFn]);
  // P10.14: the session's open store and its organization, set once the runtimes opened it.
  const [mailStore, setMailStore] = useState<{ store: MailStoreCaller; organizationId: string } | null>(null);
  const [accounts, setAccounts] = useState<number | null>(null);
  const [mailRefresh, setMailRefresh] = useState(0);
  // P21.02: the session's mail runtimes, for the sync health line.
  const [mailRuntimes, setMailRuntimes] = useState<MailRuntimes['runtimes']>([]);
  const mailHealth = useMemo(() => ({ runtimes: mailRuntimes, retry: runner.retryNow, storage: () => surface.storageStatus(), filling: runner.filling }), [mailRuntimes, surface, runner]);
  // P21.09: what a clicked new-mail notification asks for, until the mail area took it (it may be behind the app lock).
  const [arrival, setArrival] = useState<{ messageId: string | null } | null>(null);
  const arrivals = useMemo(() => ({ wanted: arrival, done: () => setArrival(null), showing: runner.showingList }), [arrival, runner]);
  // The answer to "Turn on notifications", until the store has it: that may still be opening then.
  const [notifyAnswer, setNotifyAnswer] = useState<{ newMail: boolean } | null>(null);
  // P22.02: new messages came in this session: the shell may ask about notifications.
  const [mailArrived, setMailArrived] = useState(false);
  /** The server does not sort mail, as its latest handshake said. */
  const announces = useRef(false);
  /** The server keeps the user's own folders (P25.05), as its latest handshake said. */
  const keepsFolders = useRef(false);
  const kickMail = useCallback((accountId?: string) => {
    runner.kick(accountId);
    openDrafts.changed(); // work was queued: on a public computer it exists only here until it left
  }, [runner, openDrafts]);
  const kickFolders = useCallback((now?: boolean) => {
    runner.kickFolders(now);
    openDrafts.changed();
  }, [runner, openDrafts]);
  useEffect(() => {
    void loadRuntimes().catch(() => undefined); // fetch the chunk while the user signs in
  }, []);
  useEffect(() => {
    if (!signedIn || !api) return undefined;
    const sessionStore = localStoreClient();
    if (!sessionStore) {
      setAccounts(0); // no mail on this surface, but a mailbox can be connected
      return () => setAccounts(null);
    }
    const hints = connectivityHints(connectivity);
    sessionEnd.current = null;
    // This session's close: the next session opens the store only after it (and after the session before this one).
    const after = storeClosed.current;
    let markClosed: (done: boolean) => void = () => undefined;
    storeClosed.current = new Promise<boolean>((res) => { markClosed = res; });
    const profiles = knownProfiles(webStorage('localStorage'));
    let running: MailRuntimes | null = null;
    let ended = false;
    const attempt = (): void => {
      void loadRuntimes().then(({ startMailRuntimes }) => {
        if (ended || running) return;
        hints?.removeEventListener('online', attempt);
        running = startMailRuntimes({
          api,
          store: sessionStore,
          server: signedIn.server,
          publicComputer,
          profiles,
          after,
          wakeUps: surface,
          newMail: {
            ask: () => {
              if (!ended) setMailArrived(true);
            },
            active: () => announces.current,
            watching: () => (globalThis.document.hasFocus() ? runner.list : null),
            notify: (n) => surface.notify({ ...n, background: true }),
            text: (key, params) => translate(localeNow.current, key, params),
            open: (messageId) => {
              if (!ended) setArrival({ messageId });
            },
          },
          ...(webSocket || !fetchFn ? { live: {
            endpoint: signedIn.server.endpoint, token: () => signedIn.tokens.accessToken(), webSocket, page: globalThis.document,
          } } : {}),
          session: signedIn.tokens,
          openDrafts,
          onChange: () => setMailRefresh((k) => k + 1),
          onHint: mailHints.tell,
          userFolders: () => keepsFolders.current,
          onFolderResult: folderResults.tell,
          ...(signedIn.organizationId === undefined ? {} : { organizationId: signedIn.organizationId }),
          onRuntimes: (all) => {
            if (!ended) setMailRuntimes(all);
          },
          onAccounts: (count) => {
            if (!ended) setAccounts(count);
          },
          onProfile: (organizationId) => {
            if (ended) return;
            learned.current = organizationId === null ? null : { session: signedIn, organizationId };
            setMailStore(organizationId === null ? null : { store: sessionStore as unknown as MailStoreCaller, organizationId });
            if (organizationId !== null) void signedIn.record?.save({ organizationId });
          },
          ...(hints ? { connectivity: hints } : {}),
        });
        runner.use(running);
        void running.closed.then(markClosed);
      }, () => undefined);
    };
    hints?.addEventListener('online', attempt);
    attempt();
    return () => {
      ended = true;
      runner.use(null);
      setMailStore(null);
      setAccounts(null);
      setArrival(null);
      setNotifyAnswer(null);
      setMailArrived(false);
      setMailRuntimes([]);
      hints?.removeEventListener('online', attempt);
      const end = sessionEnd.current?.end;
      const wipes = end !== undefined && wipesStore(end);
      if (running) running.stop(wipes ? 'signOut' : 'close', { everyProfile: end !== 'revoked' });
      // P20.18: the session ended before the module was loaded; what it had to wipe is marked.
      else if (wipes && !publicComputer) void after.then(loadRuntimes).then((m) => m.finishWipes(sessionStore, profiles)).then(markClosed, () => markClosed(false));
      else void after.then(() => markClosed(true));
    };
  }, [signedIn, api, publicComputer, localStoreClient, connectivity, surface, runner, openDrafts, mailHints, folderResults, fetchFn, webSocket]);
  useEffect(() => {
    if (signedIn || aside) return undefined;
    let live = true;
    void storeClosed.current.then((done) => {
      if (!live) return;
      setLeftBehind(knownProfiles(webStorage('localStorage')).all().length > 0);
      // P20.18: only now is it known whether the wipe worked.
      const last = sessionEnd.current;
      if (!last || !wipesStore(last.end)) return;
      const removed = done && !leftOf(last);
      if (last.end === 'revoked') setEndedNotice(removed ? 'signin.ended.revoked' : 'signin.ended.revokedKept');
      else setEndedNotice(removed ? null : 'signin.ended.kept');
    });
    return () => {
      live = false;
    };
  }, [signedIn, aside]);
  const removeLocalData = useCallback(async (): Promise<boolean> => {
    const client = localStoreClient();
    if (!client) return false;
    const wipe = storeClosed.current
      .then(loadRuntimes)
      .then((m) => m.wipeDevice(client, knownProfiles(webStorage('localStorage'))))
      .catch(() => false);
    // A session signed in meanwhile opens its store only after the wipe.
    storeClosed.current = wipe;
    void records?.removeAll();
    const removed = await wipe;
    if (removed) {
      setLeftBehind(false);
      setEndedNotice(null);
    }
    return removed;
  }, [localStoreClient, records]);
  // P20.02: the open question before a sign-out that would delete unsent work.
  const [question, setQuestion] = useState<{ work: UnsentWork | null; answer(signOut: boolean): void } | null>(null);
  const asking = useRef(false);
  useEffect(() => {
    if (!question) return undefined;
    // The session it was asked for ended otherwise (or the app went away): nobody signs out.
    return () => question.answer(false);
  }, [question, signedIn]);
  /** Whether the user's sign-out goes ahead: at once when nothing unsent would be lost, else as the user answers. */
  const confirmWipe = useCallback(async (): Promise<boolean> => {
    const asked = session.current;
    if (!asked || asking.current) return false;
    asking.current = true;
    try {
      let work: UnsentWork | null = null;
      if (store.current && mailStore) {
        // P21.05: what an open composer holds counts too; when it cannot be saved the question comes without numbers.
        const count = Promise.all([loadRuntimes(), openDrafts.saveAll()])
          .then(([m, saved]) => (saved
            ? m.unsentWork(mailStore.store as unknown as MailRuntimeStore, api ? m.createBodySource(api, { organizationId: mailStore.organizationId }) : undefined) : null));
        const late = new Promise<null>((res) => { setTimeout(() => res(null), COUNT_TIMEOUT_MS); });
        work = await Promise.race([count, late]).catch(() => null);
      } else if (!store.current || publicComputer) {
        work = NO_WORK; // no store, or one in memory that was never used
      }
      if (session.current !== asked) return false;
      if (work && work.drafts + work.sends + work.actions === 0) return true;
      const yes = await new Promise<boolean>((answer) => { setQuestion({ work, answer }); });
      return yes && session.current === asked;
    } finally {
      asking.current = false;
      setQuestion(null);
    }
  }, [api, mailStore, publicComputer, openDrafts]);
  // P21.05: a public computer keeps its store in memory: a reload or a closed tab loses what exists only here, so the
  // browser asks first. It asks nothing asynchronous then: the count is kept up to date, the open composers answer now.
  const onlyHere = useRef(false);
  useEffect(() => {
    if (!publicComputer || !mailStore) return undefined;
    let turn = 0;
    const recount = () => {
      const mine = ++turn;
      void loadRuntimes().then((m) => m.onlyInThisPage(mailStore.store as unknown as MailRuntimeStore))
        .then((v) => { if (mine === turn) onlyHere.current = v; }, () => undefined);
    };
    const ask = (e: BeforeUnloadEvent) => {
      if (onlyHere.current || openDrafts.unsaved()) e.preventDefault();
    };
    recount();
    const stop = openDrafts.subscribe(recount);
    window.addEventListener('beforeunload', ask);
    return () => {
      turn = -1;
      stop();
      window.removeEventListener('beforeunload', ask);
    };
  }, [publicComputer, mailStore, openDrafts, mailRefresh]);
  const dropSession = useCallback((end: SessionEnd) => {
    // Sign-out wipe (ADR-0002): this browser's push subscription goes with the session. The backend no longer pushes
    // to a device without a live session either (P10 review r1); a dropped endpoint also answers `gone` there.
    void surface.unsubscribePush().catch(() => false);
    session.current?.tokens.signOut(end);
    endSession(end, publicComputer);
    setPublicComputer(false);
  }, [surface, endSession, publicComputer]);
  const accountDeleted = useCallback(() => dropSession('account_deleted'), [dropSession]);
  const startSignIn = useCallback((server: ServerIdentity, opts?: { publicComputer: boolean; bootstrapCode?: string; again?: boolean }) => {
    if (!pending) return;
    setSignInError(null);
    const shared = opts?.publicComputer ?? false;
    rememberPublicComputer(pending, shared);
    void beginSignIn(server, {
      pending,
      openSystemBrowser: (url) => surface.openSystemBrowser(url),
      redirectUri: surface.authRedirectUri(),
      device: shared
        ? publicDeviceIdentity(surface.devicePlatform())
        : deviceIdentity(webStorage('localStorage'), surface.devicePlatform()),
      ...(opts?.bootstrapCode ? { bootstrapCode: opts.bootstrapCode } : {}),
      ...(opts?.again ? { again: true } : {}),
    });
  }, [pending, surface]);
  const endHere = useCallback((end: 'user' | 'lockout') => {
    // The backend revokes this session first (a copied token dies with it); the tokens leave memory either way.
    // The view signs out at once, but the tokens stay until the revoke settled: the revoke may first refresh an
    // expired access token (P12 review r1), and dropping them earlier would send it unauthenticated.
    const ending = session.current;
    if (!ending) return; // already ended
    // Sign-out wipe (ADR-0002): this browser's push subscription goes with the session (P10 review r1).
    void surface.unsubscribePush().catch(() => false);
    const revoke = api?.revokeSession({ sessionId: 'current', idempotencyKey: crypto.randomUUID() });
    endSession(end, publicComputer);
    setPublicComputer(false);
    void (revoke ?? Promise.resolve()).catch(() => undefined).finally(() => ending.tokens.signOut(end));
  }, [surface, api, endSession, publicComputer]);
  const signOut = useCallback(() => {
    void confirmWipe().then((yes) => { if (yes) endHere('user'); });
  }, [confirmWipe, endHere]);
  const lockOut = useCallback(() => endHere('lockout'), [endHere]);
  // P12.13: Settings' server switch remembers the verified address, signs out here and starts sign-in there.
  const switchServer = useCallback(async (server: ServerIdentity) => {
    if (!(await confirmWipe())) return; // P20.02: cancelled, nothing changed
    // P16 review r2: the surface keeps the new server's origin (Electron: the page CSP across restarts). P16.28: when
    // it cannot, the switch fails (ServerNotRemembered) before anything is saved or anyone is signed out.
    const origin = server.address.kind === 'custom' ? server.endpoint.origin : null;
    await keepBackend((o) => surface.rememberBackend(o), origin);
    addresses.save(server.address);
    endHere('user');
    startSignIn(server, { publicComputer });
  }, [addresses, confirmWipe, endHere, startSignIn, publicComputer, surface]);
  // P12.13: the session's part of Settings.
  const server = !signedIn ? null
    : checkedServer?.instanceId === signedIn.server.instanceId && signedIn.restored ? checkedServer : signedIn.server;
  useEffect(() => {
    announces.current = server !== null && announcesNewMail(server);
    keepsFolders.current = server !== null && offers(server, 'user_folders');
    if (server !== null) runner.kickFolders(); // also when it keeps none any more
  }, [server, runner]);
  useEffect(() => {
    if (!notifyAnswer || !mailStore) return;
    const { store: kept } = mailStore;
    void Promise.all([
      kept.call('setSetting', NOTIFY_ASKED_SETTING, true), ...(notifyAnswer.newMail ? [kept.call('setSetting', NEW_MAIL_SETTING, true)] : []),
    ]).catch(() => undefined).then(() => setNotifyAnswer(null));
  }, [notifyAnswer, mailStore]);
  const appLock = useMemo(
    () => (signedIn && !publicComputer ? new AppLockStore(webStorage('localStorage'), signedIn.server.instanceId) : undefined),
    [signedIn, publicComputer],
  );
  const security = useMemo<DeviceSecurityProps | undefined>(() => {
    if (!signedIn || !api) return undefined;
    return {
      sessions: createSessionsSource(api),
      appLock,
      publicComputer,
      confirmSignOutHere: confirmWipe,
      onSignedOut: () => dropSession('user'),
    };
  }, [signedIn, api, appLock, publicComputer, confirmWipe, dropSession]);
  // P14.03: the approval queue over the session's backend client.
  const approvals = useMemo<ApprovalQueueProps | undefined>(
    () => (api ? { approvals: createApprovalsSource(api) } : undefined),
    [api],
  );
  const settings = useMemo<MailAreaSettings | undefined>(() => {
    if (!server) return undefined;
    return {
      server,
      // Only verifies: the address is remembered when the member switches.
      checkServer: (input) => connectToServer(input, { store: addresses, pageOrigin, remember: false, ...(fetchFn ? { fetch: fetchFn } : {}) }),
      onChanged: () => {
        setMailRefresh((k) => k + 1);
        kickMail();
      },
      // A public computer keeps no device ID in storage (P12.07); it never registers push either.
      deviceId: (publicComputer
        ? publicDeviceIdentity(surface.devicePlatform())
        : deviceIdentity(webStorage('localStorage'), surface.devicePlatform())).id,
      publicComputer,
      preparePush: () => surface.registerServiceWorker(SERVICE_WORKER_URL),
      security,
      approvals,
    };
  }, [server, addresses, pageOrigin, fetchFn, publicComputer, surface, kickMail, security, approvals]);
  const consentSource = useMemo(
    () => (api && consentRequest ? createMcpConsentSource(api, consentRequest) : null),
    [api, consentRequest],
  );
  const leaveConsent = useCallback(() => {
    forgetConsentRequest(pending);
    setConsentRequest(null);
  }, [pending]);
  const toClient = useCallback((url: string) => {
    forgetConsentRequest(pending);
    (navigate ?? ((u: string) => globalThis.location.assign(u)))(url);
  }, [pending, navigate]);
  /** From the user's click in the shell's question (P22.02). */
  const enableNotifications = useCallback(async (): Promise<boolean> => {
    if (!server || !api) return false;
    // Background push when this server and surface offer it (registered in the session's organization); else a
    // local test notification, shown only while the app is open. Loaded on the click (entry budget, §16.1).
    const { createPushRegistrar } = await import('../sync/push');
    const push = createPushRegistrar({
      api,
      adapter: surface,
      server,
      deviceId: deviceIdentity(webStorage('localStorage'), surface.devicePlatform()).id,
      publicComputer,
      organizationId: async () => (await api.getMe()).organization_id,
      prepare: () => surface.registerServiceWorker(SERVICE_WORKER_URL),
    });
    const pushed = push.available && (await push.enable()) === 'enabled';
    const local = announcesNewMail(server);
    // Without `classification` push brings only due reminders; new mail is announced here (P21.09).
    const on = pushed || ((local || !push.available)
      && await surface.notify({ title: translate(locale, 'onboarding.first.notifyShown'), background: push.available }));
    setNotifyAnswer({ newMail: on && local });
    return on;
  }, [server, api, surface, publicComputer, locale]);
  const notifyAsk = useMemo(() => (mailArrived ? { enable: enableNotifications } : undefined), [mailArrived, enableNotifications]);
  const mail = api && mailStore ? (shell: Shell): ReactNode => (
      <MailArea shell={shell} api={api} organizationId={mailStore.organizationId} store={mailStore.store} features={server?.features ?? NO_FEATURES} refreshKey={mailRefresh} hints={mailHints} kick={kickMail} kickFolders={kickFolders} folderResults={folderResults} onVisible={runner.showing} arrivals={arrivals} {...(notifyAsk ? { notifyAsk } : {})} health={mailHealth} surface={surface} publicComputer={publicComputer}
        {...(server ? { push: { server, publicComputer } } : {})}
        {...(settings ? { settings } : {})} onSwitchServer={switchServer} onAccountDeleted={accountDeleted} />
  ) : undefined;
  const onboarding = useMemo<SignedInOnboarding | undefined>(() => {
    if (!server || !api) return undefined;
    return {
      api,
      openExternal: (url) => surface.openExternalLink(url),
      copyText: (text) => surface.copyText(text),
      redirectUri: surface.authRedirectUri(),
      pending,
      onConnected: () => kickMail(),
      classification: offers(server, 'classification'),
      ai: offers(server, 'ai'),
    };
  }, [server, api, surface, pending, kickMail]);
  const organizationId = mailStore?.organizationId;
  const reconnector = useMemo(() => {
    if (!signedIn || !api) return null;
    const { returnTo, ...reconnect } = createReconnector({
      api,
      organizationId,
      pending,
      authorize: async (accountId) => surface.openExternalLink(await startMailboxSignIn(api, accountId, surface.authRedirectUri(), pending)),
      onRenewed: async (accountId) => {
        await mailStore?.store.call('accountRenewed', accountId).catch(() => undefined);
        setMailRefresh((k) => k + 1);
        kickMail();
      },
    });
    return {
      ...reconnect,
      signInAgain: async (accountId: string) => {
        if (!(await openDrafts.saveAll())) return false;
        // A public computer keeps its store in memory: leaving the page loses unsent work, so ask first.
        if (publicComputer && !(await confirmWipe())) return true;
        returnTo(accountId);
        startSignIn(signedIn.server, { publicComputer, again: true });
        return true;
      },
    };
  }, [signedIn, api, organizationId, mailStore, pending, surface, openDrafts, publicComputer, confirmWipe, startSignIn, kickMail]);
  const unlocked = useCallback(() => setStartLocked(false), []);
  /** On the web an empty address is the server of this page: it says itself who it is (P22.37). A shell has none. */
  const ownServer = useMemo(() => (surface.devicePlatform() !== 'web' || !pageOrigin ? undefined : {
    host: new URL(endpointFor({ kind: 'official' }, pageOrigin).httpBase).host,
    ask: (signal: AbortSignal) => connectToServer('', { store: addresses, pageOrigin, remember: false, signal, ...(fetchFn ? { fetch: fetchFn } : {}) }),
  }), [surface, pageOrigin, addresses, fetchFn]);
  const waiting = aside || (startStep !== 'ready' && !signedIn);
  return (
    <main id="app-root" data-backend={backend}>
      <I18nProvider locale={locale}>
        <OpenDraftsContext value={openDrafts}>
        <ReconnectContext value={reconnector}>
        {waiting ? (
          <StartScreen step={startStep === 'ready' ? 'elsewhere' : startStep} onRetry={() => actions.current.retry()} onSignIn={() => setStep('ready')}
            onUseHere={() => actions.current.useHere()} />
        ) : (
        <>
        {consentSource ? (
          // P20.03: a restored session answers no consent request before the app lock's passcode either.
          <AppLockGate store={appLock} startLocked={startLocked} onUnlocked={unlocked} onLockout={lockOut}>
            <Suspense fallback={null}>
              <McpConsent source={consentSource} navigate={toClient} onClose={leaveConsent} />
            </Suspense>
          </AppLockGate>
        ) : (
          <AppShell
            session={null}
            onboarding={onboarding ? { ...onboarding, callback: mailboxCallback } : undefined}
            mailboxReturned={mailboxReturned}
            signedIn={server}
            signInError={signInError}
            initialAddress={resumeCheck && resumeAddress !== null ? resumeAddress : addressText(addresses.load())}
            defaultServer={addresses.defaultServer()}
            ownServer={ownServer}
            above={
              <>
                {deletionPage ? <AccountDeletionInfo /> : null}
                {consentRequest ? <Suspense fallback={null}><McpConsentSignIn /></Suspense> : null}
              </>
            }
            autoConnect={resumeCheck}
            connect={connect}
            appLock={appLock}
            accounts={accounts}
            mail={mail}
            signIn={startSignIn}
            signOut={signOut}
            lockOut={lockOut}
            startLocked={startLocked}
            onUnlocked={unlocked}
            dismissNotice={() => setSignInError(null)}
            signOutQuestion={question ? <SignOutQuestion work={question.work} onAnswer={question.answer} /> : null}
            sessionEnded={endedNotice}
            leftBehind={leftBehind}
            removeLocalData={removeLocalData}
          />
        )}
        </>
        )}
        </ReconnectContext>
        </OpenDraftsContext>
      </I18nProvider>
    </main>
  );
}

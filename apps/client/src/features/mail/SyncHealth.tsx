// SPDX-License-Identifier: AGPL-3.0-only
// Connection / sync health and offline scope (P11.09, UX-13 with the offline part of UX-12; model in syncHealth.ts).
//   - `SyncHealthProvider` reads the runtimes and the store once for all parts below it (`useSyncHealth`), so that a run that
//     starts or ends renders them and not the workspace; the parts (P22.03): `SyncFoot`, a dot and a short text in the foot
//     of the sidebar, opens the details; `SyncProblem`, over the list and only while something is wrong: offline / server
//     unavailable / signed out / provider outage / needs attention, what to know, the last successful sync, what is still
//     waiting, and "Retry now", which does what a connection that came back does (P26.21); a hidden status line tells every change of the
//     state to screen readers; `ReconnectNotices`, one for each mailbox whose provider refused the sign-in (P20.13);
//   - details (a dialog): each mailbox's connection and last sync, the pending operations (waiting, retrying, being confirmed,
//     queued sends) and the changes that were rolled back, each with its reason, Retry and Dismiss;
//   - storage: what the device holds, the quota the surface reports and, unless storage is persistent, that the device
//     may clear the offline copy (it downloads again from the server);
//   - offline cache scope per mailbox (OfflineScopeList.tsx, also in Settings since P12.05).
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Dialog } from '../../design/controls/Dialog';
import { Icon } from '../../design/Icon';
import { triangleAlert } from '../../design/icons/entry';
import { wifiOff } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MailboxAccount } from '../../store/importance';
import type { StorageStatus } from '../../platform/adapter';
import type { MailStoreCaller } from '../../store/mailbox';
import type { MailboxScope } from '../../store/offlineScope';
import type { LocalAction } from '../../store/outboxApply';
import type { RuntimeHealth } from '../../sync/runtime';
import { formatSize } from './formatSize';
import { ReconnectMailbox } from '../mailboxes/ReconnectMailbox';
import { OfflineScopeList } from './OfflineScopeList';
import { type HealthInputs, type HealthLevel, type SyncHealthView, buildSyncHealth, relativeTime, rollbackReason } from './syncHealth';

/** A mail runtime as the health parts see it (MailRuntime implements it). */
export interface HealthRuntime {
  readonly health: RuntimeHealth;
  subscribe(fn: () => void): () => void;
  kick(): Promise<unknown>;
  /** The same, and what waits for a retry goes at once (P22.34). */
  retryNow(): Promise<unknown>;
}

export interface SyncHealthProps {
  store: MailStoreCaller;
  runtimes: readonly HealthRuntime[];
  /** Renews the session and runs everything (P26.21); omitted = only the runtimes. Settles when that is over. */
  retry?(): Promise<unknown>;
  /** Mailbox labels by account ID (default: the provider preset). */
  labels?: ReadonlyMap<string, string>;
  /** The surface's storage status (PlatformAdapter.storageStatus: it only reads); omitted = not reported. */
  storage?: () => Promise<StorageStatus>;
  /** A new value reloads (the store changed underneath). */
  refreshKey?: number;
  now?: () => Date;
  /** Called after the user changed the store (retry, dismiss, scope). */
  onChanged?(): void;
}

interface Loaded {
  inputs: Omit<HealthInputs, 'runtimes'>;
  scopes: MailboxScope[];
}

function useRuntimeHealth(runtimes: readonly HealthRuntime[]): readonly RuntimeHealth[] {
  const subscribe = useCallback((fn: () => void) => {
    const offs = runtimes.map((r) => r.subscribe(fn));
    return () => offs.forEach((off) => off());
  }, [runtimes]);
  // A string snapshot: it changes exactly when one runtime's health does (useSyncExternalStore needs a stable value).
  const key = useSyncExternalStore(subscribe, () => JSON.stringify(runtimes.map((r) => r.health)));
  return useMemo(() => JSON.parse(key) as RuntimeHealth[], [key]);
}

interface SyncHealthState {
  level: HealthLevel | 'unknown' | 'loading';
  /** Null while loading, or when the device could not be read. */
  view: SyncHealthView | null;
  /** What a mailbox is called: its address, else its provider. */
  label(accountId: string): string;
  /** The last success, in words. */
  when(iso: string | null): string;
  retryAll(): void;
  /** What `retryAll` began still runs. */
  retrying: boolean;
  openDetails(): void;
}

const SyncHealthContext = createContext<SyncHealthState | null>(null);

/** The state of the sync, for the parts under a SyncHealthProvider; null without one. */
export function useSyncHealth(): SyncHealthState | null {
  return useContext(SyncHealthContext);
}

const onConnection = (fn: () => void) => {
  globalThis.addEventListener('online', fn);
  globalThis.addEventListener('offline', fn);
  return () => {
    globalThis.removeEventListener('online', fn);
    globalThis.removeEventListener('offline', fn);
  };
};

/** The browser says that there is no connection. */
const useCut = () => useSyncExternalStore(onConnection, () => globalThis.navigator?.onLine === false, () => false);

/** No connection: the browser says so, or the last sync got no answer. */
export function useOffline(): boolean {
  const health = useSyncHealth();
  const cut = useCut();
  return cut || health?.level === 'offline';
}

/** Neither the connection nor the server is known to be away. */
export function useReachable(): boolean {
  const health = useSyncHealth();
  return !useOffline() && health?.level !== 'server_unavailable';
}

export function SyncHealthProvider({ store, runtimes, retry, labels, storage, refreshKey, now = () => new Date(), onChanged, children }: SyncHealthProps & { children: ReactNode }) {
  const t = useT();
  const locale = useLocale();
  const health = useRuntimeHealth(runtimes);
  const cut = useCut();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [details, setDetails] = useState(false);
  const [space, setSpace] = useState<StorageStatus | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retried = useRef(false);
  const [, setTick] = useState(0); // re-renders every 30 s so "5 minutes ago" stays true
  const running = health.some((h) => h.status === 'running');

  useEffect(() => {
    const h = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(h);
  }, []);

  useEffect(() => {
    if (running) return undefined;
    let live = true;
    void Promise.all([
      store.call('listAccounts'), store.call('listSyncHealth'), store.call('listActions'), store.call('listDrafts'),
      store.call('listOfflineScopes'),
    ]).then(([accounts, records, actions, drafts, scopes]) => {
      if (!live) return;
      setLoaded({ inputs: { accounts, records, actions, drafts }, scopes });
      setFailed(false);
    }, () => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [store, refreshKey, reload, running]);

  useEffect(() => {
    if (!storage || !details) return undefined;
    let live = true;
    void storage().then((s) => live && setSpace(s), () => live && setSpace(null));
    return () => {
      live = false;
    };
  }, [storage, details, reload]);

  const changed = () => {
    setReload((n) => n + 1);
    onChanged?.();
  };
  const retryAll = () => {
    if (retried.current) return; // a second press before the button is off
    retried.current = true;
    setRetrying(true);
    void (retry?.() ?? Promise.all(runtimes.map((r) => r.retryNow()))).catch(() => undefined).then(() => {
      retried.current = false;
      setRetrying(false);
      setReload((n) => n + 1);
    });
  };
  const runtimeOf = (accountId: string) => runtimes.find((r) => r.health.accountId === accountId);
  const retryAction = async (a: LocalAction) => {
    await store.call('retryAction', a.actionId).catch(() => undefined);
    changed();
    void runtimeOf(a.accountId)?.kick();
  };
  const dismissAction = async (a: LocalAction) => {
    await store.call('dismissAction', a.actionId).catch(() => undefined);
    changed();
  };

  const view = loaded ? buildSyncHealth({ ...loaded.inputs, runtimes: health }) : null;
  const at = now();
  const when = (iso: string | null) => {
    if (iso === null) return t('mail.health.never');
    return relativeTime(iso, at, locale) ?? t('mail.health.justNow');
  };
  const label = (id: string) => labels?.get(id) ?? loaded?.inputs.accounts.find((a) => a.accountId === id)?.providerPreset ?? id;
  const state: SyncHealthState = {
    // the runtimes notice it only with their next request
    level: view ? (cut ? 'offline' : view.level) : (failed ? 'unknown' : 'loading'), view, label, when, retryAll, retrying, openDetails: () => setDetails(true),
  };

  return (
    <SyncHealthContext value={state}>
      {children}
      {details && loaded && view ? (
        <Dialog title={t('mail.health.title')} wide described={false} onClose={() => setDetails(false)}
          actions={<button type="button" className="btn btn-secondary" data-action="sync-details-close" onClick={() => setDetails(false)}>{t('mail.why.close')}</button>}>
          <div id="sync-health-details" className="sync-health-details">
            <h3>{t('mail.health.mailboxes')}</h3>
            <ul className="sync-health-mailboxes">
              {view.mailboxes.map((m) => (
                <li key={m.accountId} data-account-id={m.accountId} data-issue={m.issue ?? m.problem ?? 'ok'}>
                  <span className="mailbox-name" dir="auto">{label(m.accountId)}</span>{' '}
                  <span className="mailbox-state">
                    {m.issue !== null ? t(`mail.health.issue.${m.issue}`) : m.problem !== null ? t(`mail.health.problem.${m.problem}`) : t('mail.health.issue.ok')}
                  </span>{' '}
                  <span className="mailbox-last">{t('mail.health.lastSync', { when: when(m.lastSuccessAt) })}</span>
                </li>
              ))}
            </ul>

            <h3>{t('mail.health.pending')}</h3>
            <ul className="sync-health-pending">
              <li data-count="waiting">{t('mail.health.waiting', { count: view.waiting })}</li>
              <li data-count="retrying">{t('mail.health.retryingCount', { count: view.retrying })}</li>
              <li data-count="confirming">{t('mail.health.confirming', { count: view.confirming })}</li>
              <li data-count="sends">{t('mail.health.queuedSends', { count: view.queuedSends })}</li>
              {view.failedSends > 0 ? <li data-count="failed-sends">{t('mail.health.failedSends', { count: view.failedSends })}</li> : null}
            </ul>
            {view.rolledBack.length > 0 ? (
              <>
                <h3>{t('mail.health.rolledBack')}</h3>
                <ul className="sync-health-rolled-back">
                  {view.rolledBack.map((a) => (
                    <li key={a.actionId} data-action-id={a.actionId}>
                      <span className="rolled-back-text">
                        {t('mail.health.rolledBackItem', {
                          action: actionLabel(t, a), count: a.messageIds.length, mailbox: label(a.accountId),
                          reason: t(`mail.health.reason.${rollbackReason(a.errorCode)}`),
                        })}
                      </span>
                      <button type="button" className="btn btn-secondary" data-action="action-retry" onClick={() => void retryAction(a)}>{t('mail.health.retryAction')}</button>
                      <button type="button" className="btn btn-quiet" data-action="action-dismiss" onClick={() => void dismissAction(a)}>{t('mail.health.dismissAction')}</button>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}

            <h3>{t('mail.health.storage')}</h3>
            <p className="sync-health-storage" data-persisted={space?.persisted ? 'true' : 'false'}>
              {t('mail.health.storageUsed', { size: formatSize(loaded.scopes.reduce((n, s) => n + s.cachedBytes, 0), locale) })}
              {space?.quota !== undefined ? <>{' '}{t('mail.health.storageQuota', {
                usage: formatSize(space.usage ?? 0, locale), quota: formatSize(space.quota, locale),
              })}</> : null}
            </p>
            {space?.persisted ? null : <p className="sync-health-eviction">{t('mail.health.eviction')}</p>}

            <h3>{t('mail.health.scope')}</h3>
            <p className="sync-health-scope-note">{t('mail.health.scopeNote')}</p>
            <OfflineScopeList store={store} scopes={loaded.scopes} label={label} now={now} onChanged={changed} />
          </div>
        </Dialog>
      ) : null}
    </SyncHealthContext>
  );
}

/** Without the full stop of a sentence: it stands in a line with something after it. */
const short = (text: string) => text.replace(/\.$/, '');

/** So many characters at the end of a name stay as long as they have room: the foot is 116 px wide at 1024 px with text at 200 %. */
const NAME_END = 6;

/** "{account}: sign-in needed": a name without room is cut in its middle, the words after it never (P26.18). */
function SignInOf({ name }: { name: string }) {
  const [before = '', after = ''] = useT()('mail.health.signInOf').split('{account}');
  const letters = [...name];
  // the sign that follows the name stays on its line
  const sign = after.split(' ', 1)[0] ?? '';
  return (
    <>
      {before}
      <span className="cut-middle"><span className="cut-start">{letters.slice(0, -NAME_END).join('')}</span><span className="cut-end">{letters.slice(-NAME_END).join('')}{sign}</span></span>
      {after.slice(sign.length)}
    </>
  );
}

/** In the foot of the sidebar: how the sync stands, in a few words; opens the details. */
export function SyncFoot() {
  const t = useT();
  const health = useSyncHealth();
  if (!health || health.level === 'loading') return <span data-sync-foot="" data-level="loading" aria-busy="true" />;
  const { level, view, label, when } = health;
  if (level === 'unknown' || !view) return <span className="sync-foot" data-sync-foot="" data-level="unknown"><span className="sync-dot" /><span>{short(t('mail.health.loadFailed'))}</span></span>;
  const refused = level === 'attention' ? view.mailboxes.filter((m) => m.issue === 'sign_in') : [];
  const [first] = refused;
  const text = level === 'ok' && view.waiting > 0 ? short(t('mail.health.waitingShort', { count: view.waiting }))
    : level === 'ok' ? `${short(t('mail.health.level.ok'))}, ${when(view.lastSyncAt)}`
    : first ? refused.length === 1 ? <SignInOf name={label(first.accountId)} /> : t('mail.health.signInCount', { count: refused.length })
      : short(t(`mail.health.level.${level}`));
  return (
    <button type="button" className="sync-foot" data-sync-foot="" data-level={level} data-action="sync-details" aria-haspopup="dialog" title={t('mail.health.showDetails')} onClick={health.openDetails}>
      <span className="sync-dot" /><span>{text}</span>
    </button>
  );
}

/** Over the list while something is wrong that is not one mailbox's sign-in or an unsent message: those have their own place. */
export function SyncProblem() {
  const t = useT();
  const health = useSyncHealth();
  if (!health) return null;
  const { level, view, when } = health;
  const told = level === 'loading' ? null : level === 'unknown' ? t('mail.health.loadFailed') : t(`mail.health.level.${level}`);
  const problem = view === null || level === 'ok' || level === 'syncing' || level === 'loading' || level === 'unknown'
    || (level === 'attention' && view.rolledBack.length === 0 && !view.mailboxes.some((m) => m.problem === 'error')) ? null : level;
  const waiting = view ? view.waiting + view.queuedSends : 0;
  return (
    <>
      <p className="visually-hidden" role="status" data-sync-status={level}>{told}</p>
      {view && problem !== null ? (
        <section className="notice list-notice sync-health" data-tone={problem === 'offline' ? 'neutral' : 'warning'} data-level={problem} aria-label={t('mail.health.title')}>
          <Icon of={problem === 'offline' ? wifiOff : triangleAlert} />
          <div>
            <p className="sync-health-status">
              <b className="sync-health-level">{t(`mail.health.level.${problem}`)}</b>{' '}
              <span className="sync-health-last">{t('mail.health.lastSync', { when: when(view.lastSyncAt) })}</span>
              {waiting > 0 ? <>{' '}<span className="sync-health-waiting">{t('mail.health.waitingShort', { count: waiting })}</span></> : null}
            </p>
            <p className="sync-health-explain">{t(`mail.health.explain.${problem}`)}</p>
            <p className="notice-actions">
              <button type="button" className="btn btn-link" data-action="sync-retry" disabled={view.running || health.retrying} onClick={health.retryAll}>
                {view.running || health.retrying ? t('mail.health.retrying') : t('mail.health.retry')}
              </button>
              {view.rolledBack.length > 0 ? <button type="button" className="btn btn-link" data-action="sync-show" onClick={health.openDetails}>{t('mail.health.showDetails')}</button> : null}
            </p>
          </div>
        </section>
      ) : null}
    </>
  );
}

/**
 * A mailbox whose provider refused the sign-in, with the way to renew it. The form belongs to the mailbox and not to its
 * state: after a password that was refused too it is open again.
 */
export function ReconnectNotices({ accounts, labels }: { accounts: readonly MailboxAccount[]; labels: ReadonlyMap<string, string> }) {
  const t = useT();
  return accounts.map((a) => {
    const asks = a.connectionState === 'auth_required';
    return (
      <div key={a.accountId} data-account-id={a.accountId} {...(asks ? { className: 'notice list-notice', 'data-tone': 'warning', 'data-problem': 'sign-in' } : { hidden: true })}>
        {asks ? <Icon of={triangleAlert} /> : null}
        <div>
          {asks ? <p><b dir="auto">{labels.get(a.accountId) ?? a.providerPreset}</b><br />{t('mail.health.issue.sign_in')}</p> : null}
          <ReconnectMailbox accountId={a.accountId} providerPreset={a.providerPreset} state={a.connectionState} />
        </div>
      </div>
    );
  });
}

function actionLabel(t: ReturnType<typeof useT>, a: LocalAction): string {
  switch (a.kind) {
    case 'archive': return t('mail.actions.archive');
    case 'trash': return t('mail.actions.trash');
    case 'move': return t('mail.health.kind.move');
    case 'set_read': return a.value === false ? t('mail.actions.unread') : t('mail.actions.read');
    case 'set_flagged': return a.value === false ? t('mail.actions.unstar') : t('mail.actions.star');
  }
}

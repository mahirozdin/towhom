// SPDX-License-Identifier: AGPL-3.0-only
// Connection / sync health and offline scope (P11.09, UX-13 with the offline part of UX-12; model in syncHealth.ts).
//   - status line (role="status"): offline / server unavailable / signed out / provider outage / needs attention /
//     syncing / up to date, with the last successful sync and what is still waiting; "Retry now" runs every mailbox's
//     sync at once;
//   - details: each mailbox's connection and last sync, the pending operations (waiting, retrying, being confirmed,
//     queued sends) and the changes that were rolled back, each with its reason, Retry and Dismiss;
//   - storage: what the device holds, the quota the surface reports and, unless storage is persistent, that the device
//     may clear the offline copy (it downloads again from the server);
//   - offline cache scope per mailbox (7 / 30 / 90 / 365 days / all mail): narrowing first says how much it removes
//     from this device and that nothing on the server or at the provider changes.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { StorageStatus } from '../../platform/adapter';
import type { MailStoreCaller } from '../../store/mailbox';
import { OFFLINE_SCOPES, isNarrower, type MailboxScope, type OfflineScope, type ScopeChange } from '../../store/offlineScope';
import type { LocalAction } from '../../store/outboxApply';
import type { RuntimeHealth } from '../../sync/runtime';
import { formatSize } from './Attachments';
import { type HealthInputs, type SyncHealthView, buildSyncHealth, relativeTime, rollbackReason } from './syncHealth';

/** A mail runtime as the panel sees it (MailRuntime implements it). */
export interface HealthRuntime {
  readonly health: RuntimeHealth;
  subscribe(fn: () => void): () => void;
  kick(): Promise<unknown>;
}

export interface SyncHealthPanelProps {
  store: MailStoreCaller;
  runtimes: readonly HealthRuntime[];
  /** Mailbox labels by account ID (default: the provider preset). */
  labels?: ReadonlyMap<string, string>;
  /** The surface's storage status (PlatformAdapter.requestPersistentStorage); omitted = not reported. */
  storage?: () => Promise<StorageStatus>;
  /** A new value reloads (the store changed underneath). */
  refreshKey?: number;
  now?: () => Date;
  /** Called after the panel changed the store (retry, dismiss, scope). */
  onChanged?(): void;
}

interface Loaded {
  inputs: Omit<HealthInputs, 'runtimes'>;
  scopes: MailboxScope[];
}

type ScopeStep =
  | { step: 'idle' }
  | { step: 'confirm'; change: ScopeChange }
  | { step: 'done'; change: ScopeChange }
  | { step: 'failed' };

function useRuntimeHealth(runtimes: readonly HealthRuntime[]): readonly RuntimeHealth[] {
  const subscribe = useCallback((fn: () => void) => {
    const offs = runtimes.map((r) => r.subscribe(fn));
    return () => offs.forEach((off) => off());
  }, [runtimes]);
  // A string snapshot: it changes exactly when one runtime's health does (useSyncExternalStore needs a stable value).
  const key = useSyncExternalStore(subscribe, () => JSON.stringify(runtimes.map((r) => r.health)));
  return useMemo(() => JSON.parse(key) as RuntimeHealth[], [key]);
}

export function SyncHealthPanel({ store, runtimes, labels, storage, refreshKey, now = () => new Date(), onChanged }: SyncHealthPanelProps) {
  const t = useT();
  const locale = useLocale();
  const health = useRuntimeHealth(runtimes);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [details, setDetails] = useState(false);
  const [space, setSpace] = useState<StorageStatus | null>(null);
  const [scopeStep, setScopeStep] = useState<Readonly<Record<string, ScopeStep>>>({});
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
    for (const r of runtimes) void r.kick().finally(() => setReload((n) => n + 1));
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
  const chooseScope = async (s: MailboxScope, next: OfflineScope) => {
    try {
      if (isNarrower(next, s.scope)) {
        const change = await store.call('previewOfflineScope', s.accountId, next, now().toISOString());
        if (change.purgedBodies > 0) {
          setScopeStep((m) => ({ ...m, [s.accountId]: { step: 'confirm', change } }));
          return;
        }
      }
      await applyScope(s.accountId, next);
    } catch {
      setScopeStep((m) => ({ ...m, [s.accountId]: { step: 'failed' } }));
    }
  };
  const applyScope = async (accountId: string, next: OfflineScope) => {
    try {
      const change = await store.call('setOfflineScope', accountId, next, now().toISOString());
      setScopeStep((m) => ({ ...m, [accountId]: { step: 'done', change } }));
      changed();
    } catch {
      setScopeStep((m) => ({ ...m, [accountId]: { step: 'failed' } }));
    }
  };

  if (failed && !loaded) return <section className="sync-health" data-level="unknown"><p role="status">{t('mail.health.loadFailed')}</p></section>;
  if (!loaded) return <section className="sync-health" data-level="loading" aria-busy="true" />;

  const view: SyncHealthView = buildSyncHealth({ ...loaded.inputs, runtimes: health });
  const at = now();
  const when = (iso: string | null) => {
    if (iso === null) return t('mail.health.never');
    return relativeTime(iso, at, locale) ?? t('mail.health.justNow');
  };
  const label = (id: string) => labels?.get(id) ?? loaded.inputs.accounts.find((a) => a.accountId === id)?.providerPreset ?? id;
  const issue = view.level === 'ok' || view.level === 'syncing' ? null : view.level;
  const problem = issue !== null;
  const totalBytes = loaded.scopes.reduce((n, s) => n + s.cachedBytes, 0);

  return (
    <section className="sync-health" data-level={view.level} aria-labelledby="sync-health-title">
      <div className="sync-health-bar">
        <h2 id="sync-health-title" className="visually-hidden">{t('mail.health.title')}</h2>
        <p className="sync-health-status" role="status" aria-live="polite">
          <span className="sync-health-level">{t(`mail.health.level.${view.level}`)}</span>{' '}
          <span className="sync-health-last">{t('mail.health.lastSync', { when: when(view.lastSyncAt) })}</span>
          {view.waiting + view.queuedSends > 0 ? (
            <>{' '}<span className="sync-health-waiting">{t('mail.health.waitingShort', { count: view.waiting + view.queuedSends })}</span></>
          ) : null}
        </p>
        {problem ? (
          <button type="button" data-action="sync-retry" disabled={view.running} onClick={retryAll}>
            {view.running ? t('mail.health.retrying') : t('mail.health.retry')}
          </button>
        ) : null}
        <button type="button" data-action="sync-details" aria-expanded={details} aria-controls="sync-health-details"
          onClick={() => setDetails((d) => !d)}>
          {details ? t('mail.health.hideDetails') : t('mail.health.showDetails')}
        </button>
      </div>
      {issue !== null ? <p className="sync-health-explain">{t(`mail.health.explain.${issue}`)}</p> : null}
      {details ? (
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
                    <button type="button" data-action="action-retry" onClick={() => void retryAction(a)}>{t('mail.health.retryAction')}</button>
                    <button type="button" data-action="action-dismiss" onClick={() => void dismissAction(a)}>{t('mail.health.dismissAction')}</button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          <h3>{t('mail.health.storage')}</h3>
          <p className="sync-health-storage" data-persisted={space?.persisted ? 'true' : 'false'}>
            {t('mail.health.storageUsed', { size: formatSize(totalBytes, locale) })}
            {space?.quota !== undefined ? <>{' '}{t('mail.health.storageQuota', {
              usage: formatSize(space.usage ?? 0, locale), quota: formatSize(space.quota, locale),
            })}</> : null}
          </p>
          {space?.persisted ? null : <p className="sync-health-eviction">{t('mail.health.eviction')}</p>}

          <h3>{t('mail.health.scope')}</h3>
          <p className="sync-health-scope-note">{t('mail.health.scopeNote')}</p>
          <ul className="sync-health-scopes">
            {loaded.scopes.map((s) => {
              const step = scopeStep[s.accountId] ?? { step: 'idle' };
              return (
                <li key={s.accountId} data-account-id={s.accountId} data-scope={String(s.scope)}>
                  <label>
                    <span dir="auto">{label(s.accountId)}</span>
                    <select name="offline-scope" value={String(s.scope)} disabled={step.step === 'confirm'}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        const next = OFFLINE_SCOPES.find((o) => String(o) === v);
                        if (next !== undefined) void chooseScope(s, next);
                      }}>
                      {OFFLINE_SCOPES.map((o) => <option key={String(o)} value={String(o)}>{t(`mail.health.scopeOption.${o}`)}</option>)}
                    </select>
                  </label>
                  <span className="scope-held">{t('mail.health.scopeHeld', { count: s.cachedBodies, size: formatSize(s.cachedBytes, locale) })}</span>
                  {step.step === 'confirm' ? (
                    <div className="scope-confirm" role="alertdialog" aria-label={t('mail.health.scopeConfirmTitle')}>
                      <p>{t('mail.health.scopeConfirm', {
                        count: step.change.purgedBodies, size: formatSize(step.change.purgedBytes, locale),
                        scope: t(`mail.health.scopeOption.${step.change.scope}`),
                      })}</p>
                      <button type="button" data-action="scope-confirm" onClick={() => void applyScope(s.accountId, step.change.scope)}>
                        {t('mail.health.scopeConfirmYes')}
                      </button>
                      <button type="button" data-action="scope-cancel" onClick={() => setScopeStep((m) => ({ ...m, [s.accountId]: { step: 'idle' } }))}>
                        {t('mail.health.scopeConfirmNo')}
                      </button>
                    </div>
                  ) : null}
                  {step.step === 'done' ? (
                    <p className="scope-result" role="status">{t('mail.health.scopeSaved', { count: step.change.purgedBodies })}</p>
                  ) : null}
                  {step.step === 'failed' ? <p className="scope-result" role="alert">{t('mail.health.scopeFailed')}</p> : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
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

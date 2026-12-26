// SPDX-License-Identifier: AGPL-3.0-only
// Offline cache scope per mailbox (P11.09, the offline part of UX-12; shared by the sync health details and Settings
// since P12.05): 7 / 30 / 90 / 365 days / all mail. Narrowing first says how much it removes from this device and that
// nothing on the server or at the provider changes; widening needs no confirmation.
import { useState } from 'react';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MailStoreCaller } from '../../store/mailbox';
import { OFFLINE_SCOPES, isNarrower, type MailboxScope, type OfflineScope, type ScopeChange } from '../../store/offlineScope';
import { formatSize } from './formatSize';

type ScopeStep =
  | { step: 'idle' }
  | { step: 'confirm'; change: ScopeChange }
  | { step: 'done'; change: ScopeChange }
  | { step: 'asking' }
  | { step: 'failed' }
  | { step: 'refused' };

export interface OfflineScopeListProps {
  store: MailStoreCaller;
  scopes: readonly MailboxScope[];
  /** The mailbox's name for an account ID. */
  label(accountId: string): string;
  now?: () => Date;
  /** What the window means, under its name (Settings). */
  hint?: string;
  /** P22.07: asks the server for the mail of a wider window before it is saved; what it refuses changes nothing here. */
  onWider?(accountId: string, scope: OfflineScope): Promise<unknown>;
  /** Called after a scope was saved (the caller reloads). */
  onChanged?(): void;
}

export function OfflineScopeList({ store, scopes, label, now = () => new Date(), hint, onWider, onChanged }: OfflineScopeListProps) {
  const t = useT();
  const locale = useLocale();
  const [scopeStep, setScopeStep] = useState<Readonly<Record<string, ScopeStep>>>({});

  const chooseScope = async (s: MailboxScope, next: OfflineScope) => {
    try {
      if (isNarrower(next, s.scope)) {
        const change = await store.call('previewOfflineScope', s.accountId, next, now().toISOString());
        if (change.purgedBodies > 0) {
          setScopeStep((m) => ({ ...m, [s.accountId]: { step: 'confirm', change } }));
          return;
        }
      } else if (onWider) {
        setScopeStep((m) => ({ ...m, [s.accountId]: { step: 'asking' } }));
        try {
          await onWider(s.accountId, next);
        } catch {
          setScopeStep((m) => ({ ...m, [s.accountId]: { step: 'refused' } }));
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
      onChanged?.();
    } catch {
      setScopeStep((m) => ({ ...m, [accountId]: { step: 'failed' } }));
    }
  };

  return (
    <ul className="sync-health-scopes">
      {scopes.map((s) => {
        const step = scopeStep[s.accountId] ?? { step: 'idle' };
        return (
          <li key={s.accountId} data-account-id={s.accountId} data-scope={String(s.scope)}>
            <label>
              <span dir="auto">{label(s.accountId)}{hint ? <small>{hint}</small> : null}</span>
              <select className="input" name="offline-scope" value={String(s.scope)} disabled={step.step === 'confirm' || step.step === 'asking'}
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
                <button type="button" className="btn btn-danger" data-action="scope-confirm" onClick={() => void applyScope(s.accountId, step.change.scope)}>
                  {t('mail.health.scopeConfirmYes')}
                </button>
                <button type="button" className="btn btn-quiet" data-action="scope-cancel" onClick={() => setScopeStep((m) => ({ ...m, [s.accountId]: { step: 'idle' } }))}>
                  {t('mail.health.scopeConfirmNo')}
                </button>
              </div>
            ) : null}
            {step.step === 'done' ? (
              <p className="scope-result" role="status">{t('mail.health.scopeSaved', { count: step.change.purgedBodies })}</p>
            ) : null}
            {step.step === 'failed' ? <p className="scope-result" role="alert">{t('mail.health.scopeFailed')}</p> : null}
            {step.step === 'refused' ? <p className="scope-result" role="alert">{t('settings.offline.refused')}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}

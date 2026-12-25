// SPDX-License-Identifier: AGPL-3.0-only
// Settings sections of P12.11 (UX-12; ADR-0015), over the sources in accountData.ts:
//   - ByokKeys (inside the AI section): the member's own model keys — provider, optional custom URL, the date the
//     consent was given — each removable at once. Adding one needs the explicit consent tick; the key field is a
//     password field that is cleared once the key is stored, and the key is never shown again (the backend never
//     answers it). `removeOnly` (P21.11, a server without AI): the stored keys, if any, and nothing to add one with;
//   - AccountData ("Your data"): download what ToWhom stores about the member as a JSON file, and delete the account:
//     the retention rule is stated first, the deletion is confirmed with an explicit tick, a stale sign-in asks for a
//     fresh one, and after the request this device signs out (every session was revoked at the backend).
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { AccountDeletion, ByokKey } from '../../generated/api';
import {
  type AccountDataSource, type ByokProblem, type ByokSource, type DeletionOutcome, DELETION_DEADLINE_DAYS, byokInputValid, byokProblem,
  deletionOutcome, downloadText, exportFileName,
} from './accountData';

const BYOK_PROBLEM: Record<ByokProblem, MessageKey> = {
  invalid: 'settings.byok.problem.invalid',
  consent: 'settings.byok.problem.consent',
  not_allowed: 'settings.byok.problem.not_allowed',
  unavailable: 'settings.byok.problem.unavailable',
  failed: 'settings.byok.problem.failed',
};

function useDay() {
  const locale = useLocale();
  return (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(iso));
}

type Keys = { readonly step: 'loading' } | { readonly step: 'failed' } | { readonly step: 'ready'; readonly keys: readonly ByokKey[] };

export function ByokKeys({ source, providers, removeOnly = false }: { source: ByokSource; providers: readonly string[]; removeOnly?: boolean }) {
  const t = useT();
  const day = useDay();
  const ids = useId();
  const [keys, setKeys] = useState<Keys>({ step: 'loading' });
  const [reload, setReload] = useState(0);
  // The server's BYOK providers arrive with the model list: the first one is offered until the member types another.
  const [typedProvider, setProvider] = useState<string | null>(null);
  const provider = typedProvider ?? providers[0] ?? '';
  const [key, setKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [consented, setConsented] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'saved' | 'removed'; provider: string } | null>(null);
  const [problem, setProblem] = useState<ByokProblem | null>(null);
  const removed = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (notice?.kind === 'removed') removed.current?.focus(); // the button went with its key
  }, [notice]);

  useEffect(() => {
    const ctl = new AbortController();
    source.list(ctl.signal).then(
      (k) => !ctl.signal.aborted && setKeys({ step: 'ready', keys: k }),
      () => !ctl.signal.aborted && setKeys({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source, reload]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setNotice(null);
    const input = { provider: provider.trim(), key, ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}), consented };
    if (!consented) return setProblem('consent');
    if (!byokInputValid(input)) return setProblem('invalid');
    setProblem(null);
    setBusy(true);
    source.add(input).then(
      (stored) => {
        // The key is gone from this screen for good; only its metadata remains.
        setKey('');
        setBaseUrl('');
        setConsented(false);
        setNotice({ kind: 'saved', provider: stored.provider });
        setReload((n) => n + 1);
      },
      (err: unknown) => setProblem(byokProblem(err)),
    ).finally(() => setBusy(false));
  };

  const remove = (p: string) => {
    setNotice(null);
    setProblem(null);
    setBusy(true);
    source.remove(p).then(
      () => {
        setNotice({ kind: 'removed', provider: p });
        setReload((n) => n + 1);
      },
      (err: unknown) => setProblem(byokProblem(err)),
    ).finally(() => setBusy(false));
  };

  // Nothing stored, or not readable (such a server may not serve keys at all): nothing to show.
  if (removeOnly && notice === null && (keys.step !== 'ready' || keys.keys.length === 0)) return null;

  return (
    <div className="settings-byok" data-byok={keys.step}>
      <h3>{t('settings.byok.title')}</h3>
      {removeOnly ? null : <p>{t('settings.byok.intro')}</p>}
      {keys.step === 'failed' ? <p role="alert">{t('settings.byok.loadFailed')}</p> : null}
      {!removeOnly && keys.step === 'ready' && keys.keys.length === 0 ? <p>{t('settings.byok.none')}</p> : null}
      {keys.step === 'ready' && keys.keys.length > 0 ? (
        <ul className="settings-byok-keys">
          {keys.keys.map((k) => (
            <li key={k.provider} data-provider={k.provider}>
              <span dir="ltr">{k.provider}</span>{' '}
              {k.base_url ? <span dir="ltr">{k.base_url}</span> : null}{' '}
              <span>{t('settings.byok.added', { date: day(k.consented_at) })}</span>{' '}
              <button type="button" data-action="byok-remove" disabled={busy}
                aria-label={t('settings.byok.removeLabel', { provider: k.provider })} onClick={() => remove(k.provider)}>
                {t('settings.byok.remove')}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {removeOnly ? null : (
      <form className="settings-byok-add" onSubmit={submit} aria-labelledby={`${ids}-add`}>
        <h4 id={`${ids}-add`}>{t('settings.byok.add')}</h4>
        <label htmlFor={`${ids}-provider`}>{t('settings.byok.provider')}</label>
        <input id={`${ids}-provider`} name="byok-provider" value={provider} list={`${ids}-providers`} autoComplete="off"
          spellCheck={false} dir="ltr" onChange={(e) => setProvider(e.target.value)} />
        <datalist id={`${ids}-providers`}>{providers.map((p) => <option key={p} value={p} />)}</datalist>
        <label htmlFor={`${ids}-key`}>{t('settings.byok.key')}</label>
        <input id={`${ids}-key`} name="byok-key" type="password" value={key} autoComplete="off" spellCheck={false} dir="ltr"
          aria-describedby={`${ids}-key-hint`} onChange={(e) => setKey(e.target.value)} />
        <p id={`${ids}-key-hint`}>{t('settings.byok.keyHint')}</p>
        <label htmlFor={`${ids}-url`}>{t('settings.byok.baseUrl')}</label>
        <input id={`${ids}-url`} name="byok-base-url" type="url" inputMode="url" value={baseUrl} autoComplete="off"
          spellCheck={false} dir="ltr" onChange={(e) => setBaseUrl(e.target.value)} />
        <label>
          <input type="checkbox" name="byok-consent" checked={consented} onChange={(e) => setConsented(e.currentTarget.checked)} />
          {t('settings.byok.consent')}
        </label>
        <button type="submit" data-action="byok-save" disabled={busy || key === '' || provider.trim() === ''}>
          {busy ? t('settings.byok.saving') : t('settings.byok.save')}
        </button>
      </form>
      )}
      <div role="status" aria-live="polite">
        {notice?.kind === 'saved' ? <p data-byok-notice="saved">{t('settings.byok.saved', { provider: notice.provider })}</p> : null}
        {notice?.kind === 'removed' ? <p data-byok-notice="removed" tabIndex={-1} ref={removed}>{t('settings.byok.removed', { provider: notice.provider })}</p> : null}
      </div>
      {problem ? <p role="alert" data-byok-problem={problem}>{t(BYOK_PROBLEM[problem])}</p> : null}
    </div>
  );
}

type ExportState = 'idle' | 'working' | 'done' | 'failed';
type DeleteStep =
  | { readonly step: 'idle' }
  | { readonly step: 'confirm'; readonly understood: boolean }
  | { readonly step: 'working' }
  | { readonly step: 'requested'; readonly result: AccountDeletion }
  | { readonly step: 'problem'; readonly outcome: Exclude<DeletionOutcome, 'requested'> };

export interface AccountDataProps {
  source: AccountDataSource;
  /** Saves the export file (default: a browser download). */
  save?(fileName: string, text: string): void;
  /** Called after the deletion request was recorded: every session is revoked, so this device signs out. */
  onDeleted?(result: AccountDeletion): void;
}

export function AccountData({ source, save = downloadText, onDeleted }: AccountDataProps) {
  const t = useT();
  const day = useDay();
  const [exporting, setExporting] = useState<ExportState>('idle');
  const [del, setDel] = useState<DeleteStep>({ step: 'idle' });

  const runExport = () => {
    setExporting('working');
    source.exportData().then(
      (doc) => {
        save(exportFileName(doc), `${JSON.stringify(doc, null, 2)}\n`);
        setExporting('done');
      },
      () => setExporting('failed'),
    );
  };

  const runDelete = () => {
    setDel({ step: 'working' });
    source.requestDeletion().then(
      (result) => {
        setDel({ step: 'requested', result });
        onDeleted?.(result);
      },
      (err: unknown) => setDel({ step: 'problem', outcome: deletionOutcome(err) }),
    );
  };

  return (
    <>
      <h3>{t('settings.data.export.title')}</h3>
      <p>{t('settings.data.export.text')}</p>
      <button type="button" data-action="data-export" disabled={exporting === 'working'} onClick={runExport}>
        {exporting === 'working' ? t('settings.data.export.working') : t('settings.data.export.button')}
      </button>
      <div role="status" aria-live="polite">
        {exporting === 'done' ? <p data-export="done">{t('settings.data.export.done')}</p> : null}
      </div>
      {exporting === 'failed' ? <p role="alert">{t('settings.data.export.failed')}</p> : null}

      <h3>{t('settings.data.delete.title')}</h3>
      <p>{t('settings.data.delete.retention', { days: DELETION_DEADLINE_DAYS })}</p>
      <p>{t('settings.data.delete.provider')}</p>
      {del.step === 'idle' || del.step === 'problem' ? (
        <button type="button" data-action="data-delete" onClick={() => setDel({ step: 'confirm', understood: false })}>
          {t('settings.data.delete.button')}
        </button>
      ) : null}
      {del.step === 'confirm' || del.step === 'working' ? (
        <div role="alertdialog" aria-label={t('settings.data.delete.confirmTitle')}>
          <p>{t('settings.data.delete.confirm')}</p>
          <label>
            <input type="checkbox" name="delete-understood" disabled={del.step === 'working'}
              checked={del.step === 'confirm' ? del.understood : true}
              onChange={(e) => setDel({ step: 'confirm', understood: e.currentTarget.checked })} />
            {t('settings.data.delete.understood')}
          </label>
          <button type="button" data-action="data-delete-confirm"
            disabled={del.step !== 'confirm' || !del.understood} onClick={runDelete}>
            {del.step === 'working' ? t('settings.data.delete.working') : t('settings.data.delete.confirmYes')}
          </button>
          <button type="button" data-action="data-delete-cancel" disabled={del.step === 'working'}
            onClick={() => setDel({ step: 'idle' })}>
            {t('settings.data.delete.confirmNo')}
          </button>
        </div>
      ) : null}
      <div role="status" aria-live="polite">
        {del.step === 'requested'
          ? <p data-deletion="requested">{t('settings.data.delete.requested', { date: day(del.result.complete_by) })}</p>
          : null}
      </div>
      {del.step === 'problem' ? <p role="alert" data-deletion={del.outcome}>{t(`settings.data.delete.problem.${del.outcome}`)}</p> : null}
    </>
  );
}

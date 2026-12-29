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
import { Dialog } from '../../design/controls/Dialog';
import { Field } from '../../design/controls/Field';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { AccountDeletion, ByokKey } from '../../generated/api';
import {
  type AccountDataSource, type ByokProblem, type ByokSource, type DeletionOutcome, DELETION_DEADLINE_DAYS, byokInputValid, byokProblem,
  deletionOutcome, downloadText, exportFileName,
} from './accountData';
import { Row, waits } from './parts';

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

  const nothing = busy || key === '' || provider.trim() === '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (nothing) return;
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
    if (busy) return;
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
      {removeOnly ? null : <p className="settings-text">{t('settings.byok.intro')}</p>}
      {keys.step === 'failed' ? <p role="alert" className="settings-problem">{t('settings.byok.loadFailed')}</p> : null}
      {!removeOnly && keys.step === 'ready' && keys.keys.length === 0 ? <p>{t('settings.byok.none')}</p> : null}
      {keys.step === 'ready' && keys.keys.length > 0 ? (
        <ul className="settings-byok-keys settings-rows">
          {keys.keys.map((k) => (
            <li key={k.provider} data-provider={k.provider}>
              <Row title={<span dir="ltr">{k.provider}</span>} hint={<>{k.base_url ? <><span dir="ltr">{k.base_url}</span>{' '}</> : null}{t('settings.byok.added', { date: day(k.consented_at) })}</>}>
                <button type="button" className="btn btn-secondary" data-action="byok-remove" {...waits(busy)}
                  aria-label={t('settings.byok.removeLabel', { provider: k.provider })} onClick={() => remove(k.provider)}>
                  {t('settings.byok.remove')}
                </button>
              </Row>
            </li>
          ))}
        </ul>
      ) : null}
      {removeOnly ? null : (
      <form className="settings-byok-add settings-form" onSubmit={submit} aria-labelledby={`${ids}-add`}>
        <h4 id={`${ids}-add`}>{t('settings.byok.add')}</h4>
        <Field label={t('settings.byok.provider')}>
          {(input) => <input {...input} className="input" name="byok-provider" value={provider} list={`${ids}-providers`} autoComplete="off"
            spellCheck={false} dir="ltr" onChange={(e) => setProvider(e.target.value)} />}
        </Field>
        <datalist id={`${ids}-providers`}>{providers.map((p) => <option key={p} value={p} />)}</datalist>
        <Field label={t('settings.byok.key')} hint={t('settings.byok.keyHint')}>
          {(input) => <input {...input} className="input" name="byok-key" type="password" value={key} autoComplete="off" spellCheck={false} dir="ltr"
            onChange={(e) => setKey(e.target.value)} />}
        </Field>
        <Field label={t('settings.byok.baseUrl')}>
          {(input) => <input {...input} className="input" name="byok-base-url" type="url" inputMode="url" value={baseUrl} autoComplete="off"
            spellCheck={false} dir="ltr" onChange={(e) => setBaseUrl(e.target.value)} />}
        </Field>
        <label className="check-row">
          <input type="checkbox" className="checkbox" name="byok-consent" checked={consented} onChange={(e) => setConsented(e.currentTarget.checked)} />
          <span>{t('settings.byok.consent')}</span>
        </label>
        <div><button type="submit" className="btn btn-secondary" data-action="byok-save" {...waits(nothing)}>
          {busy ? t('settings.byok.saving') : t('settings.byok.save')}
        </button></div>
      </form>
      )}
      <div role="status" aria-live="polite">
        {notice?.kind === 'saved' ? <p data-byok-notice="saved">{t('settings.byok.saved', { provider: notice.provider })}</p> : null}
        {notice?.kind === 'removed' ? <p data-byok-notice="removed" tabIndex={-1} ref={removed}>{t('settings.byok.removed', { provider: notice.provider })}</p> : null}
      </div>
      {problem ? <p role="alert" className="settings-problem" data-byok-problem={problem}>{t(BYOK_PROBLEM[problem])}</p> : null}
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
    if (exporting === 'working') return;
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

  const asking = del.step === 'confirm' || del.step === 'working' ? del : null;
  const working = del.step === 'working';
  const keep = () => setDel({ step: 'idle' });
  return (
    <div className="settings-rows">
      <Row title={t('settings.data.export.title')} hint={t('settings.data.export.text')} after={
        <>
          <div role="status" aria-live="polite">{exporting === 'done' ? <p data-export="done">{t('settings.data.export.done')}</p> : null}</div>
          {exporting === 'failed' ? <p role="alert" className="settings-problem">{t('settings.data.export.failed')}</p> : null}
        </>
      }>
        <button type="button" className="btn btn-secondary" data-action="data-export" {...waits(exporting === 'working')} onClick={runExport}>
          {exporting === 'working' ? t('settings.data.export.working') : t('settings.data.export.button')}
        </button>
      </Row>
      <Row title={t('settings.data.delete.title')} hint={<>{t('settings.data.delete.retention', { days: DELETION_DEADLINE_DAYS })} {t('settings.data.delete.provider')}</>} after={
        <>
          <div role="status" aria-live="polite">
            {del.step === 'requested' ? <p data-deletion="requested">{t('settings.data.delete.requested', { date: day(del.result.complete_by) })}</p> : null}
          </div>
          {del.step === 'problem' ? <p role="alert" className="settings-problem" data-deletion={del.outcome}>{t(`settings.data.delete.problem.${del.outcome}`)}</p> : null}
        </>
      }>
        <button type="button" className="btn btn-danger" data-action="data-delete" disabled={del.step === 'requested'} onClick={() => setDel({ step: 'confirm', understood: false })}>
          {t('settings.data.delete.button')}
        </button>
      </Row>
      {asking ? (
        <Dialog role="alertdialog" title={t('settings.data.delete.confirmTitle')} busy={working} onClose={keep} actions={
          <>
            <button type="button" className="btn btn-secondary" data-autofocus="" data-action="data-delete-cancel" disabled={working} onClick={keep}>{t('settings.data.delete.confirmNo')}</button>
            <button type="button" className="btn btn-danger" data-action="data-delete-confirm" disabled={asking.step !== 'confirm' || !asking.understood} onClick={runDelete}>
              {working ? t('settings.data.delete.working') : t('settings.data.delete.confirmYes')}
            </button>
          </>
        }>
          <p>{t('settings.data.delete.confirm')}</p>
          <label className="check-row">
            <input type="checkbox" className="checkbox" name="delete-understood" disabled={working} checked={asking.step === 'confirm' ? asking.understood : true}
              onChange={(e) => setDel({ step: 'confirm', understood: e.currentTarget.checked })} />
            <span>{t('settings.data.delete.understood')}</span>
          </label>
        </Dialog>
      ) : null}
    </div>
  );
}

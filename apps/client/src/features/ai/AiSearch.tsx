// SPDX-License-Identifier: AGPL-3.0-only
// AI search beside the search results (P13.07, UX-14; flow in aiSearch.ts): the user asks a question about the results
// in one mailbox (the only one, else a choice; with no hits, among the mailboxes searched), runs it once per click and
// sees a read-only, plain-text answer (never markup), the messages it is based on, what was searched and whether that
// was complete — with the gaps named otherwise, never "all mail". Consent works as in the AI panel; with AI off the box says so and search keeps working.
// The workspace keys it by the search, so a new search starts a fresh box (an old answer is about other results).
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { SearchView } from '../mail/mailSearch';
import { type AiProblem, type AiSource, aiProblem } from './aiPanel';
import { type AiSearchAnswer, AiSearchInvalid, type AiSearchInputError, buildAiSearchRequest, toSearchAnswer } from './aiSearch';

export interface AiSearchProps {
  source: AiSource;
  view: SearchView;
  /** Mailbox ID → its label. */
  labels: ReadonlyMap<string, string>;
}

type Run =
  | { readonly step: 'idle' }
  | { readonly step: 'running' }
  | { readonly step: 'invalid'; readonly error: AiSearchInputError }
  | { readonly step: 'problem'; readonly problem: AiProblem }
  | { readonly step: 'done'; readonly answer: AiSearchAnswer };

export function AiSearch({ source, view, labels }: AiSearchProps) {
  const t = useT();
  // The mailboxes of the results; with no hits at all, the mailboxes searched (the provider search may still find
  // what the device has not indexed).
  const hits = [...new Set([...view.local, ...view.server].map((m) => m.accountId))];
  const accounts = hits.length > 0 ? hits : [...new Set(view.coverage.mailboxes.map((m) => m.accountId))];
  const [accountId, setAccountId] = useState('');
  const [question, setQuestion] = useState('');
  const [run, setRun] = useState<Run>({ step: 'idle' });
  const [consentNeeded, setConsentNeeded] = useState(false);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);

  const search = source.search?.bind(source);
  if (!search) return null;
  const account = accounts.length === 1 ? (accounts[0] ?? '') : accountId;

  const start = () => {
    let body;
    try {
      body = buildAiSearchRequest(view, account, question);
    } catch (e) {
      if (!(e instanceof AiSearchInvalid)) throw e;
      setRun({ step: 'invalid', error: e.code });
      return;
    }
    running.current?.abort();
    const ctl = new AbortController();
    running.current = ctl;
    setRun({ step: 'running' });
    search(body, ctl.signal).then(
      (result) => !ctl.signal.aborted && setRun({ step: 'done', answer: toSearchAnswer(result, view.local) }),
      (e) => {
        if (ctl.signal.aborted) return;
        const problem = aiProblem(e);
        setConsentNeeded(problem === 'consent_required');
        setRun({ step: 'problem', problem });
      },
    );
  };
  const allow = () => {
    source.setConsent(true).then((c) => {
      if (c.granted) setConsentNeeded(false);
    }, () => setRun({ step: 'problem', problem: 'failed' }));
  };

  return (
    <section className="ai-panel ai-search" aria-label={t('ai.search.title')}>
      <h3>{t('ai.search.title')}</h3>
      {accounts.length > 1 ? (
        <label className="field">
          <span>{t('ai.search.account')}</span>
          <select className="input" name="ai-search-account" value={accountId} onChange={(e) => setAccountId(e.currentTarget.value)}>
            <option value="">{t('ai.search.chooseAccount')}</option>
            {accounts.map((a) => <option key={a} value={a}>{labels.get(a) ?? a}</option>)}
          </select>
        </label>
      ) : null}
      <label className="field">
        <span>{t('ai.search.question')}</span>
        <textarea className="input" name="ai-search-question" rows={2} maxLength={2000} value={question} dir="auto"
          onChange={(e) => setQuestion(e.currentTarget.value)} />
      </label>
      <button type="button" className="btn btn-primary" data-action="ai-search-run" disabled={run.step === 'running'} onClick={start}>{t('ai.search.run')}</button>
      <div aria-live="polite">
        {run.step === 'running' ? <p role="status">{t('ai.running')}</p> : null}
        {run.step === 'invalid' ? <p role="alert" data-error={run.error}>{t(`ai.search.invalid.${run.error}`)}</p> : null}
        {run.step === 'problem' ? (
          <div role="alert" data-problem={run.problem}>
            <p>{t(`ai.problem.${run.problem}`)}</p>
            {consentNeeded ? (
              <>
                <p>{t('ai.consent.text')}</p>
                <button type="button" className="btn btn-primary" data-action="ai-consent" onClick={allow}>{t('ai.consent.allow')}</button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      {run.step === 'done' ? (
        <article className="ai-preview" aria-label={t('ai.search.answer')} data-feature="search">
          <h4>{t('ai.search.answer')}</h4>
          {run.answer.text === '' ? <p data-part="nothing">{t('ai.search.nothing')}</p> : (
            <div className="ai-preview-text" dir="auto">
              {run.answer.text.split('\n').map((line, i) => <p key={i}>{line}</p>)}
            </div>
          )}
          {run.answer.sources.length > 0 ? (
            <p data-part="sources">{t('ai.sources', { sources: run.answer.sources.map((s) => s.label).join(', ') })}</p>
          ) : null}
          <p data-part="scope">
            {t(run.answer.scope.providerSearched ? 'ai.search.scope.provider' : 'ai.search.scope.local', {
              messages: t('mail.tree.entries', { count: run.answer.scope.candidates }), local: run.answer.scope.local,
            })}
            {' '}
            {t(run.answer.scope.reranked ? 'ai.search.reranked' : 'ai.search.lexical')}
          </p>
          <p data-part="coverage" data-complete={run.answer.complete ? 'yes' : 'no'}>
            {run.answer.complete
              ? t('ai.search.complete')
              : t('ai.search.partial', { gaps: run.answer.gaps.map((g) => t(`ai.search.gap.${g}`)).join(' ') })}
          </p>
          {run.answer.model ? <p data-part="model">{t('ai.usedModel.auto', { model: run.answer.model })}</p> : null}
          {run.answer.credits ? (
            <p data-part="credits">
              {t(run.answer.credits.reconcile ? 'ai.charged.reconcile' : 'ai.charged', { charged: run.answer.credits.charged, reserved: run.answer.credits.reserved })}
            </p>
          ) : null}
          <p data-part="read-only">{t('ai.readOnly')}</p>
        </article>
      ) : null}
    </section>
  );
}

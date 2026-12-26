// SPDX-License-Identifier: AGPL-3.0-only
// AI panel (P13.06, UX-14; flow in aiPanel.ts). Consent first (the member's own choice, `PUT /v1/ai/consent`), then a
// feature, the user's instruction and language, the model (auto or one the organization allows), a credit indicator,
// and one run per click. The answer is a preview: plain text (never markup, so nothing in it loads or opens), the
// sources it was built from, the model and the credits used. Applying is a separate button (draft features only) that
// works only while the draft is unchanged; summaries and translated messages are read-only. With AI off or not
// configured the panel says so and every mail function keeps working.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Model } from '../../generated/api';
import { useT } from '../../i18n/I18nProvider';
import {
  type AiApply, type AiCandidate, type AiFeature, type AiProblem, type AiSource, type AiSubject, AiInputInvalid, type AiInputError,
  DRAFT_FEATURES, MESSAGE_FEATURES, aiProblem, applyCandidate, buildAiRequest, creditNote, selectableModels, toCandidate,
} from './aiPanel';

export interface AiPanelProps {
  source: AiSource;
  subject: AiSubject;
  /** Message ID → what the user sees for it (sender · subject); the draft is labelled by the panel. */
  sourceLabels?: ReadonlyMap<string, string>;
  /** The composer's draft text now (apply is bound to the text a candidate was made from). */
  currentDraft?: string;
  /** The user applied a candidate (reply draft → composer; rewrite/translate → the draft, with undo). */
  onApply?(apply: AiApply): void;
  /** Language suggested for translate (the UI language). */
  defaultLanguage?: string;
}

type Consent = 'loading' | 'granted' | 'not_granted' | 'failed';
type Run =
  | { readonly step: 'idle' }
  | { readonly step: 'running' }
  | { readonly step: 'invalid'; readonly error: AiInputError }
  | { readonly step: 'problem'; readonly problem: AiProblem }
  | { readonly step: 'done'; readonly candidate: AiCandidate; readonly applied: boolean; readonly refused: 'read_only' | 'stale' | 'empty' | null };

export function AiPanel({ source, subject, sourceLabels, currentDraft, onApply, defaultLanguage = '' }: AiPanelProps) {
  const t = useT();
  const features = subject.kind === 'messages' ? MESSAGE_FEATURES : DRAFT_FEATURES;
  const [consent, setConsent] = useState<Consent>('loading');
  const [models, setModels] = useState<Model[] | null>(null);
  const [feature, setFeature] = useState<AiFeature>(features[0] ?? 'summary');
  const [instruction, setInstruction] = useState('');
  const [language, setLanguage] = useState(defaultLanguage);
  const [modelId, setModelId] = useState<string>('');
  const [run, setRun] = useState<Run>({ step: 'idle' });
  const running = useRef<AbortController | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    source.consent(ctl.signal).then((c) => setConsent(c.granted ? 'granted' : 'not_granted'), () => !ctl.signal.aborted && setConsent('failed'));
    source.listModels(ctl.signal).then((l) => setModels(selectableModels(l)), () => !ctl.signal.aborted && setModels([]));
    return () => {
      ctl.abort();
      running.current?.abort();
    };
  }, [source]);

  const chosen = useMemo(() => models?.find((m) => m.model_id === modelId) ?? null, [models, modelId]);
  const note = creditNote(chosen);

  const decide = (granted: boolean) => {
    setConsent('loading');
    source.setConsent(granted).then((c) => setConsent(c.granted ? 'granted' : 'not_granted'), () => setConsent('failed'));
  };

  const start = (allowProviderSwitch: boolean) => {
    let body;
    try {
      body = buildAiRequest({ feature, subject, instruction, targetLanguage: language, modelId: modelId === '' ? null : modelId, allowProviderSwitch });
    } catch (e) {
      if (!(e instanceof AiInputInvalid)) throw e;
      setRun({ step: 'invalid', error: e.code });
      return;
    }
    running.current?.abort();
    const ctl = new AbortController();
    running.current = ctl;
    setRun({ step: 'running' });
    source.request(body, ctl.signal).then(
      (result) => !ctl.signal.aborted && setRun({ step: 'done', candidate: toCandidate(feature, body, result), applied: false, refused: null }),
      (e) => {
        if (ctl.signal.aborted) return;
        const problem = aiProblem(e);
        if (problem === 'consent_required') setConsent('not_granted');
        setRun({ step: 'problem', problem });
      },
    );
  };

  const apply = () => {
    if (run.step !== 'done') return;
    const d = applyCandidate(run.candidate, currentDraft ?? null);
    if (!d.ok) {
      setRun({ ...run, refused: d.reason });
      return;
    }
    onApply?.(d.apply);
    setRun({ ...run, applied: true, refused: null });
  };

  const label = (id: string) => (id === 'draft' ? t('ai.source.draft') : sourceLabels?.get(id) ?? t('ai.source.message'));

  if (consent === 'loading' || models === null) {
    return <section className="ai-panel" aria-label={t('ai.title')} aria-busy="true"><p role="status">{t('ai.loading')}</p></section>;
  }
  if (models.length === 0) {
    return (
      <section className="ai-panel" aria-label={t('ai.title')} data-ai="off">
        <h3>{t('ai.title')}</h3>
        <p role="status">{t('ai.off')}</p>
      </section>
    );
  }
  if (consent !== 'granted') {
    return (
      <section className="ai-panel" aria-label={t('ai.title')} data-ai="consent">
        <h3>{t('ai.title')}</h3>
        <p>{t('ai.consent.text')}</p>
        {consent === 'failed' ? <p role="alert">{t('ai.consent.failed')}</p> : null}
        <button type="button" className="btn btn-primary" data-action="ai-consent" onClick={() => decide(true)}>{t('ai.consent.allow')}</button>
      </section>
    );
  }
  const draftFeature = run.step === 'done' && (run.candidate.feature === 'reply_draft' || run.candidate.basis !== null);
  return (
    <section className="ai-panel" aria-label={t('ai.title')} data-ai="ready">
      <h3>{t('ai.title')}</h3>
      <div role="radiogroup" aria-label={t('ai.feature.label')} className="ai-features">
        {features.map((f) => (
          <label key={f} className="check-row">
            <input type="radio" className="radio" name="ai-feature" value={f} checked={feature === f} onChange={() => setFeature(f)} />
            <span>{t(`ai.feature.${f}`)}</span>
          </label>
        ))}
      </div>
      {feature !== 'summary' ? (
        <label className="field">
          <span>{t('ai.instruction')}</span>
          <textarea className="input" name="ai-instruction" rows={2} maxLength={2000} value={instruction} dir="auto"
            onChange={(e) => setInstruction(e.currentTarget.value)} />
        </label>
      ) : null}
      {feature === 'translate' || feature === 'reply_draft' ? (
        <label className="field">
          <span>{t('ai.language')}</span>
          <input type="text" className="input" name="ai-language" value={language} maxLength={35} onChange={(e) => setLanguage(e.currentTarget.value)} />
        </label>
      ) : null}
      <label className="field">
        <span>{t('ai.model')}</span>
        <select className="input" name="ai-model" value={modelId} onChange={(e) => setModelId(e.currentTarget.value)}>
          <option value="">{t('ai.model.auto')}</option>
          {models.map((m) => <option key={m.model_id} value={m.model_id}>{m.display_name}</option>)}
        </select>
      </label>
      <p className="ai-credits" data-credits={note.kind}>
        {note.kind === 'managed'
          ? t('ai.credits.managed', { ceiling: note.outputCeiling, input: note.inputPer1k })
          : t(`ai.credits.${note.kind}`)}
      </p>
      <button type="button" className="btn btn-primary" data-action="ai-run" disabled={run.step === 'running'} onClick={() => start(false)}>
        {t('ai.run')}
      </button>
      <div aria-live="polite">
        {run.step === 'running' ? <p role="status">{t('ai.running')}</p> : null}
        {run.step === 'invalid' ? <p role="alert" data-error={run.error}>{t(`ai.invalid.${run.error}`)}</p> : null}
        {run.step === 'problem' ? (
          <div role="alert" data-problem={run.problem}>
            <p>{t(`ai.problem.${run.problem}`)}</p>
            {run.problem === 'needs_permission'
              ? <button type="button" className="btn btn-secondary" data-action="ai-allow-switch" onClick={() => start(true)}>{t('ai.allowSwitch')}</button>
              : null}
          </div>
        ) : null}
      </div>
      {run.step === 'done' ? (
        <article className="ai-preview" aria-label={t('ai.preview')} data-feature={run.candidate.feature}>
          <h4>{t('ai.preview')}</h4>
          <div className="ai-preview-text" dir="auto">
            {run.candidate.text.split('\n').map((line, i) => <p key={i}>{line}</p>)}
          </div>
          {run.candidate.cut ? <p data-part="cut">{t('ai.cut')}</p> : null}
          <p data-part="sources">{t('ai.sources', { sources: run.candidate.sources.map(label).join(', ') })}</p>
          <p data-part="model">
            {t(run.candidate.model.selection === 'auto' ? 'ai.usedModel.auto' : 'ai.usedModel.manual', { model: run.candidate.model.id })}
          </p>
          {run.candidate.providerSwitched ? <p data-part="switched">{t('ai.switched', { provider: run.candidate.model.provider })}</p> : null}
          <p data-part="credits">
            {run.candidate.credits
              ? t(run.candidate.credits.reconcile ? 'ai.charged.reconcile' : 'ai.charged', { charged: run.candidate.credits.charged, reserved: run.candidate.credits.reserved })
              : t('ai.credits.byok')}
          </p>
          {draftFeature && onApply ? (
            <button type="button" className="btn btn-secondary" data-action="ai-apply" disabled={run.applied} onClick={apply}>
              {t(run.candidate.feature === 'reply_draft' ? 'ai.apply.reply' : 'ai.apply.draft')}
            </button>
          ) : <p data-part="read-only">{t('ai.readOnly')}</p>}
          {run.applied ? <p role="status">{t('ai.applied')}</p> : null}
          {run.refused ? <p role="alert" data-refused={run.refused}>{t(`ai.refused.${run.refused}`)}</p> : null}
        </article>
      ) : null}
      <button type="button" className="btn btn-link" data-action="ai-withdraw" onClick={() => decide(false)}>{t('ai.consent.withdraw')}</button>
    </section>
  );
}

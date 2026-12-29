// SPDX-License-Identifier: AGPL-3.0-only
// Settings › Privacy and data: the product telemetry opt-in, and AI: the consent (also to withdraw), the models this server
// offers and the member's own keys. Without AI on the server only what the member gave earlier is here (P21.11).
import { useEffect, useRef, useState } from 'react';
import type { AiConsent, Model } from '../../generated/api';
import { useT } from '../../i18n/I18nProvider';
import { ByokKeys } from './AccountData';
import type { SettingsProps } from './Settings';
import type { ByokSource } from './accountData';
import { type Loadable, SwitchRow, useSaving, waits } from './parts';
import type { TelemetryConsentSource } from './settings';

/** Product telemetry: off until the member turns it on (P17.15). */
export function TelemetrySettings({ source }: { source: TelemetryConsentSource }) {
  const t = useT();
  const [state, setState] = useState<Loadable<boolean>>({ step: 'loading' });
  const [round, setRound] = useState(0);
  const { saving, failed, run } = useSaving();
  useEffect(() => {
    const ctl = new AbortController();
    source.get(ctl.signal).then(
      (v) => !ctl.signal.aborted && setState({ step: 'ready', value: v === true }),
      () => !ctl.signal.aborted && setState({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source, round]);
  return (
    <div className="settings-telemetry" data-telemetry={state.step}>
      <SwitchRow name="product-telemetry" label={t('settings.privacy.telemetry.label')} hint={t('settings.privacy.telemetry.hint')}
        on={state.step === 'ready' ? state.value : null} busy={saving}
        problem={failed || state.step === 'failed' ? t('settings.privacy.telemetry.failed') : null}
        onReadAgain={state.step === 'failed' ? () => setRound((n) => n + 1) : undefined}
        onChange={(v) => run(source.set(v).then((now) => setState({ step: 'ready', value: now === true })))} />
    </div>
  );
}

/**
 * A server without AI (P21.11): one look for what the member gave earlier, so that it can be taken back. What cannot be
 * read is not shown: this server has no use for it, and the next visit asks again.
 */
export function AiNotOffered({ source, byok }: { source: SettingsProps['ai']; byok: ByokSource | undefined }) {
  const t = useT();
  const [consent, setConsent] = useState<'none' | 'granted' | 'saving' | 'failed' | 'withdrawn'>('none');
  const outcome = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!source) return undefined;
    const ctl = new AbortController();
    source.consent(ctl.signal).then((c) => !ctl.signal.aborted && c.granted && setConsent('granted'), () => undefined);
    return () => ctl.abort();
  }, [source]);
  useEffect(() => {
    if (consent === 'withdrawn') outcome.current?.focus(); // the button is gone
  }, [consent]);
  const withdraw = () => {
    if (consent === 'saving') return;
    setConsent('saving');
    source?.setConsent(false).then((c) => setConsent(c.granted ? 'failed' : 'withdrawn'), () => setConsent('failed'));
  };
  return (
    <>
      <p className="settings-text" data-ai="unavailable">{t('settings.ai.unavailable')}</p>
      {consent === 'withdrawn' ? <p role="status" tabIndex={-1} ref={outcome} data-ai-consent="not_granted">{t('settings.ai.notAllowed')}</p>
        : consent === 'none' ? null : (
          <>
            {consent === 'failed' ? <p role="alert" className="settings-problem">{t('ai.consent.failed')}</p> : null}
            <p data-ai-consent="granted">{t('settings.ai.allowed')}</p>
            <button type="button" className="btn btn-secondary" data-action="ai-withdraw" {...waits(consent === 'saving')} onClick={withdraw}>{t('ai.consent.withdraw')}</button>
          </>
        )}
      {byok ? <ByokKeys source={byok} providers={[]} removeOnly /> : null}
    </>
  );
}

export function AiSettings({ source, byok }: { source: SettingsProps['ai']; byok: ByokSource | undefined }) {
  const t = useT();
  const [consent, setConsent] = useState<Loadable<AiConsent>>({ step: 'loading' });
  const [models, setModels] = useState<Model[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => {
    if (!source) return undefined;
    const ctl = new AbortController();
    source.consent(ctl.signal).then(
      (c) => !ctl.signal.aborted && setConsent({ step: 'ready', value: c }),
      () => !ctl.signal.aborted && setConsent({ step: 'failed' }),
    );
    source.listModels(ctl.signal).then(
      (l) => !ctl.signal.aborted && setModels(l.models.filter((m) => m.available)),
      () => !ctl.signal.aborted && setModels(null),
    );
    return () => ctl.abort();
  }, [source]);

  if (!source) return <p className="settings-text" data-ai="unavailable">{t('settings.ai.unavailable')}</p>;
  const choose = (granted: boolean) => {
    if (saving) return;
    setSaving(true);
    setSaveFailed(false);
    source.setConsent(granted).then(
      (c) => setConsent({ step: 'ready', value: c }),
      () => setSaveFailed(true),
    ).finally(() => setSaving(false));
  };
  return (
    <>
      <p className="settings-text">{t('ai.consent.text')}</p>
      {consent.step === 'failed' || saveFailed ? <p role="alert" className="settings-problem">{t('ai.consent.failed')}</p> : null}
      {consent.step === 'ready' ? (
        <>
          <p data-ai-consent={consent.value.granted ? 'granted' : 'not_granted'}>
            {consent.value.granted ? t('settings.ai.allowed') : t('settings.ai.notAllowed')}
          </p>
          <button type="button" className="btn btn-secondary" data-action={consent.value.granted ? 'ai-withdraw' : 'ai-allow'} {...waits(saving)}
            onClick={() => choose(!consent.value.granted)}>
            {consent.value.granted ? t('ai.consent.withdraw') : t('ai.consent.allow')}
          </button>
        </>
      ) : null}
      <h3>{t('settings.ai.models')}</h3>
      {models === null ? null : models.length === 0 ? <p>{t('settings.ai.noModels')}</p> : (
        <ul className="settings-models">
          {models.map((m) => (
            <li key={m.model_id} data-model-id={m.model_id} data-source={m.source}>
              <span dir="auto">{m.display_name}</span>{' '}
              <span>{m.source === 'byok' ? t('settings.ai.source.byok') : t('settings.ai.source.managed')}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="settings-text">{t('settings.ai.byokNote')}</p>
      {byok ? (
        <ByokKeys source={byok}
          providers={[...new Set((models ?? []).filter((m) => m.source === 'byok').map((m) => m.provider))]} />
      ) : null}
    </>
  );
}

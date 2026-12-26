// SPDX-License-Identifier: AGPL-3.0-only
// Other (IMAP/JMAP) in onboarding step 3 (P12.12, P22.06b). A known provider domain opens its preset at once; anything else
// asks the backend's autodiscovery. A preset it finds (Workspace / Microsoft 365 by MX) opens that preset; IMAP or JMAP servers
// fill the settings form, which the user checks (and confirms when a host is outside the address domain or guessed) before the
// password is sent. When discovery gives nothing, the same form is filled in by hand. The step keeps what was entered here,
// except the password, so the way back and forth loses nothing.
import { type ChangeEvent, type FormEvent, useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { Field, FieldError, refuseForm } from '../../design/controls/Field';
import { loaderCircle } from '../../design/icons/entry';
import type { AccountDiscovery, AccountServers, MailProtocol } from '../../generated/api';
import { useT } from '../../i18n/I18nProvider';
import { type Busy, ConnectButton, Problem, Screen, StorageNote } from './Screen';
import { SecretField } from './SecretField';
import { EmailField, looksLikeAddress } from './guides';
import { type DiscoveryProblem, type OnboardingApi, discoverServers, discoveryProblem } from './mailboxConnect';
import { type FormError, type FormField, type ServerForm, blankForm, formFromDiscovery, serversOf } from './otherServers';
import { PICKER, type PresetKey, presetForAddress } from './presets';

export interface OtherState {
  email: string;
  result: 'idle' | 'invalid' | 'discovering' | 'found' | 'manual';
  found: AccountDiscovery | null;
  problem: DiscoveryProblem | null;
  form: ServerForm;
  confirmed: boolean;
  /** The address the form is for. */
  formOf: string | null;
}
export const initialOther = (): OtherState => ({ email: '', result: 'idle', found: null, problem: null, form: blankForm(), confirmed: false, formOf: null });

export function OtherGuide({ api, state, onState, busy, onQuiet, onPreset, onSubmit, onBack }: {
  api: OnboardingApi;
  state: OtherState;
  onState(change: (s: OtherState) => OtherState): void;
  busy: Busy;
  onQuiet(): void;
  onPreset(key: PresetKey, email: string): void;
  onSubmit(email: string, secret: string, protocol: MailProtocol, servers: AccountServers): void;
  onBack(): void;
}) {
  const t = useT();
  const { email, result, found, problem, form, confirmed } = state;
  const put = (change: Partial<OtherState>) => onState((s) => ({ ...s, ...change }));
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<{ field: FormField | 'secret' | 'confirm'; error: FormError | 'secret' | 'confirm' } | null>(null);
  // Each lookup and each address edit takes a new number; an answer whose number is no longer current belongs to an
  // address the user has since changed and is dropped (P12.22), so old servers never receive the new password.
  const lookup = useRef(0);

  const lookUp = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const formElement = ev.currentTarget;
    const address = email.trim();
    if (!looksLikeAddress(address)) return refuseForm(formElement, () => put({ result: 'invalid' }));
    const known = presetForAddress(address);
    if (known) return onPreset(known, address);
    // The form is still the one for this address, looked up or typed: it comes back as it was.
    if (state.formOf === address) return put({ result: found ? 'found' : 'manual' });
    const ticket = ++lookup.current;
    setError(null);
    put({ result: 'discovering', problem: null, confirmed: false, found: null });
    const manual = (why: DiscoveryProblem | null) => put({ result: 'manual', problem: why, form: blankForm() });
    try {
      const d = await discoverServers(api, address);
      if (ticket !== lookup.current) return;
      if (d.result === 'preset') {
        const key = d.provider_preset as PresetKey | undefined;
        if (!key || !PICKER.some((p) => p.key === key && p.key !== 'other')) return manual(null);
        put({ result: 'idle' });
        return onPreset(key, address);
      }
      put({ result: 'found', found: d, form: formFromDiscovery(d), formOf: address });
    } catch (e) {
      if (ticket !== lookup.current) return;
      const p = discoveryProblem(e);
      if (p === 'address') return refuseForm(formElement, () => put({ result: 'invalid' }));
      manual(p);
    }
  };

  const submit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (busy.kind === 'busy') return;
    onQuiet();
    const refuse = (why: typeof error) => refuseForm(ev.currentTarget, () => setError(why));
    const r = serversOf(form);
    if (!r.ok) return refuse({ field: r.field, error: r.error });
    const s = secret.trim();
    if (!s) return refuse({ field: 'secret', error: 'secret' });
    if (found?.confirm && !confirmed) return refuse({ field: 'confirm', error: 'confirm' });
    setError(null);
    setSecret('');
    onSubmit(email.trim(), s, r.protocol, r.servers);
  };
  const leaveSettings = () => {
    setSecret('');
    setError(null);
    onQuiet();
    put({ result: 'idle' });
  };

  if (result !== 'found' && result !== 'manual') {
    const looking = result === 'discovering';
    return (
      <Screen title={t('onboarding.other.title')} lead={t('onboarding.other.body')} back={{ go: () => { lookup.current += 1; put({ result: 'idle' }); onBack(); } }}
        data={{ 'data-guide': 'other', 'data-result': result }}>
        <form className="panel" onSubmit={(e) => void lookUp(e)} noValidate>
          <EmailField id="other-email" value={email} error={result === 'invalid' ? t('onboarding.password.error.address') : null}
            onChange={(v) => { lookup.current += 1; put({ email: v, result: 'idle' }); }} />
          <p role="status" className="field-hint onboarding-looking">{looking ? <><Icon of={loaderCircle} small className="spin" /> {t('onboarding.other.detecting')}</> : null}</p>
          <div className="page-actions"><button type="submit" className="btn btn-primary" aria-disabled={looking}>{t('onboarding.continue')}</button></div>
        </form>
      </Screen>
    );
  }

  const set = (k: keyof ServerForm) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { value } = e.target;
    onState((s) => ({ ...s, form: { ...s.form, [k]: value }, formOf: s.email.trim() }));
    setError(null);
  };
  const text = (id: string, k: FormField, label: string, mode: 'url' | 'numeric') => (
    <Field id={id} label={label}>
      {(input) => <input {...input} {...(error?.field === k ? { 'aria-invalid': true, 'aria-describedby': `${id}-error` } : {})} className="input" type="text" inputMode={mode} autoCapitalize="off" spellCheck={false} value={form[k]} onChange={set(k)} />}
    </Field>
  );
  /** Under the whole row: the column of a port is too narrow for a sentence (P22.19). */
  const reason = (ids: Partial<Record<FormField, string>>) => {
    const id = error && ids[error.field as FormField];
    return id ? <FieldError id={`${id}-error`}>{t(`onboarding.other.error.${error.error as FormError}`)}</FieldError> : null;
  };
  const security = (id: string, k: 'imapSecurity' | 'smtpSecurity') => (
    <Field id={id} label={t('onboarding.other.security')}>
      {(input) => (
        <select {...input} className="input" value={form[k]} onChange={set(k)}>
          <option value="implicit_tls">{t('onboarding.other.security.implicit_tls')}</option>
          <option value="starttls">{t('onboarding.other.security.starttls')}</option>
        </select>
      )}
    </Field>
  );
  const why = found ? t(`onboarding.other.found.${found.source as 'srv'}`)
    : t(problem === 'signed_out' || problem === 'busy' ? `onboarding.connect.problem.${problem}` : 'onboarding.other.manual');
  return (
    <Screen title={t('onboarding.other.settings')} lead={why} back={{ go: leaveSettings }} screen="settings"
      data={{ 'data-guide': 'other', 'data-result': result, 'data-settings': found ? found.source : 'manual' }}>
      {!found || found.source === 'guess' ? (
        <div className="panel">
          <p>{t('onboarding.other.custom')}</p>
          <div className="page-actions">
            {(['google_workspace', 'microsoft_365'] as const).map((k) => (
              <button key={k} type="button" className="btn btn-secondary" onClick={() => onPreset(k, email.trim())}>{t(`onboarding.preset.${k}`)}</button>
            ))}
          </div>
        </div>
      ) : null}
      <form onSubmit={submit} className="onboarding-form" noValidate>
        <div className="panel">
          <EmailField id="other-email" value={email} readOnly />
          <Field id="other-protocol" label={t('onboarding.other.protocol')}>
            {(input) => (
              <select {...input} className="input" value={form.protocol} onChange={set('protocol')}>
                <option value="imap">{t('onboarding.other.protocol.imap')}</option>
                <option value="jmap">{t('onboarding.other.protocol.jmap')}</option>
              </select>
            )}
          </Field>
          {form.protocol === 'imap' ? (
            <>
              <fieldset>
                <legend className="field-legend">{t('onboarding.other.incoming')}</legend>
                <div className="server-grid">
                  {text('other-imap-host', 'imapHost', t('onboarding.other.host'), 'url')}
                  {text('other-imap-port', 'imapPort', t('onboarding.other.port'), 'numeric')}
                  {security('other-imap-security', 'imapSecurity')}
                </div>
                {reason({ imapHost: 'other-imap-host', imapPort: 'other-imap-port' })}
              </fieldset>
              <fieldset>
                <legend className="field-legend">{t('onboarding.other.outgoing')}</legend>
                <div className="server-grid">
                  {text('other-smtp-host', 'smtpHost', t('onboarding.other.host'), 'url')}
                  {text('other-smtp-port', 'smtpPort', t('onboarding.other.port'), 'numeric')}
                  {security('other-smtp-security', 'smtpSecurity')}
                </div>
                {reason({ smtpHost: 'other-smtp-host', smtpPort: 'other-smtp-port' })}
              </fieldset>
            </>
          ) : (
            <fieldset>
              <legend className="field-legend">{t('onboarding.other.jmapServer')}</legend>
              <div className="server-grid" data-columns="2">
                {text('other-jmap-host', 'jmapHost', t('onboarding.other.host'), 'url')}
                {text('other-jmap-port', 'jmapPort', t('onboarding.other.portOptional'), 'numeric')}
              </div>
              {reason({ jmapHost: 'other-jmap-host', jmapPort: 'other-jmap-port' })}
            </fieldset>
          )}
        </div>
        <StorageNote preset="other" />
        <div className="panel">
          <Problem busy={busy} />
          <SecretField id="other-secret" label={t('onboarding.password.label')} error={error?.field === 'secret' ? t('onboarding.password.error.secret') : null}
            value={secret} onChange={(v) => { setSecret(v); setError(null); }} busy={busy} />
          {found?.confirm ? (
            <div className="field" data-confirm="servers">
              <div className="check-row">
                <input id="other-confirm" className="checkbox" type="checkbox" checked={confirmed} aria-describedby="other-confirm-note"
                  aria-invalid={error?.field === 'confirm'} onChange={(e) => { put({ confirmed: e.target.checked }); setError(null); }} />
                <span>
                  <label htmlFor="other-confirm">{t('onboarding.other.confirm')}</label>
                  <span id="other-confirm-note" className="field-hint">{t('onboarding.other.confirmNote')}</span>
                </span>
              </div>
              {error?.field === 'confirm' ? <FieldError id="other-confirm-error">{t('onboarding.other.error.confirm')}</FieldError> : null}
            </div>
          ) : null}
          <ConnectButton busy={busy} />
        </div>
      </form>
    </Screen>
  );
}

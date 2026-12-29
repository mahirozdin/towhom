// SPDX-License-Identifier: AGPL-3.0-only
// Settings › Server: the server this device uses (official or custom, with the I-12 note) and a checked switch to another
// one: switching signs out here and signs in there; each server keeps its own local data (ADR-0002, E03).
import { type FormEvent, useRef, useState } from 'react';
import { Notice } from '../../design/controls/Notice';
import { shieldCheck } from '../../design/icons/entry';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n/I18nProvider';
import type { ServerIdentity } from '../../session/handshake';
import { addressText } from '../../session/serverAddress';
import { errorMessage } from '../signin/SignInScreen';
import type { SettingsProps } from './Settings';
import { Row, waits } from './parts';

type CheckState =
  | { readonly step: 'idle' }
  | { readonly step: 'checking' }
  | { readonly step: 'verified'; readonly server: ServerIdentity }
  | { readonly step: 'error'; readonly message: MessageKey };

function serverName(t: ReturnType<typeof useT>, s: ServerIdentity): string {
  return s.official ? t('settings.server.official') : t('settings.server.custom', { name: s.name });
}

export function ServerSettings({ server, checkServer, onSwitchServer }: Pick<SettingsProps, 'server' | 'checkServer' | 'onSwitchServer'>) {
  const t = useT();
  const [address, setAddress] = useState('');
  const [state, setState] = useState<CheckState>({ step: 'idle' });
  // Only the latest check may decide the screen (as on the sign-in screen, P6.12).
  const current = useRef(0);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (state.step === 'checking') return;
    const token = ++current.current;
    setState({ step: 'checking' });
    checkServer(address).then(
      (s) => token === current.current && setState({ step: 'verified', server: s }),
      (err: unknown) => token === current.current && setState({ step: 'error', message: errorMessage(err) }),
    );
  };
  const same = state.step === 'verified' && state.server.instanceId === server.instanceId;
  return (
    <>
      <div data-current-server={server.official ? 'official' : 'custom'}>
        <Row title={serverName(t, server)} hint={server.official ? null : <span dir="ltr">{addressText(server.address)}</span>} />
      </div>
      {server.official ? null : <Notice role="note" icon={shieldCheck}>{t('settings.server.customNote')}</Notice>}
      <form className="settings-server field" noValidate onSubmit={submit}>
        <label htmlFor="settings-server-address">{t('settings.server.change')}</label>
        <div className="input-with-button">
        <input id="settings-server-address" className="input" type="url" inputMode="url" autoComplete="url" spellCheck={false} value={address}
          placeholder={t('signin.server.official')} aria-describedby="settings-server-hint" aria-invalid={state.step === 'error'}
          onChange={(e) => {
            current.current++;
            setAddress(e.target.value);
            setState({ step: 'idle' });
          }} />
        <button type="submit" className="btn btn-secondary" {...waits(state.step === 'checking')}>{t('signin.server.check')}</button>
        </div>
        <p id="settings-server-hint" className="field-hint">{t('signin.server.hint')}</p>
      </form>
      <div role="status" aria-live="polite">
        {state.step === 'checking' ? <p>{t('signin.server.checking')}</p> : null}
        {state.step === 'error' ? <p role="alert" className="settings-problem">{t(state.message)}</p> : null}
        {state.step === 'verified' ? (
          <p data-checked-server={state.server.official ? 'official' : 'custom'}>
            {same ? t('settings.server.same') : serverName(t, state.server)}
          </p>
        ) : null}
      </div>
      {state.step === 'verified' && !same ? (
        <div className="settings-next">
          <p>{t('settings.server.switchNote')}</p>
          <button type="button" className="btn btn-primary" data-action="server-switch" onClick={() => {
            const token = current.current;
            void Promise.resolve()
              .then(() => onSwitchServer(state.server))
              .catch((err: unknown) => token === current.current && setState({ step: 'error', message: errorMessage(err) }));
          }}>
            {t('settings.server.switch')}
          </button>
        </div>
      ) : null}
    </>
  );
}

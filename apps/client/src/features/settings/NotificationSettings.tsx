// SPDX-License-Identifier: AGPL-3.0-only
// Settings › Notifications: how they reach this device on this server (push, tray, degraded or only while open; P16.05,
// notificationMode.ts) and one switch per capability, each with its limit in the hint:
//   - new mail while the app is open (P21.09) and background push (P10.13): the click asks for the permission;
//   - sender and subject on the lock screen, only with the member's opt-in at the backend (default off);
//   - the working hours (P12.04).
import { useEffect, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { PlatformCapabilities } from '../../platform/adapter';
import type { ServerIdentity } from '../../session/handshake';
import type { PushRegistrar } from '../../sync/push';
import type { RemindersSource } from '../../sync/reminders';
import { WorkingHours } from './WorkingHours';
import { type NewMailSwitch, notificationMode } from './notificationMode';
import { type Loadable, Section, SwitchRow, useSaving } from './parts';
import type { NotificationPreviewSource } from './settings';

export type PushSwitch = Pick<PushRegistrar, 'available' | 'enable' | 'disable' | 'active'>;

export interface NotificationSettingsProps {
  server: ServerIdentity;
  surface: Pick<PlatformCapabilities, 'webPush' | 'nativePush' | 'tray'> | undefined;
  previews: NotificationPreviewSource | undefined;
  push: PushSwitch | undefined;
  newMail: NewMailSwitch | undefined;
  hours: Pick<RemindersSource, 'workingHours' | 'setWorkingHours'> | undefined;
}

export function NotificationSettings({ server, surface, previews, push, newMail, hours }: NotificationSettingsProps) {
  const t = useT();
  const mode = surface ? notificationMode(server, surface) : null;
  return (
    <>
      <Section id="notifications" title={t('settings.notifications.onDevice')}>
        {mode ? <p className="settings-text" data-push-mode={mode}>{t(`settings.notifications.mode.${mode}`)}</p> : null}
        <div className="settings-rows">
          {newMail ? <NewMail source={newMail} /> : null}
          {push?.available ? <BackgroundPush push={push} /> : null}
          {previews ? <Previews source={previews} /> : null}
        </div>
        {previews ? null : <p className="settings-text" data-notifications="unavailable">{t('settings.notifications.default')} {t('settings.notifications.unavailable')}</p>}
      </Section>
      {hours ? <WorkingHours source={hours} /> : null}
    </>
  );
}

/** Subscribes this browser and registers it at the backend; off removes it at both. */
function BackgroundPush({ push }: { push: PushSwitch }) {
  const t = useT();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  useEffect(() => {
    let live = true;
    push.active().then((v) => live && setOn(v), () => live && setOn(false));
    return () => {
      live = false;
    };
  }, [push]);
  const choose = (wanted: boolean) => {
    setBusy(true);
    setProblem(null);
    const done = wanted
      ? push.enable().then((outcome) => {
        setOn(outcome === 'enabled');
        if (outcome !== 'enabled') setProblem(outcome === 'refused' ? 'settings.notifications.push.refused' : 'settings.notifications.push.failed');
      })
      : push.disable().then(() => setOn(false));
    done.catch(() => setProblem('settings.notifications.push.failed')).finally(() => setBusy(false));
  };
  return (
    <SwitchRow name="notify-push" label={t('settings.notifications.push')} hint={t('settings.notifications.pushHint')} on={on} busy={busy} onChange={choose}
      problem={problem ? t(problem) : null} />
  );
}

function NewMail({ source }: { source: NewMailSwitch }) {
  const t = useT();
  const [on, setOn] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<'refused' | 'failed' | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let live = true;
    source.get().then((v) => live && setOn(v), () => live && setProblem('failed'));
    return () => {
      live = false;
    };
  }, [source]);
  const choose = (wanted: boolean) => {
    setSaving(true);
    setProblem(null);
    source.set(wanted).then((v) => {
      setOn(v);
      if (wanted && !v) setProblem('refused');
    }, () => setProblem('failed')).finally(() => setSaving(false));
  };
  return (
    <SwitchRow name="notify-new-mail" label={t('settings.notifications.newMail')} hint={t('settings.notifications.newMailHint')} on={on} busy={saving} onChange={choose}
      problem={problem ? t(`settings.notifications.push.${problem}`) : null} />
  );
}

function Previews({ source }: { source: NotificationPreviewSource }) {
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
    <SwitchRow name="notification-previews" label={t('settings.notifications.previews')} hint={`${t('settings.notifications.default')} ${t('settings.notifications.previewsHint')}`}
      on={state.step === 'ready' ? state.value : null} busy={saving}
      problem={state.step === 'failed' ? <>{t('settings.notifications.failed')} <button type="button" className="btn btn-link" onClick={() => setRound((n) => n + 1)}>{t('security.retry')}</button></>
        : failed ? t('settings.notifications.failed') : null}
      onChange={(v) => run(source.set(v).then((now) => setState({ step: 'ready', value: now === true })))} />
  );
}

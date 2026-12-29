// SPDX-License-Identifier: AGPL-3.0-only
// Device security panel (P12.07): the member's signed-in devices with "Sign out" per device (this device's signs out
// here too), the optional app lock (passcode typed twice, idle time, turn off) and, in "public computer" mode, the
// note that nothing is kept on this device and that the app lock is not offered. The lock
// screen itself is AppLockGate.tsx: it is in the entry bundle, this panel only in Settings (P22.02). Logic: deviceSecurity.ts.
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Field } from '../../design/controls/Field';
import { Notice } from '../../design/controls/Notice';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { DeviceSession } from '../../generated/api';
import { Row, waits } from '../settings/parts';
import {
  type AppLockStore, DEFAULT_IDLE_MINUTES, IDLE_CHOICES, type IdleMinutes, type SessionsSource, passcodeProblem, revokeOutcome,
} from './deviceSecurity';

const PLATFORMS = ['web', 'windows', 'macos', 'linux', 'ios', 'android'] as const;

function platformKey(platform: string): MessageKey {
  return (PLATFORMS as readonly string[]).includes(platform)
    ? (`security.platform.${platform}` as MessageKey) : 'security.platform.other';
}

export interface DeviceSecurityProps {
  sessions: SessionsSource;
  /** The app lock settings of this server; omitted in "public computer" mode. */
  appLock?: AppLockStore | undefined;
  /** This sign-in is in "public computer" mode. */
  publicComputer?: boolean;
  /** Asked before this device's session is ended from the list (P20.02: unsent work); false = nothing happens. */
  confirmSignOutHere?(): Promise<boolean>;
  /** This device's session ended at the backend (revoked here): drop it locally. */
  onSignedOut(): void;
  /** Called after the app lock was turned on, changed or off. */
  onLockChanged?(): void;
}

function SessionRow({ s, onRevoke, busy }: { s: DeviceSession; onRevoke(): void; busy: boolean }) {
  const t = useT();
  const locale = useLocale();
  const when = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
  return (
    <li data-session-id={s.session_id} data-current={s.current}>
      <Row title={<>{t(platformKey(s.platform))}{s.current ? <strong> {t('security.sessions.thisDevice')}</strong> : null}</>}
        hint={t('security.sessions.lastActive', { time: when(s.last_used_at ?? s.authenticated_at) })}>
        <button type="button" className="btn btn-secondary" {...waits(busy)} onClick={onRevoke}>
          {s.current ? t('security.sessions.signOutHere') : t('security.sessions.signOut')}
        </button>
      </Row>
    </li>
  );
}

function Sessions({ sessions, confirmSignOutHere, onSignedOut }: Pick<DeviceSecurityProps, 'sessions' | 'confirmSignOutHere' | 'onSignedOut'>) {
  const t = useT();
  const [list, setList] = useState<DeviceSession[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [revokeFailed, setRevokeFailed] = useState(false);
  const [round, setRound] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    sessions.list(ctrl.signal).then((l) => {
      if (!ctrl.signal.aborted) { setList(l); setFailed(false); }
    }, () => { if (!ctrl.signal.aborted) setFailed(true); });
    return () => ctrl.abort();
  }, [sessions, round]);

  const revoke = async (s: DeviceSession) => {
    if (busy !== null) return;
    if (s.current && confirmSignOutHere && !(await confirmSignOutHere())) return;
    setBusy(s.session_id);
    setRevokeFailed(false);
    const id = s.current ? 'current' : s.session_id;
    const done = () => {
      setBusy(null);
      if (s.current) onSignedOut();
      else {
        // its button goes with its row; the next one would sign out another device
        if (document.activeElement?.closest('[data-session-id]')?.getAttribute('data-session-id') === s.session_id) heading.current?.focus();
        setList((l) => l?.filter((x) => x.session_id !== s.session_id) ?? null);
      }
    };
    sessions.revoke(id).then(done, (e: unknown) => {
      if (revokeOutcome(e) === 'revoked') done();
      else { setBusy(null); setRevokeFailed(true); }
    });
  };

  return (
    <div className="settings-group" data-security="sessions">
      <h2 ref={heading} tabIndex={-1}>{t('security.sessions.title')}</h2>
      <p className="settings-text">{t('security.sessions.body')}</p>
      {failed ? (
        // A secondary panel: announced politely, never as an alert over the signed-in view.
        <p role="status" data-security="sessions-failed">
          {t('security.sessions.loadFailed')}{' '}
          <button type="button" className="btn btn-link" onClick={() => setRound((r) => r + 1)}>{t('security.retry')}</button>
        </p>
      ) : list === null ? (
        <p>{t('security.sessions.loading')}</p>
      ) : (
        <ul className="settings-rows" aria-label={t('security.sessions.title')}>
          {list.map((s) => <SessionRow key={s.session_id} s={s} busy={busy !== null} onRevoke={() => void revoke(s)} />)}
        </ul>
      )}
      {revokeFailed && <p role="alert" className="settings-problem">{t('security.sessions.revokeFailed')}</p>}
    </div>
  );
}

function AppLockSettings({ store, onLockChanged }: { store: AppLockStore; onLockChanged?: (() => void) | undefined }) {
  const t = useT();
  const [record, setRecord] = useState(() => store.load());
  const [editing, setEditing] = useState(false);
  const [code, setCode] = useState('');
  const [repeat, setRepeat] = useState('');
  const [idle, setIdle] = useState<IdleMinutes>(record?.idleMinutes ?? DEFAULT_IDLE_MINUTES);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const [saving, setSaving] = useState(false);
  const [state, setState] = useState(() => store.state());
  const changed = () => { setRecord(store.load()); setState(store.state()); onLockChanged?.(); };

  // the form or the button that was pressed is gone: the button of the row has the focus (P22.47)
  const [left, setLeft] = useState(0);
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (left > 0) group.current?.querySelector<HTMLElement>('.settings-row-control > button')?.focus();
  }, [left]);
  const close = () => {
    setEditing(false);
    setLeft((n) => n + 1);
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const p = passcodeProblem(code, repeat);
    if (p) { setProblem(`security.lock.problem.${p}`); return; }
    setSaving(true);
    void store.enable(code, idle).then((ok) => {
      setSaving(false);
      setCode(''); setRepeat('');
      if (!ok) { setProblem('security.lock.problem.storage'); return; }
      setProblem(null); changed(); close();
    });
  };

  return (
    <div ref={group} className="settings-group" data-security="app-lock" data-lock={state}>
      <h2>{t('security.lock.title')}</h2>
      <Row title={t(state === 'off' ? 'security.lock.off' : state === 'on' ? 'security.lock.on' : 'security.lock.title')} hint={state === 'unreadable' ? t('security.lock.unreadable') : t('security.lock.body')}>
        {editing ? null : state === 'off' ? (
          <button type="button" className="btn btn-secondary" onClick={() => setEditing(true)}>{t('security.lock.turnOn')}</button>
        ) : (
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setEditing(true)}>{t('security.lock.change')}</button>
            <button type="button" className="btn btn-secondary" onClick={() => { store.disable(); changed(); close(); }}>{t('security.lock.turnOff')}</button>
          </>
        )}
      </Row>
      {state === 'on' || editing ? (
        <Row title={t('security.lock.idle')} htmlFor="app-lock-idle">
          <select id="app-lock-idle" className="input" value={idle} onChange={(e) => {
            const v = Number(e.target.value) as IdleMinutes;
            setIdle(v);
            if (record) { store.setIdleMinutes(v); changed(); }
          }}>
            {IDLE_CHOICES.map((m) => <option key={m} value={m}>{t('security.lock.minutes', { count: m })}</option>)}
          </select>
        </Row>
      ) : null}
      {editing ? (
        <form className="settings-form" onSubmit={save}>
          <Field label={t('security.lock.passcode')}>
            {(input) => <input {...input} className="input" type="password" autoComplete="new-password" value={code} autoFocus onChange={(e) => setCode(e.target.value)} />}
          </Field>
          <Field label={t('security.lock.repeat')}>
            {(input) => <input {...input} className="input" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />}
          </Field>
          {problem && <p role="alert" className="settings-problem">{t(problem)}</p>}
          <div className="settings-next">
            <button type="submit" className="btn btn-primary" {...waits(saving)}>{t('security.lock.save')}</button>
            <button type="button" className="btn btn-quiet" onClick={() => { close(); setCode(''); setRepeat(''); setProblem(null); }}>
              {t('security.lock.cancel')}
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

export function DeviceSecurity({ sessions, appLock, publicComputer, confirmSignOutHere, onSignedOut, onLockChanged }: DeviceSecurityProps) {
  const t = useT();
  return (
    <section className="device-security" aria-label={t('security.title')} data-public-computer={!!publicComputer}>
      {publicComputer && <div data-security="public-computer"><Notice role="note">{t('security.public.active')}</Notice></div>}
      <Sessions sessions={sessions} {...(confirmSignOutHere ? { confirmSignOutHere } : {})} onSignedOut={onSignedOut} />
      {publicComputer ? (
        <p className="settings-text" data-security="app-lock" data-lock="unavailable">{t('security.lock.unavailablePublic')}</p>
      ) : appLock ? (
        <AppLockSettings store={appLock} onLockChanged={onLockChanged} />
      ) : null}
    </section>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
// Device security panel (P12.07): the member's signed-in devices with "Sign out" per device (this device's signs out
// here too), the optional app lock (passcode typed twice, idle time, turn off) and, in "public computer" mode, the
// note that nothing is kept on this device and that the app lock is not offered. AppLockGate covers the signed-in
// app with the lock screen after the chosen idle time. Logic and storage: deviceSecurity.ts.
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { trapTab } from '../../design/focusTrap';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { DeviceSession } from '../../generated/api';
import {
  type AppLockStore, DEFAULT_IDLE_MINUTES, IDLE_CHOICES, type IdleMinutes, MAX_UNLOCK_ATTEMPTS, type SessionsSource,
  idleExpired, passcodeProblem, revokeOutcome,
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
      <span>{t(platformKey(s.platform))}</span>
      {s.current && <strong> {t('security.sessions.thisDevice')}</strong>}
      <span> {t('security.sessions.lastActive', { time: when(s.last_used_at ?? s.authenticated_at) })}</span>
      <button type="button" disabled={busy} onClick={onRevoke}>
        {s.current ? t('security.sessions.signOutHere') : t('security.sessions.signOut')}
      </button>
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

  useEffect(() => {
    const ctrl = new AbortController();
    sessions.list(ctrl.signal).then((l) => {
      if (!ctrl.signal.aborted) { setList(l); setFailed(false); }
    }, () => { if (!ctrl.signal.aborted) setFailed(true); });
    return () => ctrl.abort();
  }, [sessions, round]);

  const revoke = async (s: DeviceSession) => {
    if (s.current && confirmSignOutHere && !(await confirmSignOutHere())) return;
    setBusy(s.session_id);
    setRevokeFailed(false);
    const id = s.current ? 'current' : s.session_id;
    const done = () => {
      setBusy(null);
      if (s.current) onSignedOut();
      else setList((l) => l?.filter((x) => x.session_id !== s.session_id) ?? null);
    };
    sessions.revoke(id).then(done, (e: unknown) => {
      if (revokeOutcome(e) === 'revoked') done();
      else { setBusy(null); setRevokeFailed(true); }
    });
  };

  return (
    <div data-security="sessions">
      <h3>{t('security.sessions.title')}</h3>
      <p>{t('security.sessions.body')}</p>
      {failed ? (
        // A secondary panel: announced politely, never as an alert over the signed-in view.
        <p role="status" data-security="sessions-failed">
          {t('security.sessions.loadFailed')}{' '}
          <button type="button" onClick={() => setRound((r) => r + 1)}>{t('security.retry')}</button>
        </p>
      ) : list === null ? (
        <p>{t('security.sessions.loading')}</p>
      ) : (
        <ul aria-label={t('security.sessions.title')}>
          {list.map((s) => <SessionRow key={s.session_id} s={s} busy={busy !== null} onRevoke={() => void revoke(s)} />)}
        </ul>
      )}
      {revokeFailed && <p role="alert">{t('security.sessions.revokeFailed')}</p>}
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

  const save = (e: FormEvent) => {
    e.preventDefault();
    const p = passcodeProblem(code, repeat);
    if (p) { setProblem(`security.lock.problem.${p}`); return; }
    setSaving(true);
    void store.enable(code, idle).then((ok) => {
      setSaving(false);
      setCode(''); setRepeat('');
      if (!ok) { setProblem('security.lock.problem.storage'); return; }
      setProblem(null); setEditing(false); changed();
    });
  };

  return (
    <div data-security="app-lock" data-lock={state}>
      <h3>{t('security.lock.title')}</h3>
      <p>{t('security.lock.body')}</p>
      <label>
        {t('security.lock.idle')}{' '}
        <select value={idle} onChange={(e) => {
          const v = Number(e.target.value) as IdleMinutes;
          setIdle(v);
          if (record) { store.setIdleMinutes(v); changed(); }
        }}>
          {IDLE_CHOICES.map((m) => <option key={m} value={m}>{t('security.lock.minutes', { count: m })}</option>)}
        </select>
      </label>
      {state !== 'off' && !editing ? (
        <p>
          {t(state === 'on' ? 'security.lock.on' : 'security.lock.unreadable')}{' '}
          <button type="button" onClick={() => setEditing(true)}>{t('security.lock.change')}</button>{' '}
          <button type="button" onClick={() => { store.disable(); changed(); }}>{t('security.lock.turnOff')}</button>
        </p>
      ) : !editing ? (
        <button type="button" onClick={() => setEditing(true)}>{t('security.lock.turnOn')}</button>
      ) : (
        <form onSubmit={save}>
          <label>
            {t('security.lock.passcode')}{' '}
            <input type="password" autoComplete="new-password" value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          <label>
            {t('security.lock.repeat')}{' '}
            <input type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
          </label>
          <button type="submit" disabled={saving}>{t('security.lock.save')}</button>
          <button type="button" onClick={() => { setEditing(false); setCode(''); setRepeat(''); setProblem(null); }}>
            {t('security.lock.cancel')}
          </button>
          {problem && <p role="alert">{t(problem)}</p>}
        </form>
      )}
    </div>
  );
}

export function DeviceSecurity({ sessions, appLock, publicComputer, confirmSignOutHere, onSignedOut, onLockChanged }: DeviceSecurityProps) {
  const t = useT();
  return (
    <section className="device-security" aria-labelledby="device-security-title" data-public-computer={!!publicComputer}>
      <h2 id="device-security-title">{t('security.title')}</h2>
      {publicComputer && <p role="note" data-security="public-computer">{t('security.public.active')}</p>}
      <Sessions sessions={sessions} {...(confirmSignOutHere ? { confirmSignOutHere } : {})} onSignedOut={onSignedOut} />
      {publicComputer ? (
        <p data-security="app-lock" data-lock="unavailable">{t('security.lock.unavailablePublic')}</p>
      ) : appLock ? (
        <AppLockSettings store={appLock} onLockChanged={onLockChanged} />
      ) : null}
    </section>
  );
}

export interface AppLockGateProps {
  /** The app lock of this server; omitted or off = never locks. */
  store?: AppLockStore | undefined;
  /** Wrong passcode MAX_UNLOCK_ATTEMPTS times, or signing out from the lock screen: end the session, keep its data. */
  onLockout(): void;
  /** Bumped by the caller after the lock settings changed (re-reads the record). */
  revision?: number;
  /** Start locked when a lock is set, or its record cannot be read (P20.03, P20.18: a session restored after a reload). */
  startLocked?: boolean;
  /** The right code was entered. */
  onUnlocked?(): void;
  now?: () => number;
  /** How often idleness is checked (ms). */
  tickMs?: number;
  children: ReactNode;
}

/**
 * Shows `children` until the member has been idle for the chosen time (no pointer or key input, also while the
 * app is hidden), then the lock screen instead: the signed-in content is unmounted, not just covered. A lock record that
 * cannot be read (P20.18) leaves no passcode to check: the lock screen then offers only the sign-out, which keeps the data.
 */
export function AppLockGate({ store, onLockout, revision = 0, startLocked = false, onUnlocked, now = Date.now, tickMs = 15_000, children }: AppLockGateProps) {
  const t = useT();
  const [locked, setLocked] = useState(() => startLocked && store !== undefined && store.state() !== 'off');
  const [code, setCode] = useState('');
  const [wrong, setWrong] = useState(() => store?.wrongCodes() ?? 0);
  const [checking, setChecking] = useState(false);
  const last = useRef(now());
  const record = store?.load() ?? null;
  const idle = record?.idleMinutes ?? null;
  void revision;

  const check = useCallback(() => {
    if (idle !== null && idleExpired(last.current, now(), idle)) setLocked(true);
  }, [idle, now]);

  useEffect(() => {
    if (idle === null) return;
    last.current = now();
    const touch = () => { if (!document.hidden) { check(); last.current = now(); } };
    const onVisible = () => { if (!document.hidden) check(); };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const e of events) document.addEventListener(e, touch, { capture: true, passive: true });
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(check, tickMs);
    return () => {
      for (const e of events) document.removeEventListener(e, touch, { capture: true });
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [idle, now, tickMs, check, revision]);

  // The page was closed on the last try (P20.03): the session ends now.
  const [spent] = useState(() => locked && wrong >= MAX_UNLOCK_ATTEMPTS);
  const lockout = useRef(onLockout);
  useEffect(() => {
    if (spent) lockout.current();
  }, [spent]);

  const state = store?.state() ?? 'off';
  if (!locked || !store || state === 'off') return <>{children}</>;

  const unlock = (e: FormEvent) => {
    e.preventDefault();
    setChecking(true);
    const used = store.countWrong();
    void store.verify(code).then((ok) => {
      setChecking(false);
      setCode('');
      if (ok) { store.clearWrong(); setWrong(0); last.current = now(); setLocked(false); onUnlocked?.(); return; }
      const n = Math.max(wrong + 1, used);
      setWrong(n);
      if (n >= MAX_UNLOCK_ATTEMPTS) onLockout();
    });
  };

  return (
    <section className="app-lock" role="dialog" aria-modal="true" aria-labelledby="app-lock-title" data-app-lock="locked"
      onKeyDown={(e) => trapTab(e, e.currentTarget)}>
      <h1 id="app-lock-title">{t('security.lock.lockedTitle')}</h1>
      {state === 'unreadable' ? (
        <p>
          {t('security.lock.lockedUnreadable')}{' '}
          <button type="button" autoFocus onClick={onLockout}>{t('security.lock.signOut')}</button>
        </p>
      ) : (
      <>
      <form onSubmit={unlock}>
        <label>
          {t('security.lock.passcode')}{' '}
          <input type="password" autoComplete="current-password" autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
        </label>
        <button type="submit" disabled={checking || code.length === 0}>{t('security.lock.unlock')}</button>
      </form>
      {wrong > 0 && (
        <p role="alert">{t('security.lock.wrong', { left: Math.max(0, MAX_UNLOCK_ATTEMPTS - wrong) })}</p>
      )}
      <p>
        {t('security.lock.forgot')}{' '}
        <button type="button" onClick={onLockout}>{t('security.lock.signOut')}</button>
      </p>
      </>
      )}
    </section>
  );
}

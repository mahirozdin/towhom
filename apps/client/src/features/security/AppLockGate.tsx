// SPDX-License-Identifier: AGPL-3.0-only
// The lock screen (P12.07): covers the signed-in app after the chosen idle time and after a reload, until the passcode is
// typed. Logic and storage: deviceSecurity.ts.
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { Field } from '../../design/controls/Field';
import { trapTab } from '../../design/focusTrap';
import { lock } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import { type AppLockStore, MAX_UNLOCK_ATTEMPTS, idleExpired } from './deviceSecurity';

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
  const field = useRef<HTMLInputElement>(null);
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
      else field.current?.focus();
    });
  };

  return (
    <section className="lock-screen app-lock" role="dialog" aria-modal="true" aria-labelledby="app-lock-title" data-app-lock="locked"
      onKeyDown={(e) => trapTab(e, e.currentTarget)}>
      <Icon of={lock} />
      <h1 id="app-lock-title">{t('security.lock.lockedTitle')}</h1>
      {state === 'unreadable' ? (
        <>
          <p className="lead">{t('security.lock.lockedUnreadable')}</p>
          <button type="button" className="btn btn-primary" autoFocus onClick={onLockout}>{t('security.lock.signOut')}</button>
        </>
      ) : (
        <>
          <form onSubmit={unlock}>
            <Field label={t('security.lock.passcode')}
              error={wrong > 0 ? t('security.lock.wrong', { count: Math.max(0, MAX_UNLOCK_ATTEMPTS - wrong) }) : null}>
              {(input) => (
                <input {...input} ref={field} className="input" type="password" autoComplete="current-password" autoFocus value={code}
                  onChange={(e) => setCode(e.target.value)} />
              )}
            </Field>
            <button type="submit" className="btn btn-primary btn-block" disabled={checking || code.length === 0}>{t('security.lock.unlock')}</button>
          </form>
          <p className="field-hint">{t('security.lock.forgot')}</p>
          <button type="button" className="btn btn-link" onClick={onLockout}>{t('security.lock.signOut')}</button>
        </>
      )}
    </section>
  );
}

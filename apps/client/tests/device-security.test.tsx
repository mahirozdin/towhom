// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.07 acceptance — device security. Expected behaviour comes from the threat model ("device theft / shared
// browser": session revoke and device list, optional app lock, explicit "public computer" sign-in mode with no
// persistent cache), ADR-0002 (public computer = no persistent cache, keys dropped at the end) and
// contracts/openapi.yaml (`listSessions`, `revokeSession` with `current`):
//   * the device list shows every live session, this device marked; signing another device out calls the backend
//     with that session's ID and removes it from the list; signing this device out uses `current` and ends the
//     session here; not_found (already gone) counts as done; other failures say so and keep the row;
//   * the app lock keeps only a salted hash (never the passcode), per server; a short or mismatched passcode is
//     refused; after the idle time the signed-in content is replaced by the lock screen; the right passcode unlocks,
//     five wrong ones sign out (P20.02, ADR-0029: the backend session ends, the local store stays, nothing is asked);
//   * a "public computer" sign-in stores no device ID, the choice lives only in session storage, the signed-in view
//     says nothing is kept and offers no app lock, the local store opens in memory; sign-out revokes the session at
//     the backend with the session's token;
//   * every new string exists in English and Turkish.
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { AppLockGate } from '../src/features/security/AppLockGate';
import { DeviceSecurity, type DeviceSecurityProps } from '../src/features/security/DeviceSecurity';
import {
  AppLockStore, MAX_UNLOCK_ATTEMPTS, PUBLIC_COMPUTER_KEY, type SessionsSource, createSessionsSource, idleExpired,
  localStoreOptions, passcodeProblem, publicComputerChosen, publicDeviceIdentity, rememberPublicComputer, revokeOutcome,
} from '../src/features/security/deviceSecurity';
import { API_VERSION, ApiError, type DeviceSession, type SessionRevoked } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';
import { apiMinor } from '../src/session/handshake';
import { DEVICE_ID_KEY } from '../src/session/productSession';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import { ServerAddressStore, parseServerAddress } from '../src/session/serverAddress';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { ACC, ORG, storeDevice, ways } from './app-support';
import { account } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ITER = 1_000; // fast hashing in tests; production uses PBKDF2_ITERATIONS
const apiError = (status: number, code: ApiError['code']) =>
  new ApiError({ status, code, message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

const HERE: DeviceSession = {
  session_id: '01900000-0000-7000-8000-000000000001', device_id: 'dev-here', platform: 'web',
  authenticated_at: '2026-12-13T09:00:00.000Z', expires_at: '2027-01-12T09:00:00.000Z', current: true,
};
const PHONE: DeviceSession = {
  session_id: '01900000-0000-7000-8000-000000000002', device_id: 'dev-phone', platform: 'android',
  authenticated_at: '2026-12-01T09:00:00.000Z', last_used_at: '2026-12-12T18:30:00.000Z',
  expires_at: '2026-12-31T09:00:00.000Z', current: false,
};
const ODD: DeviceSession = { ...PHONE, session_id: '01900000-0000-7000-8000-000000000003', platform: 'toaster' };

let host: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

async function mount(node: React.ReactElement, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => r.render(<StrictMode><I18nProvider locale={locale}>{node}</I18nProvider></StrictMode>));
  const el = host;
  const settle = () => act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((res) => setTimeout(res, 0));
  });
  const button = (text: string) => [...el.querySelectorAll('button')].find((b) => b.textContent === text);
  const click = async (text: string) => {
    const b = button(text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
    await act(async () => b.click());
    await settle();
  };
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  return { el, settle, button, click, type };
}

function source(list: DeviceSession[], revoke: (id: string) => Promise<SessionRevoked> = async (id) => ({ session_id: id, current: id === 'current' })) {
  const calls: string[] = [];
  const s: SessionsSource = {
    list: vi.fn(async () => list),
    revoke: vi.fn(async (id: string) => { calls.push(id); return revoke(id); }),
  };
  return { s, calls };
}

const t = (key: string) => catalogues.en[key] ?? key;

describe('sessions source and outcomes', () => {
  it('lists through listSessions and revokes with a fresh Idempotency-Key', async () => {
    const api = {
      listSessions: vi.fn(async () => ({ sessions: [HERE, PHONE] })),
      revokeSession: vi.fn(async (o: { sessionId: string; idempotencyKey: string }) => ({ session_id: o.sessionId, current: false })),
    };
    let n = 0;
    const src = createSessionsSource(api, { newKey: () => `k${++n}` });
    expect(await src.list()).toEqual([HERE, PHONE]);
    await src.revoke(PHONE.session_id);
    await src.revoke('current');
    expect(api.revokeSession.mock.calls.map((c) => c[0])).toEqual([
      { sessionId: PHONE.session_id, idempotencyKey: 'k1' },
      { sessionId: 'current', idempotencyKey: 'k2' },
    ]);
  });

  it('not_found means already signed out; anything else failed', () => {
    expect(revokeOutcome(apiError(404, 'not_found'))).toBe('revoked');
    expect(revokeOutcome(apiError(429, 'rate_limited'))).toBe('failed');
    expect(revokeOutcome(new TypeError('offline'))).toBe('failed');
    expect(revokeOutcome(null)).toBe('failed');
  });
});

describe('device list', () => {
  const props = (s: SessionsSource, over: Partial<DeviceSecurityProps> = {}): DeviceSecurityProps => ({
    sessions: s, onSignedOut: vi.fn(), ...over,
  });

  it('shows every session with its platform, this device marked, unknown platforms as other', async () => {
    const { s } = source([HERE, PHONE, ODD]);
    const v = await mount(<DeviceSecurity {...props(s)} />);
    await v.settle();
    const rows = [...v.el.querySelectorAll('li[data-session-id]')];
    expect(rows.map((r) => r.getAttribute('data-session-id'))).toEqual([HERE.session_id, PHONE.session_id, ODD.session_id]);
    expect(rows[0]?.textContent).toContain(t('security.platform.web'));
    expect(rows[0]?.textContent).toContain(t('security.sessions.thisDevice'));
    expect(rows[1]?.textContent).toContain(t('security.platform.android'));
    expect(rows[1]?.textContent).not.toContain(t('security.sessions.thisDevice'));
    expect(rows[2]?.textContent).toContain(t('security.platform.other'));
    // The device's own ID is an installation detail, not shown.
    expect(v.el.textContent).not.toContain('dev-phone');
  });

  it('signs another device out by its ID and drops it from the list', async () => {
    const { s, calls } = source([HERE, PHONE]);
    const p = props(s);
    const v = await mount(<DeviceSecurity {...p} />);
    await v.settle();
    const row = v.el.querySelector(`li[data-session-id="${PHONE.session_id}"]`);
    await act(async () => (row?.querySelector('button') as HTMLButtonElement).click());
    await v.settle();
    expect(calls).toEqual([PHONE.session_id]);
    expect(v.el.querySelector(`li[data-session-id="${PHONE.session_id}"]`)).toBeNull();
    expect(p.onSignedOut).not.toHaveBeenCalled();
  });

  it('signs this device out with `current` and ends the session here', async () => {
    const { s, calls } = source([HERE, PHONE]);
    const p = props(s);
    const v = await mount(<DeviceSecurity {...p} />);
    await v.settle();
    await v.click(t('security.sessions.signOutHere'));
    expect(calls).toEqual(['current']);
    expect(p.onSignedOut).toHaveBeenCalledTimes(1);
  });

  it('asks before signing this device out, never for another one; a refused question revokes nothing (P20.02)', async () => {
    const { s, calls } = source([HERE, PHONE]);
    const confirmSignOutHere = vi.fn(async () => false);
    const p = props(s, { confirmSignOutHere });
    const v = await mount(<DeviceSecurity {...p} />);
    await v.settle();
    await v.click(t('security.sessions.signOutHere'));
    await v.settle();
    expect(confirmSignOutHere).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
    expect(p.onSignedOut).not.toHaveBeenCalled();
    await v.click(t('security.sessions.signOut'));
    await v.settle();
    expect(confirmSignOutHere).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([PHONE.session_id]);
  });

  it('an already revoked device counts as signed out; a failure keeps the row and says so', async () => {
    const gone = source([HERE, PHONE], async () => { throw apiError(404, 'not_found'); });
    const a = await mount(<DeviceSecurity {...props(gone.s)} />);
    await a.settle();
    await a.click(t('security.sessions.signOut'));
    expect(a.el.querySelector(`li[data-session-id="${PHONE.session_id}"]`)).toBeNull();
    await act(async () => root?.unmount());
    root = undefined;

    const down = source([HERE, PHONE], async () => { throw apiError(503, 'provider_unavailable'); });
    const b = await mount(<DeviceSecurity {...props(down.s)} />);
    await b.settle();
    await b.click(t('security.sessions.signOut'));
    expect(b.el.querySelector(`li[data-session-id="${PHONE.session_id}"]`)).not.toBeNull();
    expect(b.el.querySelector('[role="alert"]')?.textContent).toBe(t('security.sessions.revokeFailed'));
  });

  it('a list that cannot load says so and retries', async () => {
    let fail = true;
    const s: SessionsSource = {
      list: vi.fn(async () => { if (fail) throw new TypeError('offline'); return [HERE]; }),
      revoke: vi.fn(),
    };
    const v = await mount(<DeviceSecurity sessions={s} onSignedOut={vi.fn()} />);
    await v.settle();
    expect(v.el.textContent).toContain(t('security.sessions.loadFailed'));
    fail = false;
    await v.click(t('security.retry'));
    expect(v.el.querySelectorAll('li[data-session-id]')).toHaveLength(1);
  });
});

describe('app lock', () => {
  it('keeps only a salted hash per server and verifies the passcode', async () => {
    const a = new AppLockStore(localStorage, 'https://a.example/v1', ITER);
    const b = new AppLockStore(localStorage, 'https://b.example/v1', ITER);
    expect(a.enabled()).toBe(false);
    expect(await a.verify('2468')).toBe(false);
    expect(await a.enable('şifre-2468', 15)).toBe(true);
    const stored = JSON.stringify({ ...localStorage });
    expect(stored).not.toContain('şifre-2468');
    expect(stored).not.toContain('2468');
    expect(a.load()?.idleMinutes).toBe(15);
    expect(await a.verify('şifre-2468')).toBe(true);
    expect(await a.verify('şifre-2469')).toBe(false);
    expect(await a.verify('')).toBe(false);
    expect(b.enabled()).toBe(false);
    // Same passcode twice: different salt, different hash.
    const first = a.load()?.hash;
    await a.enable('şifre-2468', 15);
    expect(a.load()?.hash).not.toBe(first);
    a.setIdleMinutes(1);
    expect(a.load()?.idleMinutes).toBe(1);
    a.disable();
    expect(a.enabled()).toBe(false);
  });

  it('off, on and unreadable are different (P20.18)', async () => {
    const s = new AppLockStore(localStorage, 'x', ITER);
    expect(s.state()).toBe('off');
    await s.enable('2468');
    expect(s.state()).toBe('on');
    const good = JSON.parse(localStorage.getItem('towhom.appLock.x') ?? '') as Record<string, unknown>;
    const bad: unknown[] = [
      null, 42, [], {}, { ...good, v: 2 }, { ...good, idleMinutes: 7 }, { ...good, iterations: 0 }, { ...good, salt: '' },
      { ...good, hash: '%%' }, { ...good, hash: 'AA==' },
    ];
    for (const raw of ['', '{not json', ...bad.map((b) => JSON.stringify(b))]) {
      localStorage.setItem('towhom.appLock.x', raw);
      expect([raw, s.state(), await s.verify('2468')]).toEqual([raw, 'unreadable', false]);
    }
    expect(new AppLockStore({ getItem: () => { throw new Error('x'); }, setItem: () => undefined, removeItem: () => undefined }, 'x', ITER).state()).toBe('unreadable');
    expect(new AppLockStore(undefined, 'x', ITER).state()).toBe('off');
    s.disable();
    expect(s.state()).toBe('off');
  });

  it('the settings say that the record cannot be read and replace it (P20.18)', async () => {
    const store = new AppLockStore(localStorage, 'srv', ITER);
    localStorage.setItem('towhom.appLock.srv', '{not json');
    const v = await mount(<DeviceSecurity sessions={source([HERE]).s} appLock={store} onSignedOut={vi.fn()} />);
    await v.settle();
    const panel = () => v.el.querySelector('[data-security="app-lock"]');
    expect(panel()?.getAttribute('data-lock')).toBe('unreadable');
    expect(panel()?.textContent).toContain(t('security.lock.unreadable'));
    await v.click(t('security.lock.change'));
    const [code, repeat] = [...v.el.querySelectorAll('input[type="password"]')] as HTMLInputElement[];
    await v.type(code as HTMLInputElement, '24680');
    await v.type(repeat as HTMLInputElement, '24680');
    await v.click(t('security.lock.save'));
    expect(panel()?.getAttribute('data-lock')).toBe('on');
    expect(await store.verify('24680')).toBe(true);
  });

  it('a record that breaks behind the lock screen does not open the app (P20.18)', async () => {
    const store = new AppLockStore(localStorage, 'srv', ITER);
    await store.enable('2468');
    const v = await mount(<AppLockGate store={store} startLocked onLockout={vi.fn()}><p data-testid="secret">inbox</p></AppLockGate>);
    localStorage.setItem('towhom.appLock.srv', '{not json');
    await v.type(v.el.querySelector('input[type="password"]') as HTMLInputElement, '2468');
    expect(v.el.querySelector('[data-app-lock="locked"]')).not.toBeNull();
    expect(v.el.querySelector('[data-testid="secret"]')).toBeNull();
  });

  it('an unreadable or tampered record gives no lock settings; blocked storage cannot keep one', async () => {
    localStorage.setItem('towhom.appLock.x', '{not json');
    expect(new AppLockStore(localStorage, 'x', ITER).load()).toBeNull();
    localStorage.setItem('towhom.appLock.x', JSON.stringify({ v: 1, salt: 'AA==', hash: 'AA==', iterations: 1000, idleMinutes: 7 }));
    expect(new AppLockStore(localStorage, 'x', ITER).load()).toBeNull();
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
    const s = new AppLockStore(blocked, 'x', ITER);
    expect(await s.enable('2468')).toBe(false);
    expect(s.enabled()).toBe(false);
    expect(await new AppLockStore(undefined, 'x', ITER).enable('2468')).toBe(false);
  });

  it('refuses a short or mismatched passcode; idleness is measured in minutes', () => {
    expect(passcodeProblem('123', '123')).toBe('too_short');
    expect(passcodeProblem('', '')).toBe('too_short');
    expect(passcodeProblem('1234', '1235')).toBe('mismatch');
    expect(passcodeProblem('çğış', 'çğış')).toBeNull();
    expect(idleExpired(0, 4 * 60_000 + 59_999, 5)).toBe(false);
    expect(idleExpired(0, 5 * 60_000, 5)).toBe(true);
  });

  it('turns on from the settings: refuses mismatch and short codes, then stores the lock', async () => {
    const store = new AppLockStore(localStorage, 'srv', ITER);
    const { s } = source([HERE]);
    const v = await mount(<DeviceSecurity sessions={s} appLock={store} onSignedOut={vi.fn()} />);
    await v.settle();
    expect(v.el.querySelector('[data-security="app-lock"]')?.getAttribute('data-lock')).toBe('off');
    await v.click(t('security.lock.turnOn'));
    const fields = [...v.el.querySelectorAll('input[type="password"]')] as HTMLInputElement[];
    const code = fields[0] as HTMLInputElement;
    const repeat = fields[1] as HTMLInputElement;
    await v.type(code, '24680');
    await v.type(repeat, '24681');
    await v.click(t('security.lock.save'));
    expect(v.el.querySelector('[role="alert"]')?.textContent).toBe(t('security.lock.problem.mismatch'));
    await v.type(code, '12');
    await v.type(repeat, '12');
    await v.click(t('security.lock.save'));
    expect(v.el.querySelector('[role="alert"]')?.textContent).toBe(t('security.lock.problem.too_short'));
    expect(store.enabled()).toBe(false);
    await v.type(code, '24680');
    await v.type(repeat, '24680');
    await v.click(t('security.lock.save'));
    expect(store.enabled()).toBe(true);
    expect(await store.verify('24680')).toBe(true);
    expect(v.el.querySelector('[data-security="app-lock"]')?.getAttribute('data-lock')).toBe('on');
    await v.click(t('security.lock.turnOff'));
    expect(store.enabled()).toBe(false);
  });

  it('locks after the idle time, hides the content, unlocks with the passcode and signs out after five misses', async () => {
    const store = new AppLockStore(localStorage, 'srv', ITER);
    await store.enable('2468', 1);
    let clock = 1_000_000;
    const onLockout = vi.fn();
    const v = await mount(
      <AppLockGate store={store} onLockout={onLockout} now={() => clock} tickMs={5}>
        <p data-testid="secret">inbox</p>
      </AppLockGate>,
    );
    // Activity keeps it open.
    clock += 50_000;
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown')));
    clock += 50_000;
    await v.settle();
    expect(v.el.querySelector('[data-testid="secret"]')).not.toBeNull();
    // A full idle minute locks it: the content is gone, not covered.
    clock += 60_000;
    await v.settle();
    expect(v.el.querySelector('[data-app-lock="locked"]')).not.toBeNull();
    expect(v.el.querySelector('[data-testid="secret"]')).toBeNull();
    const input = () => v.el.querySelector('input[type="password"]') as HTMLInputElement;
    const submit = async (code: string) => {
      await v.type(input(), code);
      await act(async () => (v.el.querySelector('form') as HTMLFormElement).requestSubmit());
      await v.settle();
    };
    await submit('0000');
    expect(v.el.querySelector('[role="alert"]')?.textContent).toContain(String(MAX_UNLOCK_ATTEMPTS - 1));
    await submit('2468');
    expect(v.el.querySelector('[data-testid="secret"]')).not.toBeNull();
    // Lock again, then miss five times.
    clock += 61_000;
    await v.settle();
    for (let i = 0; i < MAX_UNLOCK_ATTEMPTS; i++) await submit(`000${i}`);
    expect(onLockout).toHaveBeenCalledTimes(1);
  });

  it('without a lock the gate never locks', async () => {
    let clock = 0;
    const v = await mount(
      <AppLockGate store={new AppLockStore(localStorage, 'none', ITER)} onLockout={vi.fn()} now={() => clock} tickMs={5}>
        <p data-testid="secret">inbox</p>
      </AppLockGate>,
    );
    clock += 24 * 3_600_000;
    await v.settle();
    expect(v.el.querySelector('[data-testid="secret"]')).not.toBeNull();
  });
});

describe('public computer mode', () => {
  it('keeps the choice only in session storage, makes a one-off device and opens the store in memory', () => {
    rememberPublicComputer(sessionStorage, true);
    expect(sessionStorage.getItem(PUBLIC_COMPUTER_KEY)).toBe('1');
    expect(publicComputerChosen(sessionStorage)).toBe(true);
    rememberPublicComputer(sessionStorage, false);
    expect(publicComputerChosen(sessionStorage)).toBe(false);
    expect(publicComputerChosen(undefined)).toBe(false);
    const d = publicDeviceIdentity('web', () => 'one-off');
    expect(d).toEqual({ id: 'one-off', platform: 'web' });
    expect(localStorage.length).toBe(0);
    expect(localStoreOptions(true)).toEqual({ persistent: false });
    expect(localStoreOptions(false)).toEqual({ persistent: true });
  });

  it('the panel says nothing is kept and offers no app lock', async () => {
    const { s } = source([HERE]);
    const v = await mount(<DeviceSecurity sessions={s} publicComputer onSignedOut={vi.fn()} />);
    await v.settle();
    expect(v.el.querySelector('[data-security="public-computer"]')?.textContent).toBe(t('security.public.active'));
    expect(v.el.querySelector('[data-security="app-lock"]')?.getAttribute('data-lock')).toBe('unavailable');
    expect(v.button(t('security.lock.turnOn'))).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------- the shipped app

const PAGE = 'https://app.towhom.example';
const SERVER = 'https://mail.example.org';

interface Seen { url: string; method: string; auth: string | null }

/** `mailbox`: the member has one, so the app shows the mail and Settings instead of onboarding. */
function backend(seen: Seen[], mailbox = false): typeof fetch {
  const caps = {
    instance: { name: 'Example Mail', official: false },
    api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
    features: [],
    push: { web_push: false, mobile: 'none' },
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    seen.push({ url, method, auth: new Headers(init?.headers).get('authorization') });
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (url === `${SERVER}/v1/capabilities`) return json(caps);
    if (url === `${SERVER}/health`) return json({ status: 'ok', provider: 'fake' });
    if (url === `${SERVER}/v1/auth/token`) {
      // P12 review r1: a refresh grant rotates to a new pair, so a request after expiry must carry `twa_fresh`.
      const grant = (JSON.parse(String(init?.body ?? '{}')) as { grant_type?: string }).grant_type;
      if (grant === 'refresh_token') {
        return json({ access_token: 'twa_fresh', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_rotated', refresh_expires_in: 2_592_000 });
      }
      return json({ access_token: 'twa_access', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_refresh', refresh_expires_in: 2_592_000 });
    }
    if (url === `${SERVER}/v1/sessions` && method === 'GET') return json({ sessions: [HERE, PHONE] });
    if (url === `${SERVER}/v1/sessions/current` && method === 'DELETE') return json({ session_id: HERE.session_id, current: true });
    if (mailbox && url === `${SERVER}/v1/me`) return json({ user_id: 'u-1', locale: 'en', organization_id: ORG, organizations: [] });
    if (mailbox && url === `${SERVER}/v1/accounts`) return json({ accounts: [account(ACC)] });
    if (mailbox) return new Response('{}', { status: 404 });
    if (url.startsWith(`${SERVER}/v1/accounts`) || url.startsWith(`${SERVER}/v1/`)) return json({ accounts: [] });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

function surface(path: string) {
  const assigned: string[] = [];
  const scope: WebScope = {
    location: { origin: PAGE, href: `${PAGE}${path}`, pathname: new URL(`${PAGE}${path}`).pathname, assign: (u) => assigned.push(u) },
    history: { replaceState: () => {} },
  };
  return { adapter: createWebAdapter(scope), assigned };
}

async function mountApp(node: React.ReactElement) {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => r.render(<StrictMode>{node}</StrictMode>));
  const el = host;
  const settle = () => act(async () => {
    for (let i = 0; i < 30; i++) await new Promise((res) => setTimeout(res, 0));
  });
  const click = async (text: string) => {
    const b = [...el.querySelectorAll('button')].find((x) => x.textContent === text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
    await act(async () => b.click());
    await settle();
  };
  return { el, settle, click, ...ways(el) };
}

describe('device security in the shipped app', () => {
  beforeEach(() => {
    new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  });

  it('a public computer sign-in keeps no device ID, offers no lock, and sign-out revokes the session', async () => {
    const seen: Seen[] = [];
    const start = surface('/');
    const a = await mountApp(<App adapter={start.adapter} fetch={backend(seen)} />);
    await a.click('Connect');
    const box = a.el.querySelector('input[data-signin="public-computer"]') as HTMLInputElement;
    expect(box).not.toBeNull();
    expect(box.checked).toBe(false);
    await act(async () => box.click());
    await a.click('Continue in your browser');
    const authorize = new URL(start.assigned[0] ?? '');
    const device = authorize.searchParams.get('device_id');
    expect(device?.length).toBeGreaterThan(0);
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBeNull();
    expect(sessionStorage.getItem(PUBLIC_COMPUTER_KEY)).toBe('1');
    const state = authorize.searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    const store = await storeDevice();
    const b = await mountApp(<App adapter={back.adapter} fetch={backend(seen, true)} localStore={() => store} />);
    await b.settle();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(sessionStorage.getItem(PUBLIC_COMPUTER_KEY)).toBeNull();
    await b.openSettings();
    await b.settle();
    expect(b.el.querySelector('[data-security="public-computer"]')).not.toBeNull();
    expect(b.el.querySelector('[data-security="app-lock"]')?.getAttribute('data-lock')).toBe('unavailable');
    expect(b.el.querySelectorAll('li[data-session-id]')).toHaveLength(2);
    expect(Object.keys(localStorage).filter((k) => k.startsWith('towhom.appLock.'))).toEqual([]);

    await b.signOut();
    await b.settle();
    const revoke = seen.filter((s) => s.method === 'DELETE');
    expect(revoke).toEqual([{ url: `${SERVER}/v1/sessions/current`, method: 'DELETE', auth: 'Bearer twa_access' }]);
    expect(b.el.querySelector('[data-session="signed-in"]')).toBeNull();
  });

  it('after the access token expires, the device list and sign-out refresh first and revoke with the new token', async () => {
    // P12 review r1: the access TTL is 600 s; a member who stays longer must still list devices and revoke the
    // session at the backend (a copied token dies with the session), never send an unauthenticated request.
    const seen: Seen[] = [];
    const start = surface('/');
    const a = await mountApp(<App adapter={start.adapter} fetch={backend(seen)} />);
    await a.click('Connect');
    await a.click('Continue in your browser');
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;
    const b = await mountApp(<App adapter={surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`).adapter} fetch={backend(seen)} />);
    await b.settle();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    const later = Date.now() + 11 * 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await b.click('Sign out');
    } finally {
      clock.mockRestore();
    }
    const revoke = seen.filter((s) => s.method === 'DELETE');
    expect(revoke).toEqual([{ url: `${SERVER}/v1/sessions/current`, method: 'DELETE', auth: 'Bearer twa_fresh' }]);
    expect(seen.filter((s) => s.url.startsWith(`${SERVER}/v1/sessions`) && s.auth === null)).toEqual([]);
    expect(b.el.querySelector('[data-session="signed-in"]')).toBeNull();
  });

  it('five wrong codes at the lock screen revoke the session but keep the local store, without a question (P20.02)', async () => {
    const seen: Seen[] = [];
    const log: string[] = [];
    const store = {
      open: async () => void log.push('open'),
      close: async () => void log.push('close'),
      signOut: async () => void log.push('signOut'),
      call: async (method: string) => (method === 'listDrafts' ? [{ draftId: 'd-1', status: 'draft' }] : []),
    } as unknown as MailRuntimeStore;
    const start = surface('/');
    const a = await mountApp(<App adapter={start.adapter} fetch={backend(seen)} localStore={() => store} />);
    await a.click('Connect');
    await a.click('Continue in your browser');
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;
    await new AppLockStore(localStorage, SERVER, ITER).enable('2468', 1);
    const real = Date.now.bind(Date);
    let ahead = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead); // before the gate reads the clock
    const b = await mountApp(<App adapter={surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`).adapter} fetch={backend(seen)} localStore={() => store} />);
    await b.settle();
    await vi.waitFor(() => expect(log).toEqual(['open']));
    await b.settle();
    try {
      ahead = 61_000;
      await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
      expect(b.el.querySelector('[data-app-lock="locked"]')).not.toBeNull();
      for (let i = 0; i < MAX_UNLOCK_ATTEMPTS; i++) {
        const input = b.el.querySelector('input[type="password"]') as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        await act(async () => {
          setter?.call(input, `000${i}`);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => (b.el.querySelector('.app-lock form') as HTMLFormElement).requestSubmit());
        await b.settle();
      }
    } finally {
      clock.mockRestore();
    }
    expect(b.el.querySelector('[role="alertdialog"]')).toBeNull();
    expect(b.el.querySelector('section.signin')).not.toBeNull();
    expect(b.el.querySelector('[data-session-ended]')?.textContent).toBe(t('signin.ended.lockout'));
    expect(seen.filter((s) => s.method === 'DELETE').map((s) => s.url)).toEqual([`${SERVER}/v1/sessions/current`]);
    expect(log).toEqual(['open', 'close']);
  });

  it('a normal sign-in keeps its stable device and offers the app lock', async () => {
    const seen: Seen[] = [];
    const start = surface('/');
    const a = await mountApp(<App adapter={start.adapter} fetch={backend(seen)} />);
    await a.click('Connect');
    await a.click('Continue in your browser');
    const authorize = new URL(start.assigned[0] ?? '');
    expect(authorize.searchParams.get('device_id')).toBe(localStorage.getItem(DEVICE_ID_KEY));
    expect(sessionStorage.getItem(PUBLIC_COMPUTER_KEY)).toBeNull();
    const state = authorize.searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;
    const store = await storeDevice();
    const b = await mountApp(<App adapter={surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`).adapter} fetch={backend(seen, true)} localStore={() => store} />);
    await b.openSettings();
    await b.settle();
    expect(b.el.querySelector('[data-security="public-computer"]')).toBeNull();
    expect(b.el.querySelector('[data-security="app-lock"]')?.getAttribute('data-lock')).toBe('off');
  });
});

describe('strings', () => {
  it('every device security string exists in English and Turkish', () => {
    const keys = Object.keys(catalogues.en).filter((k) => k.startsWith('security.') || k.startsWith('signin.public.'));
    expect(keys.length).toBeGreaterThan(30);
    const proper = new Set(['Android', 'Windows', 'macOS', 'Linux']);
    for (const k of keys) {
      expect(catalogues.tr[k], k).toBeTruthy();
      if (!proper.has(catalogues.en[k] ?? '')) expect(catalogues.tr[k], k).not.toBe(catalogues.en[k]);
    }
  });
});

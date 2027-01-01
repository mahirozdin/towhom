// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P20.13c (ADR-0033): what the app does with a mailbox whose provider refused the sign-in. Expected behaviour comes from
// the ADR and docs/development/live-mvp/p20-trust.md:
//   * an `account.updated` change to `auth_required` shows the notice and "Reconnect" with one password field;
//   * a renewed password goes once to the backend, with a new Idempotency-Key per submission; the mailbox says
//     "Connecting" until the next state; a second refusal brings the form back; the account and its mail stay;
//   * the password is not in the page after sending, nor in any storage of the device;
//   * `401 step_up_required` offers "Sign in again", which ends no session, keeps drafts and returns to the form;
//   * no envelope is asked for while the mailbox waits for its password; the fill goes on once the state changes;
//   * Settings follows the state while it is open and says that ToWhom keeps trying a degraded mailbox;
//   * a mailbox that signs in with OAuth gets the provider's page instead of a password field.
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '../src/generated/api';
import en from '../src/i18n/locales/en.json';
import tr from '../src/i18n/locales/tr.json';
import { ServerAddressStore, parseServerAddress } from '../src/session/serverAddress';
import { ACC, Backend, Device, SERVER, SUBJECT, type Tab, loadChunks, refusal, settle } from './session-support';
import { FakeBackend } from './sync-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FORM = '[data-reconnect] form';
const FIELD = '[data-reconnect] input[type="password"]';
const PUT = `/v1/accounts/${ACC}/credential`;

let device: Device;

beforeAll(loadChunks);
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  device = new Device();
  device.install();
});
afterEach(() => device.dispose());

/** The session backend plus one mailbox with a change feed, envelopes and `PUT …/credential`. */
function mailServer(preset = 'icloud') {
  const backend = new Backend();
  // The same mailbox as Device.seedMail stored: its message, folder and position.
  const mail = new FakeBackend(ACC);
  mail.createMessage(Date.parse('2026-12-24T08:00:00Z'), [mail.addFolder('Gelen Kutusu', 'inbox').folder_id]);
  mail.account = { ...mail.account, provider_preset: preset };
  const s = {
    backend,
    mail,
    /** Answers the next renewals instead of storing them. */
    refuse: null as (() => Response) | null,
    to(connection_state: ConnectionState) {
      mail.account = { ...mail.account, connection_state, revision: mail.account.revision + 1 };
      backend.accounts.splice(0, 1, mail.account);
      mail.emit('account.updated', ACC, mail.account.revision, [{ key: 'connection_state', type: 'code', value: connection_state }]);
    },
    puts: () => backend.calls.filter((c) => c.url.endsWith(PUT)),
    count: (part: string) => backend.calls.filter((c) => c.url.includes(part)).length,
  };
  backend.accounts.splice(0, 1, mail.account);
  const inner = backend.fetch;
  (backend as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = await inner(input, init);
    const u = new URL(String(input));
    const q = u.searchParams;
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    const failed = () => refusal(410, 'cursor_expired');
    if (u.pathname === `/v1/accounts/${ACC}/snapshot`) {
      return mail.getAccountSnapshot({ accountId: ACC, ...(q.get('page_token') ? { pageToken: q.get('page_token') as string } : {}) }).then(json, failed);
    }
    if (u.pathname === `/v1/accounts/${ACC}/changes`) {
      return mail.getAccountChanges({ accountId: ACC, cursor: q.get('cursor') ?? '' }).then(json, failed);
    }
    if (u.pathname === PUT) {
      if (s.refuse) return s.refuse();
      s.to('pending');
      return json({ account_id: ACC, connection_state: 'pending' });
    }
    if (u.pathname === `/v1/accounts/${ACC}/oauth/authorize`) {
      return json({ authorization_url: 'https://login.example.net/authorize?x=1', purpose: 'reconnect', expires_in: 600 });
    }
    return answer;
  }) as typeof fetch;
  return s;
}

const mailboxState = (tab: Tab) => tab.el.querySelector(`[data-section="accounts"] [data-account="${ACC}"]`)?.getAttribute('data-state');

/** The next state reaches the device with the next run. */
async function change(tab: Tab, s: ReturnType<typeof mailServer>, to: ConnectionState) {
  s.to(to);
  await tab.online();
  await settle();
}

async function start(preset?: string) {
  const s = mailServer(preset);
  await device.seedMail();
  const tab = await device.signIn(s.backend);
  await settle();
  expect(tab.text()).toContain(SUBJECT);
  return { ...s, s, tab };
}

/** Every value of every table of every database file on the device. */
function stored(): string {
  return [...device.files.values()].map((db) => {
    const tables = db.selectArrays("SELECT name FROM sqlite_master WHERE type = 'table'").map(([n]) => String(n));
    return tables.map((t) => {
      try {
        return JSON.stringify(db.selectArrays(`SELECT * FROM "${t}"`));
      } catch {
        return '';
      }
    }).join('\n');
  }).join('\n');
}

describe('a mailbox whose password the provider refused (P20.13c)', () => {
  it('asks for the new password, says Connecting, comes back after a second refusal and keeps account and mail', async () => {
    const { s, tab, backend } = await start();
    expect(mailboxState(tab)).toBe('connected');
    expect(tab.has('[data-reconnect]')).toBe(false);

    await change(tab, s, 'auth_required');
    expect(mailboxState(tab)).toBe('auth_required');
    expect(tab.text()).toContain('Needs sign-in');
    await tab.click('Reconnect');
    expect(tab.text()).toContain('The provider refused the sign-in');
    // An empty submission asks for the password and sends nothing.
    await tab.submit(FORM);
    expect(tab.text()).toContain('Enter the password first.');
    expect(s.puts()).toHaveLength(0);

    for (const password of ['wrng-qxqx-bbbb-cccc', 'also-wrng-vwvw-eeee']) {
      await tab.type(FIELD, password);
      await tab.submit(FORM);
      await settle();
      expect(mailboxState(tab)).toBe('pending');
      expect(tab.text()).toContain('Connecting');
      expect(tab.has(FORM)).toBe(false);
      expect(tab.el.innerHTML).not.toContain(password);
      await change(tab, s, 'auth_required');
      expect(tab.has(FORM), 'the form is back').toBe(true);
      expect(tab.el.querySelector<HTMLInputElement>(FIELD)?.value).toBe('');
    }
    await tab.type(FIELD, 'good zjzj gggg');
    await tab.submit(FORM);
    await settle();
    await change(tab, s, 'connected');
    expect(mailboxState(tab)).toBe('connected');
    expect(tab.has('[data-reconnect]')).toBe(false);
    expect(tab.text()).toContain(SUBJECT);

    const puts = s.puts();
    expect(puts.map((c) => c.method)).toEqual(['PUT', 'PUT', 'PUT']);
    expect(puts.map((c) => JSON.parse(c.body) as unknown)).toEqual([
      { auth_method: 'app_password', secret: 'wrng-qxqx-bbbb-cccc' },
      { auth_method: 'app_password', secret: 'also-wrng-vwvw-eeee' },
      { auth_method: 'app_password', secret: 'goodzjzjgggg' },
    ]);
    expect(new Set(puts.map((c) => c.key)).size).toBe(3);
    expect(backend.calls.some((c) => c.method === 'DELETE')).toBe(false);

    const everything = [stored(), device.idb.text(), JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), tab.el.innerHTML].join('\n');
    expect(everything).toContain(ACC);
    // No hex digits: the store's keyed search terms are random hex and would hold four given ones now and then.
    for (const part of ['qxqx', 'vwvw', 'zjzj']) expect(everything).not.toContain(part);

    // Refused again much later: the notice, not an open form.
    await change(tab, s, 'auth_required');
    expect(tab.has('[data-reconnect]')).toBe(true);
    expect(tab.has(FORM)).toBe(false);
  });

  it('without a recent sign-in: "Sign in again" ends no session, keeps the drafts and returns to the form', async () => {
    const { s, tab, backend } = await start();
    await change(tab, s, 'auth_required');
    await act(async () => tab.el.querySelector<HTMLElement>('[data-action="compose"]')?.click());
    await tab.type('#composer-to', 'can@example.com');
    await tab.type('#composer-body', 'Yarım kalan mektup');
    await settle();
    await tab.click('Reconnect');
    s.refuse = () => refusal(401, 'step_up_required');
    await tab.type(FIELD, 'good-ffff');
    await tab.submit(FORM);
    await settle();
    expect(tab.has('[data-session="signed-in"]'), 'still signed in').toBe(true);
    expect(tab.text()).toContain('For your security, sign in again');
    expect(tab.el.querySelector<HTMLInputElement>(FIELD)?.value ?? '').toBe('');

    await tab.click('Sign in again');
    await settle();
    expect(tab.has('[data-session="signed-in"]')).toBe(true);
    expect(backend.calls.some((c) => c.method === 'DELETE')).toBe(false);
    const authorize = new URL(tab.assigned[0] ?? '').searchParams;
    // The provider must authenticate now: its open session could answer with an old time, and the backend ask again.
    expect(authorize.get('prompt')).toBe('login');
    const state = authorize.get('state') ?? '';
    await tab.unmount();
    expect(tab.log).not.toContain('wipe');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('ffff');

    s.refuse = null;
    const back = await device.open(backend, { path: `/auth/callback?code=twc_2&state=${encodeURIComponent(state)}` });
    await settle();
    expect(back.text()).toContain(SUBJECT);
    expect(back.has(FORM), 'the form is open again').toBe(true);
    await back.type(FIELD, 'good-ffff');
    await back.submit(FORM);
    await settle();
    expect(mailboxState(back)).toBe('pending');
    await back.unmount();
    expect(back.log).not.toContain('wipe');
    expect((await device.drafts()).map((d) => d.body)).toEqual([expect.stringContaining('Yarım kalan mektup')]);

    // The way back is used up: a later refusal shows the notice only.
    s.to('auth_required');
    const later = await device.open(backend);
    await settle();
    expect(later.has('[data-reconnect]')).toBe(true);
    expect(later.has(FORM)).toBe(false);
  });

  it.each([
    ['access_denied', 'did not confirm that you signed in just now'],
    ['server_error', 'Sign-in was cancelled or refused'],
  ])('"Sign in again" that the server refuses (%s) says why, and keeps the session and the way back (P20.15)', async (error, words) => {
    const { s, tab, backend } = await start();
    await change(tab, s, 'auth_required');
    await tab.click('Reconnect');
    s.refuse = () => refusal(401, 'step_up_required');
    await tab.type(FIELD, 'good-ffff');
    await tab.submit(FORM);
    await settle();
    await tab.click('Sign in again');
    await settle();
    const state = new URL(tab.assigned[0] ?? '').searchParams.get('state') ?? '';
    await tab.unmount();

    const back = await device.open(backend, { path: `/auth/callback?error=${error}&state=${encodeURIComponent(state)}` });
    await settle();
    expect(back.text(), 'still signed in').toContain(SUBJECT);
    expect(back.el.querySelector('[data-signin-notice]')?.textContent).toContain(words);
    expect(back.log).not.toContain('wipe');
  });

  it('"Sign in again" does not leave the page while the open draft cannot be saved', async () => {
    const { s, tab } = await start();
    await change(tab, s, 'auth_required');
    await act(async () => tab.el.querySelector<HTMLElement>('[data-action="compose"]')?.click());
    await tab.type('#composer-body', 'Kaydedilemeyen mektup');
    await tab.click('Reconnect');
    s.refuse = () => refusal(401, 'step_up_required');
    await tab.type(FIELD, 'good-ffff');
    await tab.submit(FORM);
    await settle();
    const real = tab.client.call.bind(tab.client) as (...x: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(tab.client, 'call').mockImplementation(((method: string, ...args: unknown[]) => (method === 'saveDraft'
      ? Promise.reject(new Error('QuotaExceededError')) : real(method, ...args))) as never);
    await tab.click('Sign in again');
    await settle();
    expect(tab.assigned).toEqual([]);
    expect(tab.text()).toContain('could not be saved on this device, so the sign-in did not start');
    expect(tab.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toContain('Kaydedilemeyen mektup');
    spy.mockRestore();
    await tab.click('Sign in again');
    await settle();
    expect(tab.assigned).toHaveLength(1);
  });

  it('"Sign in again" also saves what is typed while the open draft is being saved', async () => {
    const { s, tab } = await start();
    await change(tab, s, 'auth_required');
    await act(async () => tab.el.querySelector<HTMLElement>('[data-action="compose"]')?.click());
    await tab.type('#composer-body', 'Yarım');
    await tab.click('Reconnect');
    s.refuse = () => refusal(401, 'step_up_required');
    await tab.type(FIELD, 'good-pass');
    await tab.submit(FORM);
    await settle();
    const real = tab.client.call.bind(tab.client) as (...x: unknown[]) => Promise<unknown>;
    let go = (): void => undefined;
    const held = new Promise<void>((res) => { go = res; });
    const bodies: string[] = [];
    vi.spyOn(tab.client, 'call').mockImplementation((async (method: string, ...args: unknown[]) => {
      if (method === 'saveDraft') {
        bodies.push((args[0] as { body: string }).body);
        await held;
      }
      return real(method, ...args);
    }) as never);
    await tab.click('Sign in again');
    await tab.type('#composer-body', 'Yarım kalan ve sonra');
    go();
    await settle();
    expect(tab.assigned).toHaveLength(1);
    expect(bodies.at(-1)).toContain('Yarım kalan ve sonra');
  });

  it.each([
    [409, 'conflict', 'This mailbox no longer needs a new password.'],
    [403, 'scope_required', 'You do not have permission to reconnect this mailbox.'],
    [400, 'bad_request', 'This password cannot be used for this mailbox.'],
    [429, 'rate_limited', 'Too many attempts. Wait a moment and try again.'],
    [500, 'internal', 'The new password could not be saved. Nothing changed. Try again.'],
  ])('a refused renewal is said in words: %i', async (status, code, words) => {
    const { s, tab } = await start();
    await change(tab, s, 'auth_required');
    await tab.click('Reconnect');
    s.refuse = () => refusal(status, code);
    await tab.type(FIELD, 'pw');
    await tab.submit(FORM);
    await settle();
    expect(tab.text()).toContain(words);
    expect(tab.el.querySelector<HTMLInputElement>(FIELD)?.value).toBe('');
  });

  it('asks for no envelope while the mailbox waits for its password and goes on when the state changes', async () => {
    const { s, tab, mail } = await start();
    await change(tab, s, 'auth_required');
    const inbox = [...mail.folders.keys()];
    mail.createMessage(Date.parse('2026-12-24T09:00:00Z'), inbox);
    const before = s.count('/envelopes');
    for (let i = 0; i < 3; i++) await tab.online();
    await settle();
    expect(s.count('/envelopes')).toBe(before);
    await change(tab, s, 'connected');
    expect(s.count('/envelopes')).toBeGreaterThan(before);
  });

  it('Settings follows the state while it is open; a degraded mailbox is still tried', async () => {
    const { s, tab } = await start();
    await tab.openSettings();
    await settle();
    const row = () => tab.el.querySelector(`li[data-account-id="${ACC}"]`);
    expect(row()?.getAttribute('data-state')).toBe('connected');
    await change(tab, s, 'degraded');
    expect(row()?.textContent).toContain('ToWhom keeps trying');
    expect(row()?.querySelector('[data-reconnect]')).toBeNull();
    await change(tab, s, 'auth_required');
    expect(row()?.querySelector('[data-reconnect]')).not.toBeNull();
    await tab.click('Reconnect');
    // P22.07: a dialog that names the mailbox, with the focus in its field
    const dialog = tab.el.querySelector('[role="dialog"]');
    expect(dialog?.contains(document.activeElement)).toBe(true);
    await tab.type(FIELD, 'good');
    await tab.submit(FORM);
    await settle();
    expect(tab.el.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(row()?.getAttribute('data-state')).toBe('pending');
    const put = s.puts()[0];
    expect(put?.method).toBe('PUT');
  });

  it('a Microsoft mailbox gets the provider page, no password field', async () => {
    const { s, tab } = await start('outlook_com');
    await change(tab, s, 'auth_required');
    const opened: string[] = [];
    const real = globalThis.open;
    globalThis.open = ((u: string) => (opened.push(u), {})) as never;
    try {
      await tab.click('Reconnect');
      expect(tab.has(FIELD)).toBe(false);
      await tab.click('Sign in with Microsoft');
      await settle();
    } finally {
      globalThis.open = real;
    }
    expect(s.count('/oauth/authorize')).toBe(1);
    expect(s.puts()).toHaveLength(0);
  });

  it('every text exists in English and Turkish', () => {
    const keys = Object.keys(en).filter((k) => k.startsWith('mail.reconnect.'));
    expect(keys.length).toBeGreaterThan(5);
    for (const k of [...keys, 'onboarding.first.state.arriving']) {
      const [a, b] = [(en as Record<string, string>)[k], (tr as Record<string, string>)[k]];
      expect(a, k).toBeTruthy();
      expect(b, k).toBeTruthy();
      expect(b, k).not.toBe(a);
    }
  });
});

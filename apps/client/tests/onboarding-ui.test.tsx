// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.06 acceptance — onboarding journeys (blueprint §3.2 steps 3–6; docs/product/ux.md#onboarding-flow) end to end
// against a fake backend API (the generated client's operations):
//   * step 3: Gmail through the guided app-password flow — the storage note stands directly above the password field, the
//     app password goes once to POST /v1/accounts and is cleared from the field; Microsoft through sign-in in the
//     system browser — no password field, connect with oauth2, the authorization URL opened outside the app, the
//     flow continues when the server's connection state leaves auth_required; Microsoft not configured on the server,
//     a refused consent, an already connected address; Other (P12.12): known domain → that preset without any lookup;
//     otherwise the backend's autodiscovery — a preset by MX, IMAP / JMAP servers in the settings form (confirmation
//     before the password when a host is outside the domain or guessed), or the manual form when it finds nothing;
//   * step 4: the inbox can be opened at once (nothing waits for history), coverage shown;
//   * a tab that only got a mailbox redirect says it can be closed.
// P22.06b (ADR-0035, docs/development/live-mvp/p22-design.md): "Step n of 4", nothing required after the password; the way
// back is on every screen and keeps what was typed except a password; a refused password empties its field, which takes the
// focus; one more mailbox from step 4; the introduction and AI are links; no request sets a plan or a consent by itself.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import { AppShell } from '../src/app/AppShell';
import { ReconnectContext } from '../src/features/mailboxes/reconnect';
import { ReconnectMailbox } from '../src/features/mailboxes/ReconnectMailbox';
import { Onboarding, type OnboardingProps } from '../src/features/onboarding/Onboarding';
import type { MailboxCallback, OnboardingApi } from '../src/features/onboarding/mailboxConnect';
import { type AccountSummary, ApiError, type ConnectionState, type Entitlements, type MailProtocol } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiError = (status: number) =>
  new ApiError({ status, code: status === 503 ? 'provider_unavailable' : 'conflict', message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

type Api = { [K in keyof OnboardingApi]: Mock<OnboardingApi[K]> };
function fakeApi(states: ConnectionState[] = ['pending'], over: Partial<{ [K in keyof OnboardingApi]: OnboardingApi[K] }> = {}): Api {
  const queue = [...states];
  const account = (o: { protocol: MailProtocol; provider_preset: string; connection_state: ConnectionState }): AccountSummary => ({
    account_id: 'acc-1', kind: 'personal', revision: 1, ...o,
  });
  const api: Api = {
    connectAccount: vi.fn<OnboardingApi['connectAccount']>(async (o) => ({
      account: account({ protocol: o.body.protocol, provider_preset: o.body.provider_preset, connection_state: o.body.auth_method === 'oauth2' ? 'auth_required' : 'pending' }),
      next: o.body.auth_method === 'oauth2' ? 'oauth_authorization' : 'none',
    })),
    discoverAccountSettings: vi.fn<OnboardingApi['discoverAccountSettings']>(async () => ({
      result: 'imap', provider_preset: 'other', source: 'guess', confirm: true,
      servers: { imap: { host: 'imap.example.org', port: 993, security: 'implicit_tls' }, smtp: { host: 'smtp.example.org', port: 465, security: 'implicit_tls' } },
    })),
    authorizeAccountOAuth: vi.fn<OnboardingApi['authorizeAccountOAuth']>(async () => ({ authorization_url: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x', purpose: 'connect', expires_in: 600 })),
    getAccountSnapshot: vi.fn<OnboardingApi['getAccountSnapshot']>(async () => {
      const s = queue.length > 1 ? (queue.shift() as ConnectionState) : (queue[0] ?? 'pending');
      return { account: account({ protocol: 'imap', provider_preset: 'gmail', connection_state: s }), folders: [], messages: [], cursor: 'c' };
    }),
    getBackfill: vi.fn<OnboardingApi['getBackfill']>(async () => ({ account_id: 'acc-1', status: 'running', stage: 'recent', stage_done: 50, stage_total: 100, stages_done: 0, stages_total: 2, fetched: 10, skipped: 0 })),
    getAiConsent: vi.fn<OnboardingApi['getAiConsent']>(async () => ({ granted: false, version: '1' })),
    setAiConsent: vi.fn<OnboardingApi['setAiConsent']>(async (o) => ({ granted: o.body.granted, version: '1' })),
    getEntitlements: vi.fn<OnboardingApi['getEntitlements']>(async () => ({ managed_ai_credits: true, ai_trial_days: 7 }) as Entitlements),
    listSenderAddresses: vi.fn<OnboardingApi['listSenderAddresses']>(async () => ({ declarable: true, addresses: [{ address: 'ayse@gmail.com', source: 'account', status: 'verified', usable: true }] })),
    setSenderName: vi.fn<OnboardingApi['setSenderName']>(async (o) => ({ address: 'ayse@gmail.com', source: 'account', status: 'verified', usable: true, ...(o.body.name ? { name: o.body.name } : {}) })),
  };
  for (const [k, impl] of Object.entries(over)) (api[k as keyof Api] as Mock).mockImplementation(impl as never);
  return api;
}

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

type Props = Omit<OnboardingProps, 'api'> & { api: OnboardingApi };
function baseProps(api: OnboardingApi, over: Partial<Props> = {}): Props {
  return {
    api,
    openExternal: vi.fn(async () => true),
    redirectUri: 'https://app.example/auth/callback',
    classification: true,
    ai: true,
    pollMs: 20,
    onFinish: vi.fn(),
    ...over,
  };
}

async function render(props: Props, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<I18nProvider locale={locale}><Onboarding {...props} /></I18nProvider>);
  });
  return host;
}
async function rerender(props: Props) {
  await act(async () => {
    root?.render(<I18nProvider locale="en"><Onboarding {...props} /></I18nProvider>);
  });
}

const el = () => host as HTMLElement;
const text = () => el().textContent ?? '';
async function click(label: string | RegExp) {
  const b = [...el().querySelectorAll('button')].find((x) => {
    const name = x.getAttribute('aria-label') ?? (x.querySelector('.preset-text b') ?? x).textContent ?? '';
    return typeof label === 'string' ? name === label : label.test(name);
  });
  if (!b) throw new Error(`no button ${String(label)} in: ${text()}`);
  await act(async () => b.click());
}
async function type(selector: string, value: string) {
  const input = el().querySelector<HTMLInputElement>(selector);
  if (!input) throw new Error(`no input ${selector}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function choose(selector: string, value: string) {
  const select = el().querySelector<HTMLSelectElement>(selector);
  if (!select) throw new Error(`no select ${selector}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const value = (selector: string) => el().querySelector<HTMLInputElement | HTMLSelectElement>(selector)?.value;
async function submit(selector: string) {
  const form = el().querySelector<HTMLInputElement>(selector)?.form;
  if (!form) throw new Error(`no form for ${selector}`);
  await act(async () => form.requestSubmit());
}
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

describe('onboarding journey — Gmail', () => {
  const toPassword = async (address = 'ayse@gmail.com') => {
    await click('Gmail');
    await type('#gmail-email', address);
    await submit('#gmail-email');
    await click('No');
    await click('Yes, it is on');
    await click('I copied the app password');
  };

  it('guided app password, then one click to the inbox', async () => {
    const api = fakeApi();
    const props = baseProps(api);
    await render(props);
    expect(text()).toContain('Step 3 of 4');
    expect(text()).toContain('What it does not keep');
    expect(el().querySelector('[data-preset="gmail"]')?.textContent).toContain('App password');
    expect(el().querySelector('[data-preset="outlook_com"]')?.textContent).toContain('Sign in with Microsoft');
    expect(el().querySelector('[data-preset="thundermail"]')?.textContent).toMatch(/Password$/);
    expect(el().querySelector('[data-action="onboarding-back"]')).toBeNull();
    await click('Gmail');
    await type('#gmail-email', 'ayse@gmail.com');
    await submit('#gmail-email');
    await click('No');
    await click('Yes, it is on');
    const steps = [...el().querySelectorAll('.steps > li')];
    expect(steps).toHaveLength(3);
    expect(steps[0]?.querySelector('a')?.getAttribute('href')).toBe('https://myaccount.google.com/apppasswords');
    expect(el().querySelector('input')).toBeNull();
    await click('I copied the app password');
    // The note and the field are one screen, the note first.
    const note = el().querySelector('[data-note="credential"]');
    const field = el().querySelector('input[type="password"]');
    expect(note?.textContent).toContain('never stored on this device');
    expect(note && field && note.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await type('#gmail-secret', 'Gizli-Şifre2024!');
    await submit('#gmail-secret');
    expect(document.getElementById('gmail-secret-error')?.textContent).toContain('looks like your Google account password');
    expect(api.connectAccount).not.toHaveBeenCalled();
    await type('#gmail-secret', 'abcd efgh ijkl mnop');
    await submit('#gmail-secret');
    expect(api.connectAccount).toHaveBeenCalledTimes(1);
    expect(api.connectAccount.mock.calls[0]?.[0].body).toEqual({
      provider_preset: 'gmail', protocol: 'imap', email: 'ayse@gmail.com', auth_method: 'app_password', secret: 'abcdefghijklmnop',
    });

    expect(text()).toContain('Step 4 of 4');
    await wait(5);
    expect(el().querySelector('[data-coverage]')?.getAttribute('data-coverage')).toBe('25');
    expect(el().querySelector('[data-connection]')?.getAttribute('data-connection')).toBe('pending');
    expect(el().querySelector('h1')?.textContent).toBe('Your inbox is on its way');
    expect(text()).toContain('ayse@gmail.com');
    expect(el().querySelector('select, fieldset')).toBeNull();
    expect(el().querySelector('[data-action="onboarding-back"]')).toBeNull();
    // Connected only now: on a busy machine more than one poll fits into the steps above.
    api.getAccountSnapshot.mockImplementation(fakeApi(['connected']).getAccountSnapshot);
    for (let i = 0; i < 20 && !text().includes('Your mailbox is connected'); i++) await wait(20);
    expect(el().querySelector('h1')?.textContent).toBe('Your mailbox is connected');
    expect(el().querySelectorAll('.btn-primary')).toHaveLength(1);
    expect(el().querySelector('.onboarding button')?.textContent).toBe('Continue to your inbox');
    await click('Continue to your inbox');
    expect(props.onFinish).toHaveBeenCalledWith({ accountId: 'acc-1', preset: 'gmail', address: 'ayse@gmail.com' });
    expect(api.setAiConsent).not.toHaveBeenCalled();
    expect(api.getAiConsent).not.toHaveBeenCalled();
  });

  it('without a backfill there is no percentage and no promise of one', async () => {
    const api = fakeApi(['connected'], { getBackfill: async () => ({ account_id: 'acc-1', status: 'none', stage_done: 0, stage_total: 0, stages_done: 0, stages_total: 0, fetched: 0, skipped: 0 }) });
    await render(baseProps(api));
    await toPassword();
    await type('#gmail-secret', 'abcdefghijklmnop');
    await submit('#gmail-secret');
    await wait(5);
    expect(el().querySelector('[data-coverage], progress')).toBeNull();
  });

  it('Back from the password keeps the address and empties the password; Back to the start keeps the address too', async () => {
    await render(baseProps(fakeApi()));
    await toPassword();
    await type('#gmail-secret', 'abcd efgh');
    await click('Show password');
    const secret = () => el().querySelector<HTMLInputElement>('#gmail-secret');
    expect(secret()?.type).toBe('text');
    await click('Back');
    expect(el().querySelector('[data-guide="gmail"]')?.getAttribute('data-screen')).toBe('createPassword');
    expect(document.activeElement).toBe(el().querySelector('h1'));
    await click('I copied the app password');
    expect([secret()?.value, secret()?.type]).toEqual(['', 'password']);
    expect(value('#gmail-address')).toBe('ayse@gmail.com');
    for (let i = 0; i < 4; i++) await click('Back');
    expect(value('#gmail-email')).toBe('ayse@gmail.com');
    await click('Back');
    expect(el().querySelector('[data-connect="pick"]')).not.toBeNull();
    await click('Gmail');
    expect(value('#gmail-email')).toBe('ayse@gmail.com');
  });

  it('a refused password: the address stays, the empty field has the focus, the steps are one click away', async () => {
    const api = fakeApi(['pending'], { connectAccount: async () => { throw apiError(400); } });
    await render(baseProps(api));
    await toPassword();
    await type('#gmail-secret', 'abcdefghijklmnop');
    await click('Show password');
    await click('Connect mailbox');
    const secret = el().querySelector<HTMLInputElement>('#gmail-secret');
    expect(el().querySelector('[role="alert"]')?.textContent).toContain('Your server did not accept these details');
    expect([secret?.value, secret?.type]).toEqual(['', 'password']);
    expect(document.activeElement).toBe(secret);
    expect(value('#gmail-address')).toBe('ayse@gmail.com');
    expect(el().innerHTML).not.toContain('abcdefghijklmnop');
    await click('Show the steps');
    expect(el().querySelector('.steps')).not.toBeNull();
    expect(el().querySelector('[role="alert"]')).toBeNull();
  });

  it('the password is out of the page while it is on its way, and a second press sends nothing', async () => {
    let answer: (e: unknown) => void = () => undefined;
    const api = fakeApi(['pending'], { connectAccount: () => new Promise((_, reject) => { answer = reject; }) });
    await render(baseProps(api));
    await toPassword();
    await type('#gmail-secret', 'abcdefghijklmnop');
    await click('Connect mailbox');
    expect(text()).toContain('Connecting…');
    expect(value('#gmail-secret')).toBe('');
    await submit('#gmail-secret');
    expect(api.connectAccount).toHaveBeenCalledTimes(1);
    // An answer to a try that was left says nothing on the next screen.
    for (let i = 0; i < 5; i++) await click('Back');
    await click('iCloud Mail');
    await act(async () => answer(apiError(400)));
    expect(el().querySelector('[role="alert"]')).toBeNull();
  });

  it('one more mailbox from step 4: an empty form, a way back, and the first mailbox keeps syncing', async () => {
    let n = 0;
    const real = fakeApi().connectAccount;
    const api = fakeApi(['connected'], {
      connectAccount: async (o) => {
        const r = await real(o);
        return { ...r, account: { ...r.account, account_id: `acc-${++n}` } };
      },
    });
    const onConnected = vi.fn();
    const props = baseProps(api, { onConnected });
    await render(props);
    await toPassword();
    await type('#gmail-secret', 'abcdefghijklmnop');
    await submit('#gmail-secret');
    await click('Connect another mailbox');
    expect(text()).toContain('Step 3 of 4');
    await click('Back');
    expect(text()).toContain('Step 4 of 4');
    expect(text()).toContain('ayse@gmail.com');
    await click('Connect another mailbox');
    await click('Gmail');
    expect(value('#gmail-email')).toBe('');
    await click('Back');
    await click('iCloud Mail');
    await type('#password-email', 'ali@icloud.com');
    await type('#password-secret', 'abcd-efgh');
    await submit('#password-secret');
    expect(text()).toContain('Step 4 of 4');
    expect(text()).toContain('ali@icloud.com');
    expect(onConnected.mock.calls.map((c) => c[0].accountId)).toEqual(['acc-1', 'acc-2']);
    await click('Continue to your inbox');
    expect(props.onFinish).toHaveBeenCalledWith({ accountId: 'acc-2', preset: 'icloud', address: 'ali@icloud.com' });
  });

  it('the introduction and AI are links of step 4; consent only on an explicit click', async () => {
    const api = fakeApi(['connected']);
    const props = baseProps(api);
    await render(props);
    await toPassword();
    await type('#gmail-secret', 'abcdefghijklmnop');
    await submit('#gmail-secret');
    await click('How ToWhom sorts your mail');
    expect(text()).toContain('All Inbox always shows every message');
    expect(text()).toContain('Mark a sender as always important');
    expect(text()).toContain('It is never hidden.');
    await click('Back');
    await click('AI features (optional)');
    await wait(5);
    expect(text()).toContain('7-day AI trial');
    expect(api.setAiConsent).not.toHaveBeenCalled();
    await click('Allow AI processing');
    expect(api.setAiConsent).toHaveBeenCalledWith(expect.objectContaining({ body: { granted: true } }));
    await click('Continue to your inbox');
    expect(props.onFinish).toHaveBeenCalledTimes(1);
  });

  it('step 4 does not say "signing in" once mail has arrived, and replaces a refused password (P20.13)', async () => {
    let state: ConnectionState = 'pending';
    let mail = false;
    const real = fakeApi().getAccountSnapshot;
    const api = fakeApi([], {
      getAccountSnapshot: async (o) => {
        const snap = await real(o);
        return { ...snap, account: { ...snap.account, connection_state: state }, messages: mail ? [{} as never] : [] };
      },
    });
    const renew = vi.fn(async () => { state = 'pending'; });
    const reconnector = { renew, authorize: vi.fn(), signInAgain: vi.fn(async () => true), returning: () => false, forgetReturn: vi.fn() };
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(
      <I18nProvider locale="en"><ReconnectContext value={reconnector}><Onboarding {...baseProps(api)} /></ReconnectContext></I18nProvider>,
    ));
    await click('iCloud Mail');
    await type('#password-email', 'ali@icloud.com');
    await type('#password-secret', 'abcd-efgh');
    await submit('#password-secret');
    expect(text()).toContain('Your server is signing in to the mailbox');
    mail = true;
    await wait(60);
    expect(text()).toContain('Your mail is arriving.');
    expect(text()).not.toContain('signing in');

    state = 'auth_required';
    await wait(60);
    expect(text()).toContain('The provider refused the sign-in.');
    await click('Reconnect');
    await type('[data-reconnect] input', 'ijkl mnop');
    await submit('[data-reconnect] input');
    expect(renew).toHaveBeenCalledWith('acc-1', 'app_password', 'ijklmnop');
    await wait(60);
    expect(el().querySelector('[data-reconnect]')).toBeNull();
    expect(text()).toContain('Your mail is arriving.');
  });

  it('a server without a decision model and AI says nothing about either (P21.11)', async () => {
    const api = fakeApi(['connected']);
    const props = baseProps(api, { classification: false, ai: false });
    await render(props);
    await click('iCloud Mail');
    await type('#password-email', 'ali@icloud.com');
    await type('#password-secret', 'abcd-efgh-ijkl-mnop');
    await submit('#password-secret');
    expect(api.connectAccount.mock.calls[0]?.[0].body).toMatchObject({ provider_preset: 'icloud', auth_method: 'app_password', secret: 'abcd-efgh-ijkl-mnop' });
    expect(text()).toContain('Step 4 of 4');
    expect(text()).not.toMatch(/Important|VIP|categor|Needs review|AI/);
    await click('Continue to your inbox');
    expect(props.onFinish).toHaveBeenCalledTimes(1);
    expect(api.getAiConsent).not.toHaveBeenCalled();
    expect(api.getEntitlements).not.toHaveBeenCalled();
  });

  it('a Workspace admin block gives a ready message with the address; an already connected mailbox is said so', async () => {
    const api = fakeApi(['pending'], { connectAccount: vi.fn(async () => { throw apiError(409); }) });
    const copyText = vi.fn(async () => true);
    await render(baseProps(api, { copyText }));
    await click('Google Workspace');
    await type('#gmail-email', 'ali@firma.com.tr');
    await submit('#gmail-email');
    await click('No');
    await click('No, or I am not sure');
    await click('I am not allowed to turn it on');
    expect(el().querySelector('[data-admin-message]')?.textContent).toContain('ali@firma.com.tr');
    await click('Copy message');
    expect(copyText).toHaveBeenCalledWith(el().querySelector('[data-admin-message]')?.textContent);
    expect(text()).toContain('Copied');
    copyText.mockResolvedValue(false);
    await click('Copy message');
    expect(globalThis.getSelection()?.toString()).toBe(el().querySelector('[data-admin-message]')?.textContent);
    expect(text()).not.toContain('Copied');
    await click('Start over');
    expect(value('#gmail-email')).toBe('ali@firma.com.tr');
    await submit('#gmail-email');
    await click('No');
    await click('Yes, it is on');
    await click('I copied the app password');
    await type('#gmail-secret', 'abcdefghijklmnop');
    await submit('#gmail-secret');
    expect(text()).toContain('This mailbox is already connected.');
    expect(el().querySelector<HTMLInputElement>('#gmail-secret')?.value).toBe('');
    expect(text()).toContain('Step 3 of 4');
  });
});

describe('a personal Gmail account', () => {
  it('gets no answer that leads nowhere: only an admin can forbid 2-Step Verification', async () => {
    await render(baseProps(fakeApi()));
    await click('Gmail');
    await type('#gmail-email', 'ayse@gmail.com');
    await submit('#gmail-email');
    await click('No');
    await click('No, or I am not sure');
    expect(text()).toContain('It is on now');
    expect(text()).not.toContain('I am not allowed to turn it on');
  });
});

describe('onboarding journey — Microsoft', () => {
  it('Back while it waits keeps the address; the same address goes on with the same account, another one starts anew', async () => {
    const api = fakeApi(['auth_required']);
    await render(baseProps(api, { pollMs: 10_000 }));
    await click('Outlook.com / Hotmail');
    await type('#ms-email', 'mehmet@outlook.com');
    await submit('#ms-email');
    expect(el().querySelector('[data-waiting="microsoft"]')).not.toBeNull();
    await click('Back');
    await click('Outlook.com / Hotmail');
    expect(value('#ms-email')).toBe('mehmet@outlook.com');
    await submit('#ms-email');
    expect(api.connectAccount).toHaveBeenCalledTimes(1);
    expect(api.authorizeAccountOAuth).toHaveBeenCalledTimes(2);
    await click('Back');
    await click('Outlook.com / Hotmail');
    await type('#ms-email', 'baska@outlook.com');
    await submit('#ms-email');
    expect(api.connectAccount).toHaveBeenCalledTimes(2);
  });

  it('signs in at Microsoft outside the app and continues when the server confirms', async () => {
    const api = fakeApi(['auth_required', 'auth_required', 'pending']);
    const props = baseProps(api);
    await render(props);
    await click('Outlook.com / Hotmail');
    expect(el().querySelector('input[type="password"]')).toBeNull();
    expect(text()).toContain('never sees your Microsoft password');
    await type('#ms-email', 'mehmet@outlook.com');
    await submit('#ms-email');
    expect(api.connectAccount.mock.calls[0]?.[0].body).toEqual({
      provider_preset: 'outlook_com', protocol: 'imap', email: 'mehmet@outlook.com', auth_method: 'oauth2',
    });
    expect(api.authorizeAccountOAuth.mock.calls[0]?.[0]).toMatchObject({ accountId: 'acc-1', body: { redirect_uri: 'https://app.example/auth/callback' } });
    expect(props.openExternal).toHaveBeenCalledWith('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x');
    expect(el().querySelector('[data-waiting="microsoft"]')).not.toBeNull();
    for (let i = 0; i < 20 && !text().includes('Step 4 of 4'); i++) await wait(20);
    expect(text()).toContain('Step 4 of 4');
  });

  it('Microsoft not set up on this server, and a refused admin consent from the redirect', async () => {
    const api = fakeApi(['auth_required'], { authorizeAccountOAuth: vi.fn(async () => { throw apiError(503); }) });
    const props = baseProps(api, { pollMs: 10_000 });
    await render(props);
    await click('Microsoft 365 (work or school)');
    expect(text()).toContain('administrator');
    await type('#ms-email', 'ayse@firma.com.tr');
    await submit('#ms-email');
    expect(text()).toContain('not set up on your server yet');
    expect(props.openExternal).not.toHaveBeenCalled();

    api.authorizeAccountOAuth.mockImplementation(async () => ({ authorization_url: 'https://login.microsoftonline.com/x', purpose: 'connect', expires_in: 600 }));
    await submit('#ms-email');
    expect(api.connectAccount).toHaveBeenCalledTimes(1);
    expect(props.openExternal).toHaveBeenCalledTimes(1);
    const cb: MailboxCallback = { accountId: 'acc-1', state: 'mbx.1', error: 'oauth_admin_consent_required', ours: true };
    await rerender({ ...props, callback: cb });
    expect(text()).toContain('administrator has to approve ToWhom');
    expect(text()).toContain('Step 3 of 4');
  });
});

describe('onboarding journey — Other (IMAP/JMAP)', () => {
  it('a known provider domain opens its preset without asking the backend', async () => {
    const api = fakeApi();
    await render(baseProps(api));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'zeynep@me.com');
    await submit('#other-email');
    expect(el().querySelector('[data-guide="password"]')?.getAttribute('data-preset')).toBe('icloud');
    expect(value('#password-email')).toBe('zeynep@me.com');
    expect(api.discoverAccountSettings).not.toHaveBeenCalled();
    expect(api.connectAccount).not.toHaveBeenCalled();
  });

  it('a custom domain whose MX is Exchange Online opens Microsoft 365 with the address', async () => {
    const api = fakeApi(['pending'], {
      discoverAccountSettings: async () => ({ result: 'preset', provider_preset: 'microsoft_365', source: 'mx_record', confirm: false }),
    });
    await render(baseProps(api));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', '  ceo@firma.com.tr ');
    await submit('#other-email');
    expect(api.discoverAccountSettings).toHaveBeenCalledTimes(1);
    const call = api.discoverAccountSettings.mock.calls[0]?.[0];
    expect(call?.body).toEqual({ email: 'ceo@firma.com.tr' });
    expect(call?.idempotencyKey).toBeTruthy();
    expect(el().querySelector('[data-guide="microsoft"]')?.getAttribute('data-preset')).toBe('microsoft_365');
    expect(value('#ms-email')).toBe('ceo@firma.com.tr');
  });

  it('servers at a hoster outside the domain are shown, must be confirmed, and go with the password to connect', async () => {
    const api = fakeApi(['pending'], {
      discoverAccountSettings: async () => ({
        result: 'imap', provider_preset: 'other', source: 'srv', confirm: true,
        servers: {
          imap: { host: 'imap.hoster.example', port: 993, security: 'implicit_tls' },
          smtp: { host: 'smtp.hoster.example', port: 587, security: 'starttls' },
        },
      }),
    });
    await render(baseProps(api));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'ayse@kucuk.example');
    await submit('#other-email');
    expect(el().querySelector('[data-guide="other"]')?.getAttribute('data-result')).toBe('found');
    expect(text()).toContain('Your domain publishes these server settings');
    expect(text()).not.toContain('not available on your server yet');
    expect([value('#other-imap-host'), value('#other-imap-port'), value('#other-imap-security')]).toEqual(['imap.hoster.example', '993', 'implicit_tls']);
    expect([value('#other-smtp-host'), value('#other-smtp-port'), value('#other-smtp-security')]).toEqual(['smtp.hoster.example', '587', 'starttls']);
    // The credential note comes before the password field.
    const note = el().querySelector('[data-note="credential"]');
    const field = el().querySelector('#other-secret');
    expect(note && field && note.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await type('#other-secret', 'gizli-parola');
    await submit('#other-secret');
    expect(text()).toContain('Confirm the servers first.');
    expect(api.connectAccount).not.toHaveBeenCalled();

    await act(async () => el().querySelector<HTMLInputElement>('#other-confirm')?.click());
    await submit('#other-secret');
    expect(api.connectAccount).toHaveBeenCalledTimes(1);
    expect(api.connectAccount.mock.calls[0]?.[0].body).toEqual({
      provider_preset: 'other',
      protocol: 'imap',
      email: 'ayse@kucuk.example',
      auth_method: 'password',
      secret: 'gizli-parola',
      servers: {
        imap: { host: 'imap.hoster.example', port: 993, security: 'implicit_tls' },
        smtp: { host: 'smtp.hoster.example', port: 587, security: 'starttls' },
      },
    });
    expect(text()).toContain('Step 4 of 4');
  });

  it('when discovery is unavailable the settings are entered by hand (JMAP, relay port refused)', async () => {
    const api = fakeApi(['pending'], { discoverAccountSettings: async () => { throw apiError(503); } });
    await render(baseProps(api));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'ev@ev.example');
    await submit('#other-email');
    expect(el().querySelector('[data-guide="other"]')?.getAttribute('data-result')).toBe('manual');
    expect(text()).toContain('could not be looked up automatically');
    expect(el().querySelector('#other-confirm')).toBeNull();
    expect([value('#other-imap-host'), value('#other-imap-port'), value('#other-smtp-port')]).toEqual(['', '993', '465']);

    await type('#other-imap-host', 'mail.ev.example');
    await type('#other-smtp-host', 'mail.ev.example');
    await type('#other-smtp-port', '25');
    await type('#other-secret', 'parola');
    await submit('#other-secret');
    expect(text()).toContain('Port 25 is for servers passing mail to each other');
    expect(api.connectAccount).not.toHaveBeenCalled();

    expect(document.getElementById('other-smtp-port-error')?.textContent).toContain('Port 25');

    await choose('#other-protocol', 'jmap');
    await type('#other-jmap-host', 'JMAP.ev.example.');
    // The way back and forth keeps what was typed by hand, without a new lookup.
    await click('Back');
    expect(value('#other-email')).toBe('ev@ev.example');
    await submit('#other-email');
    expect(value('#other-jmap-host')).toBe('JMAP.ev.example.');
    expect(value('#other-secret')).toBe('');
    expect(api.discoverAccountSettings).toHaveBeenCalledTimes(1);
    await type('#other-secret', 'parola');
    await submit('#other-secret');
    expect(api.connectAccount.mock.calls[0]?.[0].body).toEqual({
      provider_preset: 'other',
      protocol: 'jmap',
      email: 'ev@ev.example',
      auth_method: 'password',
      secret: 'parola',
      servers: { jmap: { host: 'jmap.ev.example' } },
    });
  });

  it('a discovery answer for an address the user has since changed is dropped (P12.22)', async () => {
    type Discovery = Awaited<ReturnType<OnboardingApi['discoverAccountSettings']>>;
    const answers = new Map<string, (d: Discovery) => void>();
    const api = fakeApi(['pending'], {
      discoverAccountSettings: (o) => new Promise<Discovery>((resolve) => { answers.set(o.body.email, resolve); }),
    });
    const servers = (domain: string): Discovery => ({
      result: 'imap', provider_preset: 'other', source: 'srv', confirm: false,
      servers: { imap: { host: `imap.${domain}`, port: 993, security: 'implicit_tls' }, smtp: { host: `smtp.${domain}`, port: 465, security: 'implicit_tls' } },
    });
    await render(baseProps(api));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'a@old.example');
    await submit('#other-email');
    expect(el().querySelector('[data-guide="other"]')?.getAttribute('data-result')).toBe('discovering');
    // The address field stays editable while discovery runs; the user switches to another address.
    await type('#other-email', 'b@new.example');
    await act(async () => answers.get('a@old.example')?.(servers('old.example')));
    expect(el().querySelector('[data-guide="other"]')?.getAttribute('data-result')).toBe('idle');
    expect(el().querySelector('#other-imap-host')).toBeNull();

    // A late answer for the old address after the new lookup started must not overwrite the new one either.
    await type('#other-email', 'a@old.example');
    await submit('#other-email');
    await type('#other-email', 'b@new.example');
    await submit('#other-email');
    await act(async () => answers.get('b@new.example')?.(servers('new.example')));
    await act(async () => answers.get('a@old.example')?.(servers('old.example')));
    expect(el().querySelector('[data-guide="other"]')?.getAttribute('data-result')).toBe('found');
    expect([value('#other-imap-host'), value('#other-smtp-host')]).toEqual(['imap.new.example', 'smtp.new.example']);

    await type('#other-secret', 'parola');
    await submit('#other-secret');
    expect(api.connectAccount).toHaveBeenCalledTimes(1);
    expect(api.connectAccount.mock.calls[0]?.[0].body).toMatchObject({
      email: 'b@new.example',
      servers: { imap: { host: 'imap.new.example' }, smtp: { host: 'smtp.new.example' } },
    });
  });

  it('an address the backend refuses asks for a full address; a failed connect keeps the form', async () => {
    const api = fakeApi(['pending'], { discoverAccountSettings: async () => { throw apiError(400); } });
    await render(baseProps(api));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'user@localhost');
    await submit('#other-email');
    expect(text()).toContain('Enter a full email address');
    expect(api.discoverAccountSettings).not.toHaveBeenCalled();
    // Anything beyond the rough shape is the backend's to judge (an IP literal domain is refused there).
    await type('#other-email', 'ali@192.0.2.1');
    await submit('#other-email');
    expect(api.discoverAccountSettings.mock.calls[0]?.[0].body).toEqual({ email: 'ali@192.0.2.1' });
    expect(text()).toContain('Enter a full email address');

    const guessed = fakeApi(['pending'], { connectAccount: async () => { throw apiError(400); } });
    act(() => root?.unmount());
    host?.remove();
    await render(baseProps(guessed));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'can@example.org');
    await submit('#other-email');
    expect(text()).toContain('These are the usual server names');
    await act(async () => el().querySelector<HTMLInputElement>('#other-confirm')?.click());
    await type('#other-secret', 'yanlis');
    await submit('#other-secret');
    expect(text()).toContain('Your server did not accept these details');
    expect(value('#other-imap-host')).toBe('imap.example.org');
    expect(value('#other-secret')).toBe('');
  });
});

// P22.19 (docs/development/live-mvp/p22-walk.md): a try that failed says so where the user looks, and the focus goes there.
describe('what happened is said where the user looks (P22.19)', () => {
  const at = () => document.activeElement?.id;
  const withReconnect = async (api: OnboardingApi, renew = vi.fn(async () => undefined)) => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const reconnector = { renew, authorize: vi.fn(), signInAgain: vi.fn(async () => true), returning: () => false, forgetReturn: vi.fn() };
    await act(async () => root?.render(
      <I18nProvider locale="en"><ReconnectContext value={reconnector}><Onboarding {...baseProps(api)} /></ReconnectContext></I18nProvider>,
    ));
    return renew;
  };
  const icloud = async (address: string, secret: string) => {
    await click('iCloud Mail');
    if (address) await type('#password-email', address);
    if (secret) await type('#password-secret', secret);
    await submit('#password-secret');
  };

  it('Other (IMAP): the reason of a refusal stands directly above the password, in its panel', async () => {
    await render(baseProps(fakeApi(['pending'], { connectAccount: async () => { throw apiError(400); } })));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'can@example.org');
    await submit('#other-email');
    await act(async () => el().querySelector<HTMLInputElement>('#other-confirm')?.click());
    await type('#other-secret', 'yanlis');
    await submit('#other-secret');
    const panel = el().querySelector('#other-secret')?.closest('.panel');
    expect(panel?.firstElementChild?.textContent).toContain('Your server did not accept these details');
    expect(el().querySelectorAll('.notice')).toHaveLength(1);
    expect(at()).toBe('other-secret');
  });

  it.each(['auth_required', 'disabled'] as const)('step 4 does not promise an inbox to a mailbox that is %s', async (state) => {
    await render(baseProps(fakeApi([state])));
    await icloud('ali@icloud.com', 'abcd-efgh');
    await wait(5);
    expect(el().querySelector('h1')?.textContent).toBe('The mailbox could not be connected');
    expect(text()).not.toContain('on its way');
    expect(text()).not.toContain('Your newest mail appears first');
  });

  it('step 4 keeps its promise while the provider is only slow', async () => {
    await render(baseProps(fakeApi(['degraded'])));
    await icloud('ali@icloud.com', 'abcd-efgh');
    await wait(5);
    expect(el().querySelector('h1')?.textContent).toBe('Your inbox is on its way');
  });

  describe('step 4 asks for the name recipients see (P22.36, live-8)', () => {
    const NAME = 'input[name="sender-name"]';
    const names = (api: Api) => api.setSenderName.mock.calls.map(([o]) => [o.accountId, o.body.name]);

    it('it is saved with its button, and the page goes on without it', async () => {
      const api = fakeApi(['connected']);
      const props = baseProps(api);
      await render(props);
      await icloud('ali@icloud.com', 'abcd-efgh');
      await wait(5);
      expect(el().querySelector(`label[for="${el().querySelector(NAME)?.id ?? ''}"]`)?.textContent).toBe('Name shown to recipients');
      expect(text()).toContain('Recipients see: ali@icloud.com');
      await type(NAME, ' Ali Işık ');
      await click('Save name');
      expect(names(api)).toEqual([['acc-1', 'Ali Işık']]);
      expect(text()).toContain('Recipients see: Ali Işık <ali@icloud.com>');
      await click('Continue to your inbox');
      expect(names(api)).toHaveLength(1);
      expect(props.onFinish).toHaveBeenCalledTimes(1);
    });

    it('left empty nothing is asked of the server and nothing waits', async () => {
      const api = fakeApi(['connected']);
      const props = baseProps(api);
      await render(props);
      await icloud('ali@icloud.com', 'abcd-efgh');
      await click('Continue to your inbox');
      expect(props.onFinish).toHaveBeenCalledTimes(1);
      expect(api.setSenderName).not.toHaveBeenCalled();
    });

    it('typed and not saved it is kept over the other pages and goes with "Continue"', async () => {
      const api = fakeApi(['connected']);
      const props = baseProps(api);
      await render(props);
      await icloud('ali@icloud.com', 'abcd-efgh');
      await type(NAME, 'Ali Işık');
      await click('How ToWhom sorts your mail');
      await click('Back');
      expect(value(NAME)).toBe('Ali Işık');
      await click('AI features (optional)');
      await click('Continue to your inbox');
      expect(names(api)).toEqual([['acc-1', 'Ali Işık']]);
      expect(props.onFinish).toHaveBeenCalledTimes(1);
    });

    it('a refusal says why, and the way to the inbox stays open', async () => {
      const api = fakeApi(['connected'], { setSenderName: async () => { throw apiError(503); } });
      const props = baseProps(api);
      await render(props);
      await icloud('ali@icloud.com', 'abcd-efgh');
      await type(NAME, 'Ali');
      await click('Save name');
      expect(el().querySelector('[data-sender-problem]')?.textContent).toBe('The mail provider could not be reached. Try again later.');
      expect(value(NAME)).toBe('Ali');
      await click('Continue to your inbox');
      expect(props.onFinish).toHaveBeenCalledTimes(1);
    });

    it('a server that does not answer holds nobody back', async () => {
      const api = fakeApi(['connected'], { setSenderName: () => new Promise(() => undefined) });
      const props = baseProps(api, { nameWaitMs: 20 });
      await render(props);
      await icloud('ali@icloud.com', 'abcd-efgh');
      await type(NAME, 'Ali');
      await click('Continue to your inbox');
      await wait(60);
      expect(props.onFinish).toHaveBeenCalledTimes(1);
    });

    it('a name the mailbox has already stands in the field', async () => {
      const api = fakeApi(['connected'], { listSenderAddresses: async () => ({ declarable: true, addresses: [{ address: 'ali@icloud.com', source: 'account', status: 'verified', usable: true, name: 'Ali I.' }] }) });
      await render(baseProps(api));
      await icloud('ali@icloud.com', 'abcd-efgh');
      await wait(5);
      expect(value(NAME)).toBe('Ali I.');
    });
  });

  it('an empty or wrong field takes the focus in every form', async () => {
    await render(baseProps(fakeApi(['pending'], { discoverAccountSettings: async () => { throw apiError(503); } })));
    await icloud('', '');
    expect(at()).toBe('password-email');
    await type('#password-email', 'ali@icloud.com');
    await submit('#password-secret');
    expect(at()).toBe('password-secret');
    // again, although the same reason is on screen already
    el().querySelector<HTMLElement>('h1')?.focus();
    await submit('#password-secret');
    expect(at()).toBe('password-secret');
    await click('Back');

    await click('Gmail');
    await submit('#gmail-email');
    expect(at()).toBe('gmail-email');
    await type('#gmail-email', 'ayse@gmail.com');
    await submit('#gmail-email');
    await click('No');
    await click('Yes, it is on');
    await click('I copied the app password');
    await submit('#gmail-secret');
    expect(at()).toBe('gmail-secret');
    for (let i = 0; i < 5; i++) await click('Back');

    await click('Outlook.com / Hotmail');
    await submit('#ms-email');
    expect(at()).toBe('ms-email');
    await click('Back');

    await click('Other (IMAP/JMAP)');
    await submit('#other-email');
    expect(at()).toBe('other-email');
    await type('#other-email', 'ev@ev.example');
    await submit('#other-email');
    await submit('#other-secret');
    expect(at()).toBe('other-imap-host');
    await type('#other-imap-host', 'mail.ev.example');
    await type('#other-smtp-host', 'mail.ev.example');
    await submit('#other-secret');
    expect(at()).toBe('other-secret');
  });

  it('the reason of a wrong port belongs to its field but stands under the whole row', async () => {
    await render(baseProps(fakeApi()));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'can@example.org');
    await submit('#other-email');
    await type('#other-smtp-port', '25');
    await submit('#other-secret');
    const port = el().querySelector('#other-smtp-port');
    const reason = document.getElementById(port?.getAttribute('aria-describedby') ?? '');
    expect(at()).toBe('other-smtp-port');
    expect(port?.getAttribute('aria-invalid')).toBe('true');
    expect(reason?.textContent).toContain('Port 25');
    expect(reason?.closest('.server-grid')).toBeNull();
    expect(reason?.closest('fieldset')).toBe(port?.closest('fieldset'));
  });

  it('Outlook: "I finished signing in" says when Microsoft has not confirmed; the check by itself says nothing', async () => {
    const api = fakeApi(['auth_required']);
    await render(baseProps(api, { pollMs: 20 }));
    await click('Outlook.com / Hotmail');
    await type('#ms-email', 'mehmet@outlook.com');
    await submit('#ms-email');
    await wait(60);
    expect(text()).not.toContain('Microsoft has not confirmed');
    await click('I finished signing in');
    expect([...el().querySelectorAll('[role="status"]')].map((x) => x.textContent).join()).toContain('Microsoft has not confirmed');
    // the page is opened again: the answer to the last press is old
    await submit('#ms-email');
    expect(text()).not.toContain('Microsoft has not confirmed');
    // a server that does not answer is not Microsoft's doing
    api.getAccountSnapshot.mockImplementation(async () => { throw new Error('offline'); });
    await click('I finished signing in');
    expect(text()).not.toContain('Microsoft has not confirmed');
    expect(text()).toContain('Check your connection');
  });

  it('a new screen starts at its top', async () => {
    host = document.createElement('div');
    host.className = 'onboarding-screen';
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(<I18nProvider locale="en"><Onboarding {...baseProps(fakeApi())} /></I18nProvider>));
    el().scrollTop = 600;
    await click('Fastmail');
    expect(el().scrollTop).toBe(0);
    expect(document.activeElement?.tagName).toBe('H1');
  });

  it('a new password: the field has the focus when the form opens, and its reason under it', async () => {
    const renew = await withReconnect(fakeApi(['auth_required']));
    await icloud('ali@icloud.com', 'abcd-efgh');
    await wait(5);
    await click('Reconnect');
    const field = el().querySelector<HTMLInputElement>('[data-reconnect] input') as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    el().querySelector<HTMLElement>('[data-reconnect] button[type="submit"]')?.focus();
    await submit('[data-reconnect] input');
    expect(document.activeElement).toBe(field);
    expect(document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Enter the password first.');
    renew.mockRejectedValueOnce(Object.assign(new Error('no'), { code: 'bad_request' }));
    await type('[data-reconnect] input', 'yanlis');
    el().querySelector<HTMLElement>('[data-reconnect] button[type="submit"]')?.focus();
    await submit('[data-reconnect] input');
    expect(text()).toContain('This password cannot be used for this mailbox');
    expect(document.activeElement).toBe(field);
    await click('Not now');
    expect(document.activeElement?.getAttribute('data-action')).toBe('mailbox-reconnect');
  });
});

// P22.37 (docs/development/live-mvp/p22-walk-2.md)
describe('a Gmail app password again (P22.37)', () => {
  it.each([
    ['en', ["Open Google's page", 'Type "ToWhom" as the name and choose "Create"', 'Copy the 16-letter password and come back here']],
    ['tr', ["Google'ın sayfasını açın", 'Ad olarak "ToWhom" yazıp "Oluştur"u seçin', '16 harfli şifreyi kopyalayıp buraya dönün']],
  ] as const)('the steps to a new one are three entries of a list (recheck-13, %s)', async (locale, steps) => {
    const reconnector = { renew: vi.fn(async () => undefined), authorize: vi.fn(), signInAgain: vi.fn(async () => true), returning: () => true, forgetReturn: vi.fn() };
    const draw = async (preset: string) => {
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
      await act(async () => root?.render(
        <I18nProvider locale={locale}><ReconnectContext value={reconnector}><ReconnectMailbox accountId="a-1" providerPreset={preset} state="auth_required" /></ReconnectContext></I18nProvider>,
      ));
    };
    await draw('gmail');
    const shown = [...el().querySelectorAll('[data-reconnect] ol.steps > li')].map((li) => li.querySelector('b')?.textContent);
    expect(shown).toEqual(steps);
    expect(text()).not.toMatch(/1\. .*2\. /);
    await act(async () => root?.unmount());
    host?.remove();
    await draw('icloud');
    expect(el().querySelector('ol')).toBeNull();
  });

  it('the field of a refused password is brought on screen (recheck-14)', async () => {
    const seen: [string, unknown][] = [];
    const proto = Element.prototype as { scrollIntoView?: unknown };
    proto.scrollIntoView = function scrollIntoView(this: Element, how: unknown) { seen.push([this.id, how]); };
    try {
      await render(baseProps(fakeApi(['pending'], { connectAccount: async () => { throw apiError(400); } })));
      await click('iCloud Mail');
      await type('#password-email', 'ali@icloud.com');
      await type('#password-secret', 'abcd-efgh');
      seen.length = 0;
      await submit('#password-secret');
      await wait(40);
      expect(document.activeElement?.id).toBe('password-secret');
      expect(seen).toContainEqual(['password-secret', { block: 'nearest' }]);
    } finally {
      delete proto.scrollIntoView;
    }
  });
});

describe('localization and the redirect tab', () => {
  it('Turkish', async () => {
    await render(baseProps(fakeApi()), 'tr');
    expect(text()).toContain('Adım 3 / 4');
    expect(text()).toContain('Diğer (IMAP/JMAP)');
  });
  it('a tab without a session that received a mailbox redirect says it can be closed', async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <I18nProvider locale="en">
          <AppShell session={null} signedIn={null} initialAddress="" connect={vi.fn()} signIn={vi.fn()} mailboxReturned />
        </I18nProvider>,
      );
    });
    expect(el().querySelector('[data-mailbox-callback="returned"]')?.textContent).toContain('close this tab');
  });
});

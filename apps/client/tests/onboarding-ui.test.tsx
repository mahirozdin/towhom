// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.06 acceptance — onboarding journeys (blueprint §3.2 steps 3–6; docs/product/ux.md#onboarding-flow) end to end
// against a fake backend API (the generated client's operations):
//   * step 3: Gmail through the guided app-password flow — the storage note is shown before the password field, the
//     app password goes once to POST /v1/accounts and is cleared from the field; Microsoft through sign-in in the
//     system browser — no password field, connect with oauth2, the authorization URL opened outside the app, the
//     flow continues when the server's connection state leaves auth_required; Microsoft not configured on the server,
//     a refused consent, an already connected address; Other (P12.12): known domain → that preset without any lookup;
//     otherwise the backend's autodiscovery — a preset by MX, IMAP / JMAP servers in the settings form (confirmation
//     before the password when a host is outside the domain or guessed), or the manual form when it finds nothing;
//   * step 4: the inbox can be opened at once (nothing waits for history), coverage shown, offline scope and
//     notifications asked in context and skippable;
//   * step 5: Important, All Inbox, categories, VIP and visible pending classification;
//   * step 6: AI is optional; consent only on an explicit click; skipping sends nothing;
//   * "Step n of 6" in English and Turkish; a tab that only got a mailbox redirect says it can be closed.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import { AppShell } from '../src/app/AppShell';
import { ReconnectContext } from '../src/features/mailboxes/reconnect';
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
    setBackfillPlan: vi.fn<OnboardingApi['setBackfillPlan']>(async () => ({ account_id: 'acc-1', status: 'running', stage_done: 0, stage_total: 0, stages_done: 0, stages_total: 1, fetched: 0, skipped: 0 })),
    getAiConsent: vi.fn<OnboardingApi['getAiConsent']>(async () => ({ granted: false, version: '1' })),
    setAiConsent: vi.fn<OnboardingApi['setAiConsent']>(async (o) => ({ granted: o.body.granted, version: '1' })),
    getEntitlements: vi.fn<OnboardingApi['getEntitlements']>(async () => ({ managed_ai_credits: true, ai_trial_days: 7 }) as Entitlements),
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
    defaultScope: 30,
    notificationsAvailable: true,
    classification: true,
    ai: true,
    enableNotifications: vi.fn(async () => true),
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
  const b = [...el().querySelectorAll('button')].find((x) => (typeof label === 'string' ? x.textContent === label : label.test(x.textContent ?? '')));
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
  it('steps 3 → 6: guided app password, first inbox, intro, optional AI', async () => {
    const api = fakeApi(['pending']);
    const props = baseProps(api);
    await render(props);
    expect(text()).toContain('Step 3 of 6');
    expect(text()).toContain('Other (IMAP/JMAP)');
    await click('Gmail');
    await type('#gmail-email', 'ayse@gmail.com');
    await submit('#gmail-email');
    await click('No');
    await click('Yes, it is on');
    expect(el().querySelector('a[href="https://myaccount.google.com/apppasswords"]')).not.toBeNull();
    await click('I copied the app password');
    // The note before any password field.
    expect(el().querySelector('[data-note="credential"]')?.textContent).toContain('never stored on this device');
    expect(el().querySelector('input[type="password"]')).toBeNull();
    await click('I understand, continue');
    await type('#gmail-secret', 'Gizli-Şifre2024!');
    await submit('#gmail-secret');
    expect(text()).toContain('looks like your Google account password');
    expect(api.connectAccount).not.toHaveBeenCalled();
    await type('#gmail-secret', 'abcd efgh ijkl mnop');
    await submit('#gmail-secret');
    expect(api.connectAccount).toHaveBeenCalledTimes(1);
    expect(api.connectAccount.mock.calls[0]?.[0].body).toEqual({
      provider_preset: 'gmail', protocol: 'imap', email: 'ayse@gmail.com', auth_method: 'app_password', secret: 'abcdefghijklmnop',
    });

    // Step 4: the inbox can be opened at once.
    expect(text()).toContain('Step 4 of 6');
    await wait(5);
    expect(el().querySelector('[data-coverage]')?.getAttribute('data-coverage')).toBe('25');
    expect(el().querySelector('[data-connection]')?.getAttribute('data-connection')).toBe('pending');
    const select = el().querySelector<HTMLSelectElement>('#onboarding-scope');
    expect(select?.value).toBe('30');
    await act(async () => {
      if (select) {
        select.value = '7';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await click('Use this');
    expect(api.setBackfillPlan).toHaveBeenCalledTimes(1);
    expect(api.setBackfillPlan.mock.calls[0]?.[0]).toMatchObject({ accountId: 'acc-1', body: { full_archive: false } });
    expect(text()).toContain('Saved.');
    await click('Turn on notifications');
    expect(props.enableNotifications).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Notifications are on.');
    await click('Continue to your inbox');

    // Step 5.
    expect(text()).toContain('Step 5 of 6');
    expect(text()).toContain('All Inbox always shows every message');
    expect(text()).toContain('Mark a sender as always important');
    expect(text()).toContain('It is never hidden.');
    await click('Continue');

    // Step 6: nothing until an explicit choice.
    expect(text()).toContain('Step 6 of 6');
    await wait(5);
    expect(text()).toContain('7-day AI trial');
    expect(api.setAiConsent).not.toHaveBeenCalled();
    await click('Allow AI processing');
    expect(api.setAiConsent).toHaveBeenCalledWith(expect.objectContaining({ body: { granted: true } }));
    await click('Finish');
    expect(props.onFinish).toHaveBeenCalledWith({ accountId: 'acc-1', preset: 'gmail' });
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

  it('a server without a decision model and AI: five steps, the last one introduces All Inbox (P21.11)', async () => {
    const api = fakeApi(['connected']);
    const props = baseProps(api, { classification: false, ai: false });
    await render(props);
    expect(text()).toContain('Step 3 of 5');
    await click('iCloud Mail');
    await type('#password-email', 'ali@icloud.com');
    await type('#password-secret', 'abcd-efgh-ijkl-mnop');
    await submit('#password-secret');
    expect(text()).toContain('Step 4 of 5');
    await click('Continue to your inbox');
    expect(text()).toContain('Step 5 of 5');
    expect(text()).toContain('All Inbox shows every message.');
    expect(text()).not.toMatch(/Important|VIP|categor|Needs review|AI/);
    expect(document.activeElement?.textContent).toBe('Step 5 of 5');
    await click('Finish');
    expect(props.onFinish).toHaveBeenCalledWith({ accountId: 'acc-1', preset: 'icloud' });
    expect(api.getAiConsent).not.toHaveBeenCalled();
    expect(api.getEntitlements).not.toHaveBeenCalled();
  });

  it('skipping step 4 and step 6 changes nothing on the server', async () => {
    const api = fakeApi(['connected']);
    const props = baseProps(api, { notificationsAvailable: false });
    await render(props);
    await click('iCloud Mail');
    await type('#password-email', 'ali@icloud.com');
    await type('#password-secret', 'abcd-efgh-ijkl-mnop');
    await submit('#password-secret');
    expect(api.connectAccount.mock.calls[0]?.[0].body).toMatchObject({ provider_preset: 'icloud', auth_method: 'app_password', secret: 'abcd-efgh-ijkl-mnop' });
    expect(text()).toContain('cannot show notifications');
    await click('Continue to your inbox');
    await click('Continue');
    await click('Skip for now');
    expect(api.setBackfillPlan).not.toHaveBeenCalled();
    expect(api.setAiConsent).not.toHaveBeenCalled();
    expect(props.enableNotifications).not.toHaveBeenCalled();
    expect(props.onFinish).toHaveBeenCalledWith({ accountId: 'acc-1', preset: 'icloud' });
  });

  it('a Workspace admin block gives a ready message with the address; an already connected mailbox is said so', async () => {
    const api = fakeApi(['pending'], { connectAccount: vi.fn(async () => { throw apiError(409); }) });
    await render(baseProps(api));
    await click('Google Workspace');
    await type('#gmail-email', 'ali@firma.com.tr');
    await submit('#gmail-email');
    await click('No');
    await click('No, or I am not sure');
    await click('I am not allowed to turn it on');
    expect(el().querySelector('[data-admin-message]')?.textContent).toContain('ali@firma.com.tr');
    await click('Start over');
    await type('#gmail-email', 'ali@firma.com.tr');
    await submit('#gmail-email');
    await click('No');
    await click('Yes, it is on');
    await click('I copied the app password');
    await click('I understand, continue');
    await type('#gmail-secret', 'abcdefghijklmnop');
    await submit('#gmail-secret');
    expect(text()).toContain('This mailbox is already connected.');
    expect(el().querySelector<HTMLInputElement>('#gmail-secret')?.value).toBe('');
    expect(text()).toContain('Step 3 of 6');
  });
});

describe('onboarding journey — Microsoft', () => {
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
    for (let i = 0; i < 20 && !text().includes('Step 4 of 6'); i++) await wait(20);
    expect(text()).toContain('Step 4 of 6');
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
    expect(text()).toContain('Step 3 of 6');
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
    expect(text()).toContain('Step 4 of 6');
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

    await choose('#other-protocol', 'jmap');
    await type('#other-jmap-host', 'JMAP.ev.example.');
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

describe('localization and the redirect tab', () => {
  it('Turkish', async () => {
    await render(baseProps(fakeApi()), 'tr');
    expect(text()).toContain('Adım 3 / 6');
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

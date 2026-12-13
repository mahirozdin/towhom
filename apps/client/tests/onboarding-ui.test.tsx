// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.06 acceptance — onboarding journeys (blueprint §3.2 steps 3–6; docs/product/ux.md#onboarding-flow) end to end
// against a fake backend API (the generated client's operations):
//   * step 3: Gmail through the guided app-password flow — the storage note is shown before the password field, the
//     app password goes once to POST /v1/accounts and is cleared from the field; Microsoft through sign-in in the
//     system browser — no password field, connect with oauth2, the authorization URL opened outside the app, the
//     flow continues when the server's connection state leaves auth_required; Microsoft not configured on the server,
//     a refused consent, an already connected address; Other: known domain → that preset, custom domain → Workspace /
//     Microsoft 365, and the honest "not available yet" for other servers;
//   * step 4: the inbox can be opened at once (nothing waits for history), coverage shown, offline scope and
//     notifications asked in context and skippable;
//   * step 5: Important, All Inbox, categories, VIP and visible pending classification;
//   * step 6: AI is optional; consent only on an explicit click; skipping sends nothing;
//   * "Step n of 6" in English and Turkish; a tab that only got a mailbox redirect says it can be closed.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import { AppShell } from '../src/app/AppShell';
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
  it('a known domain opens its preset; a custom domain offers Workspace / Microsoft 365 and says other servers wait', async () => {
    const api = fakeApi();
    await render(baseProps(api));
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'ceo@firma.com.tr');
    await submit('#other-email');
    expect(el().querySelector('[data-guide="other"]')?.getAttribute('data-result')).toBe('custom');
    expect(text()).toContain('not available on your server yet');
    await click('Microsoft 365 (work or school)');
    expect(el().querySelector<HTMLInputElement>('#ms-email')?.value).toBe('ceo@firma.com.tr');
    await click('Choose another provider');
    await click('Other (IMAP/JMAP)');
    await type('#other-email', 'zeynep@me.com');
    await submit('#other-email');
    expect(el().querySelector('[data-guide="password"]')?.getAttribute('data-preset')).toBe('icloud');
    expect(el().querySelector<HTMLInputElement>('#password-email')?.value).toBe('zeynep@me.com');
    expect(api.connectAccount).not.toHaveBeenCalled();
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

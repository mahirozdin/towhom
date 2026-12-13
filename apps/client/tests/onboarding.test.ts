// SPDX-License-Identifier: AGPL-3.0-only
// P12.06 acceptance — onboarding logic (blueprint §3.2, §7.2–§7.3; docs/architecture/providers.md, G-08 flow in
// docs/benchmarks/g08-gmail-app-password.md). Expected values come from those documents:
//   * an address domain selects a preset only for the providers' own domains; Workspace / Microsoft 365 never by domain;
//   * Gmail: app passwords need 2-Step Verification, not available under Advanced Protection, a Workspace admin can
//     block them; the storage note comes before the password field; 16 letters, spaces ignored, the account password
//     gets its own hint;
//   * connect sends the password only in the POST /v1/accounts body; Microsoft presets send no secret (OAuth only) and
//     the provider page is opened only from an https URL; a mailbox redirect is told from a product sign-in redirect;
//   * history coverage never says complete while the backfill still runs; the offline scope becomes the backfill plan.
import { describe, expect, it, vi } from 'vitest';
import { classifyAddress, initialGmail, normalizeAppPassword, stepGmail, type GmailEvent, type GmailState } from '../src/features/onboarding/gmailFlow';
import {
  AuthorizationUrlError,
  MAILBOX_OAUTH_KEY,
  aiTrialDays,
  backfillPlanFor,
  connectMailbox,
  connectProblem,
  coveragePercent,
  parseMailboxCallback,
  startMailboxSignIn,
  type OnboardingApi,
} from '../src/features/onboarding/mailboxConnect';
import { presetForAddress, presetOption } from '../src/features/onboarding/presets';
import { ApiError, type Backfill, type Entitlements } from '../src/generated/api';

const apiError = (status: number) =>
  new ApiError({ status, code: 'bad_request', message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

class MemStorage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}

const run = (events: GmailEvent[], s: GmailState = initialGmail()) => events.reduce(stepGmail, s);

describe('presets by address', () => {
  it('selects only the providers own domains, case-insensitive', () => {
    expect(presetForAddress('ayse@gmail.com')).toBe('gmail');
    expect(presetForAddress('  Ayse@GoogleMail.COM ')).toBe('gmail');
    expect(presetForAddress('x@hotmail.com')).toBe('outlook_com');
    expect(presetForAddress('x@live.com')).toBe('outlook_com');
    expect(presetForAddress('x@me.com')).toBe('icloud');
    expect(presetForAddress('x@ymail.com')).toBe('yahoo');
    expect(presetForAddress('x@fastmail.fm')).toBe('fastmail');
    expect(presetForAddress('x@thundermail.com')).toBe('thundermail');
  });
  it('a custom domain (Workspace, Microsoft 365, any server) and broken input select nothing', () => {
    expect(presetForAddress('ceo@firma.com.tr')).toBeNull();
    expect(presetForAddress('ali@şirket.com')).toBeNull();
    expect(presetForAddress('')).toBeNull();
    expect(presetForAddress('gmail.com')).toBeNull();
    expect(presetForAddress('x@localhost')).toBeNull();
    expect(presetForAddress('x y@gmail.com')).toBeNull();
  });
  it('Microsoft presets sign in with OAuth only; Gmail and iCloud with an app password over IMAP', () => {
    expect(presetOption('outlook_com').method).toBe('oauth2');
    expect(presetOption('microsoft_365').method).toBe('oauth2');
    expect(presetOption('gmail')).toMatchObject({ method: 'app_password', protocol: 'imap' });
    expect(presetOption('icloud').method).toBe('app_password');
    // Fastmail's JMAP needs an API token the backend does not accept yet: IMAP with an app password.
    expect(presetOption('fastmail')).toMatchObject({ method: 'app_password', protocol: 'imap' });
  });
});

describe('guided Gmail flow (G-08)', () => {
  it('personal account: address → Advanced Protection → 2SV → create → storage note → password → ready', () => {
    let s = run([{ type: 'email', value: ' ayse@gmail.com ' }]);
    expect(s).toMatchObject({ screen: 'advancedProtection', kind: 'personal', email: 'ayse@gmail.com' });
    s = run([{ type: 'answer', value: 'no' }, { type: 'answer', value: 'yes' }, { type: 'answer', value: 'created' }], s);
    expect(s.screen).toBe('storageNote');
    s = run([{ type: 'answer', value: 'accept' }], s);
    expect(s.screen).toBe('enterPassword');
    s = run([{ type: 'submit', value: 'abcd efgh ijkl mnop' }], s);
    expect(s).toMatchObject({ screen: 'ready', secret: 'abcdefghijklmnop' });
  });
  it('the password field is never reached without the storage note', () => {
    const s = run([{ type: 'email', value: 'a@gmail.com' }, { type: 'answer', value: 'no' }, { type: 'answer', value: 'yes' }]);
    expect(stepGmail(s, { type: 'submit', value: 'abcdefghijklmnop' })).toBe(s);
    expect(stepGmail(s, { type: 'answer', value: 'accept' })).toBe(s);
  });
  it('Advanced Protection is a dead end; 2SV off leads to turning it on', () => {
    expect(run([{ type: 'email', value: 'a@gmail.com' }, { type: 'answer', value: 'yes' }]).screen).toBe('blockedAdvancedProtection');
    expect(run([{ type: 'email', value: 'a@gmail.com' }, { type: 'answer', value: 'no' }, { type: 'answer', value: 'no' }]).screen).toBe('enableTwoStep');
  });
  it('Workspace: "not allowed" and a missing App passwords page mean an admin block; personal gets troubleshooting', () => {
    const ws = run([{ type: 'email', value: 'ali@firma.com.tr' }, { type: 'answer', value: 'no' }]);
    expect(ws.kind).toBe('workspace');
    expect(run([{ type: 'answer', value: 'no' }, { type: 'answer', value: 'cannot' }], ws).screen).toBe('blockedAdmin');
    expect(run([{ type: 'answer', value: 'yes' }, { type: 'answer', value: 'missing' }], ws).screen).toBe('blockedAdmin');
    const personal = run([{ type: 'email', value: 'a@gmail.com' }, { type: 'answer', value: 'no' }, { type: 'answer', value: 'no' }]);
    expect(stepGmail(personal, { type: 'answer', value: 'cannot' })).toBe(personal);
    expect(run([{ type: 'answer', value: 'done' }, { type: 'answer', value: 'missing' }], personal).screen).toBe('missingAppPasswords');
  });
  it('restart clears the address; back returns one screen', () => {
    const s = run([{ type: 'email', value: 'a@gmail.com' }, { type: 'answer', value: 'yes' }]);
    expect(run([{ type: 'answer', value: 'restart' }], s)).toMatchObject({ screen: 'email', email: '', kind: null });
    expect(run([{ type: 'back' }], s).screen).toBe('advancedProtection');
    expect(stepGmail(initialGmail(), { type: 'back' })).toEqual(initialGmail());
  });
  it('address and password errors', () => {
    expect(classifyAddress('ayse')).toEqual({ ok: false, error: 'emailInvalid' });
    expect(classifyAddress('a@b')).toEqual({ ok: false, error: 'emailInvalid' });
    expect(run([{ type: 'email', value: '' }]).error).toBe('emailInvalid');
    expect(normalizeAppPassword('   ')).toEqual({ ok: false, error: 'passwordEmpty' });
    expect(normalizeAppPassword('abcd efgh ijkl mno')).toEqual({ ok: false, error: 'passwordLength' });
    expect(normalizeAppPassword('abcdefghijklmnopq')).toEqual({ ok: false, error: 'passwordLength' });
    expect(normalizeAppPassword('Gizli-Şifre2024!')).toEqual({ ok: false, error: 'passwordNotAppPassword' });
    expect(normalizeAppPassword('abcdefghijklmno1')).toEqual({ ok: false, error: 'passwordNotAppPassword' });
    expect(normalizeAppPassword('ABCD\tefgh\nIJKL mnop')).toEqual({ ok: true, value: 'ABCDefghIJKLmnop' });
  });
});

function fakeApi(over: Partial<OnboardingApi> = {}): OnboardingApi {
  return {
    connectAccount: vi.fn(async () => ({ account: { account_id: 'acc-1', kind: 'personal', protocol: 'imap', provider_preset: 'gmail', connection_state: 'pending', revision: 1 }, next: 'none' } as const)),
    authorizeAccountOAuth: vi.fn(async () => ({ authorization_url: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?x=1', purpose: 'connect', expires_in: 600 } as const)),
    getAccountSnapshot: vi.fn(),
    getBackfill: vi.fn(),
    setBackfillPlan: vi.fn(),
    getAiConsent: vi.fn(),
    setAiConsent: vi.fn(),
    getEntitlements: vi.fn(),
    ...over,
  } as OnboardingApi;
}

describe('connect and Microsoft sign-in', () => {
  it('an app password goes only in the request body; Microsoft sends no secret', async () => {
    const api = fakeApi();
    await connectMailbox(api, { preset: presetOption('gmail'), email: ' a@gmail.com ', secret: 'abcdefghijklmnop' }, 'k1');
    expect(api.connectAccount).toHaveBeenCalledWith({
      idempotencyKey: 'k1',
      body: { provider_preset: 'gmail', protocol: 'imap', email: 'a@gmail.com', auth_method: 'app_password', secret: 'abcdefghijklmnop' },
    });
    await connectMailbox(api, { preset: presetOption('outlook_com'), email: 'x@outlook.com', secret: 'ignored' }, 'k2');
    expect(vi.mocked(api.connectAccount).mock.calls[1]?.[0].body).toEqual({
      provider_preset: 'outlook_com', protocol: 'imap', email: 'x@outlook.com', auth_method: 'oauth2',
    });
  });
  it('problems map to stable kinds', () => {
    expect(connectProblem(apiError(409))).toBe('already_connected');
    expect(connectProblem(apiError(400))).toBe('refused');
    expect(connectProblem(apiError(503))).toBe('unavailable');
    expect(connectProblem(apiError(403))).toBe('not_allowed');
    expect(connectProblem(apiError(401))).toBe('signed_out');
    expect(connectProblem(apiError(429))).toBe('busy');
    expect(connectProblem(apiError(500))).toBe('failed');
    expect(connectProblem(new TypeError('network'))).toBe('failed');
  });
  it('the authorization URL must be https; the pending state is kept for the redirect', async () => {
    const store = new MemStorage();
    const api = fakeApi();
    const url = await startMailboxSignIn(api, 'acc-1', 'https://app.example/auth/callback', store, () => 's1');
    expect(url.startsWith('https://login.microsoftonline.com/')).toBe(true);
    expect(vi.mocked(api.authorizeAccountOAuth).mock.calls[0]?.[0]).toMatchObject({
      accountId: 'acc-1', body: { redirect_uri: 'https://app.example/auth/callback', state: 'mbx.s1' },
    });
    expect(JSON.parse(store.getItem(MAILBOX_OAUTH_KEY) ?? '{}')).toEqual({ accountId: 'acc-1', state: 'mbx.s1' });
    for (const bad of ['http://login.example/authorize', 'javascript:alert(1)', 'not a url']) {
      const s2 = new MemStorage();
      const api2 = fakeApi({ authorizeAccountOAuth: vi.fn(async () => ({ authorization_url: bad, purpose: 'connect', expires_in: 600 } as const)) });
      await expect(startMailboxSignIn(api2, 'acc-1', 'https://app.example/auth/callback', s2)).rejects.toBeInstanceOf(AuthorizationUrlError);
      expect(s2.getItem(MAILBOX_OAUTH_KEY)).toBeNull();
    }
  });
  it('a mailbox redirect names an account; a product sign-in redirect is not one', () => {
    const store = new MemStorage();
    store.setItem(MAILBOX_OAUTH_KEY, JSON.stringify({ accountId: 'acc-1', state: 'mbx.s1' }));
    expect(parseMailboxCallback('https://app.example/auth/callback?code=c&state=x', store)).toBeNull();
    expect(parseMailboxCallback('::', store)).toBeNull();
    const other = parseMailboxCallback('https://app.example/auth/callback?account_id=acc-2&state=mbx.s1&result=authorized', store);
    expect(other).toEqual({ accountId: 'acc-2', state: 'mbx.s1', error: null, ours: false });
    expect(store.getItem(MAILBOX_OAUTH_KEY)).not.toBeNull();
    const ok = parseMailboxCallback('https://app.example/auth/callback?account_id=acc-1&state=mbx.s1&result=authorized', store);
    expect(ok).toEqual({ accountId: 'acc-1', state: 'mbx.s1', error: null, ours: true });
    expect(store.getItem(MAILBOX_OAUTH_KEY)).toBeNull();
    expect(parseMailboxCallback('towhom://auth/callback?account_id=a&state=s&error=oauth_admin_consent_required')?.error).toBe('oauth_admin_consent_required');
    expect(parseMailboxCallback('towhom://auth/callback?account_id=a&state=s&error=weird_code')?.error).toBe('failed');
    expect(parseMailboxCallback('towhom://auth/callback?account_id=a&state=s')?.error).toBe('failed');
    expect(parseMailboxCallback('towhom://auth/callback?account_id=a&state=s&result=authorized&error=server_error')?.error).toBe('failed');
  });
});

const bf = (over: Partial<Backfill>): Backfill => ({
  account_id: 'acc-1', status: 'running', stage_done: 0, stage_total: 0, stages_done: 0, stages_total: 4, fetched: 0, skipped: 0, ...over,
});

describe('first inbox and AI setup data', () => {
  it('coverage: nothing to report, growing, never complete while running, complete when done', () => {
    expect(coveragePercent(bf({ status: 'none' }))).toBeNull();
    expect(coveragePercent(bf({ status: 'cancelled' }))).toBeNull();
    expect(coveragePercent(bf({ stages_done: 1, stage_done: 50, stage_total: 100 }))).toBe(37);
    expect(coveragePercent(bf({ stages_done: 3, stage_done: 100, stage_total: 100 }))).toBe(99);
    expect(coveragePercent(bf({ stages_total: 0 }))).toBeNull();
    expect(coveragePercent(bf({ status: 'done', stages_done: 4 }))).toBe(100);
  });
  it('the offline scope becomes the backfill plan', () => {
    const now = new Date('2026-12-13T12:00:00Z');
    expect(backfillPlanFor(30, now)).toEqual({ recent_since: '2026-11-13T12:00:00.000Z', full_archive: false });
    expect(backfillPlanFor(7, now)).toEqual({ recent_since: '2026-12-06T12:00:00.000Z', full_archive: false });
    expect(backfillPlanFor('full', now)).toEqual({ recent_since: '2026-11-13T12:00:00.000Z', full_archive: true });
  });
  it('an AI trial is offered only when the plan has one with managed AI', () => {
    const e = { managed_ai_credits: true, ai_trial_days: 7 } as Entitlements;
    expect(aiTrialDays(e)).toBe(7);
    expect(aiTrialDays({ ...e, managed_ai_credits: false })).toBeNull();
    expect(aiTrialDays({ managed_ai_credits: true } as Entitlements)).toBeNull();
    expect(aiTrialDays({ ...e, ai_trial_days: 0 })).toBeNull();
  });
});

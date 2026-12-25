// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P14.19 acceptance — the MCP consent screen of the web client (EN + TR). Expected behaviour comes from TODO P14.19,
// docs/api/mcp.md (P14.12 OAuth flow) and contracts/openapi.yaml (`getMcpAuthorization`, `decideMcpAuthorization`):
//   * the route is the web client's MCP_CONSENT_PATH (the operator's TOWHOM_MCP_CONSENT_URL) with `request=<id>`; the
//     ID is kept in this tab's session storage across the product sign-in (which leaves the page), and only that path
//     with a well-formed ID counts;
//   * the screen shows the client's own name marked as unverified, the host the code goes back to (not the whole
//     redirect URI), the named MCP endpoint, when the request expires, the approvable scopes — high-risk ones marked,
//     in their own group, never preselected — the member's mailboxes and the grant expiry;
//   * Approve sends the chosen scopes, mailboxes (1-50, nothing sent before that holds) and expiry with a fresh
//     Idempotency-Key; Deny sends only the decision; either way the browser goes to the answered `redirect_to` and the
//     kept request is forgotten; a used or expired request (not_found) says so and offers to continue to ToWhom;
//   * a malformed answer is a failure, never an empty screen; EN + TR strings.
// P14.28 (P14 review P14-R0-6): the grant belongs to one organization (`X-Organization-Id` of the decision, ADR-0010),
// so the screen lists the member's organizations (`listOrganizations`) and their mailboxes, opens on the first one
// holding a mailbox (personal first), and lists and decides for the chosen organization: a member whose only mailbox
// is a company one can authorize it.
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { McpConsent } from '../src/features/mcp/McpConsent';
import {
  MCP_CONSENT_PATH, MCP_CONSENT_STORAGE_KEY, type McpConsentApi, type McpConsentSource, approveInvalid,
  captureConsentRequest, consentProblem, consentRequestFromUrl, createMcpConsentSource, initialScopes, mailboxLabels,
  redirectHost,
} from '../src/features/mcp/mcpConsent';
import { API_VERSION, ApiError, type AccountSummary, type McpAuthorization, type OrganizationMembership } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';
import { type CapacitorPlugins, CAPACITOR_AUTH_REDIRECT_URI, createCapacitorAdapter } from '../src/platform/capacitor';
import type { WebScope } from '../src/platform/web';
import { apiMinor } from '../src/session/handshake';
import { ServerAddressStore, parseServerAddress } from '../src/session/serverAddress';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date('2026-12-17T12:00:00.000Z');
const REQ = 'Zq3_kP9-xY2vB7nL0mW4tR8sD1fG6hJ5aC';
const ACC_A = '01900000-0000-7000-8000-00000001a001';
const ACC_B = '01900000-0000-7000-8000-00000001a002';
const ACC_OFF = '01900000-0000-7000-8000-00000001a0ff';
const ORG_ME = '01900000-0000-7000-8000-0000000000e1';
const ORG_CO = '01900000-0000-7000-8000-0000000000c1';
const ACC_CO = '01900000-0000-7000-8000-00000001c001';
const PERSONAL: OrganizationMembership = { organization_id: ORG_ME, kind: 'personal', name: 'Ayşe Yılmaz', role: 'owner' };
const COMPANY: OrganizationMembership = { organization_id: ORG_CO, kind: 'company', name: 'Örnek Lojistik A.Ş.', role: 'member' };
const CLIENT_BACK = 'http://127.0.0.1:43117/callback?code=twm_one&state=s-1&iss=https%3A%2F%2Fmail.example.org';
const apiError = (status: number, code: ApiError['code']) =>
  new ApiError({ status, code, message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

const AUTH: McpAuthorization = {
  client_name: 'Claude Desktop · Ayşe',
  redirect_uri: 'http://127.0.0.1:43117/callback',
  requested_scopes: ['mail:search', 'mail:draft', 'mail:send', 'events:read'],
  grantable_scopes: ['mail:search', 'mail:draft', 'mail:send', 'events:read'],
  resource: 'https://mail.example.org/mcp',
  expires_at: '2026-12-17T12:10:00.000Z',
};

const acc = (id: string, preset: string, state: AccountSummary['connection_state'] = 'connected'): AccountSummary => ({
  account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: state, revision: 1,
});

function must<T>(v: T | undefined | null, what = 'value'): T {
  if (v === undefined || v === null) throw new Error(`${what} missing`);
  return v;
}

describe('the consent route and the kept request', () => {
  it('takes the request ID only from the consent path, with a well-formed ID', () => {
    expect(MCP_CONSENT_PATH).toBe('/mcp/consent');
    expect(consentRequestFromUrl(`https://app.example/mcp/consent?request=${REQ}`)).toBe(REQ);
    expect(consentRequestFromUrl(`https://app.example/mcp/consent/?request=${REQ}&x=1`)).toBe(REQ);
    for (const href of [
      `https://app.example/?request=${REQ}`, `https://app.example/mcp/consent/x?request=${REQ}`,
      'https://app.example/mcp/consent', 'https://app.example/mcp/consent?request=', 'https://app.example/mcp/consent?request=a%20b',
      'https://app.example/mcp/consent?request=<script>', `https://app.example/mcp/consent?request=${'a'.repeat(257)}`,
      'not a url', '', undefined,
    ]) {
      expect(consentRequestFromUrl(href), String(href)).toBeNull();
    }
  });

  it('remembers the request for this tab and keeps it on other pages (the sign-in callback) until forgotten', () => {
    const s = new Map<string, string>();
    const storage = { getItem: (k: string) => s.get(k) ?? null, setItem: (k: string, v: string) => void s.set(k, v), removeItem: (k: string) => void s.delete(k) };
    expect(captureConsentRequest(storage, 'https://app.example/')).toBeNull();
    expect(captureConsentRequest(storage, `https://app.example/mcp/consent?request=${REQ}`)).toBe(REQ);
    expect(s.get(MCP_CONSENT_STORAGE_KEY)).toBe(REQ);
    expect(captureConsentRequest(storage, 'https://app.example/auth/callback?code=c&state=s')).toBe(REQ);
    // A newer consent URL replaces the older request.
    expect(captureConsentRequest(storage, 'https://app.example/mcp/consent?request=newer')).toBe('newer');
    // A tampered stored value is not used.
    s.set(MCP_CONSENT_STORAGE_KEY, 'bad value');
    expect(captureConsentRequest(storage, 'https://app.example/')).toBeNull();
    expect(captureConsentRequest(undefined, `https://app.example/mcp/consent?request=${REQ}`)).toBe(REQ);
  });
});

describe('consent logic', () => {
  it('preselects what the client asked for that may be approved, never a high-risk scope', () => {
    expect(initialScopes(AUTH)).toEqual(['mail:search', 'mail:draft', 'events:read']);
    expect(initialScopes({ requested_scopes: [], grantable_scopes: ['mail:search', 'ai:read'] })).toEqual(['mail:search', 'ai:read']);
    expect(initialScopes({ requested_scopes: ['mail:delete', 'boxes:read'], grantable_scopes: ['mail:delete', 'mail:search', 'boxes:read'] }))
      .toEqual(['boxes:read']);
  });

  it('shows the redirect host with its port, and needs scopes and 1-50 mailboxes', () => {
    expect(redirectHost('http://127.0.0.1:43117/callback')).toBe('127.0.0.1:43117');
    expect(redirectHost('https://agent.example.com/oauth/cb?x=1')).toBe('agent.example.com');
    expect(redirectHost('nonsense')).toBe('nonsense');
    expect(approveInvalid({ scopes: [], accountIds: [ACC_A] })).toBe('scopes');
    expect(approveInvalid({ scopes: ['mail:search'], accountIds: [] })).toBe('accounts');
    expect(approveInvalid({ scopes: ['mail:search'], accountIds: Array.from({ length: 51 }, (_, i) => `a${i}`) })).toBe('accounts');
    expect(approveInvalid({ scopes: ['mail:search'], accountIds: [ACC_A] })).toBeNull();
  });

  it('maps errors and tells two mailboxes of one provider apart', () => {
    expect(consentProblem(apiError(404, 'not_found'))).toBe('gone');
    expect(consentProblem(apiError(400, 'bad_request'))).toBe('invalid');
    expect(consentProblem(apiError(403, 'scope_required'))).toBe('forbidden');
    expect(consentProblem(new TypeError('offline'))).toBe('failed');
    expect(consentProblem(null)).toBe('failed');
    const l = mailboxLabels([acc(ACC_A, 'gmail'), acc(ACC_B, 'gmail'), acc(ACC_OFF, 'fastmail')]);
    expect(l.get(ACC_A)).toBe('gmail (…a001)');
    expect(l.get(ACC_B)).toBe('gmail (…a002)');
    expect(l.get(ACC_OFF)).toBe('fastmail');
    // P21.12: the own address names a mailbox; one address connected twice stays distinguishable
    const two = [acc(ACC_A, 'gmail'), acc(ACC_B, 'gmail')];
    expect([...mailboxLabels(two, new Map([[ACC_A, 'a@gmail.com']])).values()]).toEqual(['a@gmail.com', 'gmail']);
    expect([...mailboxLabels(two, new Map([[ACC_A, 'a@gmail.com'], [ACC_B, 'a@gmail.com']])).values()])
      .toEqual(['a@gmail.com (…a001)', 'a@gmail.com (…a002)']);
  });

  it('calls the contract operations: fresh Idempotency-Key per decision, unique lists, disabled mailboxes left out', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const rec = <T,>(name: string, answer: T) => vi.fn(async (o: Record<string, unknown> = {}) => {
      calls.push([name, o]);
      return answer;
    });
    const api = {
      getMcpAuthorization: rec('get', AUTH),
      listAccounts: rec('accounts', { accounts: [acc(ACC_A, 'gmail'), acc(ACC_OFF, 'yahoo', 'disabled')] }),
      decideMcpAuthorization: rec('decide', { redirect_to: CLIENT_BACK }),
    } as unknown as McpConsentApi;
    let n = 0;
    const src = createMcpConsentSource(api, REQ, { newKey: () => `key-${++n}` });
    expect((await src.load()).client_name).toBe(AUTH.client_name);
    expect((await src.accounts()).map((a) => a.account_id)).toEqual([ACC_A]);
    expect(await src.approve({ scopes: ['mail:search', 'mail:search'], accountIds: [ACC_A, ACC_A], expiresAt: '2027-01-16T12:00:00.000Z' })).toBe(CLIENT_BACK);
    expect(await src.deny()).toBe(CLIENT_BACK);
    expect(calls[0]).toEqual(['get', { authorizationId: REQ }]);
    expect(calls[2]).toEqual(['decide', {
      authorizationId: REQ, idempotencyKey: 'key-1',
      body: { decision: 'approve', scopes: ['mail:search'], account_ids: [ACC_A], expires_at: '2027-01-16T12:00:00.000Z' },
    }]);
    expect(calls[3]).toEqual(['decide', { authorizationId: REQ, idempotencyKey: 'key-2', body: { decision: 'deny' } }]);
  });

  it('lists the organizations, and lists and decides for the chosen one (P14.28)', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const rec = <T,>(name: string, answer: T) => vi.fn(async (o: Record<string, unknown> = {}) => {
      calls.push([name, o]);
      return answer;
    });
    const api = {
      getMcpAuthorization: rec('get', AUTH),
      listOrganizations: rec('orgs', { organizations: [PERSONAL, COMPANY] }),
      listAccounts: rec('accounts', { accounts: [acc(ACC_CO, 'workspace')] }),
      decideMcpAuthorization: rec('decide', { redirect_to: CLIENT_BACK }),
    } as unknown as McpConsentApi;
    const src = createMcpConsentSource(api, REQ, { newKey: () => 'key-1' });
    expect(await src.organizations()).toEqual([PERSONAL, COMPANY]);
    expect((await src.accounts(ORG_CO)).map((a) => a.account_id)).toEqual([ACC_CO]);
    expect(await src.approve({ organizationId: ORG_CO, scopes: ['mail:search'], accountIds: [ACC_CO] })).toBe(CLIENT_BACK);
    expect(calls[1]).toEqual(['accounts', { organizationId: ORG_CO }]);
    expect(calls[2]).toEqual(['decide', {
      authorizationId: REQ, idempotencyKey: 'key-1', organizationId: ORG_CO,
      body: { decision: 'approve', scopes: ['mail:search'], account_ids: [ACC_CO] },
    }]);
  });

  it('treats malformed answers as failures, and never navigates to a non-web redirect', async () => {
    const bad = (over: Partial<Record<keyof McpConsentApi, unknown>>) => createMcpConsentSource({
      getMcpAuthorization: async () => AUTH,
      listAccounts: async () => ({ accounts: [] }),
      listOrganizations: async () => ({ organizations: [PERSONAL] }),
      decideMcpAuthorization: async () => ({ redirect_to: CLIENT_BACK }),
      ...over,
    } as unknown as McpConsentApi, REQ);
    await expect(bad({ getMcpAuthorization: async () => ({}) }).load()).rejects.toThrow();
    await expect(bad({ listAccounts: async () => ({}) }).accounts()).rejects.toThrow();
    await expect(bad({ listOrganizations: async () => ({}) }).organizations()).rejects.toThrow();
    await expect(bad({ listOrganizations: async () => ({ organizations: [] }) }).organizations()).rejects.toThrow();
    await expect(bad({ listOrganizations: async () => ({ organizations: [{ name: 'x' }] }) }).organizations()).rejects.toThrow();
    await expect(bad({ decideMcpAuthorization: async () => ({ redirect_to: 'javascript:alert(1)' }) }).deny()).rejects.toThrow();
    await expect(bad({ decideMcpAuthorization: async () => ({}) }).deny()).rejects.toThrow();
  });
});

let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
});

const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((res) => setTimeout(res, 0));
};

function fakeSource(over: Partial<McpConsentSource> = {}): McpConsentSource {
  return {
    load: vi.fn(async () => AUTH),
    organizations: vi.fn(async () => [PERSONAL]),
    accounts: vi.fn(async () => [acc(ACC_A, 'gmail'), acc(ACC_B, 'outlook')]),
    address: vi.fn(async () => null),
    approve: vi.fn(async () => CLIENT_BACK),
    deny: vi.fn(async () => 'http://127.0.0.1:43117/callback?error=access_denied&state=s-1'),
    ...over,
  };
}

async function mountScreen(source: McpConsentSource, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  const navigate = vi.fn();
  const onClose = vi.fn();
  await act(async () => r.render(
    <StrictMode><I18nProvider locale={locale}>
      <McpConsent source={source} navigate={navigate} onClose={onClose} now={() => NOW} />
    </I18nProvider></StrictMode>,
  ));
  await act(settle);
  const el = host;
  const q = <E extends Element = HTMLElement>(sel: string) => el.querySelector<E & Element>(sel);
  const press = async (sel: string) => {
    const b = q<HTMLElement>(sel);
    if (!b) throw new Error(`no ${sel} in ${el.innerHTML.slice(0, 600)}`);
    await act(async () => b.click());
    await act(settle);
  };
  return { el, q, press, navigate, onClose };
}

describe('the consent screen', () => {
  it('shows the unverified client, redirect host, endpoint, expiry, scopes (high-risk marked, unticked) and mailboxes', async () => {
    const s = await mountScreen(fakeSource());
    expect(s.q('[data-mcp-consent="client"]')?.textContent).toBe('Claude Desktop · Ayşe');
    expect(s.q('[data-mcp-consent="unverified"]')?.textContent).toBe(catalogues.en['mcpConsent.unverified']);
    expect(s.q('[data-mcp-consent="redirect-host"]')?.textContent).toBe('127.0.0.1:43117');
    expect(s.el.textContent).not.toContain('/callback');
    expect(s.q('[data-mcp-consent="resource"]')?.textContent).toBe('https://mail.example.org/mcp');
    expect(s.q('[data-mcp-consent="request-expires"]')?.textContent).toBeTruthy();
    const box = (scope: string) => must(s.q<HTMLInputElement>(`[data-scope="${scope}"] input`), scope);
    expect(box('mail:search').checked).toBe(true);
    expect(box('events:read').checked).toBe(true);
    expect(box('mail:send').checked).toBe(false);
    const risky = must(s.q('[data-mcp-consent="high-risk"]'), 'high-risk group');
    expect(risky.querySelector('[data-scope="mail:send"]')).not.toBeNull();
    expect(risky.querySelector('[data-mcp-consent="high-risk-mark"]')?.textContent).toBe('High risk');
    expect(risky.textContent).toContain(catalogues.en['developer.tokens.highRiskNote']);
    expect(s.q('[data-mcp-consent="scopes"] [data-scope="mail:send"]')).toBeNull();
    const mailboxes = s.q('[data-mcp-consent="accounts"]');
    expect(mailboxes?.textContent).toContain('gmail');
    expect(mailboxes?.textContent).toContain('outlook');
    expect([...s.el.querySelectorAll<HTMLInputElement>('input[name="consent-account"]')].every((i) => !i.checked)).toBe(true);
  });

  it('can be answered before the addresses of the mailboxes are known (P21.12)', async () => {
    const source = fakeSource({ address: vi.fn(() => new Promise<string | null>(() => undefined)) });
    const s = await mountScreen(source);
    expect(s.q('[data-mcp-consent="accounts"]')?.textContent).toContain('gmail');
    await s.press(`input[name="consent-account"][value="${ACC_A}"]`);
    await s.press('[data-action="consent-approve"]');
    expect(s.navigate).toHaveBeenCalledWith(CLIENT_BACK);
  });

  it('approves only with a mailbox, then sends the choice and goes to the client redirect', async () => {
    const source = fakeSource();
    const s = await mountScreen(source);
    await s.press('[data-action="consent-approve"]');
    expect(s.q('[data-mcp-consent="invalid"]')?.textContent).toBe(catalogues.en['mcpConsent.invalid.accounts']);
    expect(source.approve).not.toHaveBeenCalled();
    await s.press(`input[name="consent-account"][value="${ACC_B}"]`);
    await s.press('[data-scope="mail:send"] input');
    await s.press('[data-scope="events:read"] input');
    await act(async () => {
      const sel = must(s.q<HTMLSelectElement>('#mcp-consent-expiry'), 'expiry');
      sel.value = '7';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await s.press('[data-action="consent-approve"]');
    expect(source.approve).toHaveBeenCalledTimes(1);
    const input = vi.mocked(source.approve).mock.calls[0]?.[0];
    expect([...(input?.scopes ?? [])].sort()).toEqual(['mail:draft', 'mail:search', 'mail:send']);
    expect(input?.accountIds).toEqual([ACC_B]);
    expect(input?.expiresAt).toBe('2026-12-24T12:00:00.000Z');
    expect(s.navigate).toHaveBeenCalledWith(CLIENT_BACK);
    expect(source.deny).not.toHaveBeenCalled();
  });

  it('needs at least one scope', async () => {
    const source = fakeSource({ load: vi.fn(async () => ({ ...AUTH, requested_scopes: ['mail:send'], grantable_scopes: ['mail:send'] })) });
    const s = await mountScreen(source);
    await s.press(`input[name="consent-account"][value="${ACC_A}"]`);
    await s.press('[data-action="consent-approve"]');
    expect(s.q('[data-mcp-consent="invalid"]')?.textContent).toBe(catalogues.en['mcpConsent.invalid.scopes']);
    expect(source.approve).not.toHaveBeenCalled();
  });

  it('denies and goes back to the client with its error redirect', async () => {
    const source = fakeSource();
    const s = await mountScreen(source);
    await s.press('[data-action="consent-deny"]');
    expect(source.deny).toHaveBeenCalledTimes(1);
    expect(source.approve).not.toHaveBeenCalled();
    expect(s.navigate).toHaveBeenCalledWith('http://127.0.0.1:43117/callback?error=access_denied&state=s-1');
  });

  it('says when the request is used or expired and offers to continue to ToWhom', async () => {
    const s = await mountScreen(fakeSource({ load: vi.fn(async () => { throw apiError(404, 'not_found'); }) }));
    expect(s.q('[data-mcp-consent="problem"]')?.getAttribute('data-problem')).toBe('gone');
    expect(s.q('[data-mcp-consent="form"]')).toBeNull();
    expect(s.q('[data-action="consent-retry"]')).toBeNull();
    await s.press('[data-action="consent-close"]');
    expect(s.onClose).toHaveBeenCalledTimes(1);
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it('a decision on a request that expired meanwhile shows the gone state; a refused one stays on the form', async () => {
    const gone = await mountScreen(fakeSource({ deny: vi.fn(async () => { throw apiError(404, 'not_found'); }) }));
    await gone.press('[data-action="consent-deny"]');
    expect(gone.q('[data-mcp-consent="problem"]')?.getAttribute('data-problem')).toBe('gone');
    expect(gone.navigate).not.toHaveBeenCalled();
    await act(async () => root?.unmount());
    root = undefined;
    const refused = await mountScreen(fakeSource({ approve: vi.fn(async () => { throw apiError(400, 'bad_request'); }) }));
    await refused.press(`input[name="consent-account"][value="${ACC_A}"]`);
    await refused.press('[data-action="consent-approve"]');
    expect(refused.q('[data-mcp-consent="form"] [data-mcp-consent="problem"]')?.getAttribute('data-problem')).toBe('invalid');
    expect(refused.navigate).not.toHaveBeenCalled();
  });

  it('a mailbox refused while the request is still pending keeps the form with fresh mailboxes (P14 review r1)', async () => {
    // The backend answers not_found for a mailbox the member can no longer read and keeps the request pending: the
    // request still loads, so the form stays, the revoked mailbox is gone and the other one can be approved.
    let revoked = false;
    const approve = vi.fn(async (i: { accountIds: readonly string[] }) => {
      if (i.accountIds.includes(ACC_A)) throw apiError(404, 'not_found');
      return CLIENT_BACK;
    });
    const source = fakeSource({
      accounts: vi.fn(async () => (revoked ? [acc(ACC_B, 'outlook')] : [acc(ACC_A, 'gmail'), acc(ACC_B, 'outlook')])),
      approve,
    });
    const s = await mountScreen(source);
    await s.press(`input[name="consent-account"][value="${ACC_A}"]`);
    revoked = true;
    await s.press('[data-action="consent-approve"]');
    expect(s.q('[data-mcp-consent="form"]')).not.toBeNull();
    const problem = s.q('[data-mcp-consent="form"] [data-mcp-consent="problem"]');
    expect(problem?.getAttribute('data-problem')).toBe('mailbox');
    expect(problem?.textContent).toBe(catalogues.en['mcpConsent.problem.mailbox']);
    expect(s.q(`input[name="consent-account"][value="${ACC_A}"]`)).toBeNull();
    expect(s.navigate).not.toHaveBeenCalled();
    await s.press(`input[name="consent-account"][value="${ACC_B}"]`);
    await s.press('[data-action="consent-approve"]');
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve.mock.calls[1]?.[0].accountIds).toEqual([ACC_B]);
    expect(s.navigate).toHaveBeenCalledWith(CLIENT_BACK);
  });

  it('an approval on a request that is really gone still shows the gone state', async () => {
    let gone = false;
    const s = await mountScreen(fakeSource({
      load: vi.fn(async () => { if (gone) throw apiError(404, 'not_found'); return AUTH; }),
      approve: vi.fn(async () => { gone = true; throw apiError(404, 'not_found'); }),
    }));
    await s.press(`input[name="consent-account"][value="${ACC_A}"]`);
    await s.press('[data-action="consent-approve"]');
    expect(s.q('[data-mcp-consent="problem"]')?.getAttribute('data-problem')).toBe('gone');
    expect(s.q('[data-mcp-consent="form"]')).toBeNull();
  });

  it('a failed load can be retried', async () => {
    let offline = true;
    const source = fakeSource({
      load: vi.fn(async () => {
        if (offline) throw new TypeError('offline');
        return AUTH;
      }),
    });
    const s = await mountScreen(source);
    expect(s.q('[data-mcp-consent="problem"]')?.getAttribute('data-problem')).toBe('failed');
    offline = false;
    await s.press('[data-action="consent-retry"]');
    expect(s.q('[data-mcp-consent="form"]')).not.toBeNull();
  });

  it('a member whose only mailbox is a company one authorizes it for that organization (P14.28)', async () => {
    const accounts = vi.fn(async (org?: string) => (org === ORG_CO ? [acc(ACC_CO, 'workspace')] : []));
    const source = fakeSource({ organizations: vi.fn(async () => [PERSONAL, COMPANY]), accounts });
    const s = await mountScreen(source);
    const org = must(s.q<HTMLSelectElement>('#mcp-consent-organization'), 'organization choice');
    expect(org.value).toBe(ORG_CO);
    expect([...org.options].map((o) => o.textContent)).toEqual(['Ayşe Yılmaz', 'Örnek Lojistik A.Ş.']);
    // The only mailbox of the organization is ticked, and the decision acts in that organization.
    expect(must(s.q<HTMLInputElement>(`input[name="consent-account"][value="${ACC_CO}"]`), 'company mailbox').checked).toBe(true);
    await s.press('[data-action="consent-approve"]');
    expect(vi.mocked(source.approve).mock.calls[0]?.[0]).toMatchObject({ organizationId: ORG_CO, accountIds: [ACC_CO] });
    expect(s.navigate).toHaveBeenCalledWith(CLIENT_BACK);
  });

  it('switching the organization shows its mailboxes and drops the other one\'s choice (P14.28)', async () => {
    const accounts = vi.fn(async (org?: string) => (org === ORG_CO ? [acc(ACC_CO, 'workspace')] : [acc(ACC_A, 'gmail'), acc(ACC_B, 'outlook')]));
    const source = fakeSource({ organizations: vi.fn(async () => [PERSONAL, COMPANY]), accounts });
    const s = await mountScreen(source);
    const org = must(s.q<HTMLSelectElement>('#mcp-consent-organization'), 'organization choice');
    expect(org.value).toBe(ORG_ME);
    await s.press(`input[name="consent-account"][value="${ACC_A}"]`);
    await act(async () => {
      org.value = ORG_CO;
      org.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(settle);
    expect(s.q(`input[name="consent-account"][value="${ACC_A}"]`)).toBeNull();
    expect(s.q('[data-mcp-consent="accounts"]')?.textContent).toContain('workspace');
    await s.press('[data-action="consent-approve"]');
    expect(vi.mocked(source.approve).mock.calls[0]?.[0]).toMatchObject({ organizationId: ORG_CO, accountIds: [ACC_CO] });
  });

  it('an organization whose mailbox lookup fails is left out; the others stay usable (P14.32)', async () => {
    // A company membership revoked between the organization list and the mailbox lookup answers 404 there: the
    // personal organization still lists its mailboxes, approves and denies, and the failed one is not offered.
    const accounts = vi.fn(async (org?: string) => {
      if (org === ORG_CO) throw apiError(404, 'not_found');
      return [acc(ACC_A, 'gmail'), acc(ACC_B, 'outlook')];
    });
    const source = fakeSource({ organizations: vi.fn(async () => [PERSONAL, COMPANY]), accounts });
    const s = await mountScreen(source);
    expect(s.q('[data-mcp-consent="form"]')).not.toBeNull();
    expect(s.q('#mcp-consent-organization')).toBeNull();
    await s.press(`input[name="consent-account"][value="${ACC_A}"]`);
    await s.press('[data-action="consent-approve"]');
    expect(vi.mocked(source.approve).mock.calls[0]?.[0]).toMatchObject({ organizationId: ORG_ME, accountIds: [ACC_A] });
    expect(s.navigate).toHaveBeenCalledWith(CLIENT_BACK);
    await act(async () => root?.unmount());
    root = undefined;
    const denying = fakeSource({ organizations: vi.fn(async () => [PERSONAL, COMPANY]), accounts });
    const d = await mountScreen(denying);
    await d.press('[data-action="consent-deny"]');
    expect(denying.deny).toHaveBeenCalledTimes(1);
    expect(d.navigate).toHaveBeenCalledWith('http://127.0.0.1:43117/callback?error=access_denied&state=s-1');
  });

  it('with three organizations a failed one drops out and the choice keeps the other two (P14.32)', async () => {
    const ORG_X = '01900000-0000-7000-8000-0000000000c2';
    const OTHER: OrganizationMembership = { organization_id: ORG_X, kind: 'company', name: 'Gamma GmbH', role: 'member' };
    const accounts = vi.fn(async (org?: string) => {
      if (org === ORG_CO) throw new TypeError('offline');
      return org === ORG_X ? [acc(ACC_CO, 'workspace')] : [acc(ACC_A, 'gmail')];
    });
    const s = await mountScreen(fakeSource({ organizations: vi.fn(async () => [PERSONAL, COMPANY, OTHER]), accounts }));
    const org = must(s.q<HTMLSelectElement>('#mcp-consent-organization'), 'organization choice');
    expect([...org.options].map((o) => o.value)).toEqual([ORG_ME, ORG_X]);
    expect(org.value).toBe(ORG_ME);
  });

  it('when every organization\'s mailbox lookup fails the load fails and can be retried (P14.32)', async () => {
    let offline = true;
    const source = fakeSource({
      accounts: vi.fn(async () => {
        if (offline) throw new TypeError('offline');
        return [acc(ACC_A, 'gmail')];
      }),
    });
    const s = await mountScreen(source);
    expect(s.q('[data-mcp-consent="problem"]')?.getAttribute('data-problem')).toBe('failed');
    offline = false;
    await s.press('[data-action="consent-retry"]');
    expect(s.q('[data-mcp-consent="form"]')).not.toBeNull();
  });

  it('with one organization there is no choice and the decision names it', async () => {
    const source = fakeSource();
    const s = await mountScreen(source);
    expect(s.q('#mcp-consent-organization')).toBeNull();
    await s.press(`input[name="consent-account"][value="${ACC_A}"]`);
    await s.press('[data-action="consent-approve"]');
    expect(vi.mocked(source.approve).mock.calls[0]?.[0]).toMatchObject({ organizationId: ORG_ME, accountIds: [ACC_A] });
  });

  it('is localized in Turkish', async () => {
    const s = await mountScreen(fakeSource(), 'tr');
    expect(s.q('#mcp-consent-title')?.textContent).toBe(catalogues.tr['mcpConsent.title']);
    expect(s.q('[data-mcp-consent="unverified"]')?.textContent).toBe('(ad doğrulanmadı)');
    expect(s.q('[data-action="consent-approve"]')?.textContent).toBe('İzin ver');
    expect(s.q('[data-action="consent-deny"]')?.textContent).toBe('Reddet');
    expect(s.q('[data-mcp-consent="high-risk-mark"]')?.textContent).toBe('Yüksek risk');
    for (const k of Object.keys(catalogues.en).filter((x) => x.startsWith('mcpConsent.'))) {
      expect(catalogues.tr[k], k).toBeTruthy();
      expect(catalogues.tr[k], k).not.toBe(catalogues.en[k]);
    }
  });
});

describe('the app keeps the request across the sign-in', { timeout: 30_000 }, () => {
  const SERVER = 'https://mail.example.org';
  const pathname = globalThis.location.pathname;
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  });
  afterEach(() => globalThis.history.replaceState(null, '', pathname));

  function backend(seen: string[]): typeof fetch {
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (!url.startsWith(SERVER)) return new Response('{}', { status: 404 });
      const path = url.slice(SERVER.length);
      if (path === '/v1/capabilities') {
        return json({
          instance: { name: 'Example Mail', official: false },
          api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
          features: [],
          push: { web_push: false, mobile: 'none' },
        });
      }
      if (path === '/health') return json({ status: 'ok', provider: 'fake' });
      if (path === '/v1/auth/token') {
        return json({ access_token: 'twa_access', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_refresh', refresh_expires_in: 2_592_000 });
      }
      seen.push(`${method} ${path}`);
      if (path === `/v1/mcp-authorizations/${REQ}` && method === 'GET') return json(AUTH);
      if (path === `/v1/mcp-authorizations/${REQ}/decide` && method === 'POST') {
        return json({ redirect_to: 'http://127.0.0.1:43117/callback?error=access_denied&state=s-1' });
      }
      if (path === '/v1/organizations' && method === 'GET') return json({ organizations: [PERSONAL] });
      if (path === '/v1/accounts' && method === 'GET') return json({ accounts: [acc(ACC_A, 'gmail')] });
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
  }

  /** A shell whose sign-in comes back through an opened URL (the system-browser redirect). */
  function shell() {
    const listeners = new Set<(e: { url: string }) => void>();
    const opened: string[] = [];
    const notFound = () => Promise.reject(new Error('Item with given key does not exist'));
    const plugins: CapacitorPlugins = {
      secureStorage: { get: vi.fn(notFound), set: vi.fn(async () => ({ value: true })), remove: vi.fn(notFound), keys: vi.fn(async () => ({ value: [] })) },
      push: {
        checkPermissions: vi.fn(async () => ({ receive: 'denied' })), requestPermissions: vi.fn(async () => ({ receive: 'denied' })),
        register: vi.fn(async () => undefined), unregister: vi.fn(async () => undefined),
        addListener: vi.fn(async () => ({ remove: async () => undefined })) as never,
      },
      app: {
        getLaunchUrl: vi.fn(async () => undefined),
        addListener: vi.fn(async (_e: string, fn: (e: { url: string }) => void) => (listeners.add(fn), { remove: vi.fn(async () => void listeners.delete(fn)) })) as never,
      },
      browser: { open: vi.fn(async ({ url }: { url: string }) => void opened.push(url)), close: vi.fn(async () => undefined) },
    };
    const scope = {
      crypto: globalThis.crypto,
      navigator: { storage: { persist: async () => true, persisted: async () => true } },
      location: { origin: 'https://localhost', href: 'https://localhost/', pathname: '/', assign: () => undefined },
    } as WebScope;
    const runtime = { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: () => true, platform: 'android' as const };
    const adapter = createCapacitorAdapter(runtime, async () => plugins, scope);
    return { adapter, opened, openUrl: (url: string) => listeners.forEach((fn) => fn({ url })) };
  }

  async function mountApp(app: React.ReactElement) {
    host = document.createElement('div');
    document.body.append(host);
    const r = createRoot(host);
    root = r;
    await act(async () => r.render(<StrictMode>{app}</StrictMode>));
    await act(settle);
    const el = host;
    const button = (text: string) => [...el.querySelectorAll('button')].find((x) => x.textContent?.trim() === text);
    const click = async (text: string) => {
      const b = must(button(text), `button "${text}" in ${el.innerHTML.slice(0, 400)}`);
      await act(async () => b.click());
      await act(settle);
    };
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 60 && !done(); i++) await act(() => new Promise((res) => setTimeout(res, 50)));
    };
    return { el, click, until };
  }

  it('asks to sign in on the consent URL, shows the consent after the sign-in, and denies back to the client', async () => {
    // 1. The MCP client sent the browser to the consent URL; nobody is signed in on this page yet.
    globalThis.history.replaceState(null, '', `${MCP_CONSENT_PATH}?request=${REQ}`);
    const seen: string[] = [];
    const first = shell();
    const a = await mountApp(<App adapter={first.adapter} fetch={backend(seen)} navigate={vi.fn()} />);
    expect(a.el.querySelector('[data-mcp-consent="sign-in"]')?.textContent).toBe(catalogues.en['mcpConsent.signInFirst']);
    expect(sessionStorage.getItem(MCP_CONSENT_STORAGE_KEY)).toBe(REQ);
    expect(seen.filter((x) => x.includes('mcp-authorizations'))).toEqual([]);
    await act(async () => root?.unmount());
    root = undefined;

    // 2. The sign-in left the page and came back elsewhere: the kept request opens the consent screen.
    globalThis.history.replaceState(null, '', '/auth/callback');
    const navigate = vi.fn();
    const m = shell();
    const b = await mountApp(<App adapter={m.adapter} fetch={backend(seen)} navigate={navigate} />);
    await b.click('Connect');
    await b.click('Continue in your browser');
    const state = new URL(must(m.opened[0], 'authorize URL')).searchParams.get('state') ?? '';
    await act(async () => m.openUrl(`${CAPACITOR_AUTH_REDIRECT_URI}?code=twc_one-time&state=${encodeURIComponent(state)}`));
    await b.until(() => b.el.querySelector('[data-mcp-consent="form"]') !== null);
    expect(b.el.querySelector('[data-mcp-consent="client"]')?.textContent).toBe(AUTH.client_name);
    expect(b.el.querySelector('[data-mcp-consent="sign-in"]')).toBeNull();
    expect(seen).toContain(`GET /v1/mcp-authorizations/${REQ}`);

    await b.click('Deny');
    expect(seen).toContain(`POST /v1/mcp-authorizations/${REQ}/decide`);
    expect(navigate).toHaveBeenCalledWith('http://127.0.0.1:43117/callback?error=access_denied&state=s-1');
    expect(sessionStorage.getItem(MCP_CONSENT_STORAGE_KEY)).toBeNull();
  });
});

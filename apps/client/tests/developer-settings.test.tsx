// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P14.06 acceptance — developer settings (UX-15: tokens and scopes, MCP connection instructions, webhook secret
// rotation, delivery log, revoke), reached from Settings (UX-12 slice, ADR-0020). Expected behaviour comes from
// docs/product/ux.md (UX-15), blueprint §13.2-13.4 / ADR-0011 and contracts/openapi.yaml (`listAgentGrants`,
// `createAgentGrant`, `revokeAgentGrant`, `listWebhooks`, `createWebhook`, `deleteWebhook`, `rotateWebhookSecret`,
// `listWebhookDeliveries`, `replayWebhookDelivery`):
//   * every call goes through the contract operation with a fresh Idempotency-Key per mutation and the organization;
//     a malformed list is a failure, never an empty list;
//   * a new token has nothing preselected (explicit scopes only), one audience, 1-50 mailboxes and an optional
//     expiry; high-risk scopes are a separate group saying each action still needs approval (I-08); the token is
//     shown once and is gone from the screen after "Done";
//   * Revoke and Delete are confirmed first (Cancel calls nothing); a revoked grant shows as revoked;
//   * the MCP instructions name this server's `/mcp` and `/mcp/read-only` endpoints;
//   * a webhook that fails its challenge (bad_request) says so and registers nothing; a new or rotated secret is
//     shown once, a rotation says until when the previous secret signs;
//   * the delivery log shows event, state, attempts, HTTP status and error code (no payload) and offers "Send again"
//     only for finished deliveries; a conflict says so;
//   * Settings shows the agent access section only with a source, linked from the section list; EN + TR strings.
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeveloperSettings } from '../src/features/developer/DeveloperSettings';
import {
  AGENT_SCOPES, type DeveloperApi, type DeveloperSource, HIGH_RISK_SCOPES, WEBHOOK_EVENTS, canReplay, createDeveloperSource,
  developerProblem, grantInvalid, grantState, mcpEndpoints, webhookInvalid,
} from '../src/features/developer/developerSettings';
import { ApiError, type AgentGrant, type Webhook, type WebhookDelivery } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';
import type { ServerIdentity } from '../src/session/handshake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date('2026-12-13T12:00:00.000Z');
const ACC_A = '01900000-0000-7000-8000-00000001a001';
const ACC_B = '01900000-0000-7000-8000-00000001a002';
const ORG = '01900000-0000-7000-8000-0000000000aa';
const apiError = (status: number, code: ApiError['code']) =>
  new ApiError({ status, code, message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

const SERVER = { endpoint: { httpBase: 'https://posta.örnek.test/v1', wsBase: 'wss://posta.örnek.test/v1' }, features: ['ai'] } as unknown as Pick<ServerIdentity, 'endpoint' | 'features'>;

function grant(over: Partial<AgentGrant> = {}): AgentGrant {
  return {
    grant_id: '01900000-0000-7000-8000-0000000a0001', principal_id: 'Satış asistanı', audience: 'mcp',
    scopes: ['mail:search', 'mail:draft'], account_ids: [ACC_A], expires_at: '2027-01-12T12:00:00.000Z',
    created_at: '2026-12-10T10:00:00.000Z', revision: 1, ...over,
  };
}
const LIVE = grant();
const REVOKED = grant({ grant_id: '01900000-0000-7000-8000-0000000a0002', principal_id: 'Eski bot', revoked_at: '2026-12-11T10:00:00.000Z', revision: 2 });
const EXPIRED = grant({ grant_id: '01900000-0000-7000-8000-0000000a0003', principal_id: 'Deneme', expires_at: '2026-12-12T00:00:00.000Z' });

function webhook(over: Partial<Webhook> = {}): Webhook {
  return {
    webhook_id: '01900000-0000-7000-8000-0000000b0001', url: 'https://hooks.example.test/towhom?k=abc',
    event_types: ['message.received', 'approval.requested'], enabled: true, verified_at: '2026-12-10T10:00:00.000Z',
    created_at: '2026-12-10T10:00:00.000Z', revision: 1, ...over,
  };
}
const HOOK = webhook();

function delivery(id: string, status: WebhookDelivery['status'], over: Partial<WebhookDelivery> = {}): WebhookDelivery {
  return {
    delivery_id: `01900000-0000-7000-8000-0000000c000${id}`, event_id: `01900000-0000-7000-8000-0000000e000${id}`,
    event_type: 'message.received', status, attempt: 1, created_at: '2026-12-13T11:00:00.000Z',
    updated_at: '2026-12-13T11:00:05.000Z', ...over,
  };
}
const D_OK = delivery('1', 'delivered', { last_status_code: 204, delivered_at: '2026-12-13T11:00:01.000Z' });
const D_FAILED = delivery('2', 'failed', { attempt: 3, last_status_code: 503, error_code: 'http_status', next_attempt_at: '2026-12-13T12:30:00.000Z' });
const D_DEAD = delivery('3', 'dead', { attempt: 8, error_code: 'network_error' });
const D_SKIPPED = delivery('4', 'skipped', { error_code: 'scope_revoked' });
const DELIVERIES = [D_OK, D_FAILED, D_DEAD, D_SKIPPED, delivery('5', 'pending')];

/** The value, or a test failure naming what is missing. */
function must<T>(v: T | undefined | null, what = 'value'): T {
  if (v === undefined || v === null) throw new Error(`${what} missing`);
  return v;
}

function fakeApi() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const rec = <T,>(name: string, answer: T) => vi.fn(async (o: Record<string, unknown> = {}) => {
    calls.push([name, o]);
    return answer;
  });
  const api = {
    listAgentGrants: rec('listAgentGrants', { grants: [LIVE] }),
    createAgentGrant: rec('createAgentGrant', { grant: LIVE, token: 'tw_agent_secret' }),
    revokeAgentGrant: rec('revokeAgentGrant', REVOKED),
    listWebhooks: rec('listWebhooks', { webhooks: [HOOK] }),
    createWebhook: rec('createWebhook', { webhook: HOOK, secret: 'whsec_1' }),
    deleteWebhook: rec('deleteWebhook', HOOK),
    rotateWebhookSecret: rec('rotateWebhookSecret', { webhook: HOOK, secret: 'whsec_2' }),
    listWebhookDeliveries: rec('listWebhookDeliveries', { deliveries: DELIVERIES }),
    replayWebhookDelivery: rec('replayWebhookDelivery', D_OK),
  } as unknown as DeveloperApi;
  return { api, calls };
}

function fakeSource(over: Partial<DeveloperSource> = {}) {
  const source: DeveloperSource = {
    listGrants: vi.fn(async () => [LIVE, REVOKED, EXPIRED]),
    issueGrant: vi.fn(async (i) => ({
      grant: grant({ grant_id: '01900000-0000-7000-8000-0000000a0009', principal_id: i.name, audience: i.audience, scopes: [...i.scopes], account_ids: [...i.accountIds] }),
      token: 'tw_agent_9f8e7d6c5b4a',
    })),
    revokeGrant: vi.fn(async (id) => ({ ...LIVE, grant_id: id, revoked_at: '2026-12-13T12:00:00.000Z', revision: 2 })),
    listWebhooks: vi.fn(async () => [HOOK]),
    createWebhook: vi.fn(async (i) => ({ webhook: webhook({ webhook_id: '01900000-0000-7000-8000-0000000b0009', url: i.url, event_types: [...i.eventTypes] }), secret: 'whsec_new_once' })),
    rotateSecret: vi.fn(async (id) => ({
      webhook: { ...HOOK, webhook_id: id, secret_rotated_at: '2026-12-13T12:00:00.000Z', previous_secret_expires_at: '2026-12-14T12:00:00.000Z' },
      secret: 'whsec_rotated_once',
    })),
    deleteWebhook: vi.fn(async (id) => ({ ...HOOK, webhook_id: id })),
    deliveries: vi.fn(async () => DELIVERIES),
    replay: vi.fn(async (_w, d) => ({ ...(DELIVERIES.find((x) => x.delivery_id === d) as WebhookDelivery), status: 'pending' as const, attempt: 0 })),
    ...over,
  };
  return source;
}

let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
});

const ACCOUNTS = [{ id: ACC_A, label: 'Gmail (iş)' }, { id: ACC_B, label: 'Outlook' }];

async function mount(source: DeveloperSource, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  const copied: string[] = [];
  await act(async () => r.render(
    <StrictMode><I18nProvider locale={locale}>
      <DeveloperSettings source={source} server={SERVER} accounts={ACCOUNTS} now={() => NOW} copyText={async (text) => copied.push(text) > 0} />
    </I18nProvider></StrictMode>,
  ));
  const el = host;
  const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise((res) => setTimeout(res, 0)); });
  await settle();
  const q = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = el) => {
    const x = scope.querySelector<T>(sel);
    if (!x) throw new Error(`no ${sel} in ${el.innerHTML.slice(0, 400)}`);
    return x;
  };
  const click = async (sel: string, scope?: ParentNode) => {
    const b = q<HTMLElement>(sel, scope);
    await act(async () => b.click());
    await settle();
  };
  const check = async (sel: string) => click(sel);
  const type = async (sel: string, value: string) => {
    const input = q<HTMLInputElement>(sel);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const submit = async (sel: string) => {
    const f = q<HTMLFormElement>(sel);
    await act(async () => f.requestSubmit());
    await settle();
  };
  return { el, q, click, check, type, submit, settle, copied };
}

const en = (k: string) => catalogues.en[k] as string;

describe('developer source (contract operations)', () => {
  it('sends every mutation with a fresh Idempotency-Key and the organization; lists unwrap', async () => {
    const { api, calls } = fakeApi();
    let n = 0;
    const s = createDeveloperSource(api, { organizationId: ORG, newKey: () => `key-${++n}` });
    expect(await s.listGrants()).toEqual([LIVE]);
    const issued = await s.issueGrant({ name: '  Satış asistanı ', audience: 'rest', scopes: ['mail:search', 'mail:search', 'mail:send'], accountIds: [ACC_A], expiresAt: '2027-01-12T12:00:00.000Z' });
    expect(issued.token).toBe('tw_agent_secret');
    await s.issueGrant({ name: 'B', audience: 'mcp', scopes: ['mail:search'], accountIds: [ACC_B] });
    await s.revokeGrant(LIVE.grant_id);
    expect(await s.listWebhooks()).toEqual([HOOK]);
    await s.createWebhook({ url: ' https://hooks.example.test/x ', eventTypes: ['message.received'], accountIds: [] });
    await s.createWebhook({ url: 'https://hooks.example.test/y', eventTypes: ['box.updated'], accountIds: [ACC_B] });
    await s.rotateSecret(HOOK.webhook_id);
    await s.deleteWebhook(HOOK.webhook_id);
    expect(await s.deliveries(HOOK.webhook_id)).toHaveLength(5);
    await s.replay(HOOK.webhook_id, D_DEAD.delivery_id);

    const byName = (name: string) => calls.filter(([c]) => c === name).map(([, o]) => o);
    expect(byName('createAgentGrant')[0]).toEqual({
      organizationId: ORG, idempotencyKey: 'key-1',
      body: { principal_id: 'Satış asistanı', audience: 'rest', scopes: ['mail:search', 'mail:send'], account_ids: [ACC_A], expires_at: '2027-01-12T12:00:00.000Z' },
    });
    // No expiry chosen = no expires_at at all.
    expect(byName('createAgentGrant')[1]?.['body']).toEqual({ principal_id: 'B', audience: 'mcp', scopes: ['mail:search'], account_ids: [ACC_B] });
    expect(byName('revokeAgentGrant')[0]).toEqual({ organizationId: ORG, grantId: LIVE.grant_id, idempotencyKey: 'key-3' });
    // Empty mailbox limit = every mailbox: account_ids is left out.
    expect(byName('createWebhook')[0]?.['body']).toEqual({ url: 'https://hooks.example.test/x', event_types: ['message.received'] });
    expect(byName('createWebhook')[1]?.['body']).toEqual({ url: 'https://hooks.example.test/y', event_types: ['box.updated'], account_ids: [ACC_B] });
    expect(byName('rotateWebhookSecret')[0]).toEqual({ organizationId: ORG, webhookId: HOOK.webhook_id, idempotencyKey: 'key-6' });
    expect(byName('deleteWebhook')[0]).toEqual({ organizationId: ORG, webhookId: HOOK.webhook_id, idempotencyKey: 'key-7' });
    expect(byName('replayWebhookDelivery')[0]).toEqual({ organizationId: ORG, webhookId: HOOK.webhook_id, deliveryId: D_DEAD.delivery_id, idempotencyKey: 'key-8' });
    expect(byName('listWebhookDeliveries')[0]).toEqual({ organizationId: ORG, webhookId: HOOK.webhook_id });
    // Every mutation had its own key.
    const keys = calls.map(([, o]) => o['idempotencyKey']).filter(Boolean);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('treats a malformed list as a failure, not as an empty list', async () => {
    const { api } = fakeApi();
    (api.listAgentGrants as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});
    (api.listWebhooks as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ webhooks: null });
    (api.listWebhookDeliveries as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    const s = createDeveloperSource(api);
    await expect(s.listGrants()).rejects.toThrow();
    await expect(s.listWebhooks()).rejects.toThrow();
    await expect(s.deliveries(HOOK.webhook_id)).rejects.toThrow();
  });

  it('maps errors, states, replayability, input checks and the MCP endpoints', () => {
    expect(developerProblem(apiError(400, 'bad_request'))).toBe('invalid');
    expect(developerProblem(apiError(404, 'not_found'))).toBe('gone');
    expect(developerProblem(apiError(409, 'conflict'))).toBe('conflict');
    expect(developerProblem(apiError(403, 'scope_required'))).toBe('forbidden');
    expect(developerProblem(apiError(503, 'provider_unavailable'))).toBe('unavailable');
    expect(developerProblem(new TypeError('offline'))).toBe('failed');
    expect(developerProblem(null)).toBe('failed');

    const now = NOW.getTime();
    expect(grantState(LIVE, now)).toBe('live');
    expect(grantState(REVOKED, now)).toBe('revoked');
    expect(grantState(EXPIRED, now)).toBe('expired');
    expect(grantState(grant({ expires_at: NOW.toISOString() }), now)).toBe('expired');
    const noExpiry: AgentGrant = { ...LIVE };
    delete noExpiry.expires_at;
    expect(grantState(noExpiry, now)).toBe('live');

    expect(['delivered', 'dead', 'skipped'].every((s) => canReplay(s as WebhookDelivery['status']))).toBe(true);
    expect(['pending', 'delivering', 'failed'].some((s) => canReplay(s as WebhookDelivery['status']))).toBe(false);

    const ok = { name: 'Bot', audience: 'mcp' as const, scopes: ['mail:search'], accountIds: [ACC_A] };
    expect(grantInvalid(ok)).toBeNull();
    expect(grantInvalid({ ...ok, name: '   ' })).toBe('name');
    expect(grantInvalid({ ...ok, scopes: [] })).toBe('scopes');
    expect(grantInvalid({ ...ok, accountIds: [] })).toBe('accounts');
    expect(grantInvalid({ ...ok, accountIds: Array.from({ length: 51 }, (_, i) => `a${i}`) })).toBe('accounts');

    expect(webhookInvalid({ url: 'https://hooks.example.test/x', eventTypes: ['box.updated'] })).toBeNull();
    expect(webhookInvalid({ url: 'hooks.example.test/x', eventTypes: ['box.updated'] })).toBe('url');
    expect(webhookInvalid({ url: '', eventTypes: ['box.updated'] })).toBe('url');
    expect(webhookInvalid({ url: 'ftp://hooks.example.test/x', eventTypes: ['box.updated'] })).toBe('url');
    expect(webhookInvalid({ url: 'https://hooks.example.test/x', eventTypes: [] })).toBe('events');

    expect(mcpEndpoints({ endpoint: { httpBase: 'https://mail.example.org/v1' } } as Pick<ServerIdentity, 'endpoint'>))
      .toEqual({ full: 'https://mail.example.org/mcp', readOnly: 'https://mail.example.org/mcp/read-only' });
    expect(mcpEndpoints({ endpoint: { httpBase: 'https://example.org/towhom/v1/' } } as Pick<ServerIdentity, 'endpoint'>).full)
      .toBe('https://example.org/towhom/mcp');

    // The offered scopes and events are exactly the contract's lists.
    expect(AGENT_SCOPES).toHaveLength(19);
    expect(AGENT_SCOPES).toContain('webhooks:manage');
    expect(HIGH_RISK_SCOPES).toEqual(['mail:send', 'mail:delete', 'mail:attachments:forward', 'mail:recipients:new', 'mail:send:bulk']);
    expect(WEBHOOK_EVENTS).toHaveLength(15);
    expect(AGENT_SCOPES.some((s) => (HIGH_RISK_SCOPES as readonly string[]).includes(s))).toBe(false);
  });
});

describe('agent tokens (UX-15)', () => {
  it('lists every grant with audience, scopes, mailboxes, expiry and state; only a live one can be revoked', async () => {
    const ui = await mount(fakeSource());
    const live = ui.q(`[data-grant-id="${LIVE.grant_id}"]`);
    expect(live.getAttribute('data-state')).toBe('live');
    expect(live.textContent).toContain('Satış asistanı');
    expect(live.textContent).toContain('MCP');
    expect(live.textContent).toContain('mail:search, mail:draft');
    expect(live.textContent).toContain('Gmail (iş)');
    expect(live.querySelector('[data-action="grant-revoke"]')).not.toBeNull();
    for (const g of [REVOKED, EXPIRED]) {
      const row = ui.q(`[data-grant-id="${g.grant_id}"]`);
      expect(row.querySelector('[data-action="grant-revoke"]')).toBeNull();
    }
    expect(ui.q(`[data-grant-id="${REVOKED.grant_id}"] [data-grant="state"]`).textContent).toBe(en('developer.tokens.state.revoked'));
    expect(ui.q(`[data-grant-id="${EXPIRED.grant_id}"] [data-grant="state"]`).textContent).toBe(en('developer.tokens.state.expired'));
  });

  it('preselects nothing, keeps high-risk scopes apart with the approval note, and checks the form before sending', async () => {
    const source = fakeSource();
    const ui = await mount(source);
    await ui.click('[data-action="grant-new"]');
    const form = ui.q('[data-developer="grant-form"]');
    expect(form.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(0);
    const normal = [...ui.q('[data-developer="scopes"]').querySelectorAll('input')].map((i) => i.value);
    const risky = [...ui.q('[data-developer="high-risk"]').querySelectorAll('input')].map((i) => i.value);
    expect(normal).toEqual([...AGENT_SCOPES]);
    expect(risky).toEqual([...HIGH_RISK_SCOPES]);
    expect(ui.q('[data-developer="high-risk"]').textContent).toContain(en('developer.tokens.highRiskNote'));

    await ui.submit('[data-developer="grant-form"]');
    expect(ui.q('[data-developer="invalid"]').textContent).toBe(en('developer.tokens.invalid.name'));
    await ui.type('#developer-grant-name', 'Ajan X');
    await ui.submit('[data-developer="grant-form"]');
    expect(ui.q('[data-developer="invalid"]').textContent).toBe(en('developer.tokens.invalid.scopes'));
    await ui.check('[data-scope="mail:search"] input');
    await ui.submit('[data-developer="grant-form"]');
    expect(ui.q('[data-developer="invalid"]').textContent).toBe(en('developer.tokens.invalid.accounts'));
    expect(source.issueGrant).not.toHaveBeenCalled();
  });

  it('issues a token for exactly what was chosen and shows it once', async () => {
    const source = fakeSource();
    const ui = await mount(source);
    await ui.click('[data-action="grant-new"]');
    await ui.type('#developer-grant-name', 'Ajan X');
    const audience = ui.q<HTMLSelectElement>('#developer-grant-audience');
    await act(async () => {
      audience.value = 'rest';
      audience.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await ui.check('[data-scope="mail:search"] input');
    await ui.check('[data-scope="mail:send"] input');
    await ui.check(`input[name="grant-account"][value="${ACC_B}"]`);
    await ui.submit('[data-developer="grant-form"]');
    expect(source.issueGrant).toHaveBeenCalledTimes(1);
    expect(source.issueGrant).toHaveBeenCalledWith({
      name: 'Ajan X', audience: 'rest', scopes: ['mail:search', 'mail:send'], accountIds: [ACC_B],
      // Default expiry: 30 days from now.
      expiresAt: '2027-01-12T12:00:00.000Z',
    });
    const shown = ui.q<HTMLInputElement>('[data-developer="token"] input');
    expect(shown.value).toBe('tw_agent_9f8e7d6c5b4a');
    expect(shown.readOnly).toBe(true);
    expect(ui.q('[data-developer="token"]').textContent).toContain(en('developer.tokens.shownOnce'));
    // The new grant is listed; only Done closes the dialog with the token.
    expect(ui.el.querySelector('[data-grant-id="01900000-0000-7000-8000-0000000a0009"]')).not.toBeNull();
    await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(ui.el.querySelector('[data-developer="token"]')).not.toBeNull();
    await ui.click('[data-action="token-copy"]');
    expect(ui.copied).toEqual(['tw_agent_9f8e7d6c5b4a']);
    await ui.click('[data-action="token-done"]');
    expect(ui.el.querySelector('[data-developer="token"]')).toBeNull();
    expect(ui.el.innerHTML).not.toContain('tw_agent_9f8e7d6c5b4a');
    // the next one starts empty
    await ui.click('[data-action="grant-new"]');
    expect(ui.q('[data-developer="grant-form"]').querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(0);
    expect(ui.q<HTMLInputElement>('#developer-grant-name').value).toBe('');
  });

  it('issues without expiry when "No expiry" is chosen, and says why a refused grant failed', async () => {
    const source = fakeSource({ issueGrant: vi.fn(async () => { throw apiError(404, 'not_found'); }) });
    const ui = await mount(source);
    await ui.click('[data-action="grant-new"]');
    await ui.type('#developer-grant-name', 'Ajan Y');
    await ui.check('[data-scope="mail:metadata"] input');
    await ui.check(`input[name="grant-account"][value="${ACC_A}"]`);
    const sel = ui.q<HTMLSelectElement>('#developer-grant-expiry');
    await act(async () => {
      sel.value = 'never';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await ui.submit('[data-developer="grant-form"]');
    expect(source.issueGrant).toHaveBeenCalledWith({ name: 'Ajan Y', audience: 'mcp', scopes: ['mail:metadata'], accountIds: [ACC_A] });
    expect(ui.q('[data-developer="grant-form"] [data-developer="problem"]').textContent).toBe(en('developer.problem.gone'));
    expect(ui.el.querySelector('[data-developer="token"]')).toBeNull();
  });

  it('revokes only after confirmation; Cancel calls nothing', async () => {
    const source = fakeSource();
    const ui = await mount(source);
    const row = () => ui.q(`[data-grant-id="${LIVE.grant_id}"]`);
    await ui.click('[data-action="grant-revoke"]', row());
    expect(row().querySelector('[role="alertdialog"]')).not.toBeNull();
    await ui.click('[data-action="grant-revoke-cancel"]', row());
    expect(source.revokeGrant).not.toHaveBeenCalled();
    await ui.click('[data-action="grant-revoke"]', row());
    await ui.click('[data-action="grant-revoke-confirm"]', row());
    expect(source.revokeGrant).toHaveBeenCalledWith(LIVE.grant_id);
    expect(row().getAttribute('data-state')).toBe('revoked');
    expect(row().querySelector('[data-action="grant-revoke"]')).toBeNull();
  });

  it('a failed list says so and retries', async () => {
    let fail = true;
    const source = fakeSource({ listGrants: vi.fn(async () => { if (fail) throw new TypeError('offline'); return []; }) });
    const ui = await mount(source);
    const tokens = ui.q('[data-developer="tokens"]');
    expect(tokens.textContent).toContain(en('developer.loadFailed'));
    fail = false;
    const retry = [...tokens.querySelectorAll('button')].find((b) => b.textContent === en('developer.retry'));
    await act(async () => retry?.click());
    await ui.settle();
    expect(ui.el.querySelector('[data-developer="no-tokens"]')).not.toBeNull();
  });
});

describe('MCP connection instructions', () => {
  it('names this server\'s full and read-only MCP endpoints', async () => {
    const ui = await mount(fakeSource());
    expect(ui.q('[data-mcp="full"]').textContent).toBe('https://posta.örnek.test/mcp');
    expect(ui.q('[data-mcp="read-only"]').textContent).toBe('https://posta.örnek.test/mcp/read-only');
    expect(ui.q('[data-developer="mcp"]').textContent).toContain(en('developer.mcp.step3'));
  });
});

describe('webhooks', () => {
  it('a failed challenge registers nothing and says so; a new endpoint shows its secret once', async () => {
    let refuse = true;
    const ok = fakeSource().createWebhook;
    const source = fakeSource({
      createWebhook: vi.fn(async (i) => {
        if (refuse) throw apiError(400, 'bad_request');
        return ok(i);
      }),
    });
    const ui = await mount(source);
    await ui.click('[data-action="webhook-new"]');
    await ui.submit('[data-developer="webhook-form"]');
    expect(ui.q('[data-developer="webhook-form"] [data-developer="invalid"]').textContent).toBe(en('developer.webhooks.invalid.url'));
    await ui.type('#developer-webhook-url', 'https://hooks.example.test/yeni');
    await ui.submit('[data-developer="webhook-form"]');
    expect(ui.q('[data-developer="webhook-form"] [data-developer="invalid"]').textContent).toBe(en('developer.webhooks.invalid.events'));
    await ui.check('input[name="webhook-event"][value="approval.requested"]');
    await ui.submit('[data-developer="webhook-form"]');
    expect(source.createWebhook).toHaveBeenCalledWith({ url: 'https://hooks.example.test/yeni', eventTypes: ['approval.requested'], accountIds: [] });
    expect(ui.q('[data-developer="webhook-form"] [data-developer="problem"]').textContent).toBe(en('developer.problem.invalid'));
    expect(ui.el.querySelectorAll('[data-webhook-id]')).toHaveLength(1);
    expect(ui.el.querySelector('[data-developer="secret"]')).toBeNull();

    refuse = false;
    await ui.submit('[data-developer="webhook-form"]');
    expect(ui.q<HTMLInputElement>('[data-developer="secret"] input').value).toBe('whsec_new_once');
    expect(ui.el.querySelectorAll('[data-webhook-id]')).toHaveLength(2);
    await ui.click('[data-action="secret-done"]');
    expect(ui.el.innerHTML).not.toContain('whsec_new_once');
  });

  it('rotates only after confirmation, shows the new secret once and until when the old one signs', async () => {
    const source = fakeSource();
    const ui = await mount(source);
    const row = () => ui.q(`[data-webhook-id="${HOOK.webhook_id}"]`);
    await ui.click('[data-action="webhook-rotate"]', row());
    expect(row().textContent).toContain(en('developer.webhooks.rotateConfirm'));
    await ui.click('[data-action="webhook-cancel"]', row());
    expect(source.rotateSecret).not.toHaveBeenCalled();
    await ui.click('[data-action="webhook-rotate"]', row());
    await ui.click('[data-action="webhook-rotate-confirm"]', row());
    expect(source.rotateSecret).toHaveBeenCalledWith(HOOK.webhook_id);
    expect(ui.q<HTMLInputElement>('[data-developer="secret"] input').value).toBe('whsec_rotated_once');
    const until = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date('2026-12-14T12:00:00.000Z'));
    expect(ui.q('[data-developer="rotation-note"]').textContent).toBe(en('developer.webhooks.previousUntil').replace('{time}', until));
  });

  it('deletes only after confirmation; a refused delete keeps the endpoint and says why', async () => {
    const source = fakeSource({ deleteWebhook: vi.fn(async () => { throw apiError(403, 'scope_required'); }) });
    const ui = await mount(source);
    const row = () => ui.q(`[data-webhook-id="${HOOK.webhook_id}"]`);
    await ui.click('[data-action="webhook-delete"]', row());
    await ui.click('[data-action="webhook-delete-confirm"]', row());
    expect(row().querySelector('[data-developer="problem"]')?.textContent).toBe(en('developer.problem.forbidden'));

    const ok = fakeSource();
    await act(async () => root?.unmount());
    host?.remove();
    const ui2 = await mount(ok);
    await ui2.click('[data-action="webhook-delete"]');
    await ui2.click('[data-action="webhook-delete-confirm"]');
    expect(ok.deleteWebhook).toHaveBeenCalledWith(HOOK.webhook_id);
    expect(ui2.el.querySelector('[data-webhook-id]')).toBeNull();
    expect(ui2.el.querySelector('[data-developer="no-webhooks"]')).not.toBeNull();
  });

  it('the delivery log shows state, attempts, HTTP status and error code; only finished deliveries can be sent again', async () => {
    const source = fakeSource();
    const ui = await mount(source);
    await ui.click('[data-action="webhook-log"]');
    expect(source.deliveries).toHaveBeenCalledWith(HOOK.webhook_id, expect.anything());
    const log = ui.q('[data-developer="deliveries"]');
    const rows = [...log.querySelectorAll('tbody tr')];
    expect(rows.map((r) => r.getAttribute('data-status'))).toEqual(['delivered', 'failed', 'dead', 'skipped', 'pending']);
    const cells = (i: number) => [...must(rows[i], 'row').querySelectorAll('td')].map((c) => c.textContent);
    expect(cells(1).slice(0, 5)).toEqual(['message.received', en('developer.deliveries.state.failed'), '3', '503', 'http_status']);
    expect(cells(3)[4]).toBe('scope_revoked');
    const replayable = rows.filter((r) => r.querySelector('[data-action="delivery-replay"]')).map((r) => r.getAttribute('data-status'));
    expect(replayable).toEqual(['delivered', 'dead', 'skipped']);
    // Never a payload: the log has no event body column and shows no event ID.
    expect(log.textContent).not.toContain(D_OK.event_id);

    await ui.click('[data-action="delivery-replay"]', must(rows[2], 'row'));
    expect(source.replay).toHaveBeenCalledWith(HOOK.webhook_id, D_DEAD.delivery_id);
    expect(ui.q(`[data-delivery-id="${D_DEAD.delivery_id}"]`).getAttribute('data-status')).toBe('pending');
  });

  it('a replay conflict says the delivery is still in progress', async () => {
    const source = fakeSource({ replay: vi.fn(async () => { throw apiError(409, 'conflict'); }) });
    const ui = await mount(source);
    await ui.click('[data-action="webhook-log"]');
    await ui.click('[data-action="delivery-replay"]');
    expect(ui.q('[data-developer="deliveries"] [data-developer="problem"]').textContent).toBe(en('developer.problem.conflict'));
  });

  it('says when this server does not deliver webhooks', async () => {
    const source = fakeSource({ createWebhook: vi.fn(async () => { throw apiError(503, 'provider_unavailable'); }) });
    const ui = await mount(source);
    await ui.click('[data-action="webhook-new"]');
    await ui.type('#developer-webhook-url', 'https://hooks.example.test/x');
    await ui.check('input[name="webhook-event"][value="box.updated"]');
    await ui.submit('[data-developer="webhook-form"]');
    expect(ui.q('[data-developer="webhook-form"] [data-developer="problem"]').textContent).toBe(en('developer.problem.unavailable'));
  });
});

describe('developer strings (I-14)', () => {
  it('exist in English and Turkish for every scope, state and problem; the Turkish screen is Turkish', async () => {
    const keys = Object.keys(catalogues.en).filter((k) => k.startsWith('developer.') || k.startsWith('settings.developer.'));
    expect(keys.length).toBeGreaterThan(100);
    const same = new Set(['developer.none', 'developer.audience.mcp', 'developer.audience.rest']);
    for (const k of keys) {
      expect(catalogues.tr[k], k).toBeTruthy();
      if (!same.has(k)) expect(catalogues.tr[k], k).not.toBe(catalogues.en[k]);
    }
    for (const s of [...AGENT_SCOPES, ...HIGH_RISK_SCOPES]) expect(catalogues.en[`developer.scope.${s}`], s).toBeTruthy();
    for (const s of ['pending', 'delivering', 'delivered', 'failed', 'dead', 'skipped']) expect(catalogues.en[`developer.deliveries.state.${s}`], s).toBeTruthy();
    const ui = await mount(fakeSource(), 'tr');
    expect(ui.q('#developer-tokens-title').textContent).toBe(catalogues.tr['developer.tokens.title']);
    await ui.click('[data-action="grant-new"]');
    expect(ui.q('[data-developer="high-risk"]').textContent).toContain('onayınızı bekler');
  });
});

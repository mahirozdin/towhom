// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P15.06 acceptance — plan and credit UI (E14 managed AI plan, E18 billing limits; docs/product/commercial-model.md,
// contracts/openapi.yaml `Entitlements`/`CreditBalance`). Expected behaviour comes from those documents:
//   * the panel shows only what the backend computed (`GET /v1/entitlements`; `GET /v1/credits` only on a plan with
//     managed AI credits) — nothing in the client grants a plan or credits;
//   * limits against what is in use; over the hard limit after a downgrade: the user picks which mailboxes stay active,
//     the others stop syncing after a grace period, nothing is deleted, disconnect/export stay possible; a soft cap
//     never blocks;
//   * a payment being retried keeps the plan in force (grace); proposal values are marked provisional;
//   * top-ups are only an explicit purchase; an empty balance says managed requests stop and BYOK keeps working;
//   * classification is included on every plan; every string exists in English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlanPanel } from '../src/features/plan/PlanPanel';
import { buildPlanView, createPlanSource, limitView, type PlanSource } from '../src/features/plan/planPanel';
import type { CreditBalance, Entitlements } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ent = (over: Partial<Entitlements> = {}): Entitlements => ({
  organization_id: '01900000-0000-7000-8000-000000000001', plan: 'free', status: 'active', source: 'default', config_version: 1,
  provisional: true, classification: true, mailboxes: { unlimited: false, max: 2 }, custom_smart_boxes: { unlimited: false, max: 3 },
  byok_ai: true, managed_ai_credits: false, api_tier: 'low', ...over,
});
const AI = ent({
  plan: 'ai', source: 'subscription', mailboxes: { unlimited: true, soft_cap: 20 }, custom_smart_boxes: { unlimited: true },
  managed_ai_credits: true, api_tier: 'high', ai_trial_days: 7,
});

const fakeSource = (e: Entitlements | Error, c: CreditBalance | Error = { available: 0, reserved: 0 }) => {
  const source = {
    entitlements: vi.fn(() => (e instanceof Error ? Promise.reject(e) : Promise.resolve(e))),
    credits: vi.fn(() => (c instanceof Error ? Promise.reject(c) : Promise.resolve(c))),
  } satisfies PlanSource;
  return source;
};

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render(source: PlanSource, props: { mailboxCount?: number; customBoxCount?: number } = {}, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<I18nProvider locale={locale}><PlanPanel source={source} classification ai {...props} /></I18nProvider>);
  });
  await act(async () => {});
  return host;
}

const text = (el: Element | null) => el?.textContent ?? '';

describe('plan view model', () => {
  it('reads limits against usage: hard limit, over, full, soft cap, unlimited', () => {
    expect(limitView({ unlimited: false, max: 2 }, 3)).toEqual({ used: 3, max: 2, softCap: null, over: true, full: false });
    expect(limitView({ unlimited: false, max: 2 }, 2)).toMatchObject({ over: false, full: true });
    expect(limitView({ unlimited: false, max: 2 }, null)).toMatchObject({ used: null, over: false, full: false });
    expect(limitView({ unlimited: true, soft_cap: 20 }, 25)).toEqual({ used: 25, max: null, softCap: 20, over: false, full: false });
    expect(limitView({ unlimited: true }, 0)).toEqual({ used: 0, max: null, softCap: null, over: false, full: false });
    // A malformed count is treated as unknown, never as a limit.
    expect(limitView({ unlimited: false, max: -1 }, 5)).toMatchObject({ max: null, over: false });
  });

  it('shows credits only on a managed-credit plan, and the trial length', () => {
    expect(buildPlanView(ent(), { available: 50, reserved: 0 }).credits).toBeNull();
    const v = buildPlanView(AI, { available: 380, reserved: 20 }, { mailboxes: 4 });
    expect(v).toMatchObject({ plan: 'ai', isDefault: false, managedCredits: true, credits: { available: 380, reserved: 20 }, trialDays: 7, classification: true });
    expect(buildPlanView(ent({ status: 'grace', source: 'subscription', plan: 'pro' }), null).grace).toBe(true);
  });

  it('the production source asks the backend in the given organization', async () => {
    const api = { getEntitlements: vi.fn(async () => AI), getCredits: vi.fn(async () => ({ available: 1, reserved: 0 })) };
    const s = createPlanSource(api, 'org-1');
    await s.entitlements();
    await s.credits();
    expect(api.getEntitlements).toHaveBeenCalledWith({ organizationId: 'org-1' });
    expect(api.getCredits).toHaveBeenCalledWith({ organizationId: 'org-1' });
  });
});

describe('PlanPanel', () => {
  it('Free plan: limits, provisional note, classification included, no credit request', async () => {
    const s = fakeSource(ent());
    const el = await render(s, { mailboxCount: 1, customBoxCount: 3 });
    expect(text(el.querySelector('[data-plan="free"]'))).toBe('Current plan: Free');
    expect(text(el.querySelector('[data-limit="mailboxes"]'))).toBe('1 of 2');
    expect(text(el.querySelector('[data-limit="custom_boxes"]'))).toBe('3 of 3');
    expect(el.querySelector('[data-notice="provisional"]')).not.toBeNull();
    expect(el.textContent).toContain('Included on every plan');
    expect(text(el.querySelector('[data-credits]'))).toBe('Not included in this plan');
    expect(s.credits).not.toHaveBeenCalled();
    expect(el.querySelector('[data-notice="over_limit"]')).toBeNull();
    expect(el.querySelector('[data-notice="top_up"]')).toBeNull();
  });

  it('over the mailbox limit after a downgrade: pick, grace, nothing deleted, disconnect/export possible', async () => {
    const el = await render(fakeSource(ent()), { mailboxCount: 5 });
    const notice = el.querySelector('[data-notice="over_limit"]');
    expect(notice?.getAttribute('role')).toBe('alert');
    expect(text(notice)).toContain('You have 5 mailboxes connected, but your plan includes 2.');
    expect(text(notice)).toContain('Choose which mailboxes stay active');
    expect(text(notice)).toContain('stop syncing after a grace period');
    expect(text(notice)).toContain('Nothing is deleted');
    expect(text(notice)).toContain('disconnect or export');
  });

  it('at the limit says connecting another needs a larger plan; a soft cap never warns', async () => {
    let el = await render(fakeSource(ent()), { mailboxCount: 2 });
    expect(el.querySelector('[data-notice="full"]')).not.toBeNull();
    act(() => root?.unmount());
    el = await render(fakeSource(AI, { available: 10, reserved: 0 }), { mailboxCount: 25 });
    expect(text(el.querySelector('[data-limit="mailboxes"]'))).toBe('25 (no limit, fair use up to 20)');
    expect(el.querySelector('[data-notice="over_limit"]')).toBeNull();
    expect(el.querySelector('[data-notice="full"]')).toBeNull();
  });

  it('AI plan: credits from the backend, explicit top-ups, trial length; an empty balance stops managed requests only', async () => {
    const s = fakeSource(AI, { available: 380, reserved: 20 });
    let el = await render(s);
    expect(text(el.querySelector('[data-credits="managed"]'))).toBe('380 available, 20 held by requests in progress');
    expect(text(el.querySelector('[data-notice="top_up"]'))).toContain('only added when you buy a top-up yourself');
    expect(text(el.querySelector('[data-notice="trial"]'))).toBe('This plan has a 7-day trial.');
    expect(el.querySelector('[data-notice="no_credits"]')).toBeNull();
    act(() => root?.unmount());
    el = await render(fakeSource(AI, { available: 0, reserved: 0 }));
    expect(text(el.querySelector('[data-notice="no_credits"]'))).toContain('your own AI key still works');
  });

  it('grace: a payment being retried keeps the plan in force', async () => {
    const el = await render(fakeSource(ent({ plan: 'pro', status: 'grace', source: 'subscription', mailboxes: { unlimited: true, soft_cap: 20 } })));
    expect(text(el.querySelector('[data-notice="grace"]'))).toContain('Your plan stays in force');
    expect(text(el.querySelector('[data-plan="pro"]'))).toBe('Current plan: Pro');
  });

  it('an operator plan ID is shown as sent; a failed credit read keeps the plan visible', async () => {
    const el = await render(fakeSource({ ...AI, plan: 'team-eu' }, new Error('down')));
    expect(text(el.querySelector('[data-plan="team-eu"]'))).toBe('Current plan: team-eu');
    expect(text(el.querySelector('[data-credits]'))).toBe('Could not load your credits.');
  });

  it('a failed plan read offers a retry', async () => {
    const s = fakeSource(new Error('down'));
    const el = await render(s);
    expect(text(el.querySelector('[role="alert"]'))).toBe('Could not load your plan.');
    s.entitlements.mockImplementation(() => Promise.resolve(ent()));
    await act(async () => el.querySelector('button')?.click());
    await act(async () => {});
    expect(el.querySelector('[data-plan="free"]')).not.toBeNull();
  });

  it('Turkish', async () => {
    const el = await render(fakeSource(ent()), { mailboxCount: 3 }, 'tr');
    expect(text(el.querySelector('[data-plan="free"]'))).toBe('Geçerli plan: Ücretsiz');
    expect(text(el.querySelector('[data-notice="over_limit"]'))).toContain('Hiçbir şey silinmez');
  });
});

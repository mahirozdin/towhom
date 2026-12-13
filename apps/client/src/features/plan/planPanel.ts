// SPDX-License-Identifier: AGPL-3.0-only
// Plan and credit view (P15.06, E14/E18; docs/product/commercial-model.md "Limits, trial and top-ups"). The client
// shows what the backend computed — `GET /v1/entitlements` and, on a plan with managed AI credits, `GET /v1/credits`
// — and never decides access itself: nothing here can grant a plan, credits or a mailbox. Numbers that are [TBD]
// (credit amounts, top-up sizes, grace length) are never shown as if they were known; proposal values are marked.
import type { ApiClient, CreditBalance, EntitlementLimit, Entitlements } from '../../generated/api';

/** The backend side of the plan panel. */
export type PlanApi = Pick<ApiClient, 'getEntitlements' | 'getCredits'>;

export interface PlanSource {
  entitlements(signal?: AbortSignal): Promise<Entitlements>;
  credits(signal?: AbortSignal): Promise<CreditBalance>;
}

/** Production source over the generated client (`organizationId` absent = the personal organization). */
export function createPlanSource(api: PlanApi, organizationId?: string): PlanSource {
  const org = organizationId === undefined ? {} : { organizationId };
  const sig = (signal?: AbortSignal) => (signal ? { signal } : {});
  return {
    entitlements: (signal) => api.getEntitlements({ ...org, ...sig(signal) }),
    credits: (signal) => api.getCredits({ ...org, ...sig(signal) }),
  };
}

/** One count limit as the panel shows it. */
export interface LimitView {
  /** In use now; null = not known on this screen. */
  used: number | null;
  /** Hard limit; null = no plan limit. */
  max: number | null;
  /** Fair-use soft cap (never blocks); null = none. */
  softCap: number | null;
  /** More in use than the hard limit (after a downgrade): some stop syncing after a grace period. */
  over: boolean;
  /** Exactly at the hard limit: connecting another one needs a larger plan. */
  full: boolean;
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

export function limitView(limit: EntitlementLimit | undefined, used: number | null): LimitView {
  const max = limit && limit.unlimited !== true ? count(limit.max) : null;
  const softCap = limit ? count(limit.soft_cap) : null;
  const n = count(used);
  return { used: n, max, softCap, over: max !== null && n !== null && n > max, full: max !== null && n !== null && n === max };
}

/** Known plan IDs have localized names; any other ID (an operator's plan) is shown as the backend sent it. */
export const KNOWN_PLANS = ['free', 'pro', 'ai'] as const;
export type KnownPlan = (typeof KNOWN_PLANS)[number];
export const knownPlan = (id: string): KnownPlan | null => ((KNOWN_PLANS as readonly string[]).includes(id) ? (id as KnownPlan) : null);

export interface PlanView {
  plan: string;
  /** Payment being retried: the plan stays in force for now. */
  grace: boolean;
  /** No subscription: the instance's default plan. */
  isDefault: boolean;
  /** The plan values are proposals awaiting confirmation. */
  provisional: boolean;
  mailboxes: LimitView;
  customBoxes: LimitView;
  byok: boolean;
  /** Built-in classification: always on, on every plan. */
  classification: true;
  /** Managed AI credits; null when the plan has none. */
  credits: { available: number; reserved: number } | null;
  /** The plan includes managed AI credits (top-ups are an explicit purchase). */
  managedCredits: boolean;
  /** Length of the plan's AI trial in days; null = none. */
  trialDays: number | null;
}

export function buildPlanView(e: Entitlements, credits: CreditBalance | null, usage: { mailboxes?: number; customBoxes?: number } = {}): PlanView {
  const managed = e.managed_ai_credits === true;
  return {
    plan: typeof e.plan === 'string' ? e.plan : '',
    grace: e.status === 'grace',
    isDefault: e.source === 'default',
    provisional: e.provisional === true,
    mailboxes: limitView(e.mailboxes, usage.mailboxes ?? null),
    customBoxes: limitView(e.custom_smart_boxes, usage.customBoxes ?? null),
    byok: e.byok_ai === true,
    classification: true,
    credits: managed && credits ? { available: count(credits.available) ?? 0, reserved: count(credits.reserved) ?? 0 } : null,
    managedCredits: managed,
    trialDays: count(e.ai_trial_days) || null,
  };
}

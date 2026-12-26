// SPDX-License-Identifier: AGPL-3.0-only
// Settings sources and outcomes (P12.05, UX-12; docs/product/ux.md). Everything here goes through the backend
// (I-03): disconnecting a mailbox is `DELETE /v1/accounts/{account_id}` (the §9.2 cascade, step-up protected), the AI
// choice is `GET`/`PUT /v1/ai/consent`, the model list `GET /v1/models`. The notification preview choice is a backend
// consent (`notification_previews`, P10.08: newest record wins, default not granted) behind `GET`/`PUT
// /v1/me/notification-previews` (P10.13): `createNotificationPreviewSource` in src/sync/push.ts is the production
// NotificationPreviewSource; without one the setting says the server does not offer it. The product telemetry
// choice (P17.15) is a backend consent too (`product_telemetry`, default off) behind `GET`/`PUT
// /v1/telemetry/consent`; this client sends no telemetry event of its own.
import type { AccountDisconnected, ApiClient, Backfill } from '../../generated/api';
import { type OfflineScope, scopeCutoff } from '../../store/offlineScope';

export type DisconnectApi = Pick<ApiClient, 'disconnectAccount'>;

/** Disconnects one mailbox account at the backend; resolves to what the cascade removed. */
export type AccountDisconnector = (accountId: string) => Promise<AccountDisconnected>;

export interface SettingsApiOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function createAccountDisconnector(api: DisconnectApi, o: SettingsApiOptions = {}): AccountDisconnector {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return (accountId) => api.disconnectAccount({
    accountId,
    idempotencyKey: newKey(),
    ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }),
  });
}

/** P22.07: asks the server for the history of a wider offline window. */
export type HistoryChooser = (accountId: string, scope: OfflineScope) => Promise<Backfill | null>;

/** The backfill plan for an offline window: recent mail back to its cutoff; all mail = the full archive. */
export function backfillPlanFor(scope: OfflineScope, now: Date): { recent_since: string; full_archive: boolean } {
  return { recent_since: scopeCutoff(scope, now) ?? (scopeCutoff(30, now) as string), full_archive: scope === 'full' };
}

/** `PUT /v1/accounts/{id}/backfill`. Null = this member may read the mailbox but not decide what the server fetches. */
export function createHistoryChooser(api: Pick<ApiClient, 'setBackfillPlan'>, o: SettingsApiOptions & { now?: () => Date } = {}): HistoryChooser {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return (accountId, scope) => api.setBackfillPlan({
    accountId, idempotencyKey: newKey(), ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }),
    body: backfillPlanFor(scope, o.now?.() ?? new Date()),
  }).catch((e: unknown) => {
    if ((e as { code?: unknown } | null)?.code === 'scope_required') return null;
    throw e;
  });
}

/** How a disconnect ended, as the Settings screen tells it. */
export type DisconnectOutcome = 'disconnected' | 'step_up' | 'not_allowed' | 'failed';

/**
 * The outcome of a disconnect answer. `not_found` means the backend no longer holds the account for this member
 * (already disconnected, also by a repeat): the mailbox is gone either way, so it counts as disconnected.
 */
export function disconnectOutcome(e: unknown): DisconnectOutcome {
  // The generated client's ApiError carries the typed code; anything without one (network, abort) is a failure.
  switch ((e as { code?: unknown } | null)?.code) {
    case 'not_found': return 'disconnected';
    case 'step_up_required': return 'step_up';
    case 'scope_required': return 'not_allowed';
    default: return 'failed';
  }
}

/** The member's notification preview consent at the backend (sender and subject on the lock screen). */
export interface NotificationPreviewSource {
  /** Whether previews are allowed now (default false). */
  get(signal?: AbortSignal): Promise<boolean>;
  /** Records the member's choice; resolves to the choice the backend now holds. */
  set(allowed: boolean): Promise<boolean>;
}

export type TelemetryConsentApi = Pick<ApiClient, 'getTelemetryConsent' | 'setTelemetryConsent'>;

/** The member's product telemetry choice at the backend (opt-in aggregate usage counts; default off). */
export interface TelemetryConsentSource {
  /** Whether the member opted in now (default false). */
  get(signal?: AbortSignal): Promise<boolean>;
  /** Records the member's choice; resolves to the choice the backend now holds. */
  set(optedIn: boolean): Promise<boolean>;
}

export function createTelemetryConsentSource(api: TelemetryConsentApi, o: SettingsApiOptions = {}): TelemetryConsentSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  return {
    get: (signal) => api.getTelemetryConsent({ ...org, ...(signal ? { signal } : {}) }).then((c) => c.opted_in === true),
    set: (optedIn) => api.setTelemetryConsent({ idempotencyKey: newKey(), ...org, body: { opted_in: optedIn } })
      .then((c) => c.opted_in === true),
  };
}

// SPDX-License-Identifier: AGPL-3.0-only
// Production Screener decider (P10.06, UX-10; ADR-0019, I-03, I-07): an allow / deny goes through the generated client
// to the backend's `POST /v1/classifications/{message_id}/override` as the documented sender override
// (`screener_allow` / `screener_deny`, P10.01) — never to a provider. The answer's `screener` field is the choice the
// backend now holds for the sender (null when it holds none); the caller records exactly that in the local store
// (`recordScreenerChoice`). The override is view state: it moves, deletes and flags nothing at the provider.
import type { ApiClient } from '../generated/api';
import type { ScreenerChoice } from '../store/screener';

export type ScreenerApi = Pick<ApiClient, 'changeClassificationOverride'>;

/** Sends one Screener decision for the sender of a message; resolves to the backend's recorded choice. */
export type ScreenerDecider = (messageId: string, choice: ScreenerChoice) => Promise<ScreenerChoice | null>;

export interface ScreenerOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function createScreenerDecider(api: ScreenerApi, o: ScreenerOptions = {}): ScreenerDecider {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return async (messageId, choice) => {
    const answer = await api.changeClassificationOverride({
      messageId,
      idempotencyKey: newKey(),
      ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }),
      body: { kind: choice === 'allow' ? 'screener_allow' : 'screener_deny' },
    });
    return answer.screener ?? null;
  };
}

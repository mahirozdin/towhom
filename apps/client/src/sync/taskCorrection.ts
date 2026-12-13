// SPDX-License-Identifier: AGPL-3.0-only
// Production task corrector (P10.07, UX-08; ADR-0024, I-03, I-07): "Doesn't need action" in Action Required and "No
// reply needed" in Awaiting Reply go through the generated client to the backend's
// `POST /v1/classifications/{message_id}/override` as the per-message `task_correction` override — never to a provider.
// The answer is the user's priority of the message now (decision + reason codes); the caller records exactly that in
// the local store (`recordPriority`), so the message leaves only that view and keeps its importance. The backend
// announces the change on the account's feed (`priority.updated`), so the user's other devices follow.
import type { ApiClient } from '../generated/api';
import type { CorrectableTask, ImportanceDecision } from '../store/importance';

export type TaskCorrectionApi = Pick<ApiClient, 'changeClassificationOverride'>;

/** The user's priority of the message after the correction, as the backend answered it. */
export interface CorrectedPriority {
  decision: ImportanceDecision;
  reasons: string[];
}

/** Sends one task correction for a message; resolves to the backend's answer. */
export type TaskCorrector = (messageId: string, task: CorrectableTask) => Promise<CorrectedPriority>;

export interface TaskCorrectionOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function createTaskCorrector(api: TaskCorrectionApi, o: TaskCorrectionOptions = {}): TaskCorrector {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return async (messageId, task) => {
    const answer = await api.changeClassificationOverride({
      messageId,
      idempotencyKey: newKey(),
      ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }),
      body: { kind: 'task_correction', tasks: [task] },
    });
    return { decision: answer.decision, reasons: answer.reasons };
  };
}

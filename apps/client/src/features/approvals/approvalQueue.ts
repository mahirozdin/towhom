// SPDX-License-Identifier: AGPL-3.0-only
// Approval queue (P14.03, UX-16; blueprint §12.2, ADR-0011, I-08): the human approval point of the draft-only MVP.
// An agent never sends on a scope alone: it asks for an approval bound to the exact draft (payload hash, account,
// recipients, action, expiry) and sends only after the member approved it here.
//   - `GET /v1/approvals` lists the approvals of the accounts the member can send from (pending first);
//   - `GET /v1/approvals/{id}` is the exact preview: the backend reads the draft from the provider and checks it
//     against the bound hash, so what is shown is exactly what would be sent (a changed draft is 409 = `changed`);
//   - `POST /v1/approvals/{id}/decide` names the payload hash of the preview the member saw: approving something
//     other than what was shown is refused by the backend.
// Nothing here is stored on the device; the preview content lives only in the component state while it is open.
import type { ApiClient, Approval, ApprovalPreview, ApprovalVerdict } from '../../generated/api';

export type ApprovalsApi = Pick<ApiClient, 'listApprovals' | 'getApproval' | 'decideApproval'>;

export interface ApprovalsSource {
  /** The member's queue: pending first, then the newest decided ones. */
  list(signal?: AbortSignal): Promise<Approval[]>;
  /** The exact content an approval is bound to, verified by the backend. */
  preview(approvalId: string, signal?: AbortSignal): Promise<ApprovalPreview>;
  /** Approves or denies; `payloadHash` is the hash of the preview the member saw. */
  decide(approvalId: string, verdict: ApprovalVerdict, payloadHash: string): Promise<Approval>;
}

export interface ApprovalsSourceOptions {
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function createApprovalsSource(api: ApprovalsApi, o: ApprovalsSourceOptions = {}): ApprovalsSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return {
    list: async (signal) => {
      const r = await api.listApprovals(signal ? { signal } : {});
      if (!Array.isArray(r?.approvals)) throw new Error('malformed approval list');
      return r.approvals;
    },
    preview: (approvalId, signal) => api.getApproval(signal ? { approvalId, signal } : { approvalId }),
    decide: (approvalId, verdict, payloadHash) => api.decideApproval({
      approvalId,
      idempotencyKey: newKey(),
      body: { decision: verdict, payload_hash: payloadHash },
    }),
  };
}

/** Why a preview or decision failed, as the queue explains it. */
export type ApprovalProblem =
  /** The draft changed after the request (or the approval was decided, expired or used meanwhile): not approvable. */
  | 'changed'
  /** The approval is gone or no longer visible to the member. */
  | 'gone'
  /** The member may see the queue but not decide for this account. */
  | 'forbidden'
  /** Anything else (offline, server error): try again. */
  | 'failed';

export function approvalProblem(e: unknown): ApprovalProblem {
  switch ((e as { code?: unknown } | null)?.code) {
    case 'conflict': return 'changed';
    case 'not_found': return 'gone';
    case 'scope_required': return 'forbidden';
    default: return 'failed';
  }
}

/** Whether the member can still decide an approval (pending and not past its expiry at `nowMs`). */
export function isDecidable(a: Approval, nowMs: number): boolean {
  return a.status === 'pending' && Date.parse(a.expires_at) > nowMs;
}

/** The status the queue shows: a pending approval past its expiry is expired even before the next reload. */
export function shownStatus(a: Approval, nowMs: number): Approval['status'] {
  return a.status === 'pending' && !isDecidable(a, nowMs) ? 'expired' : a.status;
}

/** How many of them wait for the member. */
export const waitingCount = (list: readonly Approval[], nowMs: number): number => list.filter((a) => isDecidable(a, nowMs)).length;

// SPDX-License-Identifier: AGPL-3.0-only
// Provider draft autosave (P12.01, UX-04 "drafts auto-saved to the provider where possible", ADR-0004, ADR-0006,
// docs/architecture/sync.md). The composer saves the sealed local draft after the user stops typing; when it is given
// the backend's draft endpoints and the device is online it then saves the same content to the provider's Drafts
// through the backend (I-03: never to the provider directly). Offline, the local draft is the only copy and the queued
// send (sync/drafts.ts) brings the provider copy up to date later.
//   * The first save creates the provider draft under the local draft ID; later saves update it from the revision this
//     composer last saw. A create that finds the draft already at the backend (a reopened draft) continues from the
//     backend's revision.
//   * An update refused as stale means the draft changed elsewhere (another device): autosave stops and reports
//     `conflict`, it never overwrites that copy (sync-send rule: draft conflicts keep both and ask). A draft held by a
//     send reports `held`.
//   * Network failures and retryable errors report `failed`; the next edit tries again. Nothing here sends (I-08).
import { ApiError, type ApiClient, type DraftContent } from '../generated/api';
import type { DraftInput } from '../store/drafts';

export type AutosaveApi = Pick<ApiClient, 'createDraft' | 'getDraft' | 'updateDraft'>;

/** Idle time after the last edit before the composer autosaves. */
export const AUTOSAVE_DELAY_MS = 2000;

export type AutosaveOutcome = 'saved' | 'offline' | 'conflict' | 'held' | 'failed';

export interface AutosaveResult {
  outcome: AutosaveOutcome;
  /** The provider draft revision this composer knows after the attempt (null = none yet). */
  revision: number | null;
}

export interface AutosaveOptions {
  organizationId?: string;
  /** Whether the device is online (default: navigator.onLine, true when unknown). */
  online?: boolean;
  /** Idempotency key source (default crypto.randomUUID). */
  newKey?: () => string;
}

function content(d: DraftInput): DraftContent {
  return { to: d.to, cc: d.cc, ...(d.bcc?.length ? { bcc: d.bcc } : {}), subject: d.subject, body_text: d.body };
}

/** P12.18: the original a reply or forward names (omitted for a new conversation, as older backends expect). */
function original(d: DraftInput): { original_message_id?: string } {
  return d.originalMessageId ? { original_message_id: d.originalMessageId } : {};
}

function conflict(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.code === 'conflict';
}

function isOnline(o: AutosaveOptions): boolean {
  if (typeof o.online === 'boolean') return o.online;
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/**
 * Saves `draft` (already checked and composed) to the provider's Drafts, starting from `revision` (the last revision
 * this composer saw, null before the first provider save).
 */
export async function autosaveProviderDraft(
  api: AutosaveApi,
  draft: DraftInput,
  revision: number | null,
  o: AutosaveOptions = {},
): Promise<AutosaveResult> {
  if (!isOnline(o)) return { outcome: 'offline', revision };
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  const key = () => `autosave-${draft.draftId}-${(o.newKey ?? (() => crypto.randomUUID()))()}`;
  const update = async (base: number): Promise<AutosaveResult> => {
    const updated = await api.updateDraft({
      ...org, draftId: draft.draftId, idempotencyKey: key(), body: { base_revision: base, content: content(draft), ...original(draft) },
    });
    return { outcome: 'saved', revision: updated.revision };
  };
  try {
    if (revision === null) {
      try {
        const created = await api.createDraft({
          ...org, idempotencyKey: key(),
          body: { draft_id: draft.draftId, account_id: draft.accountId, content: content(draft), ...original(draft) },
        });
        return { outcome: 'saved', revision: created.revision };
      } catch (e) {
        if (!conflict(e)) throw e;
      }
      const existing = await api.getDraft({ ...org, draftId: draft.draftId });
      if (existing.held) return { outcome: 'held', revision: existing.revision };
      return await update(existing.revision);
    }
    try {
      return await update(revision);
    } catch (e) {
      if (!conflict(e)) throw e;
      const existing = await api.getDraft({ ...org, draftId: draft.draftId });
      return { outcome: existing.held ? 'held' : 'conflict', revision };
    }
  } catch {
    return { outcome: 'failed', revision };
  }
}

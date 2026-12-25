// SPDX-License-Identifier: AGPL-3.0-only
// What was not sent, and why (P21.06, P22.03; docs/product/ux.md "What becomes of a send").
import type { MessageKey } from '../../i18n';
import type { LocalDraft } from '../../store/drafts';

/** Not sent, or nobody knows of whether it was: it stays in the list "Not sent" until the user acts. */
export const isNotSent = (d: Pick<LocalDraft, 'status'>): boolean => d.status === 'failed' || d.status === 'unknown';

const REASONS: Readonly<Record<string, MessageKey>> = {
  draft_changed: 'mail.outgoing.reason.draftChanged',
  conflict: 'mail.outgoing.reason.draftChanged',
  plan_downgraded: 'mail.outgoing.reason.planDowngraded',
  credentials_revoked: 'mail.outgoing.reason.signIn',
  unauthorized: 'mail.outgoing.reason.signIn',
  account_disconnected: 'mail.outgoing.reason.disconnected',
  permission_denied: 'mail.outgoing.reason.notAllowed',
  scope_required: 'mail.outgoing.reason.notAllowed',
  message_too_large: 'mail.outgoing.reason.tooLarge',
  too_large: 'mail.outgoing.reason.tooLarge',
  transient: 'mail.outgoing.reason.unreachable',
  rate_limited: 'mail.outgoing.reason.unreachable',
  not_found: 'mail.outgoing.reason.notFound',
};

export function sendFailure(code: string | null | undefined): MessageKey {
  return REASONS[code ?? ''] ?? 'mail.outgoing.reason.refused';
}

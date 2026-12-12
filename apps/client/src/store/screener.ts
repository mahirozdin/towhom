// SPDX-License-Identifier: AGPL-3.0-only
// Screener (P10.06, UX-10; docs/product/ux.md, docs/product/smart-boxes.md, ADR-0019) on the local store.
//   - Default off. The switch is the sealed setting `screener` = { enabled, since }: `since` is the moment it was
//     switched on (kept while it stays on).
//   - When on, a message waits in the Screener view when its From sender is new to the user: no Screener choice for the
//     sender, no mail from the sender received before `since`, and the user never wrote to them (a To/Cc/Bcc of a
//     message in a provider Sent folder). A message received since `since` whose sender is not known yet (snapshot and
//     change sync carry no From; the envelope comes later) waits too: unknown is not "known", so new mail never skips
//     the Screener before its sender is cached. Mail from before `since` without a sender is not screened.
//   - Allow / deny is a per-user sender decision (the backend override `screener_allow` / `screener_deny`, P10.01);
//     the store records the backend's answer in `screener_senders` by the sender's keyed address hash (the same
//     `correspondents.addr_key` as the contacts explorer: one sender across mailboxes and letter case, no address in
//     plain text). Denied senders' mail is listed in "Screened out"; nothing is deleted.
//   - Waiting and denied mail is kept out of Important, Needs review and All Inbox while the Screener is on. Off, the
//     Screener changes no view.
//   - Every Screener query is read-only; nothing here moves, deletes or flags mail at the provider (I-07).
export const SCREENER_SETTING = 'screener';
export const SCREENER_CHOICES = ['allow', 'deny'] as const;
export type ScreenerChoice = (typeof SCREENER_CHOICES)[number];

export interface ScreenerSetting {
  enabled: boolean;
  /** When the Screener was switched on (ISO 8601); null while off. */
  since: string | null;
}

export const SCREENER_OFF: ScreenerSetting = { enabled: false, since: null };

export class ScreenerError extends Error {
  constructor(detail: string) {
    super(`screener: ${detail}`);
    this.name = 'ScreenerError';
  }
}

export function isScreenerChoice(v: unknown): v is ScreenerChoice {
  return typeof v === 'string' && (SCREENER_CHOICES as readonly string[]).includes(v);
}

/** A stored setting as the store reads it: anything unreadable is "off" (the default). */
export function screenerSetting(v: unknown): ScreenerSetting {
  if (typeof v !== 'object' || v === null) return SCREENER_OFF;
  const { enabled, since } = v as Partial<ScreenerSetting>;
  return enabled === true && typeof since === 'string' && since !== '' ? { enabled: true, since } : SCREENER_OFF;
}

// SQL pieces over `messages m` (localStore.ts). The sender of a message is its `from` correspondent.
const CHOICE = (s: string) => `(SELECT d.choice FROM screener_senders d JOIN correspondents k ON k.addr_key = d.addr_key WHERE k.id = ${s}.correspondent)`;

/** The message waits in the Screener (bindings: `since`, `since` — see {@link screenerWaitingBind}). */
export const SCREENER_WAITING = `(EXISTS (SELECT 1 FROM message_correspondents s WHERE s.message = m.id AND s.role = 'from'
  AND ${CHOICE('s')} IS NULL
  AND NOT EXISTS (SELECT 1 FROM message_correspondents e JOIN messages em ON em.id = e.message
    WHERE e.correspondent = s.correspondent AND e.role = 'from' AND em.received_at < ?)
  AND NOT EXISTS (SELECT 1 FROM message_correspondents w JOIN message_locations wl ON wl.message = w.message
    JOIN folders wf ON wf.folder_id = wl.folder_id
    WHERE w.correspondent = s.correspondent AND w.role IN ('to', 'cc', 'bcc') AND wf.role = 'sent'))
  OR (NOT EXISTS (SELECT 1 FROM message_correspondents u WHERE u.message = m.id AND u.role = 'from')
    AND m.received_at >= ?))`;

/** The bindings of {@link SCREENER_WAITING}. */
export function screenerWaitingBind(since: string): string[] {
  return [since, since];
}

/** The message's sender was screened out (no binding). */
export const SCREENER_DENIED = `EXISTS (SELECT 1 FROM message_correspondents s WHERE s.message = m.id AND s.role = 'from'
  AND ${CHOICE('s')} = 'deny')`;

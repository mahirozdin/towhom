// SPDX-License-Identifier: AGPL-3.0-only
// Which mailbox a new message is sent from (P21.07; the default sender: P22.07). An answer always goes from the mailbox of
// the message it answers, so it never asks here.

/** Device setting: the mailbox new messages are sent from; no value = the one used last. */
export const DEFAULT_SENDER_SETTING = 'compose.default_account';
/** Device setting: the mailbox that sent last. */
export const LAST_SENDER_SETTING = 'compose.last_account';

export interface SenderCandidates {
  /** The mailbox of the folder or filter the user looks at. */
  place: string | null | undefined;
  /** The default chosen in Settings. */
  chosen: unknown;
  /** The mailbox of the open message. */
  open: string | null | undefined;
  last: unknown;
  /** The mailboxes that can send, in order; null = not read yet, so every candidate counts. */
  accounts: readonly string[] | null;
}

/** The first of them that is still a mailbox here, else the first mailbox. */
export function newMessageSender({ place, chosen, open, last, accounts }: SenderCandidates): string | null {
  return [place, chosen, open, last].find((id): id is string => typeof id === 'string' && (accounts?.includes(id) ?? true)) ?? accounts?.[0] ?? null;
}

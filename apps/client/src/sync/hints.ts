// SPDX-License-Identifier: AGPL-3.0-only
// What the mail runtimes noticed that a view beside the message list may care about (P21.18): the list's `refreshKey`
// moves with every envelope batch, so whatever costs the backend a request listens here instead.

/**
 * `sends`: a queued send was taken or its outcome became known · `accounts`: a mailbox came or went · `online`: a run
 * worked again after one that failed · `arrived`: new mail came into an inbox.
 */
export type MailHint = 'sends' | 'accounts' | 'online' | 'arrived';

export class MailHints {
  private readonly listeners = new Set<(hint: MailHint) => void>();

  readonly tell = (hint: MailHint): void => {
    for (const fn of [...this.listeners]) fn(hint);
  };

  /** Returns the unsubscribe function. */
  subscribe(fn: (hint: MailHint) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
// What the mail runtimes noticed that a view beside the message list may care about (P21.18): the list's `refreshKey`
// moves with every envelope batch, so whatever costs the backend a request listens here instead.

import type { FolderOpResult } from './userFolders';

/**
 * `sends`: a queued send was taken or its outcome became known · `accounts`: a mailbox came or went · `online`: a run
 * worked again after one that failed · `arrived`: new mail came into an inbox.
 */
export type MailHint = 'sends' | 'accounts' | 'online' | 'arrived';

class Listeners<T> {
  private readonly listeners = new Set<(said: T) => void>();

  readonly tell = (said: T): void => {
    for (const fn of [...this.listeners]) fn(said);
  };

  /** Returns the unsubscribe function. */
  subscribe(fn: (said: T) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
}

export class MailHints extends Listeners<MailHint> {}

/** What the server did with what the user did to their folders (P25.07). */
export class FolderResults extends Listeners<FolderOpResult> {}

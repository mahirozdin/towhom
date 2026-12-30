// SPDX-License-Identifier: AGPL-3.0-only
// The scan of the user's folders (P25.06, ADR-0037 measure 2): runs the filters over the mail on this device, `SCAN_CHUNK` messages
// at a time (`LocalStore.scanFolderChunk`), and lets the page and the store have their turn after each step, so a list asked for
// meanwhile waits for one step at most. Where it stands is in the store: a new session goes on from there. It talks to the store
// only, never to a server.
import type { MailStoreCaller } from '../store/mailbox';

/** Messages of one step. */
export const SCAN_CHUNK = 500;
/** While a scan runs, the lists hear of it at most this often. */
export const SCAN_SHOW_MS = 2000;

export interface FolderScannerOptions {
  store: MailStoreCaller;
  /** The folders hold other mail, or more of it was seen. */
  onChange?(): void;
}

export class FolderScanner {
  private scan: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  /** The scan in progress found something to do: a look that finds nothing is no scan. */
  private busy = false;

  constructor(private readonly o: FolderScannerOptions) {}

  /** Mail is being tested. */
  get running(): boolean {
    return this.busy;
  }

  /** Tests what is not tested yet; a call meanwhile makes sure that what came in between is too. Never rejects. */
  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.again = true;
    this.scan ??= (async () => {
      let shown = -Infinity;
      let toShow = false;
      const show = () => {
        toShow = false;
        shown = Date.now();
        if (!this.stopped) this.o.onChange?.();
      };
      while (this.again && !this.stopped) {
        this.again = false;
        // The store of an ended session, or a failing disk: the next call goes on where this one stood.
        const { more, scanned, changed } = await this.o.store.call('scanFolderChunk', SCAN_CHUNK).catch(() => ({ more: false, scanned: false, changed: false }));
        toShow ||= scanned || changed;
        if (toShow && more && Date.now() - shown >= SCAN_SHOW_MS) show();
        if (!more) continue;
        this.again = true;
        this.busy = true;
        await new Promise((res) => { setTimeout(res, 0); });
      }
      this.busy = false;
      this.scan = null; // in the turn of the last look at `again`; before the last word, so that it is one
      if (toShow) show();
    })();
    return this.scan;
  }

  /** Ends after the step on its way. */
  stop(): void {
    this.stopped = true;
  }
}

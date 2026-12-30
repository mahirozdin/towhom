// SPDX-License-Identifier: AGPL-3.0-only
// When the numbers of the sidebar are read again (P25.06, ADR-0037 measure 4). They cost one walk over the mail, and a fill or a scan
// changes them several times a second: then they are read at most every `COUNTS_EVERY_MS`, and once more after its end. What the
// user did, and any other change, is counted at once.
export const COUNTS_EVERY_MS = 2000;

export class CountReads {
  private last = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** `filling`: a fill or a scan runs. */
  constructor(private readonly read: () => void, private readonly filling: () => boolean) {}

  changed(byUser: boolean): void {
    const wait = byUser || !this.filling() ? 0 : this.last + COUNTS_EVERY_MS - Date.now();
    if (wait <= 0) this.now();
    else this.timer ??= setTimeout(() => this.now(), wait);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private now(): void {
    this.stop();
    this.last = Date.now();
    this.read();
  }
}

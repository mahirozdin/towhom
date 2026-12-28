// SPDX-License-Identifier: AGPL-3.0-only
// When the reminder requests go out (P21.18). One load at a time: a change during it is followed by one more, so what is
// shown is never older than the last change. Changes that do not concern reminders cause one only after a pause.
import type { MailStoreCaller } from '../../store/mailbox';
import type { ReminderView } from '../../sync/reminders';

/** The live reminders of the last answer, sealed in the store of the profile (P22.34): they hide and list also without a connection. */
export const REMINDERS_SETTING = 'reminders.live';

export class KeptReminders {
  /** What the store holds, as JSON; null until the server answered: from then on its answers count. */
  private kept: string | null = null;

  private count = 0;

  constructor(private readonly store: MailStoreCaller) {}

  /** How often the server took something from here: an answer that was asked for before that does not know it (P22.37). */
  get changes(): number {
    return this.count;
  }

  changed(): void {
    this.count++;
  }

  /** What an earlier session kept; null when there is nothing or the server answered first. */
  async earlier(): Promise<ReminderView[] | null> {
    const all = await this.store.call('getSetting', REMINDERS_SETTING).catch(() => null);
    return this.kept === null && Array.isArray(all) ? all as ReminderView[] : null;
  }

  keep(all: readonly ReminderView[]): void {
    const live = all.filter((r) => r.state === 'pending' || r.state === 'due');
    const json = JSON.stringify(live);
    if (json === this.kept) return;
    this.kept = json;
    void this.store.call('setSetting', REMINDERS_SETTING, live).catch(() => undefined);
  }
}

/** The lists are this old at most when something else in the app changes. */
export const REFRESH_PAUSE_MS = 5 * 60_000;
/** After a load that failed the next such change may try again sooner. */
export const RETRY_PAUSE_MS = 30_000;

export class ReminderLoads {
  private running: Promise<void> | null = null;
  private again = false;
  private notBefore = -Infinity;

  /** `read` loads and shows the lists; it resolves to whether that worked. */
  constructor(private readonly read: () => Promise<boolean>, private readonly now: () => Date) {}

  /** Something that concerns reminders changed. Settles once a load that began after this call ended. */
  load(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          const ok = await this.read();
          this.notBefore = this.now().getTime() + (ok ? REFRESH_PAUSE_MS : RETRY_PAUSE_MS);
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Something else changed, or the view opened: loads unless a load runs or the last one is recent. */
  refresh(): void {
    if (!this.running && this.now().getTime() >= this.notBefore) void this.load();
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
// When the reminder requests go out (P21.18). One load at a time: a change during it is followed by one more, so what is
// shown is never older than the last change. Changes that do not concern reminders cause one only after a pause.
import type { MailStoreCaller } from '../../store/mailbox';
import type { ReminderView } from '../../sync/reminders';

/** The live reminders of the last answer, sealed in the store of the profile (P22.34): they hide and list also without a connection. */
export const REMINDERS_SETTING = 'reminders.live';

/** `all` after the server answered changes with `answers`: a new reminder replaces the pending one of its kind on the same message. */
const withAnswers = (all: readonly ReminderView[], answers: readonly ReminderView[]): ReminderView[] => [
  ...all.filter((r) => !answers.some((a) => a.id === r.id
    || (a.state === 'pending' && r.state === 'pending' && r.kind === a.kind && r.messageId !== null && r.messageId === a.messageId))),
  ...answers,
];

export class KeptReminders {
  /** What the store holds, as JSON; null until this session wrote it. */
  private kept: string | null = null;

  private all: readonly ReminderView[] = [];
  /** The store was read, or the server answered: `all` is complete and may replace what the store holds. */
  private known = false;
  private opened: Promise<void> | null = null;
  private count = 0;

  constructor(private readonly store: MailStoreCaller) {}

  /** How often the server took something from here: an answer that was asked for before that does not know it (P22.37). */
  get changes(): number {
    return this.count;
  }

  /** The reminders as this device knows them now. */
  get current(): readonly ReminderView[] {
    return this.all;
  }

  /** What the server answered to changes made here; kept at once, because the lists may not be read again before the app ends (P22.41). */
  took(answers: readonly ReminderView[]): void {
    this.count++;
    this.all = withAnswers(this.all, answers);
    if (this.known) this.write();
  }

  /** Adds what an earlier session kept to `current`, under the changes made since; nothing once the server answered with its lists. */
  earlier(): Promise<void> {
    return (this.opened ??= this.open());
  }

  /** The lists of the server. */
  keep(all: readonly ReminderView[]): void {
    this.known = true;
    this.all = all;
    this.write();
  }

  private async open(): Promise<void> {
    const held = await this.store.call('getSetting', REMINDERS_SETTING).catch(() => null);
    if (this.known) return;
    this.known = true;
    this.all = withAnswers(Array.isArray(held) ? held as ReminderView[] : [], this.all);
    if (this.count > 0) this.write();
  }

  private write(): void {
    const live = this.all.filter((r) => r.state === 'pending' || r.state === 'due');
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

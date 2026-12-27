// SPDX-License-Identifier: AGPL-3.0-only
// Production reminders source (P12.04, UX-09; docs/product/ux.md, docs/architecture/sync.md#snooze-follow-up-and-working-hours,
// I-03, I-07): the client's only way to the backend's `/v1/reminders`, `/v1/me/working-hours`, `GET /v1/sends/scheduled`
// and the send cancel (`POST /v1/operations/{id}/cancel`), through the generated client. Snoozes and follow-ups are the
// user's view state on the backend: creating or cancelling one moves, deletes and flags nothing at the provider (I-07).
// Every mutation carries a fresh Idempotency-Key (one user action = one key); answers are mapped to plain view objects
// the feature code reads (it never imports the generated client, ARCH-FEATURE).
import type {
  ApiClient, Reminder, ScheduledSend, SendState, WorkingHours, WorkingHoursChange,
} from '../generated/api';
import { UnansweredError } from '../store/mailbox';
import { noAnswer } from './network';

export type RemindersApi = Pick<
  ApiClient,
  'listReminders' | 'createReminder' | 'cancelReminder' | 'listScheduledSends' | 'cancelOperation' | 'getWorkingHours' | 'setWorkingHours'
>;

export type ReminderKind = 'snooze' | 'followup';
export type ReminderState = 'pending' | 'due' | 'done' | 'cancelled';
export type FollowupReply = 'none' | 'replied' | 'uncertain';

/** One snooze or follow-up as the UI shows it. Exactly one of `messageId` and `threadId` is set. */
export interface ReminderView {
  id: string;
  kind: ReminderKind;
  accountId: string;
  messageId: string | null;
  threadId: string | null;
  /** ISO 8601 (UTC). */
  dueAt: string;
  state: ReminderState;
  /** Follow-ups only. */
  reply: FollowupReply | null;
  notified: boolean;
}

export interface ScheduledSendView {
  operationId: string;
  accountId: string;
  draftId: string;
  sendAt: string;
  state: SendState;
  resultCode: string | null;
  canCancel: boolean;
}

export interface WorkingHoursView {
  enabled: boolean;
  timeZone: string | null;
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  days: number[];
  startMinute: number | null;
  endMinute: number | null;
  insideNow: boolean;
}

export interface WorkingHoursInput {
  enabled: boolean;
  timeZone?: string;
  days?: number[];
  startMinute?: number;
  endMinute?: number;
}

export type ReminderTarget = { messageId: string } | { threadId: string };

/** What the reminders UI needs from the backend. */
export interface RemindersSource {
  list(): Promise<ReminderView[]>;
  create(kind: ReminderKind, accountId: string, target: ReminderTarget, dueAt: Date): Promise<ReminderView>;
  cancel(reminderId: string): Promise<ReminderView>;
  scheduledSends(): Promise<ScheduledSendView[]>;
  /** Cancels a scheduled send (the backend's atomic claim); resolves once the backend recorded it. */
  cancelSend(operationId: string): Promise<void>;
  workingHours(): Promise<WorkingHoursView>;
  setWorkingHours(input: WorkingHoursInput): Promise<WorkingHoursView>;
}

export interface RemindersOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function reminderView(r: Reminder): ReminderView {
  return {
    id: r.reminder_id,
    kind: r.kind,
    accountId: r.account_id,
    messageId: r.message_id ?? null,
    threadId: r.thread_id ?? null,
    dueAt: r.due_at,
    state: r.state,
    reply: r.reply ?? null,
    notified: r.notified,
  };
}

function sendView(s: ScheduledSend): ScheduledSendView {
  return {
    operationId: s.operation_id,
    accountId: s.account_id,
    draftId: s.draft_id,
    sendAt: s.send_at,
    state: s.send_state,
    resultCode: s.result_code ?? null,
    canCancel: s.can_cancel,
  };
}

function hoursView(w: WorkingHours): WorkingHoursView {
  return {
    enabled: w.enabled,
    timeZone: w.time_zone ?? null,
    days: [...w.days],
    startMinute: w.start_minute ?? null,
    endMinute: w.end_minute ?? null,
    insideNow: w.inside_now,
  };
}

/** What the user asked for and nothing answered, as the features know it (P22.34). */
const told = <T,>(request: Promise<T>): Promise<T> => request.catch((e: unknown) => {
  throw noAnswer(e) ? new UnansweredError() : e;
});

export function createRemindersSource(api: RemindersApi, o: RemindersOptions = {}): RemindersSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  return {
    async list() {
      return (await api.listReminders(org)).reminders.map(reminderView);
    },
    async create(kind, accountId, target, dueAt) {
      const r = await told(api.createReminder({
        ...org,
        idempotencyKey: newKey(),
        body: {
          kind,
          account_id: accountId,
          ...('messageId' in target ? { message_id: target.messageId } : { thread_id: target.threadId }),
          due_at: dueAt.toISOString(),
        },
      }));
      return reminderView(r);
    },
    async cancel(reminderId) {
      return reminderView(await told(api.cancelReminder({ ...org, reminderId, idempotencyKey: newKey() })));
    },
    async scheduledSends() {
      return (await api.listScheduledSends(org)).sends.map(sendView);
    },
    async cancelSend(operationId) {
      await told(api.cancelOperation({ ...org, operationId, idempotencyKey: newKey() }));
    },
    async workingHours() {
      return hoursView(await api.getWorkingHours(org));
    },
    async setWorkingHours(input) {
      const body: WorkingHoursChange = { enabled: input.enabled };
      if (input.enabled) {
        if (input.timeZone !== undefined) body.time_zone = input.timeZone;
        if (input.days !== undefined) body.days = input.days;
        if (input.startMinute !== undefined) body.start_minute = input.startMinute;
        if (input.endMinute !== undefined) body.end_minute = input.endMinute;
      }
      return hoursView(await api.setWorkingHours({ ...org, idempotencyKey: newKey(), body }));
    },
  };
}

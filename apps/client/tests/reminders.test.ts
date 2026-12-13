// SPDX-License-Identifier: AGPL-3.0-only
// P12.04 acceptance — reminder logic and the reminders source (UX-09). Expected values come from blueprint §3 ("Working
// hours affect only notification and send timing"), §8.5 (snooze is virtual `snoozed_until`; "When due, the message
// returns to the virtual view"), the follow-up rule ("a matching reply closes it; uncertain thread matches are shown as
// uncertain") and contracts/openapi.yaml (`/v1/reminders`, `/v1/me/working-hours`, `GET /v1/sends/scheduled`):
//   * working hours in their own time zone: inside/outside, the next start across a weekend and before the day starts;
//     Istanbul (UTC+3, no DST) and New York (DST) wall clocks;
//   * snooze presets start at the next working start (the coming Monday after a Friday), later today is +3 h;
//   * only a pending snooze whose time has not come hides its message or thread; follow-ups never hide anything;
//   * follow-up and scheduled-send states as shown; a custom time in the past is refused;
//   * the source sends one fresh Idempotency-Key per action, the right target field and RFC 3339 times, and maps
//     absent fields to null.
import { describe, expect, it } from 'vitest';
import {
  type ReminderView, type RemindersApi, type WorkingHoursView, createRemindersSource,
} from '../src/sync/reminders';
import {
  DEFAULT_DAY_START, customTime, deviceTimeZone, followupStatus, hiddenBySnooze, insideWorkingHours, nextSnoozeEnd,
  nextWorkingStart, presetTime, reasonKey, scheduledStatus, zonedParts, zonedTime,
} from '../src/features/reminders/reminderTime';

const istanbul: WorkingHoursView = {
  enabled: true, timeZone: 'Europe/Istanbul', days: [1, 2, 3, 4, 5], startMinute: 9 * 60, endMinute: 18 * 60, insideNow: true,
};
const at = (iso: string) => new Date(iso);

describe('working hours', () => {
  it('are inside only on working days within the window, in their own time zone', () => {
    expect(insideWorkingHours(istanbul, at('2026-12-11T14:30:00Z'))).toBe(true); // Fri 17:30 Istanbul
    expect(insideWorkingHours(istanbul, at('2026-12-11T15:00:00Z'))).toBe(false); // Fri 18:00: the end is exclusive
    expect(insideWorkingHours(istanbul, at('2026-12-11T06:00:00Z'))).toBe(true); // Fri 09:00
    expect(insideWorkingHours(istanbul, at('2026-12-11T05:59:00Z'))).toBe(false);
    expect(insideWorkingHours(istanbul, at('2026-12-12T10:00:00Z'))).toBe(false); // Saturday
    expect(insideWorkingHours(null, at('2026-12-12T10:00:00Z'))).toBe(true); // off: always inside
    expect(insideWorkingHours({ ...istanbul, enabled: false }, at('2026-12-12T10:00:00Z'))).toBe(true);
  });

  it('start next on the coming working day, or later the same day', () => {
    // Friday 18:00 Istanbul → Monday 09:00 Istanbul (06:00 UTC).
    expect(nextWorkingStart(istanbul, at('2026-12-11T15:00:00Z')).toISOString()).toBe('2026-12-14T06:00:00.000Z');
    // Saturday → Monday.
    expect(nextWorkingStart(istanbul, at('2026-12-12T20:00:00Z')).toISOString()).toBe('2026-12-14T06:00:00.000Z');
    // Tuesday 07:00 Istanbul → the same day 09:00.
    expect(nextWorkingStart(istanbul, at('2026-12-15T04:00:00Z')).toISOString()).toBe('2026-12-15T06:00:00.000Z');
    // Inside: now.
    expect(nextWorkingStart(istanbul, at('2026-12-15T08:00:00Z')).toISOString()).toBe('2026-12-15T08:00:00.000Z');
    // Sunday-only hours from a Monday: six days ahead.
    expect(nextWorkingStart({ ...istanbul, days: [7] }, at('2026-12-14T08:00:00Z')).toISOString()).toBe('2026-12-20T06:00:00.000Z');
  });

  it('read wall clocks across a daylight saving change', () => {
    expect(zonedTime(2026, 12, 14, 9 * 60, 'America/New_York').toISOString()).toBe('2026-12-14T14:00:00.000Z'); // EST
    expect(zonedTime(2027, 3, 15, 9 * 60, 'America/New_York').toISOString()).toBe('2027-03-15T13:00:00.000Z'); // EDT
    expect(zonedParts(at('2027-03-15T13:00:00Z'), 'America/New_York')).toEqual({ year: 2027, month: 3, day: 15, weekday: 1, minutes: 540 });
  });
});

describe('snooze presets', () => {
  const thursday = at('2026-12-10T10:00:00Z');
  it('start at the next working start in the working-hours time zone', () => {
    expect(presetTime('laterToday', thursday, istanbul).toISOString()).toBe('2026-12-10T13:00:00.000Z');
    expect(presetTime('tomorrow', thursday, istanbul).toISOString()).toBe('2026-12-11T06:00:00.000Z');
    expect(presetTime('nextWeek', thursday, istanbul).toISOString()).toBe('2026-12-14T06:00:00.000Z');
    // Tomorrow from a Friday is Saturday: outside working hours, so it moves to Monday's start.
    expect(presetTime('tomorrow', at('2026-12-11T10:00:00Z'), istanbul).toISOString()).toBe('2026-12-14T06:00:00.000Z');
  });
  it('use 08:00 in the device time zone without working hours', () => {
    const t = presetTime('tomorrow', thursday, null);
    const p = zonedParts(t, deviceTimeZone());
    const today = zonedParts(thursday, deviceTimeZone());
    expect(p.minutes).toBe(DEFAULT_DAY_START);
    expect(p.weekday).toBe((today.weekday % 7) + 1);
  });
  it('refuse a custom time that is empty, malformed or not in the future', () => {
    const now = at('2026-12-10T10:00:00Z');
    expect(customTime('', now)).toBeNull();
    expect(customTime('yarın', now)).toBeNull();
    expect(customTime('2020-01-01T09:00', now)).toBeNull();
    expect(customTime('2030-01-01T09:00', now)?.getFullYear()).toBe(2030);
  });
});

const reminder = (over: Partial<ReminderView>): ReminderView => ({
  id: 'r', kind: 'snooze', accountId: 'acc', messageId: 'm1', threadId: null, dueAt: '2026-12-11T09:00:00Z', state: 'pending',
  reply: null, notified: false, ...over,
});

describe('what a snooze hides', () => {
  const now = at('2026-12-10T10:00:00Z');
  it('hides only live snoozes: pending and not yet due; a thread snooze hides its thread', () => {
    const list = [
      reminder({ id: 'a', messageId: 'm1' }),
      reminder({ id: 'b', messageId: 'm2', dueAt: '2026-12-10T09:59:00Z' }), // its time came before the due pass
      reminder({ id: 'c', messageId: 'm3', state: 'due' }),
      reminder({ id: 'd', messageId: 'm4', state: 'cancelled' }),
      reminder({ id: 'e', messageId: null, threadId: 't9' }),
      reminder({ id: 'f', kind: 'followup', messageId: 'm5' }),
    ];
    const h = hiddenBySnooze(list, now);
    expect([...h.messages]).toEqual(['m1']);
    expect([...h.threads]).toEqual(['t9']);
    expect(nextSnoozeEnd(list, now)).toBe(Date.parse('2026-12-11T09:00:00Z'));
    expect(nextSnoozeEnd([], now)).toBeNull();
  });
});

describe('visible states', () => {
  const now = at('2026-12-10T10:00:00Z');
  it('a follow-up: reply wins, uncertain stays uncertain even when due, else waiting or overdue', () => {
    expect(followupStatus({ state: 'pending', reply: 'replied', dueAt: '2026-12-11T00:00:00Z' }, now)).toBe('replied');
    expect(followupStatus({ state: 'done', reply: null, dueAt: '2026-12-11T00:00:00Z' }, now)).toBe('replied');
    expect(followupStatus({ state: 'due', reply: 'uncertain', dueAt: '2026-12-09T00:00:00Z' }, now)).toBe('uncertain');
    expect(followupStatus({ state: 'pending', reply: 'none', dueAt: '2026-12-11T00:00:00Z' }, now)).toBe('waiting');
    expect(followupStatus({ state: 'pending', reply: 'none', dueAt: '2026-12-09T00:00:00Z' }, now)).toBe('overdue');
    expect(followupStatus({ state: 'due', reply: 'none', dueAt: '2026-12-11T00:00:00Z' }, now)).toBe('overdue');
  });
  it('a scheduled send and its reason', () => {
    expect(scheduledStatus({ state: 'scheduled' })).toBe('scheduled');
    expect(scheduledStatus({ state: 'provider_draft' })).toBe('paused');
    expect(scheduledStatus({ state: 'retry_wait' })).toBe('retrying');
    expect(scheduledStatus({ state: 'cancelled' })).toBe('cancelled');
    expect(scheduledStatus({ state: 'submitting' })).toBe('other');
    expect(reasonKey('draft_changed')).toBe('draft_changed');
    expect(reasonKey('account_disconnected')).toBe('account_disconnected');
    expect(reasonKey('transient')).toBe('other');
    expect(reasonKey(null)).toBeNull();
  });
});

describe('reminders source', () => {
  function fakeApi() {
    const calls: { op: string; o: Record<string, unknown> }[] = [];
    const reminderWire = {
      reminder_id: 'r1', kind: 'snooze' as const, account_id: 'acc', message_id: 'm1', due_at: '2026-12-11T06:00:00.000Z',
      state: 'pending' as const, notified: false, revision: 1,
    };
    const api: RemindersApi = {
      listReminders: async (o = {}) => {
        calls.push({ op: 'list', o: o as unknown as Record<string, unknown> });
        return { reminders: [reminderWire, { ...reminderWire, reminder_id: 'r2', kind: 'followup', reply: 'uncertain', state: 'due' }] };
      },
      createReminder: async (o) => {
        calls.push({ op: 'create', o: o as unknown as Record<string, unknown> });
        return reminderWire;
      },
      cancelReminder: async (o) => {
        calls.push({ op: 'cancel', o: o as unknown as Record<string, unknown> });
        return { ...reminderWire, state: 'cancelled' };
      },
      listScheduledSends: async () => ({
        sends: [{ operation_id: 'op1', account_id: 'acc', draft_id: 'd1', send_at: '2030-01-07T09:00:00.000Z', send_state: 'provider_draft', result_code: 'draft_changed', can_cancel: true }],
      }),
      cancelOperation: async (o) => {
        calls.push({ op: 'cancelOperation', o: o as unknown as Record<string, unknown> });
        return { operation_id: 'op1', status: 'failed', provider_confirmed: false, revision: 2, request_id: 'req_1' };
      },
      getWorkingHours: async () => ({ enabled: false, days: [], inside_now: true, revision: 0 }),
      setWorkingHours: async (o) => {
        calls.push({ op: 'hours', o: o as unknown as Record<string, unknown> });
        return { enabled: true, time_zone: 'Europe/Istanbul', days: [1, 2], start_minute: 540, end_minute: 1080, inside_now: false, revision: 1 };
      },
    };
    return { api, calls };
  }

  it('sends one fresh key per action, the right target and RFC 3339 times, in the named organization', async () => {
    const { api, calls } = fakeApi();
    let n = 0;
    const s = createRemindersSource(api, { organizationId: 'org-1', newKey: () => `k${++n}` });
    const listed = await s.list();
    expect(listed[0]).toEqual({ id: 'r1', kind: 'snooze', accountId: 'acc', messageId: 'm1', threadId: null, dueAt: '2026-12-11T06:00:00.000Z', state: 'pending', reply: null, notified: false });
    expect(listed[1]?.reply).toBe('uncertain');
    await s.create('snooze', 'acc', { messageId: 'm1' }, at('2026-12-11T06:00:00Z'));
    await s.create('snooze', 'acc', { threadId: 't1' }, at('2026-12-11T06:00:00Z'));
    await s.create('followup', 'acc', { messageId: 'm1' }, at('2026-12-12T06:00:00Z'));
    expect(calls.filter((c) => c.op === 'create').map((c) => c.o)).toEqual([
      { organizationId: 'org-1', idempotencyKey: 'k1', body: { kind: 'snooze', account_id: 'acc', message_id: 'm1', due_at: '2026-12-11T06:00:00.000Z' } },
      { organizationId: 'org-1', idempotencyKey: 'k2', body: { kind: 'snooze', account_id: 'acc', thread_id: 't1', due_at: '2026-12-11T06:00:00.000Z' } },
      { organizationId: 'org-1', idempotencyKey: 'k3', body: { kind: 'followup', account_id: 'acc', message_id: 'm1', due_at: '2026-12-12T06:00:00.000Z' } },
    ]);
    expect((await s.cancel('r1')).state).toBe('cancelled');
    expect(calls.at(-1)).toEqual({ op: 'cancel', o: { organizationId: 'org-1', reminderId: 'r1', idempotencyKey: 'k4' } });
    expect(await s.scheduledSends()).toEqual([{ operationId: 'op1', accountId: 'acc', draftId: 'd1', sendAt: '2030-01-07T09:00:00.000Z', state: 'provider_draft', resultCode: 'draft_changed', canCancel: true }]);
    await s.cancelSend('op1');
    expect(calls.at(-1)).toEqual({ op: 'cancelOperation', o: { organizationId: 'org-1', operationId: 'op1', idempotencyKey: 'k5' } });
    expect(await s.workingHours()).toEqual({ enabled: false, timeZone: null, days: [], startMinute: null, endMinute: null, insideNow: true });
  });

  it('switching working hours off sends only enabled: false', async () => {
    const { api, calls } = fakeApi();
    const s = createRemindersSource(api, { newKey: () => 'k' });
    await s.setWorkingHours({ enabled: false, timeZone: 'Europe/Istanbul', days: [1] });
    await s.setWorkingHours({ enabled: true, timeZone: 'Europe/Istanbul', days: [1, 2], startMinute: 540, endMinute: 1080 });
    expect(calls.map((c) => c.o)).toEqual([
      { idempotencyKey: 'k', body: { enabled: false } },
      { idempotencyKey: 'k', body: { enabled: true, time_zone: 'Europe/Istanbul', days: [1, 2], start_minute: 540, end_minute: 1080 } },
    ]);
  });
});

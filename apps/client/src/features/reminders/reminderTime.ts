// SPDX-License-Identifier: AGPL-3.0-only
// Reminder logic of the client (P12.04, UX-09; docs/product/ux.md "Snooze, scheduled and follow-up"). Pure functions,
// no network, no store:
//   - working hours in their IANA time zone through Intl (no time zone library): `insideWorkingHours`,
//     `nextWorkingStart` — working hours affect only notification and send timing (blueprint §3), so the client uses
//     them for the snooze / send-time choices ("next working start") and the backend for when it pushes;
//   - snooze presets: later today (+3 h), tomorrow and next week at the start of the working day (08:00 without
//     working hours) in the working-hours time zone (else the device's);
//   - which messages a live snooze hides (pending and its time not reached: the item returns on its own at `dueAt`,
//     also offline, before the backend's due pass ran);
//   - the visible state of a follow-up and of a scheduled send.
import type { FollowupReply, ReminderState, ReminderView, ScheduledSendView, WorkingHoursView } from '../../sync/reminders';

/** Start of a working day when no working hours are set (minutes after local midnight). */
export const DEFAULT_DAY_START = 8 * 60;
const MINUTE = 60_000;

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  /** ISO weekday, 1 = Monday … 7 = Sunday. */
  weekday: number;
  /** Minutes after local midnight. */
  minutes: number;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Whether the runtime knows `timeZone` (IANA name). */
export function isTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** The device's time zone. */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** The wall-clock parts of `at` in `timeZone`. */
export function zonedParts(at: Date, timeZone: string): ZonedParts {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(at)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: WEEKDAYS[parts.weekday ?? ''] ?? 1,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/** The instant whose wall clock in `timeZone` is `year-month-day` at `minutes` (a DST gap moves it forward). */
export function zonedTime(year: number, month: number, day: number, minutes: number, timeZone: string): Date {
  const wall = Date.UTC(year, month - 1, day, 0, minutes);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(guess), timeZone);
    const seen = Date.UTC(p.year, p.month - 1, p.day, 0, p.minutes);
    if (seen === wall) break;
    guess += wall - seen;
  }
  return new Date(guess);
}

/** Whether `at` is inside the working hours (always true while they are off). */
export function insideWorkingHours(hours: WorkingHoursView | null, at: Date): boolean {
  if (!hours?.enabled || !hours.timeZone || hours.startMinute === null || hours.endMinute === null) return true;
  const p = zonedParts(at, hours.timeZone);
  return hours.days.includes(p.weekday) && p.minutes >= hours.startMinute && p.minutes < hours.endMinute;
}

/** `at` itself when inside the working hours, else the next moment they start (at most 8 days ahead). */
export function nextWorkingStart(hours: WorkingHoursView | null, at: Date): Date {
  if (insideWorkingHours(hours, at) || !hours?.timeZone || hours.startMinute === null || hours.days.length === 0) return at;
  const zone = hours.timeZone;
  const start = hours.startMinute;
  const p = zonedParts(at, zone);
  for (let d = 0; d <= 8; d++) {
    const day = new Date(Date.UTC(p.year, p.month - 1, p.day + d));
    const weekday = ((day.getUTCDay() + 6) % 7) + 1;
    if (!hours.days.includes(weekday)) continue;
    const t = zonedTime(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), start, zone);
    if (t.getTime() > at.getTime()) return t;
  }
  return at;
}

export type SnoozePreset = 'laterToday' | 'tomorrow' | 'nextWeek';

/** The time of a snooze preset from `now`. */
export function presetTime(preset: SnoozePreset, now: Date, hours: WorkingHoursView | null): Date {
  if (preset === 'laterToday') return new Date(now.getTime() + 3 * 60 * MINUTE);
  const zone = hours?.enabled && hours.timeZone ? hours.timeZone : deviceTimeZone();
  const start = hours?.enabled && hours.startMinute !== null ? hours.startMinute : DEFAULT_DAY_START;
  const p = zonedParts(now, zone);
  const ahead = preset === 'tomorrow' ? 1 : 8 - p.weekday; // next week = the coming Monday
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day + ahead));
  const base = zonedTime(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), start, zone);
  return hours?.enabled ? nextWorkingStart(hours, base) : base;
}

/**
 * A date and a time of day on this device (`2027-03-28T02:30`) → the moment; null when not complete or not in the future.
 * A time that the clock change of that day leaves out is moved forward by the length of the change.
 */
export function customTime(value: string, now: Date): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) || d.getTime() <= now.getTime() ? null : d;
}

/** The date and the time of day of `at` on this device, as date and time inputs hold them. */
export function localFields(at: Date): { date: string; clock: string } {
  const two = (n: number) => String(n).padStart(2, '0');
  return { date: `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`, clock: `${two(at.getHours())}:${two(at.getMinutes())}` };
}

/** `at` as short as it is clear from `now`, on this device: the time today, with the weekday on the next two days, else with the date. */
export function shortTime(at: Date, now: Date, locale: string): string {
  const midnight = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = (midnight(at) - midnight(now)) / (24 * 60 * MINUTE);
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(at);
  if (days === 0) return time;
  const day = new Intl.DateTimeFormat(locale, days > 0 && days < 3 ? { weekday: 'short' } : { weekday: 'short', day: 'numeric', month: 'short' }).format(at);
  return `${day} ${time}`;
}

/** Whether a reminder is a live snooze at `now` (pending and its time not reached). */
export function snoozing(r: ReminderView, now: Date): boolean {
  return r.kind === 'snooze' && r.state === 'pending' && Date.parse(r.dueAt) > now.getTime();
}

/** What the live snoozes hide at `now`: message IDs and thread IDs. */
export function hiddenBySnooze(reminders: readonly ReminderView[], now: Date): { messages: Set<string>; threads: Set<string> } {
  const messages = new Set<string>();
  const threads = new Set<string>();
  for (const r of reminders) {
    if (!snoozing(r, now)) continue;
    if (r.messageId) messages.add(r.messageId);
    if (r.threadId) threads.add(r.threadId);
  }
  return { messages, threads };
}

/** The soonest moment a live snooze ends after `now` (to re-show the item then), or null. */
export function nextSnoozeEnd(reminders: readonly ReminderView[], now: Date): number | null {
  let next: number | null = null;
  for (const r of reminders) {
    if (!snoozing(r, now)) continue;
    const t = Date.parse(r.dueAt);
    if (next === null || t < next) next = t;
  }
  return next;
}

export type FollowupStatus = 'waiting' | 'overdue' | 'replied' | 'uncertain';

/** The visible state of a follow-up: a reply wins; an uncertain thread match is shown as uncertain, never closed. */
export function followupStatus(r: { state: ReminderState; reply: FollowupReply | null; dueAt: string }, now: Date): FollowupStatus {
  if (r.reply === 'replied' || r.state === 'done') return 'replied';
  if (r.reply === 'uncertain') return 'uncertain';
  return r.state === 'due' || Date.parse(r.dueAt) <= now.getTime() ? 'overdue' : 'waiting';
}

export type ScheduledStatus = 'scheduled' | 'paused' | 'retrying' | 'cancelled' | 'other';

/** The visible state of a scheduled send. */
export function scheduledStatus(s: Pick<ScheduledSendView, 'state'>): ScheduledStatus {
  switch (s.state) {
    case 'scheduled':
      return 'scheduled';
    case 'provider_draft':
      return 'paused';
    case 'retry_wait':
      return 'retrying';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'other';
  }
}

/** Cancel reasons the UI names (anything else is shown as a generic reason). */
export const KNOWN_REASONS = ['draft_changed', 'plan_downgraded', 'credentials_revoked', 'account_disconnected'] as const;
export type KnownReason = (typeof KNOWN_REASONS)[number];

export function reasonKey(code: string | null): KnownReason | 'other' | null {
  if (code === null) return null;
  return (KNOWN_REASONS as readonly string[]).includes(code) ? (code as KnownReason) : 'other';
}

/** `hh:mm` ↔ minutes after midnight (end may be 24:00 = 1440). */
export function minutesToClock(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

export function clockToMinutes(v: string, allowEnd = false): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  if (!m) return null;
  const total = Number(m[1]) * 60 + Number(m[2]);
  if (Number(m[2]) > 59) return null;
  return total < (allowEnd ? 1441 : 1440) ? total : null;
}

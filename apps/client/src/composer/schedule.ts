// SPDX-License-Identifier: AGPL-3.0-only
// Schedule send suggestions (P12.10, UX-09; docs/product/ux.md "Snooze, scheduled and follow-up",
// docs/architecture/sync.md "Scheduled send"). Pure functions, no network: the composer's send-time choice offers
//   - "start of working hours" when now is outside the user's working hours (blueprint §3: working hours affect
//     notification and send timing), the next moment they start;
//   - tomorrow and next week at the start of the working day (08:00 without working hours), as the snooze presets;
// in that order, without a suggestion whose time an earlier one already offers. A custom time must be in the future.
import { type SnoozePreset, insideWorkingHours, nextWorkingStart, presetTime } from '../features/reminders/reminderTime';
import type { WorkingHoursView } from '../sync/reminders';

export type SendTimeSuggestion = 'workStart' | Exclude<SnoozePreset, 'laterToday'>;

export interface SuggestedSendTime {
  kind: SendTimeSuggestion;
  at: Date;
}

/** The suggested send times from `now` with the user's working hours (null = not set / unknown). */
export function sendTimeSuggestions(now: Date, hours: WorkingHoursView | null): SuggestedSendTime[] {
  const out: SuggestedSendTime[] = [];
  if (!insideWorkingHours(hours, now)) {
    const start = nextWorkingStart(hours, now);
    if (start.getTime() > now.getTime()) out.push({ kind: 'workStart', at: start });
  }
  for (const kind of ['tomorrow', 'nextWeek'] as const) {
    const at = presetTime(kind, now, hours);
    if (at.getTime() > now.getTime() && !out.some((s) => s.at.getTime() === at.getTime())) out.push({ kind, at });
  }
  return out;
}

// SPDX-License-Identifier: AGPL-3.0-only
// P22.41 — what the device keeps of the reminders (docs/architecture/client.md "Reminder requests"): a change the server
// took is kept at once and replaces nothing an earlier session kept, also when the store answers after the change.
import { describe, expect, it } from 'vitest';
import { KeptReminders, REMINDERS_SETTING } from '../src/features/reminders/reminderLoads';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { ReminderView } from '../src/sync/reminders';

const view = (id: string, messageId: string, over: Partial<ReminderView> = {}): ReminderView => ({
  id, kind: 'snooze', accountId: 'a', messageId, threadId: null, dueAt: '2030-01-01T09:00:00Z', state: 'pending', reply: null, notified: false, ...over,
});

function fakeStore(held: unknown) {
  const state = { held };
  const call = async (method: string, key: string, value?: unknown) => {
    expect(key).toBe(REMINDERS_SETTING);
    if (method === 'getSetting') return state.held;
    state.held = value;
    return undefined;
  };
  return { state, ids: () => (state.held as ReminderView[]).map((r) => r.id), store: { call } as unknown as MailStoreCaller };
}

describe('kept reminders (P22.41)', () => {
  it('a snooze taken before the store answered is added to what an earlier session kept', async () => {
    const { store, ids } = fakeStore([view('old', 'm-1')]);
    const kept = new KeptReminders(store);
    const earlier = kept.earlier();
    kept.took([view('new', 'm-2')]);
    expect(kept.current.map((r) => r.id)).toEqual(['new']);
    await earlier;
    expect(kept.current.map((r) => r.id)).toEqual(['old', 'new']);
    expect(ids()).toEqual(['old', 'new']);
  });

  it('a new time replaces the old one of the same kind; an ended one goes', async () => {
    const { store, ids } = fakeStore([view('old', 'm-1'), view('f', 'm-1', { kind: 'followup', reply: 'none' })]);
    const kept = new KeptReminders(store);
    await kept.earlier();
    kept.took([view('new', 'm-1')]);
    expect(ids()).toEqual(['f', 'new']);
    kept.took([view('new', 'm-1', { state: 'cancelled' })]);
    expect(ids()).toEqual(['f']);
  });

  it('the lists of the server win over what was kept', async () => {
    const { store, ids } = fakeStore([view('old', 'm-1')]);
    const kept = new KeptReminders(store);
    const earlier = kept.earlier();
    kept.keep([view('s', 'm-3')]);
    await earlier;
    expect(kept.current.map((r) => r.id)).toEqual(['s']);
    expect(ids()).toEqual(['s']);
  });
});

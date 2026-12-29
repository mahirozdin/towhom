// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.04 acceptance — UX-09 in the mail workspace. Expected (docs/product/ux.md UX-09 "Snoozed, Scheduled and
// Follow-ups views: capability-aware; state and cancel visible"; blueprint §8.5 snooze is virtual and "When due, the
// message returns to the virtual view"; follow-up "a matching reply closes it; uncertain thread matches are shown as
// uncertain"; scheduled send "paused when the draft changed externally"):
//   * Snooze on the open message (button or the B shortcut) opens a picker; a preset creates one snooze for that message
//     at the preset time and the row leaves the list without any mail action queued (I-07: no enqueueAction);
//   * the row comes back when its snooze ends, also without a server round trip;
//   * Escape closes the menu without a change; a time of the user's own is chosen in a dialog that says the result and refuses
//     the past (P22.04; the clock change: tests/reminder-clock-change.test.ts);
//   * the lists of the tree (P22.03) show snoozes with their subject and Unsnooze, follow-ups with replied / uncertain / waiting, scheduled
//     sends with their state and reason, Cancel only where the caller may cancel, and says whether push is available;
//   * working hours: an empty day set or an inverted window is refused; a valid form is saved as entered;
//   * Turkish strings render (I-14);
//   * P22.37 (docs/development/live-mvp/p22-walk-2.md): a snooze that has ended is "back" by the clock and the server is asked
//     again; the row leaves on the answer to the snooze, not on the next answer of the lists; no time is offered twice; the
//     notice of a scheduled message goes when a send is cancelled; the button of a row stands under it.
import { type ReactNode, act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenDrafts } from '../src/composer/openDrafts';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { WorkingHoursEditor } from '../src/features/settings/WorkingHours';
import { useMailNotices } from '../src/features/shell/useMailNotices';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';
import type {
  ReminderKind, ReminderTarget, ReminderView, RemindersSource, ScheduledSendView, WorkingHoursInput, WorkingHoursView,
} from '../src/sync/reminders';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const msg = (n: number, subject: string): StoredMessage => ({
  messageId: `m${n}`, accountId: 'acc-a', threadId: `t-m${n}`, receivedAt: `2026-12-0${n}T09:00:00Z`,
  flags: { seen: true, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folderIds: ['acc-a-in'],
  envelope: { sender: `Gönderen ${n} <g${n}@example.org>`, subject, snippet: '' }, pending: false, importance: pendingImportance(),
});

function storeFixture() {
  const MESSAGES = [msg(3, 'Üçüncü'), msg(2, 'İkinci'), msg(1, 'Birinci')];
  const enqueued: unknown[] = [];
  const saved: Record<string, unknown> = {};
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [{ accountId: 'acc-a', providerPreset: 'generic', connectionState: 'connected' }],
    listMailboxFolders: (): MailboxFolder[] => [{ accountId: 'acc-a', folderId: 'acc-a-in', name: 'Inbox', role: 'inbox', unread: 0, total: 3 }],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: () => MESSAGES,
    listMessages: () => MESSAGES,
    getMessage: (...a: never[]) => MESSAGES.find((m) => m.messageId === (a[0] as unknown as string)) ?? null,
    getSetting: (...a: never[]) => saved[a[0] as unknown as string] ?? null,
    setSetting: (...a: never[]) => {
      saved[a[0] as unknown as string] = a[1];
    },
    getBody: () => ({ kind: 'text', text: 'gövde' }),
    putBody: () => undefined,
    getParticipants: () => [],
    listFolders: () => [],
    listThread: (...a: never[]) => MESSAGES.filter((m) => m.threadId === (a[0] as unknown as string)),
    listAttachments: () => [],
    enqueueAction: (...a: never[]) => {
      enqueued.push(a[0]);
    },
  };
  const store = {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  const bodySource: BodySource = () => Promise.resolve({ kind: 'text', content: 'gövde', headers: [] });
  return { store, bodySource, enqueued };
}

interface Created { kind: ReminderKind; accountId: string; target: ReminderTarget; at: string }

function sourceFixture(init: { reminders?: ReminderView[]; sends?: ScheduledSendView[]; hours?: WorkingHoursView | null } = {}) {
  let reminders = [...(init.reminders ?? [])];
  let sends = [...(init.sends ?? [])];
  let hours: WorkingHoursView = init.hours ?? { enabled: false, timeZone: null, days: [], startMinute: null, endMinute: null, insideNow: true };
  const created: Created[] = [];
  const cancelled: string[] = [];
  const cancelledSends: string[] = [];
  const savedHours: WorkingHoursInput[] = [];
  let n = 0;
  const source: RemindersSource = {
    list: async () => reminders,
    create: async (kind, accountId, target, at) => {
      created.push({ kind, accountId, target, at: at.toISOString() });
      const r: ReminderView = {
        id: `new${++n}`, kind, accountId, messageId: 'messageId' in target ? target.messageId : null, threadId: 'threadId' in target ? target.threadId : null,
        dueAt: at.toISOString(), state: 'pending', reply: kind === 'followup' ? 'none' : null, notified: false,
      };
      reminders = [...reminders, r];
      return r;
    },
    cancel: async (id) => {
      cancelled.push(id);
      reminders = reminders.map((r) => (r.id === id ? { ...r, state: 'cancelled' } : r));
      const r = reminders.find((x) => x.id === id);
      if (!r) throw new Error('missing');
      return r;
    },
    scheduledSends: async () => sends,
    cancelSend: async (id) => {
      cancelledSends.push(id);
      sends = sends.map((s) => (s.operationId === id ? { ...s, state: 'cancelled', canCancel: false } : s));
    },
    workingHours: async () => hours,
    setWorkingHours: async (input) => {
      savedHours.push(input);
      hours = input.enabled
        ? { enabled: true, timeZone: input.timeZone ?? null, days: input.days ?? [], startMinute: input.startMinute ?? null, endMinute: input.endMinute ?? null, insideNow: false }
        : { enabled: false, timeZone: null, days: [], startMinute: null, endMinute: null, insideNow: true };
      return hours;
    },
  };
  return { source, created, cancelled, cancelledSends, savedHours };
}

let host: HTMLElement | null = null;
let mounted: Root | null = null;
afterEach(() => {
  // Unmount too: a mounted workspace keeps its document keydown listener.
  act(() => mounted?.unmount());
  mounted = null;
  host?.remove();
  host = null;
});
const settle = () => act(async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
});

// Thursday 10:00 UTC; working hours in Istanbul so presets do not depend on the test machine's zone.
const ISTANBUL: WorkingHoursView = {
  enabled: true, timeZone: 'Europe/Istanbul', days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1080, insideNow: true,
};

async function mount(opts: { locale?: Locale; source?: ReturnType<typeof sourceFixture>; push?: boolean; clock?: { t: number }; node?: ReactNode } = {}) {
  const f = storeFixture();
  const s = opts.source ?? sourceFixture({ hours: ISTANBUL });
  const clock = opts.clock ?? { t: Date.parse('2026-12-10T10:00:00Z') };
  act(() => mounted?.unmount());
  host?.remove();
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  const reminders = { source: s.source, pushAvailable: opts.push ?? false, now: () => new Date(clock.t) };
  const render = (refreshKey: number) => root.render(
    <I18nProvider locale={opts.locale ?? 'en'}>
      {opts.node ?? <MailWorkspace classification store={f.store} bodySource={f.bodySource} width={1280} actions={{}} search={{}}
        commands={{ device: 'web' }} reminders={reminders} refreshKey={refreshKey} />}
    </I18nProvider>,
  );
  await act(async () => render(0));
  await settle();
  const el = host;
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const press = async (k: string, target: Element = document.activeElement ?? document.body) => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : '', bubbles: true, cancelable: true }));
    });
    await settle();
  };
  const setValue = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
  };
  const rows = () => [...el.querySelectorAll<HTMLElement>('.inbox-row')].map((r) => r.dataset.messageId);
  const picker = () => el.querySelector('[data-reminder-picker]');
  return { el, f, s, clock, click, press, setValue, rows, picker, rerender: (k: number) => act(async () => render(k)) };
}

describe('snooze and follow up on a message (UX-09)', () => {
  it('a preset snoozes the open message, hides its row with no provider action, and the row returns at its time', async () => {
    const r = await mount();
    expect(r.rows()).toEqual(['m3', 'm2', 'm1']);
    await r.click('.inbox-row[data-message-id="m2"]');
    await r.click('[data-action="snooze"]');
    expect(r.picker()?.getAttribute('data-reminder-picker')).toBe('snooze');
    await r.click('[data-preset="tomorrow"]');
    expect(r.picker()).toBeNull();
    // Friday 09:00 Istanbul.
    expect(r.s.created).toEqual([{ kind: 'snooze', accountId: 'acc-a', target: { messageId: 'm2' }, at: '2026-12-11T06:00:00.000Z' }]);
    expect(r.rows()).toEqual(['m3', 'm1']);
    expect(r.f.enqueued).toEqual([]);
    // Time passes beyond the snooze; a re-render (any refresh) shows the row again without a new server answer.
    r.clock.t = Date.parse('2026-12-11T06:00:01Z');
    await r.rerender(1);
    await settle();
    expect(r.rows()).toEqual(['m3', 'm2', 'm1']);
  });

  it('the B shortcut opens the snooze picker; Escape closes it without a change', async () => {
    const r = await mount();
    await r.click('.inbox-row[data-message-id="m1"]');
    (document.activeElement as HTMLElement | null)?.blur();
    await r.press('b', document.body);
    expect(r.picker()).not.toBeNull();
    await r.press('Escape', r.picker() as Element);
    expect(r.picker()).toBeNull();
    expect(r.s.created).toEqual([]);
    expect(r.rows()).toEqual(['m3', 'm2', 'm1']);
  });

  it('keeps workspace shortcuts away while the picker is open: / and J leave the focus and the message alone', async () => {
    // P17.16: with shortcuts on, / used to move the focus to the workspace search behind the modal picker, so its
    // Tab trap stopped receiving keys. Expected: a modal dialog takes every key; the workspace does nothing.
    const r = await mount();
    await r.click('.inbox-row[data-message-id="m2"]');
    await r.click('[data-action="snooze"]');
    const dialog = r.picker() as HTMLElement;
    expect(dialog).not.toBeNull();
    const first = dialog.querySelector<HTMLElement>('[data-preset="laterToday"]') as HTMLElement;
    expect(document.activeElement).toBe(first);
    const key = async (k: string, code: string, target: Element) => {
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: k, code, bubbles: true, cancelable: true }));
      });
      await settle();
    };
    await key('/', 'Slash', first);
    expect(document.activeElement).toBe(first);
    await key('j', 'KeyJ', first);
    await key('e', 'KeyE', first);
    expect(r.picker()).not.toBeNull();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(r.f.enqueued).toEqual([]);
    // A focus that slipped to the page body behind the modal still gives the workspace no key.
    (document.activeElement as HTMLElement | null)?.blur();
    await key('/', 'Slash', document.body);
    expect(document.activeElement?.id).not.toBe('mail-search-text');
    // Once closed, the shortcuts work again.
    await r.press('Escape', first);
    expect(r.picker()).toBeNull();
    (document.activeElement as HTMLElement | null)?.blur();
    await key('/', 'Slash', document.body);
    expect(document.activeElement?.id).toBe('mail-search-text');
  });

  it('each preset says its real time; Follow up is in the More menu; a time of the user\'s own is chosen in a dialog, one in the past is refused', async () => {
    const r = await mount();
    await r.click('.inbox-row[data-message-id="m3"]');
    await r.click('.reader-bar [data-action="more"]');
    await r.click('[data-action="follow-up"]');
    expect(r.picker()?.getAttribute('data-reminder-picker')).toBe('followup');
    expect(r.picker()?.querySelector('.menu-caption')?.textContent).toBe('Remind me if no reply to 1 message by');
    const expected = `Fri ${new Intl.DateTimeFormat('en', { timeStyle: 'short' }).format(new Date('2026-12-11T06:00:00Z'))}`;
    expect(r.picker()?.querySelector('[data-preset="tomorrow"] .menu-detail')?.textContent?.trim()).toBe(expected);
    await r.click('[data-action="reminder-pick"]');
    expect(r.picker()).toBeNull();
    const date = r.el.querySelector<HTMLInputElement>('#reminder-custom-date') as HTMLInputElement;
    const clock = r.el.querySelector<HTMLInputElement>('#reminder-custom-clock') as HTMLInputElement;
    const set = () => r.el.querySelector<HTMLButtonElement>('[data-action="reminder-custom"]') as HTMLButtonElement;
    expect(document.activeElement).toBe(date);
    await r.setValue(date, '2020-01-01');
    expect(r.el.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe('Choose a time in the future.');
    expect(set().disabled).toBe(true);
    await r.setValue(date, '');
    expect(r.el.querySelector('[role="dialog"] [role="alert"]')).toBeNull();
    expect(set().disabled).toBe(true);
    await r.setValue(date, '2030-01-07');
    await r.setValue(clock, '09:00');
    await r.click('[data-action="reminder-custom"]');
    expect(r.s.created).toHaveLength(1);
    expect(r.s.created[0]?.kind).toBe('followup');
    expect(r.s.created[0]?.target).toEqual({ messageId: 'm3' });
    expect(r.s.created[0]?.at).toBe(new Date(2030, 0, 7, 9, 0).toISOString());
    // A follow-up never hides the message.
    expect(r.rows()).toEqual(['m3', 'm2', 'm1']);
    expect((document.activeElement as HTMLElement).dataset['action']).toBe('more');
  });

  it('snooze: the sentence says when the message is back; Cancel changes nothing', async () => {
    const r = await mount();
    await r.click('.inbox-row[data-message-id="m2"]');
    await r.click('[data-action="snooze"]');
    await r.click('[data-action="reminder-pick"]');
    expect(r.el.querySelector('[role="dialog"] h2')?.textContent).toBe('When should it come back?');
    await r.setValue(r.el.querySelector('#reminder-custom-date') as HTMLInputElement, '2030-01-07');
    await r.setValue(r.el.querySelector('#reminder-custom-clock') as HTMLInputElement, '14:30');
    expect(r.el.querySelector('[data-reminder-result]')?.textContent).toMatch(/^Returns to your inbox on Monday, January 7, 2030 at 2:30.PM\.$/);
    await r.click('[data-action="reminder-close"]');
    expect(r.el.querySelector('[role="dialog"]')).toBeNull();
    expect(r.s.created).toEqual([]);
    expect((document.activeElement as HTMLElement).dataset['action']).toBe('snooze');
  });

  it('ticked messages: the menu opens in the bar over the list', async () => {
    const r = await mount();
    await r.click('[data-select="m1"]');
    await r.click('[data-select="m3"]');
    (document.activeElement as HTMLElement | null)?.blur();
    await r.press('b', document.body);
    expect(r.picker()?.closest('.mail-list .mail-actions-bulk')).not.toBeNull();
    await r.click('[data-preset="nextWeek"]');
    expect(r.s.created.map((c) => c.target)).toEqual([{ messageId: 'm3' }, { messageId: 'm1' }]);
    expect(r.rows()).toEqual(['m2']);
  });
});

const rem = (over: Partial<ReminderView>): ReminderView => ({
  id: 'r', kind: 'snooze', accountId: 'acc-a', messageId: 'm1', threadId: null, dueAt: '2026-12-12T09:00:00Z', state: 'pending',
  reply: null, notified: false, ...over,
});

describe('the lists of reminders (UX-09, P22.03)', () => {
  it('shows snoozes with subject and Unsnooze, push availability, and cancelling brings the row back', async () => {
    const s = sourceFixture({ hours: ISTANBUL, reminders: [rem({ id: 's1', messageId: 'm1' })] });
    const r = await mount({ source: s, push: false });
    expect(r.rows()).toEqual(['m3', 'm2']);
    await r.click('[data-library="snoozed"]');
    const item = r.el.querySelector('[data-reminder-id="s1"]');
    expect(item?.textContent).toContain('Birinci');
    expect(r.el.querySelector('[data-capability="push"]')?.textContent).toMatch(/cannot notify/i);
    await r.click('[data-reminder-id="s1"] [data-action="cancel-reminder"]');
    expect(s.cancelled).toEqual(['s1']);
    expect(r.el.querySelector('[data-library="snoozed"] .tree-count')).toBeNull();
    await r.click('.tree-item[data-view="all"]');
    expect(r.rows()).toEqual(['m3', 'm2', 'm1']);
    expect(r.el.querySelector('[data-reminder-id="s1"] [data-action="cancel-reminder"]')).toBeNull();
  });

  it('shows follow-up states: replied, uncertain, waiting, overdue', async () => {
    const s = sourceFixture({
      hours: ISTANBUL,
      reminders: [
        rem({ id: 'f1', kind: 'followup', messageId: 'm1', reply: 'replied', state: 'done' }),
        rem({ id: 'f2', kind: 'followup', messageId: 'm2', reply: 'uncertain', state: 'due', dueAt: '2026-12-09T09:00:00Z' }),
        rem({ id: 'f3', kind: 'followup', messageId: 'm3', reply: 'none' }),
        rem({ id: 'f4', kind: 'followup', messageId: 'm3', reply: 'none', state: 'due', dueAt: '2026-12-09T09:00:00Z' }),
      ],
    });
    const r = await mount({ source: s });
    await r.click('[data-library="followups"]');
    const status = (id: string) => r.el.querySelector(`[data-reminder-id="${id}"]`)?.getAttribute('data-status');
    expect([status('f1'), status('f2'), status('f3'), status('f4')]).toEqual(['replied', 'uncertain', 'waiting', 'overdue']);
    // A closed follow-up has nothing to cancel; open ones do.
    expect(r.el.querySelector('[data-reminder-id="f1"] [data-action="cancel-reminder"]')).toBeNull();
    expect(r.el.querySelector('[data-reminder-id="f3"] [data-action="cancel-reminder"]')).not.toBeNull();
    // Follow-ups never hide rows.
    await r.click('.tree-item[data-view="all"]');
    expect(r.rows()).toEqual(['m3', 'm2', 'm1']);
  });

  it('shows scheduled sends with state and reason, Cancel only where allowed', async () => {
    const s = sourceFixture({
      hours: ISTANBUL,
      sends: [
        { operationId: 'o1', accountId: 'acc-a', draftId: 'd1', sendAt: '2030-01-07T09:00:00Z', state: 'scheduled', resultCode: null, canCancel: true },
        { operationId: 'o2', accountId: 'acc-a', draftId: 'd2', sendAt: '2030-01-07T10:00:00Z', state: 'provider_draft', resultCode: 'draft_changed', canCancel: true },
        { operationId: 'o3', accountId: 'acc-a', draftId: 'd3', sendAt: '2030-01-07T11:00:00Z', state: 'scheduled', resultCode: null, canCancel: false },
      ],
    });
    const r = await mount({ source: s });
    await r.click('[data-library="scheduled"]');
    expect(r.el.querySelector('[data-capability="scheduled"]')).not.toBeNull();
    const op = (id: string) => r.el.querySelector(`[data-operation-id="${id}"]`);
    expect(op('o1')?.getAttribute('data-status')).toBe('scheduled');
    expect(op('o2')?.getAttribute('data-status')).toBe('paused');
    expect(op('o2')?.querySelector('.reminder-reason')).not.toBeNull();
    expect(op('o3')?.querySelector('[data-action="cancel-send"]')).toBeNull();
    await r.click('[data-operation-id="o1"] [data-action="cancel-send"]');
    expect(s.cancelledSends).toEqual(['o1']);
    expect(op('o1')?.getAttribute('data-status')).toBe('cancelled');
    expect(op('o1')?.querySelector('[data-action="cancel-send"]')).toBeNull();
  });

  it('working hours refuse no days and an inverted window, then save what was entered', async () => {
    const s = sourceFixture({ hours: null });
    const list = await mount({ source: s, push: true });
    await list.click('[data-library="snoozed"]');
    expect(list.el.querySelector('[data-capability="push"]')?.textContent).toMatch(/gets a notification/i);
    // P22.07: the switch saves at once; the days, hours and time zone with their own button, only after a change
    const r = await mount({ source: s, node: <WorkingHoursEditor value={null} onSave={(input) => s.source.setWorkingHours(input).then(() => undefined)} /> });
    await r.click('#working-hours-enabled');
    const save = () => r.el.querySelector<HTMLButtonElement>('[data-action="save-hours"]') as HTMLButtonElement;
    expect(s.savedHours).toMatchObject([{ enabled: true, days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1080 }]);
    expect(save().getAttribute('aria-disabled')).toBe('true');
    for (const d of [1, 2, 3, 4, 5]) await r.click(`[data-day="${d}"]`);
    expect(save().getAttribute('aria-disabled')).toBe('true');
    await r.click('[data-day="2"]');
    await r.click('[data-day="4"]');
    await r.setValue(r.el.querySelector('#working-hours-start') as HTMLInputElement, '18:00');
    await r.setValue(r.el.querySelector('#working-hours-end') as HTMLInputElement, '09:00');
    expect(save().getAttribute('aria-disabled')).toBe('true');
    await r.setValue(r.el.querySelector('#working-hours-start') as HTMLInputElement, '08:30');
    await r.setValue(r.el.querySelector('#working-hours-end') as HTMLInputElement, '17:15');
    await r.setValue(r.el.querySelector('#working-hours-zone') as HTMLInputElement, 'Mars/Olympus');
    expect(save().getAttribute('aria-disabled')).toBe('true');
    await r.setValue(r.el.querySelector('#working-hours-zone') as HTMLInputElement, 'Europe/Istanbul');
    await r.click('[data-action="save-hours"]');
    expect(s.savedHours[1]).toEqual({ enabled: true, timeZone: 'Europe/Istanbul', days: [2, 4], startMinute: 510, endMinute: 1035 });
    await r.click('#working-hours-enabled');
    expect(s.savedHours).toHaveLength(3);
    expect(s.savedHours[2]).toEqual({ enabled: false });
  });

  it('renders in Turkish', async () => {
    const s = sourceFixture({ hours: ISTANBUL, reminders: [rem({ id: 's1' })] });
    const r = await mount({ source: s, locale: 'tr' });
    await r.click('.inbox-row[data-message-id="m2"]');
    const snooze = r.el.querySelector('[data-action="snooze"]')?.getAttribute('aria-label') ?? '';
    expect(snooze).not.toBe('');
    expect(snooze).not.toBe('Snooze');
    await r.click('[data-library="snoozed"]');
    expect(r.el.querySelector('#workspace-list-title')?.textContent).toBe('Ertelenenler');
    expect(r.el.querySelector('[data-reminder-id="s1"]')?.textContent).toContain('Ertelemeyi kaldır');
  });
});

describe('snoozed, ended, cancelled (P22.37)', () => {
  it('a snooze that has ended is back in the inbox also before the server says so, and the server is asked again (offline-10)', async () => {
    const s = sourceFixture({ hours: ISTANBUL, reminders: [rem({ id: 's1', dueAt: '2026-12-10T10:00:00.300Z' })] });
    let asked = 0;
    const { list } = s.source;
    s.source.list = () => {
      asked++;
      return list();
    };
    const clock = { t: Date.parse('2026-12-10T10:00:00Z') };
    const r = await mount({ source: s, clock });
    await r.click('[data-library="snoozed"]');
    const item = () => r.el.querySelector<HTMLElement>('[data-reminder-id="s1"]');
    expect(item()?.dataset['status']).toBe('until');
    const before = asked;
    clock.t += 301;
    await act(async () => { await new Promise((done) => setTimeout(done, 500)); });
    expect(item()?.dataset['status']).toBe('back');
    expect(item()?.textContent).not.toContain('Snoozed until');
    expect(asked).toBe(before + 1);
  });

  it('the row leaves with the answer to the snooze, however slow the lists are, and an older answer does not bring it back (offline-11)', async () => {
    const r = await mount();
    const { list } = r.s.source;
    const waiting: (() => void)[] = [];
    r.s.source.list = () => {
      const now = list(); // what the server holds when it is asked
      return new Promise((done) => { waiting.push(() => void now.then(done)); });
    };
    // a load that began before the snooze: its answer does not know it
    r.clock.t += 6 * 60_000;
    await r.rerender(1);
    await settle();
    expect(waiting).toHaveLength(1);
    await r.click('.inbox-row[data-message-id="m2"]');
    await r.click('[data-action="snooze"]');
    await r.click('[data-preset="tomorrow"]');
    expect(r.rows()).toEqual(['m3', 'm1']);
    await act(async () => waiting.shift()?.());
    await settle();
    expect(r.rows()).toEqual(['m3', 'm1']);
    await act(async () => waiting.shift()?.());
    await settle();
    expect(r.rows()).toEqual(['m3', 'm1']);
    expect(waiting).toHaveLength(0);
  });

  it('a new time for the same message takes the place of the earlier one at once (offline-11)', async () => {
    const s = sourceFixture({ hours: ISTANBUL, reminders: [rem({ id: 'f1', kind: 'followup', messageId: 'm2', reply: 'none' })] });
    const r = await mount({ source: s });
    r.s.source.list = () => new Promise(() => undefined);
    await r.click('.inbox-row[data-message-id="m2"]');
    await r.click('.reader-bar [data-action="more"]');
    await r.click('[data-action="follow-up"]');
    await r.click('[data-preset="tomorrow"]');
    await r.click('[data-library="followups"]');
    expect([...r.el.querySelectorAll<HTMLElement>('.reminder-item')].map((x) => x.dataset['reminderId'])).toEqual(['new1']);
  });

  it.each([['snooze', 'snooze'], ['follow-up', 'followup']])('on a Sunday tomorrow is next week: %s offers that time once (recheck-6)', async (action, kind) => {
    const r = await mount({ clock: { t: Date.parse('2026-12-27T10:00:00Z') } });
    await r.click('.inbox-row[data-message-id="m2"]');
    if (action === 'follow-up') await r.click('.reader-bar [data-action="more"]');
    await r.click(`[data-action="${action}"]`);
    expect(r.picker()?.getAttribute('data-reminder-picker')).toBe(kind);
    expect([...(r.picker()?.querySelectorAll<HTMLElement>('[data-preset]') ?? [])].map((x) => x.dataset['preset'])).toEqual(['laterToday', 'tomorrow']);
    await r.click('[data-preset="tomorrow"]');
    expect(r.s.created[0]?.at).toBe('2026-12-28T06:00:00.000Z');
  });

  it('the notice of a scheduled message goes when a send is cancelled (recheck-7)', async () => {
    const f = storeFixture();
    const s = sourceFixture({ sends: [{ operationId: 'o1', accountId: 'acc-a', draftId: 'd1', sendAt: '2030-01-07T09:00:00Z', state: 'scheduled', resultCode: null, canCancel: true }] });
    const reminders = { source: s.source, pushAvailable: false };
    const openDrafts = new OpenDrafts();
    function Host() {
      const notices = useMailNotices({ store: f.store, openDrafts });
      return (
        <>
          <button type="button" id="told" data-at={notices.scheduled ?? ''} onClick={() => notices.sendScheduled(Date.parse('2030-01-07T09:00:00Z'))} />
          <MailWorkspace classification store={f.store} bodySource={f.bodySource} width={1280} reminders={reminders} notices={notices} />
        </>
      );
    }
    const r = await mount({ node: <Host /> });
    const at = () => r.el.querySelector<HTMLElement>('#told')?.dataset['at'];
    await r.click('#told');
    expect(at()).not.toBe('');
    await r.click('[data-library="scheduled"]');
    expect(at()).not.toBe('');
    await r.click('[data-operation-id="o1"] [data-action="cancel-send"]');
    expect(s.cancelledSends).toEqual(['o1']);
    expect(at()).toBe('');
  });
});

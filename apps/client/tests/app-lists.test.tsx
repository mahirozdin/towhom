// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03c — Snoozed, Scheduled, Follow-ups and Settings › working hours in the shipped app (docs/development/live-mvp/p22-design.md,
// docs/product/ux.md UX-09). Expected:
//   * a snoozed message is a row of Snoozed with its sender, subject, mailbox and time; it opens; Unsnooze brings it back;
//   * a send that the server holds shows its recipients and subject from this device; one without a draft here says
//     "Scheduled message" with its time;
//   * Follow-ups is in the tree while there is one; Stop waiting takes it away;
//   * a change that does not go through is said; nothing is called empty before it was read;
//   * the working hours are in Settings, filled with what is stored.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type Net, type Seen, settle } from './app-support';
import { folder } from './store-support';

cleanUpApps();
// what the last step started ends before the page goes
afterEach(() => act(settle));
afterEach(() => vi.restoreAllMocks());
const TIMEOUT = 30_000;
const mail = (id: string, minute: number, folders: string[]): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, seen: true,
});
const DRAFT = '00000000-0000-4000-8000-0000000000d1';

async function start(o: { reminders?: Record<string, unknown>[]; sends?: Record<string, unknown>[]; hours?: object } = {}) {
  const net: Net = { online: true, accounts: [ACC, ACC2] };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox')], mails: [mail('m-a', 30, ['f-inbox']), mail('m-b', 20, ['f-inbox'])] });
  mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: [mail('n-a', 10, ['g-inbox'])] });
  const server = { reminders: [...(o.reminders ?? [])], sends: [...(o.sends ?? [])], refuse: false };
  const id = (s: Seen) => s.path.split('/')[3] ?? '';
  net.routes?.push(
    { method: 'GET', path: '/v1/reminders', answer: () => ({ reminders: server.reminders }) },
    { method: 'POST', path: '/v1/reminders', answer: (s) => {
      if (server.refuse) return new Response('{}', { status: 503 });
      const made = { ...(s.body as Record<string, unknown>), reminder_id: `r-${server.reminders.length + 1}`, state: 'pending', notified: false };
      server.reminders.push(made);
      return made;
    } },
    { method: 'POST', path: /^\/v1\/reminders\/[^/]+\/cancel$/, answer: (s) => {
      const gone = { ...server.reminders.find((r) => r['reminder_id'] === id(s)), state: 'cancelled' };
      server.reminders = server.reminders.filter((r) => r['reminder_id'] !== id(s));
      return gone;
    } },
    { method: 'DELETE', path: /^\/v1\/reminders\/[^/]+$/, answer: (s) => {
      const gone = { ...server.reminders.find((r) => r['reminder_id'] === id(s)), state: 'cancelled' };
      server.reminders = server.reminders.filter((r) => r['reminder_id'] !== id(s));
      return gone;
    } },
    { method: 'GET', path: '/v1/sends/scheduled', answer: () => ({ sends: server.sends }) },
    ...(o.hours ? [{ method: 'GET', path: '/v1/me/working-hours', answer: () => o.hours }] : []),
  );
  const app = await openApp(net);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const text = (selector: string) => app.el.querySelector(selector)?.textContent ?? '';
  await shown('.inbox-row[data-message-id="n-a"]');
  return Object.assign(app, { server, has, shown, text });
}
// not "Next week": on a Sunday that is tomorrow, and the menu has it once
const SNOOZE = '[data-reminder-picker="snooze"] [data-preset="tomorrow"]';
const ROW = (id: string) => `.inbox-row[data-message-id="${id}"]`;

describe('the lists of the tree (P22.03c)', () => {
  it('a snoozed message is in Snoozed with its time and opens; Unsnooze brings it back', async () => {
    const app = await start();
    await app.press(ROW('m-a'));
    await app.shown('.workspace-reader [data-action="snooze"]');
    await app.press('.workspace-reader [data-action="snooze"]');
    await app.press(SNOOZE);
    await app.shown(ROW('m-a'), false);
    await app.press('[data-library="snoozed"]');
    await app.shown('.reminder-item');
    expect(app.text('#workspace-list-title')).toBe('Snoozed');
    expect(app.text('.reminder-item .inbox-sender')).toBe('Ayşe Yılmaz');
    expect(app.text('.reminder-item .inbox-subject')).toBe('Konu m-a');
    expect(app.text('.reminder-item .reminder-state')).toMatch(/^Snoozed until .*\d/);
    expect(app.has('.reminder-item .inbox-account')).toBe(true);
    await app.press('.reminder-item button.inbox-row');
    await app.shown('.reader-message[data-message-id="m-a"]');
    expect(app.has('.reminder-item .inbox-row[aria-current="true"]')).toBe(true);
    await app.press('.reminder-item [data-action="cancel-reminder"]');
    await app.shown('.reminder-item', false);
    expect(app.text('.reminders .inbox-empty h2')).toBe('Nothing is snoozed.');
    await app.press('.tree-item[data-view="all"]');
    await app.shown(ROW('m-a'));
  }, TIMEOUT);

  it('a send that the server holds, with and without a draft on this device', async () => {
    const send = (n: number, draftId: string) => ({ operation_id: `op-${n}`, account_id: ACC, draft_id: draftId, send_at: '2030-01-07T09:00:00Z', send_state: 'scheduled', can_cancel: true });
    const app = await start({ sends: [send(1, DRAFT), send(2, '00000000-0000-4000-8000-0000000000d2')] });
    const call = (app.store as unknown as { call(m: string, ...a: unknown[]): Promise<unknown> }).call.bind(app.store);
    await call('saveDraft', { draftId: DRAFT, accountId: ACC, to: ['can@example.org', 'ece@example.org'], cc: [], subject: 'Teklif — çğış', body: 'Merhaba' });
    await app.shown('[data-library="scheduled"] .tree-count');
    expect(app.text('[data-library="scheduled"] .tree-count')).toBe('2');
    await app.press('[data-library="scheduled"]');
    await app.shown('[data-operation-id="op-1"]');
    expect(app.text('[data-operation-id="op-1"] .inbox-sender')).toBe('can@example.org, ece@example.org');
    expect(app.text('[data-operation-id="op-1"] .inbox-subject')).toBe('Teklif — çğış');
    expect(app.text('[data-operation-id="op-2"] .inbox-sender')).toBe('Scheduled message');
    expect(app.text('[data-operation-id="op-2"] .reminder-state')).toMatch(/^Sends .*2030/);
    expect(app.text('[data-capability="scheduled"]')).toContain('even when all your devices are off');
  }, TIMEOUT);

  it('Follow-ups is there while something waits; Stop waiting ends it', async () => {
    const app = await start({ reminders: [{ reminder_id: 'r-9', kind: 'followup', account_id: ACC2, message_id: 'n-a', due_at: '2030-01-01T09:00:00Z', state: 'pending', reply: 'none', notified: false }] });
    await app.shown('[data-library="followups"]');
    await app.press('[data-library="followups"]');
    await app.shown('.reminder-item[data-status="waiting"]');
    await app.press('.reminder-item [data-action="cancel-reminder"]');
    await app.shown('.reminder-item', false);
    expect(app.text('.reminders .inbox-empty h2')).toBe('No follow-ups.');
    await app.press('.tree-item[data-view="all"]');
    expect(app.has('[data-library="followups"]')).toBe(false);
  }, TIMEOUT);

  it('a snooze that did not go through is told in a notice, which the user closes (P22.34)', async () => {
    const app = await start();
    app.server.refuse = true;
    await app.press(ROW('m-a'));
    await app.shown('.workspace-reader [data-action="snooze"]');
    await app.press('.workspace-reader [data-action="snooze"]');
    await app.press(SNOOZE);
    await app.shown('.mail-notice[data-phase="failed"] [role="alert"]');
    expect(app.text('.mail-notice [role="alert"]')).toBe('Not snoozed. The server did not accept it. Try again.');
    expect(app.has(ROW('m-a'))).toBe(true);
  }, TIMEOUT);

  it('lists that could not be read are not called empty', async () => {
    const net: Net = { online: true };
    mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox')], mails: [mail('m-a', 30, ['f-inbox'])] });
    net.routes?.push({ method: 'GET', path: '/v1/reminders', answer: () => new Response('{}', { status: 503 }) });
    const app = await openApp(net);
    await app.press('[data-library="snoozed"]');
    await app.until(() => app.el.querySelector('.reminders [role="alert"]') !== null);
    expect(app.el.querySelector('.reminders [role="alert"]')?.textContent).toContain('could not be loaded');
    expect(app.el.querySelector('.reminders .inbox-empty h2')).toBeNull();
  }, TIMEOUT);

  it('the working hours are in Settings with what is stored', async () => {
    const app = await start({ hours: { enabled: true, days: [1, 3], start_minute: 510, end_minute: 1020, time_zone: 'Europe/Istanbul', inside_now: true, revision: 3 } });
    expect(app.has('.workspace-sidebar .working-hours')).toBe(false);
    await app.openSettings('notifications');
    await app.shown('[data-section="hours"] #working-hours-enabled');
    expect(app.el.querySelector<HTMLInputElement>('#working-hours-start')?.value).toBe('08:30');
    expect([...app.el.querySelectorAll<HTMLElement>('[data-day][aria-pressed="true"]')].map((x) => x.dataset['day'])).toEqual(['1', '3']);
  }, TIMEOUT);
});

// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03a — the bar over ticked rows in the shipped app (docs/development/live-mvp/p22-design.md). Expected at 1440, 1024 and 390 px:
//   * it stands in place of the list head and says how many rows are ticked;
//   * each bulk action is there exactly once, in the bar or in its More menu: archive, delete, star, read, spam, move, snooze;
//   * Move from the menu moves every ticked message; an action the selection does not allow is absent;
//   * Escape clears the ticks, but not while a menu or a field has it.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
const TIMEOUT = 30_000;
const width = window.innerWidth;
beforeEach(() => vi.restoreAllMocks());
afterEach(() => { window.innerWidth = width; });

const mail = (id: string, minute: number, folders = ['f-inbox']): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${id}`, seen: false,
});
const BAR = '.mail-list .mail-actions';
const ACTIONS = ['archive', 'trash', 'star', 'read', 'spam', 'move', 'snooze'];

async function start(px: number, two = false) {
  window.innerWidth = px;
  const net: Net = { online: true, accounts: two ? [ACC, ACC2] : [ACC] };
  const box = mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-junk', 'Spam', 'junk'), folder('f-trash', 'Çöp', 'trash'), folder('f-user', 'Projeler')],
    mails: [mail('m-a', 30), mail('m-b', 20), mail('m-c', 10)],
  });
  if (two) mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: [mail('n-a', 40, ['g-inbox'])] });
  const app = await openApp(net);
  await app.until(() => app.el.querySelector('[data-select="m-c"]') !== null);
  await app.settle();
  await app.press('[data-select="m-a"]');
  await app.press('[data-select="m-b"]');
  const names = (selector: string) => [...app.el.querySelectorAll<HTMLElement>(selector)].map((x) => x.dataset['action'] ?? '').filter((x) => ACTIONS.includes(x));
  const escape = () => act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  return Object.assign(app, { box, names, escape });
}

describe('the bulk bar (P22.03a)', () => {
  it.each([[1440, ['archive', 'trash', 'read', 'move']], [1024, ['archive', 'trash', 'read']], [390, ['archive', 'trash', 'read']]] as const)(
    'at %d px every action is there once', async (px, inBar) => {
      const app = await start(px);
      expect(app.el.querySelector('.mail-list .pane-header')).toBeNull();
      expect(app.el.querySelector(`${BAR} [data-count="selected"]`)?.textContent).toBe('Selected: 2');
      // under 360 px of list the eye gets the number, the screen reader the text
      expect(app.el.querySelector(`${BAR} [data-count="selected"]`)?.classList.contains('visually-hidden')).toBe(px === 1024);
      expect(app.names(`${BAR} [data-action]`)).toEqual(inBar);
      await app.press(`${BAR} [data-action="more"]`);
      expect(app.names(`${BAR} [data-action]`).sort()).toEqual([...ACTIONS].sort());
      expect(app.names(`${BAR} [role="menuitem"]`)).toEqual(px === 1440 ? ['star', 'spam', 'snooze'] : ['move', 'star', 'spam', 'snooze']);
    }, TIMEOUT);

  it.each([1440, 1024, 390])('Move at %d px moves all ticked messages', async (px) => {
    const app = await start(px);
    if (px < 1280) await app.press(`${BAR} [data-action="more"]`);
    await app.press(`${BAR} [data-action="move"]`);
    expect(document.activeElement?.getAttribute('role')).toBe('combobox');
    await app.press('[data-folder-target="f-user"]');
    await app.until(() => app.box.feed.messages.get('m-b')?.folder_ids[0] === 'f-user');
    expect(['m-a', 'm-b', 'm-c'].map((id) => app.box.feed.messages.get(id)?.folder_ids)).toEqual([['f-user'], ['f-user'], ['f-inbox']]);
    expect(app.el.querySelector(BAR)).toBeNull();
    expect(app.el.querySelector('.mail-list .pane-header')).not.toBeNull();
  }, TIMEOUT);

  it('rows of two mailboxes offer neither Move nor spam', async () => {
    const app = await start(1440, true);
    await app.until(() => app.el.querySelector('[data-select="n-a"]') !== null);
    await app.press('[data-select="n-a"]');
    await app.press(`${BAR} [data-action="more"]`);
    expect(app.names(`${BAR} [data-action]`)).toEqual(['archive', 'trash', 'read', 'star', 'snooze']);
  }, TIMEOUT);

  it('Escape closes the menu first, then clears the ticks; the focus stays in the list', async () => {
    const app = await start(1024);
    await app.press(`${BAR} [data-action="more"]`);
    await app.escape();
    expect(app.el.querySelector('[role="menu"]')).toBeNull();
    expect(app.el.querySelector(`${BAR} [data-count="selected"]`)?.textContent).toBe('Selected: 2');
    await app.escape();
    expect(app.el.querySelector(BAR)).toBeNull();
    expect(app.el.querySelectorAll('.inbox-select:checked')).toHaveLength(0);
    expect(document.activeElement?.closest('.mail-list')).not.toBeNull();
  }, TIMEOUT);

  it('ticked and open are told apart', async () => {
    const app = await start(1440);
    await app.press('.inbox-row[data-message-id="m-a"]');
    const state = (id: string) => {
      const row = app.el.querySelector(`.inbox-row[data-message-id="${id}"]`);
      return [row?.closest('li')?.getAttribute('data-checked'), row?.getAttribute('aria-current')];
    };
    expect([state('m-a'), state('m-b'), state('m-c')]).toEqual([['true', 'true'], ['true', 'false'], ['false', 'false']]);
    expect(app.el.querySelector('.inbox')?.getAttribute('data-selecting')).toBe('true');
    await app.settle(); // the open message is marked read
  }, TIMEOUT);
});

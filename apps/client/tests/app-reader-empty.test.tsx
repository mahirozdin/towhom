// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.04b — the reader pane without a message, in the shipped app (docs/development/live-mvp/p22-design.md). Expected:
//   * after the start, and after the last message was archived, it says "Select a message to read it." with the keys that lead
//     to one, as they are set: a changed key changes the hint, a command without a key is not named;
//   * a phone has no such pane: there the list shows.
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ACC, cleanUpApps, mailbox, openApp, type Net, type SignInOptions } from './app-support';
import { folder } from './store-support';

cleanUpApps();
const { innerWidth } = window;
afterEach(() => { window.innerWidth = innerWidth; });
const TIMEOUT = 30_000;

async function start(o: SignInOptions = {}) {
  window.innerWidth = 1440;
  const net: Net = { online: true };
  mailbox(net, ACC, {
    folders: [folder('in', 'INBOX', 'inbox'), folder('ar', 'Archive', 'archive')],
    mails: [{ id: 'm-a', receivedAt: '2026-12-20T09:00:00Z', folders: ['in'], from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: 'Konu', seen: true }],
  });
  const app = await openApp(net, o);
  const shown = async (selector: string) => {
    await app.until(() => app.el.querySelector(selector) !== null);
    expect(app.el.querySelector(selector), selector).not.toBeNull();
  };
  const says = () => [...app.el.querySelectorAll('.mail-detail .pane-empty > :is(h2, p)')].map((x) => x.textContent);
  return Object.assign(app, { shown, says });
}

describe('the reader pane without a message (P22.04)', () => {
  it('after the start and after the last message was archived; a changed key changes the hint', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    expect(app.says()).toEqual(['Select a message to read it.', 'J / K to move, O to open']);
    await app.press('.inbox-row');
    await app.shown('.reader-bar [data-action="archive"]');
    expect(app.says()).toEqual([]);
    act(() => app.el.querySelector<HTMLElement>('.reader-bar [data-action="archive"]')?.focus());
    await app.press('.reader-bar [data-action="archive"]');
    await app.shown('.mail-detail .pane-empty');
    expect(document.activeElement).not.toBe(document.body);
    // the shortcut dialog: Next gets another key, then Open and both steps none
    const chord = async (key: string, code: string, more: KeyboardEventInit = {}) => {
      await act(async () => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...more })));
      await app.settle();
    };
    await chord('?', 'Slash', { shiftKey: true });
    await app.press('[data-shortcut="nav.next"] [data-action="record"]');
    await act(async () => app.el.querySelector<HTMLElement>('[data-shortcut="nav.next"] [data-action="record"]')?.focus());
    await chord('n', 'KeyN');
    expect(app.says()[1]).toBe('N / K to move, O to open');
    await app.press('[data-shortcut="nav.open"] [data-action="remove"]');
    expect(app.says()[1]).toBe('N / K to move');
    for (const c of ['nav.next', 'nav.previous']) await app.press(`[data-shortcut="${c}"] [data-action="remove"]`);
    expect(app.says()).toEqual(['Select a message to read it.']);
  }, TIMEOUT);

  it('Turkish; a phone shows the list', async () => {
    const app = await start({ language: 'tr' });
    await app.shown('.inbox-row');
    expect(app.says()).toEqual(['Okumak için bir ileti seçin.', 'J / K ile gezin, O ile aç']);
    await act(async () => {
      window.innerWidth = 390;
      window.dispatchEvent(new Event('resize'));
    });
    expect(app.el.querySelector('.mail-detail')).toBeNull();
    await app.press('.inbox-row');
    await app.shown('.reader-bar [data-action="archive"]');
    await app.press('.reader-bar [data-action="archive"]');
    await app.shown('.mail-list');
    expect(app.el.querySelector('.mail-detail')).toBeNull();
    await app.until(() => app.seen.some((s) => s.path === '/v1/actions'));
    await app.settle();
  }, TIMEOUT);
});

// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.04a — the one bar over the open message (docs/development/live-mvp/p22-design.md). Expected, in the shipped app:
//   * at 1440, 700 and 390 px the bar has exactly the controls of the table there, and every action is reachable once: in the
//     bar or in its More menu, never in both;
//   * a key pressed while a menu is open changes no mail; Escape gives the focus back to the button of the menu;
//   * after an action from the menu the focus is in the workspace and the next message is open;
//   * at the end of the list Next stays focused and does nothing.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
const { innerWidth } = window;
afterEach(() => {
  vi.restoreAllMocks();
  window.innerWidth = innerWidth;
});

const TIMEOUT = 30_000;
const LIST = [
  { name: 'DKIM-Signature', value: 'v=1; a=rsa-sha256; d=news.example; s=s1; h=from:list-unsubscribe:list-unsubscribe-post; bh=x; b=y' },
  { name: 'List-Unsubscribe', value: '<https://news.example/u?t=1>' },
  { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
];
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: ['in'], from: { name: 'Bülten', address: 'n@news.example' }, subject: `Konu ${id}`, seen: true,
});

async function start(width: number) {
  window.innerWidth = width;
  const net: Net = { online: true };
  mailbox(net, ACC, {
    folders: [folder('in', 'INBOX', 'inbox'), folder('ar', 'Archive', 'archive'), folder('junk', 'Spam', 'junk'), folder('tr', 'Trash', 'trash')],
    mails: [mail('m-a', 40), mail('m-b', 30), mail('m-c', 20)],
  });
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [], headers: LIST, headers_truncated: false }) },
  );
  const app = await openApp(net);
  const shown = async (selector: string) => {
    await app.until(() => app.el.querySelector(selector) !== null);
    expect(app.el.querySelector(selector), selector).not.toBeNull();
  };
  const open = async (id: string) => {
    await shown(`.inbox-row[data-message-id="${id}"]`);
    await app.press(`.inbox-row[data-message-id="${id}"]`);
    await shown(`.reader-message[data-message-id="${id}"][data-reader="ready"]`);
    await app.settle();
  };
  const key = async (k: string, code = `Key${k.toUpperCase()}`) => {
    await act(async () => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: k, code, bubbles: true, cancelable: true })));
    await app.settle();
  };
  const names = (selector: string) => [...app.el.querySelectorAll<HTMLElement>(selector)].map((x) => x.dataset['action']);
  const actions = () => app.seen.filter((s) => s.path === '/v1/actions').map((s) => (s.body as { action: string }).action);
  const focused = () => (document.activeElement as HTMLElement | null)?.dataset['action'];
  return Object.assign(app, { shown, open, key, names, actions, focused });
}

const TOOLS = ['follow-up', 'spam', 'unsubscribe', 'headers', 'source'];
const TABLE: [number, string[], string[]][] = [
  [1440, ['archive', 'trash', 'move', 'snooze', 'star', 'unread', 'more', 'previous', 'next'], [...TOOLS, 'close-reader']],
  [700, ['archive', 'trash', 'move', 'snooze', 'more'], ['star', 'unread', 'previous', 'next', ...TOOLS, 'close-reader']],
  [390, ['back', 'archive', 'trash', 'move', 'snooze', 'more'], ['star', 'unread', ...TOOLS]],
];

describe('the bar over the open message (P22.04)', () => {
  it.each(TABLE)('at %i px: its controls, and what is in More', async (width, bar, more) => {
    const app = await start(width);
    await app.open('m-b');
    expect(app.names('.reader-bar [data-action]')).toEqual(bar);
    expect(app.el.querySelectorAll('.reader-bar')).toHaveLength(1);
    await app.press('.reader-bar [data-action="more"]');
    expect(app.names('.reader-bar [role^="menuitem"]')).toEqual(more);
    // nothing of it a second time anywhere in the pane
    const all = app.names('.workspace-reader [data-action]');
    expect(all.filter((a, i) => all.indexOf(a) !== i)).toEqual([]);
    // every icon has a name
    for (const b of app.el.querySelectorAll('.reader-bar .btn-icon')) expect(b.getAttribute('aria-label')).toBeTruthy();
  }, TIMEOUT);

  it('E while a menu is open archives nothing; Escape gives the focus back to its button', async () => {
    const app = await start(1440);
    await app.open('m-b');
    for (const button of ['more', 'snooze', 'move']) {
      await app.press(`.reader-bar [data-action="${button}"]`);
      expect(document.activeElement?.closest('.menu'), button).not.toBeNull();
      await app.key('e');
      expect(app.el.querySelector('.menu'), button).not.toBeNull();
      await app.key('Escape', 'Escape');
      expect(app.el.querySelector('.menu'), button).toBeNull();
      expect(app.focused()).toBe(button);
    }
    expect(app.actions()).toEqual([]);
    await app.key('e');
    await app.until(() => app.actions().length > 0);
    expect(app.actions()).toEqual(['archive']);
  }, TIMEOUT);

  it('an action from the menu: the next message opens and the focus stays in the workspace', async () => {
    const app = await start(700);
    await app.open('m-a');
    await app.onOpen('spam');
    await app.shown('.reader-message[data-message-id="m-b"]');
    await app.until(() => app.actions().length > 0);
    expect(app.actions()).toEqual(['move']); // to the Spam folder
    expect(document.activeElement?.closest('.workspace')).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);

  it('Next and Previous walk the list; at its end the button keeps the focus and does nothing', async () => {
    const app = await start(1440);
    await app.open('m-b');
    const next = app.el.querySelector<HTMLElement>('.reader-bar [data-action="next"]');
    act(() => next?.focus());
    await app.press('.reader-bar [data-action="next"]');
    await app.shown('.reader-message[data-message-id="m-c"]');
    expect(next?.isConnected).toBe(true);
    expect(next?.getAttribute('aria-disabled')).toBe('true');
    expect(app.focused()).toBe('next');
    await app.press('.reader-bar [data-action="next"]');
    await app.shown('.reader-message[data-message-id="m-c"]');
    await app.press('.reader-bar [data-action="previous"]');
    await app.shown('.reader-message[data-message-id="m-b"]');
  }, TIMEOUT);
});

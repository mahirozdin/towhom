// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03b — the head of the message list in the shipped app (docs/development/live-mvp/p22-design.md). Expected:
//   * the title is the first heading of the page;
//   * New message stands in the head exactly while the sidebar's own button is out of sight (640 to 1023 px, or collapsed);
//   * the account filter is there with more than one mailbox and in a list over several, not in a folder, in Drafts or with
//     one mailbox; its choice narrows the list;
//   * there is no "Open commands" button; the palette opens with its shortcut.
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type Net, settle } from './app-support';
import { folder } from './store-support';

cleanUpApps();
// what the last step started ends before the page goes
afterEach(() => act(settle));
const TIMEOUT = 30_000;
const width = window.innerWidth;
afterEach(() => { window.innerWidth = width; });

const mail = (id: string, minute: number, folders: string[]): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${id}`, seen: true,
});

async function start(px: number, two = true) {
  window.innerWidth = px;
  const net: Net = { online: true, accounts: two ? [ACC, ACC2] : [ACC] };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-user', 'Projeler')], mails: [mail('m-a', 30, ['f-inbox'])] });
  if (two) mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: [mail('n-a', 20, ['g-inbox'])] });
  const app = await openApp(net);
  await app.until(() => app.el.querySelectorAll('.inbox-row').length === (two ? 2 : 1));
  await app.settle(); // the head knows the mailboxes after its own read
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const rows = () => [...app.el.querySelectorAll('.inbox-row')].map((x) => x.getAttribute('data-message-id'));
  return Object.assign(app, { has, rows });
}
const HEAD = '.mail-list .pane-header';
const FILTER = `${HEAD} #workspace-account-filter`;

describe('the list head (P22.03b)', () => {
  it('at 800 px New message opens the composer while the drawer is closed', async () => {
    const app = await start(800);
    expect(app.has('.workspace-sidebar')).toBe(false);
    expect([...app.el.querySelectorAll(`${HEAD} [data-action]`)].map((x) => x.getAttribute('data-action'))).toEqual(['toggle-sidebar', 'compose']);
    await app.press(`${HEAD} [data-action="compose"]`);
    await app.until(() => app.has('.composer'));
    expect(app.has('.workspace-reader .composer')).toBe(true);
    expect(app.has('.workspace-sidebar')).toBe(false);
  }, TIMEOUT);

  it('at 1280 px it comes with the collapsed sidebar and goes with the open one', async () => {
    const app = await start(1280);
    expect(app.has(`${HEAD} [data-action]`)).toBe(false);
    await app.press('.workspace-sidebar [data-action="toggle-sidebar"]');
    expect(app.has(`${HEAD} [data-action="toggle-sidebar"]`)).toBe(true);
    expect(app.has(`${HEAD} [data-action="compose"]`)).toBe(true);
    await app.press(`${HEAD} [data-action="toggle-sidebar"]`);
    expect(app.has(`${HEAD} [data-action]`)).toBe(false);
    expect([...app.el.querySelectorAll('h1')].map((x) => x.textContent)).toEqual(['All Inbox']);
  }, TIMEOUT);

  it('the filter narrows a list over several mailboxes and stands in no other', async () => {
    const app = await start(1440);
    expect(app.has(FILTER)).toBe(true);
    expect(app.el.querySelector(`${HEAD} label`)?.textContent).toContain('Mailbox');
    await act(async () => {
      const select = app.el.querySelector(FILTER) as HTMLSelectElement;
      select.value = ACC2;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await app.until(() => app.rows().length === 1);
    expect(app.rows()).toEqual(['n-a']);
    await app.press('[data-folder-id="f-user"]');
    expect(app.has(FILTER)).toBe(false);
    await app.press('[data-library="drafts"]');
    expect(app.has(FILTER)).toBe(false);
  }, TIMEOUT);

  it('one mailbox has no filter', async () => {
    const app = await start(1440, false);
    expect(app.has(FILTER)).toBe(false);
    await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true })));
    expect(app.has('.command-palette')).toBe(true);
  }, TIMEOUT);
});

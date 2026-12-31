// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03a — the bar over ticked rows in the shipped app (docs/development/live-mvp/p22-design.md). Expected at 1440, 1024 and 390 px:
//   * it stands in place of the list head, on a phone under the list with the count over it (P26.09), and says how many rows are ticked;
//   * each bulk action is there exactly once, in the bar or in its More menu: archive, delete, star, read, spam, move, snooze;
//   * Move from the menu moves every ticked message; an action the selection does not allow is absent;
//   * over several mailboxes (P24.04) Move and Report spam are there; what one mailbox does not have is off and names it;
//   * Escape clears the ticks, but not while a menu or a field has it.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, threeMailboxes, unmount, type Mail, type Net } from './app-support';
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

async function start(px: number, two = false, language?: string) {
  window.innerWidth = px;
  const net: Net = { online: true, accounts: two ? [ACC, ACC2] : [ACC] };
  const box = mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-junk', 'Spam', 'junk'), folder('f-trash', 'Çöp', 'trash'), folder('f-user', 'Projeler')],
    mails: [mail('m-a', 30), mail('m-b', 20), mail('m-c', 10)],
  });
  if (two) mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: [mail('n-a', 40, ['g-inbox'])] });
  const app = await openApp(net, language === undefined ? {} : { language });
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
  it.each([[1440, ['archive', 'trash', 'read', 'move']], [1024, ['archive', 'trash', 'read']], [390, ['move', 'archive', 'trash', 'read']]] as const)(
    'at %d px every action is there once', async (px, inBar) => {
      const app = await start(px);
      expect(app.el.querySelector('.mail-list .pane-header')).toBeNull();
      const count = app.el.querySelector(px === 390 ? '.selection-head [data-count="selected"]' : `${BAR} [data-count="selected"]`);
      expect(count?.textContent).toBe('Selected: 2');
      // under 360 px of list the eye gets the number, the screen reader the text
      expect(count?.classList.contains('visually-hidden')).toBe(px === 1024);
      expect(app.names(`${BAR} [data-action]`)).toEqual(inBar);
      await app.press(`${BAR} [data-action="more"]`);
      expect(app.names(`${BAR} [data-action]`).sort()).toEqual([...ACTIONS].sort());
      expect(app.names(`${BAR} [role="menuitem"]`)).toEqual(px !== 1024 ? ['star', 'spam', 'snooze'] : ['move', 'star', 'spam', 'snooze']);
    }, TIMEOUT);

  it.each([1440, 1024, 390])('Move at %d px moves all ticked messages', async (px) => {
    const app = await start(px);
    if (px === 1024) await app.press(`${BAR} [data-action="more"]`);
    await app.press(`${BAR} [data-action="move"]`);
    expect(document.activeElement?.getAttribute('role')).toBe('combobox');
    await app.press('[data-folder-target="f-user"]');
    await app.until(() => app.box.feed.messages.get('m-b')?.folder_ids[0] === 'f-user');
    expect(['m-a', 'm-b', 'm-c'].map((id) => app.box.feed.messages.get(id)?.folder_ids)).toEqual([['f-user'], ['f-user'], ['f-inbox']]);
    expect(app.el.querySelector(BAR)).toBeNull();
    expect(app.el.querySelector('.mail-list .pane-header')).not.toBeNull();
  }, TIMEOUT);

  it('rows of two mailboxes offer Move, and Report spam off where one has no Spam folder (P24.04)', async () => {
    const app = await start(1440, true);
    await app.until(() => app.el.querySelector('[data-select="n-a"]') !== null);
    await app.press('[data-select="n-a"]');
    await app.press(`${BAR} [data-action="more"]`);
    expect(app.names(`${BAR} [data-action]`)).toEqual(['archive', 'trash', 'read', 'move', 'star', 'spam', 'snooze']);
    const spam = app.el.querySelector<HTMLButtonElement>(`${BAR} [data-action="spam"]`);
    expect([spam?.disabled, spam?.querySelector('.menu-detail')?.textContent?.trim()]).toEqual([true, 'Not in generic 2']);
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

  it.each([['en', '3 messages selected', '2 messages selected', '1 message selected', 'Select a message to read it.'],
    ['tr-TR', '3 ileti seçili', '2 ileti seçili', '1 ileti seçili', 'Okumak için bir ileti seçin.']])(
    'the empty reader says how many are ticked, without keys; unticked it is as before; an open message stays (P26.18, %s)', async (language, three, two, one, none) => {
      const app = await start(1440, false, language);
      const says = () => [app.el.querySelector('.mail-detail .pane-empty h2')?.textContent, app.el.querySelector('.mail-detail .pane-empty p')?.textContent];
      expect(says()).toEqual([two, undefined]);
      await app.press('[data-select="m-c"]');
      expect(says()).toEqual([three, undefined]);
      await app.press('[data-select="m-c"]');
      await app.press('[data-select="m-b"]');
      expect(says()).toEqual([one, undefined]);
      await app.press('[data-select="m-a"]');
      expect(says()).toEqual([none, expect.stringContaining('J')]);
      await app.press('.inbox-row[data-message-id="m-c"]');
      for (const id of ['m-a', 'm-b', 'm-c']) await app.press(`[data-select="${id}"]`);
      expect(app.el.querySelector('.reader-message[data-message-id="m-c"]')).not.toBeNull();
      expect(app.el.querySelector('.mail-detail .pane-empty')).toBeNull();
      await app.settle();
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

describe('a selection over three mailboxes (P24.04)', () => {
  const FATURALAR = 'path:["faturalar"]';
  async function three(px: number, ...ticked: string[]) {
    window.innerWidth = px;
    const net: Net = { online: true };
    const { places } = threeMailboxes(net);
    const app = await openApp(net);
    await app.until(() => app.el.querySelectorAll('.inbox-row').length === 3);
    await app.settle();
    for (const id of ticked) await app.press(`[data-select="${id}"]`);
    const key = (name: string) => act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: name, code: name, bubbles: true, cancelable: true }));
    });
    const options = () => [...app.el.querySelectorAll<HTMLElement>('.menu-search [role="option"]')];
    const search = async (text: string) => {
      await app.type('.menu-search input', text);
      return options().map((o) => o.dataset['folderTarget']);
    };
    const asked = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions');
    return Object.assign(app, { places, key, options, search, asked });
  }

  it('"Vergi" is only in one of them: it is there, off, and says where it is missing; Enter and a click do nothing', async () => {
    const app = await three(1440, 'a1', 'g1');
    await app.onTicked('move');
    expect(await app.search('vergi')).toHaveLength(1);
    const [vergi] = app.options();
    expect([vergi?.getAttribute('aria-disabled'), vergi?.getAttribute('aria-selected'), vergi?.querySelector('small')?.textContent])
      .toEqual(['true', 'false', 'Not in deniz.aksoy@posta.example']);
    expect(app.el.querySelector('.menu-search input')?.hasAttribute('aria-activedescendant')).toBe(false);
    await app.key('Enter');
    await act(async () => vergi?.click());
    await app.settle();
    expect(app.options()).toHaveLength(1); // still open
    expect(app.asked()).toEqual([]);
    expect(app.el.querySelectorAll('.inbox-row')).toHaveLength(3);
  }, TIMEOUT);

  it('typing finds a folder without case and with the Turkish i, over three mailboxes', async () => {
    const app = await three(1440, 'a1', 'g1', 'j1');
    await app.onTicked('move');
    expect(await app.search('FATURA')).toEqual([FATURALAR]);
    expect(await app.search('fatura')).toEqual([FATURALAR]);
    expect((await app.search('ISIK')).length).toBe(1);
    expect(app.options()[0]?.textContent).toBe('IşıkNot in deniz.aksoy@posta.example and iletisim@kiyidernegi.example');
    await app.search('fatura');
    await app.key('Enter');
    await app.until(() => app.asked().length === 3);
    expect(app.places().map((x) => x?.filter((f) => f.endsWith('-fa')))).toEqual([['a-fa'], ['g-fa'], ['j-fa']]);
  }, TIMEOUT);

  it('Report spam puts each message in the Spam folder of its own mailbox', async () => {
    const app = await three(1440, 'a1', 'g1');
    await app.onTicked('spam');
    await app.until(() => app.asked().length === 2);
    await app.settle();
    expect(app.places().slice(0, 2)).toEqual([['a-ju'], ['g-ju']]);
    expect([...app.el.querySelectorAll<HTMLElement>('.inbox-row')].map((x) => x.dataset['messageId'])).toEqual(['j1']);
  }, TIMEOUT);

  // P24.05, case 14, in a list of today where the accounts differ: a label keeps a sent message in Sent, a folder does not
  it('one action, two answers: the row of IMAP leaves Sent, that of Gmail stays, and the open message moves on only with its own row', async () => {
    window.innerWidth = 1440;
    for (const open of ['a1', 'g1']) {
      const net: Net = { online: true };
      const { places } = threeMailboxes(net);
      for (const [acc, x] of [[ACC, 'a'], [ACC2, 'g']] as const) {
        const feed = net.feeds?.get(acc);
        const m = feed?.messages.get(`${x}1`);
        feed?.folders.set(`${x}-se`, folder(`${x}-se`, 'Sent', 'sent'));
        if (m) m.folder_ids = x === 'g' ? ['g-all', 'g-se'] : ['a-se'];
      }
      const app = await openApp(net);
      const rows = () => [...app.el.querySelectorAll<HTMLElement>('.inbox-row')].map((x) => x.dataset['messageId']);
      const reading = () => app.el.querySelector('.reader-message')?.getAttribute('data-message-id');
      await app.press('.tree-item[data-view="sent"]');
      await app.until(() => rows().length === 2);
      await app.press(`.inbox-row[data-message-id="${open}"]`);
      await app.until(() => reading() === open);
      for (const id of ['a1', 'g1']) await app.press(`[data-select="${id}"]`);
      await app.onTicked('move');
      await app.press(`[data-folder-target='${FATURALAR}']`);
      expect(rows()).toEqual(['g1']);
      await app.until(() => places()[0]?.[0] === 'a-fa' && places()[1]?.includes('g-fa') === true);
      await app.settle();
      expect(rows()).toEqual(['g1']);
      expect(app.el.querySelector('.mail-notice [role="status"]')?.textContent).toMatch(/2/);
      expect(reading()).toBe('g1');
      await unmount();
    }
  }, TIMEOUT);

  it.each([1440, 1024, 390])('at %d px every icon has a name and shows it to the pointer and to the keyboard; Move is there once', async (px) => {
    const app = await three(px, 'a1', 'g1', 'j1');
    const buttons = [...app.el.querySelectorAll<HTMLButtonElement>(`${BAR} .btn-icon, .selection-head .btn-icon`)];
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    const tooltip = () => app.el.querySelector(`${BAR} .tooltip, .selection-head .tooltip`)?.firstChild?.textContent;
    for (const b of buttons) {
      const name = b.getAttribute('aria-label');
      expect(name).toBeTruthy();
      await act(async () => b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
      await app.until(() => tooltip() !== undefined);
      expect(tooltip(), `${name} under the pointer`).toBe(name);
      await act(async () => b.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
      expect(tooltip()).toBeUndefined();
      await act(async () => b.focus());
      await app.until(() => tooltip() !== undefined);
      expect(tooltip(), `${name} with the focus`).toBe(name);
      await act(async () => b.blur());
    }
    const moves = () => app.el.querySelectorAll(`${BAR} [data-action="move"]`).length;
    const inBar = moves();
    await app.press(`${BAR} [data-action="more"]`);
    expect([inBar, moves()]).toEqual(px === 1024 ? [0, 1] : [1, 1]);
  }, TIMEOUT);
});

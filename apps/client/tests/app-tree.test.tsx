// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03b, P24.07 — the sidebar of the shipped app (docs/development/folders/p24-shared-boxes.md, docs/product/ux.md UX-02, UX-13).
// Expected:
//   * provider folders of the same name are one row with the sum of their numbers and the mail of all its mailboxes; it says in
//     which mailboxes it is; the account filter narrows it without leaving it; without its last folder Primary opens;
//   * the list of provider folders folds, by keyboard too; the choice is kept over a reload, a damaged one means open;
//   * a mailbox is one row with its address and its state in words, and opens the details of the sync; without folders;
//   * a mailbox whose sign-in was refused says so, in the tree and over the list, with the way to renew it;
//   * started offline the tree comes from the device; a mailbox without a folder has its row, and nothing keeps loading;
//   * counts of mail are unread messages, a count of 0 is not shown, and each number has its text;
//   * Primary stands before All Inbox; the account filter narrows its list and no number (P26.01);
//   * above 99 a count is "99+", in its text the exact number (P24.06);
//   * the sections stand in the order of the specification, those of a decision model only with one;
//   * the foot says how the sync stands; over the list there is a notice only while something is wrong.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, ACC2, ACC3, cleanUpApps, connectivity, mailbox, openApp, signedIn, threeMailboxes, unmount, type Mail, type MountedApp, type Net, settle } from './app-support';
import { account, folder } from './store-support';

cleanUpApps();
// what the last step started ends before the page goes
afterEach(() => act(settle));
afterEach(() => vi.restoreAllMocks());
const TIMEOUT = 30_000;

const mail = (id: string, minute: number, folders: string[], seen = false): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${id}`, seen,
});

function world(over: Partial<Net> = {}): Net {
  const net: Net = { online: true, accounts: [ACC, ACC2], ...over };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-user', 'Projeler')], mails: [mail('m-a', 30, ['f-inbox']), mail('m-b', 20, ['f-user'], true)] });
  mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox'), folder('g-user', 'Okul')], mails: [mail('n-a', 25, ['g-inbox']), mail('n-b', 15, ['g-inbox']), mail('n-c', 10, ['g-inbox'], true)] });
  return net;
}

const A = 'deniz@kuzeyatolye.example';
const G = 'deniz.aksoy@posta.example';
const J = 'iletisim@kiyidernegi.example';
const box = (id: string) => `[data-section="accounts"] [data-account="${id}"]`;
const FOLD = '[data-section="provider-folders"] .tree-fold';
const group = (name: string) => `[data-kind="group"][data-folder-key='path:${JSON.stringify([name])}']`;
function hands(app: Pick<MountedApp, 'el' | 'until'>) {
  const q = (selector: string) => app.el.querySelector<HTMLElement>(selector);
  const shown = async (selector: string, there = true) => {
    await app.until(() => (q(selector) !== null) === there);
    expect(q(selector) !== null, selector).toBe(there);
  };
  const rows = () => [...app.el.querySelectorAll<HTMLElement>('.inbox-row')].map((x) => x.dataset['messageId']);
  const lists = async (...ids: string[]) => {
    await app.until(() => rows().join() === ids.join());
    expect(rows()).toEqual(ids);
  };
  const texts = (selector: string) => [...app.el.querySelectorAll(selector)].map((x) => x.textContent);
  const title = () => q('#workspace-list-title')?.textContent;
  const selection = () => q('.workspace')?.dataset['selection'];
  const filter = (id: string) => act(async () => {
    const x = q('#workspace-account-filter') as HTMLSelectElement;
    x.value = id;
    x.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return { q, shown, rows, lists, texts, title, selection, filter };
}
async function start(net = world()) {
  const app = await openApp(net);
  const h = hands(app);
  await h.shown('.inbox-row[data-message-id="n-b"]');
  await app.settle();
  return Object.assign(app, h);
}
/** Three mailboxes with "Faturalar" in each (P24.03). */
async function three(more: Mail[] = [], change: (net: Net) => void = () => undefined, language?: string, first = ['a1', 'g1', 'j1']) {
  const net: Net = { online: true };
  threeMailboxes(net, more);
  change(net);
  const app = await openApp(net, language === undefined ? {} : { language });
  const h = hands(app);
  await h.lists(...first);
  await app.settle();
  return Object.assign(app, h, { sync: () => act(async () => app.c.online()) });
}
const feedOf = (net: Net, id: string) => {
  const f = net.feeds?.get(id);
  if (!f) throw new Error('no such mailbox');
  return f;
};
const BILLS = [mail('a-f', 10, ['a-fa']), mail('g-f', 12, ['g-fa', 'g-all']), mail('j-f', 11, ['j-fa'], true)];

describe('folders in your accounts (P24.07)', () => {
  it('one row per name, with the sum of the numbers and the mail of every mailbox', async () => {
    const app = await three(BILLS);
    expect(app.texts('[data-section="provider-folders"] .tree-name')).toEqual(['All Mail', 'Faturalar', 'Işık', 'Vergi']);
    expect(app.q(group('faturalar'))?.textContent).toBe('FaturalarProvider folder22 unread');
    expect(app.q(group('faturalar'))?.hasAttribute('data-folder-id')).toBe(false);
    expect(app.q(group('vergi'))?.dataset['folderId']).toBe('a-ve');
    await app.press(group('faturalar'));
    await app.lists('g-f', 'j-f', 'a-f');
    expect(app.selection()).toBe('group:path:["faturalar"]');
    expect(app.title()).toBe('Faturalar');
    expect(app.q('.pane-kind')?.textContent).toBe(`Provider folder · ${A}, ${G}, ${J}`);
    expect(app.q(group('faturalar'))?.getAttribute('aria-current')).toBe('page');
    expect([...app.el.querySelectorAll('.inbox-row .inbox-account')].map((x) => x.getAttribute('title'))).toEqual([G, J, A]);
  }, TIMEOUT);

  it('says in which mailboxes it is: to the pointer, to a screen reader and to the focus of the keyboard', async () => {
    const app = await three();
    const row = app.q(group('faturalar'));
    const said = `In ${A}, ${G}, ${J}`;
    expect(row?.title).toBe(`Faturalar\n${said}`);
    const tip = app.el.ownerDocument.getElementById(row?.getAttribute('aria-describedby') ?? '');
    expect(tip?.textContent).toBe(said);
    expect(tip?.className).toBe('visually-hidden');
    vi.spyOn(row as HTMLElement, 'matches').mockReturnValue(true); // the focus is there by the keyboard
    await act(async () => row?.focus());
    await app.until(() => tip?.getAttribute('role') === 'tooltip');
    expect(tip?.className).toContain('tooltip');
    await act(async () => void row?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(tip?.className).toBe('visually-hidden');
  }, TIMEOUT);

  it('a folder that is only called "Archive" is a row of its own, with the address; Turkish', async () => {
    const app = await three([], (net) => feedOf(net, ACC).folders.set('a-own', folder('a-own', 'Arşiv')), 'tr-TR');
    expect(app.texts('[data-section="provider-folders"] .tree-name')).toContain(`Arşiv · ${A}`);
    expect(app.q('[data-view="archive"] .tree-name')?.textContent).toBe('Arşiv');
    expect(app.q('[data-section="provider-folders"] h2')?.textContent).toBe('Hesaplarınızdaki klasörler');
    expect(app.q(group('vergi'))?.title).toBe(`Vergi\nBulunduğu hesaplar: ${A}`);
  }, TIMEOUT);

  it('the account filter narrows the open row and stays in it; a new message starts from that mailbox', async () => {
    const app = await three(BILLS);
    await app.press(group('faturalar'));
    await app.lists('g-f', 'j-f', 'a-f');
    const from = async () => {
      await app.press('[data-action="compose"]');
      await app.until(() => app.q('#composer-from') !== null);
      await app.settle();
      const text = app.q('.composer-row[data-field="from"]')?.textContent ?? app.q('#composer-from')?.textContent ?? '';
      const select = app.q('select#composer-from') as HTMLSelectElement | null;
      const said = select?.selectedOptions[0]?.textContent ?? text;
      await app.press('[data-action="composer-close"]');
      return said;
    };
    expect(await from()).toContain(A);
    await app.filter(ACC2);
    await app.lists('g-f');
    expect(app.selection()).toBe('group:path:["faturalar"]');
    expect(app.q(group('faturalar'))?.textContent).toContain('2 unread');
    expect(await from()).toContain(G);
    await app.filter('');
    await app.lists('g-f', 'j-f', 'a-f');
    // a row of one mailbox needs no filter, and one that is set for another mailbox does not empty it
    await app.filter(ACC2);
    await app.press(group('vergi'));
    expect(app.q('#workspace-account-filter')).toBeNull();
    expect(app.q('.workspace')?.dataset['filter']).toBe('all');
    await app.press('[data-view="all"]');
    await app.lists('g1');
  }, TIMEOUT);

  it('an open row stays with its other folders; without any Primary opens under its title', async () => {
    const app = await three(BILLS);
    await app.press(group('faturalar'));
    await app.lists('g-f', 'j-f', 'a-f');
    feedOf(app.net, ACC2).deleteFolder('g-fa');
    await app.sync();
    await app.lists('j-f', 'a-f');
    const [a, j] = [feedOf(app.net, ACC), feedOf(app.net, ACC3)];
    a.folders.set('a-fa', { folder_id: 'a-fa', name: 'Ödemeler', path: ['Ödemeler'], revision: 2 });
    a.emit('folder.updated', 'a-fa', 2, []);
    await app.sync();
    await app.lists('j-f');
    expect(app.selection()).toBe('group:path:["faturalar"]');
    j.deleteFolder('j-fa');
    await app.sync();
    await app.until(() => app.selection() === 'view:primary');
    expect([app.selection(), app.title()]).toEqual(['view:primary', 'Primary']);
    await app.lists('a1', 'g1', 'j1');
  }, TIMEOUT);

  it('its mailbox is removed while the row is open', async () => {
    const app = await three([mail('a-v', 10, ['a-ve']), ...BILLS]);
    await app.press(group('vergi'));
    await app.lists('a-v');
    app.net.routes?.unshift({ method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: [ACC2, ACC3].map((id) => feedOf(app.net, id).account) }) });
    await app.sync();
    await app.until(() => app.title() === 'Primary');
    expect(app.title()).toBe('Primary');
    await app.lists('g1', 'j1');
    expect(app.q(group('vergi'))).toBeNull();
    expect(app.q(group('faturalar'))?.textContent).toContain('1 unread');
  }, TIMEOUT);

  it('folds and stays folded after a reload; a damaged choice means open', async () => {
    const app = await start();
    const heading = app.q(FOLD) as HTMLButtonElement;
    const list = () => app.q(`[id="${heading.getAttribute('aria-controls')}"]`);
    expect([heading.tagName, heading.tabIndex, heading.getAttribute('aria-expanded'), list()?.hidden]).toEqual(['BUTTON', 0, 'true', false]);
    expect(heading.querySelector('.icon')).not.toBeNull();
    await app.press(FOLD);
    expect([app.q(FOLD)?.getAttribute('aria-expanded'), list()?.hidden]).toEqual(['false', true]);
    await app.settle();
    await unmount();
    const again = await signedIn(app.store, app.seen, app.net, connectivity());
    await hands(again).shown(`${FOLD}[aria-expanded="false"]`);
    await (app.store as unknown as { call(m: string, ...a: unknown[]): Promise<unknown> }).call('setSetting', 'tree.provider_folders', { not: 'a choice' });
    await unmount();
    const damaged = await signedIn(app.store, app.seen, app.net, connectivity());
    await hands(damaged).shown('[data-folder-id="g-user"]');
    await damaged.settle();
    expect(hands(damaged).q(FOLD)?.getAttribute('aria-expanded')).toBe('true');
  }, TIMEOUT);

  it('names with signs, from right to left and very long are plain text with the whole name in the tooltip', async () => {
    const long = 'Uzun'.repeat(75);
    const names = ['<b>kalın</b>', 'مجلد العمل', long];
    const app = await three([], (net) => names.forEach((n, i) => feedOf(net, ACC).folders.set(`a-${i}`, { folder_id: `a-${i}`, name: n, path: [n], revision: 1 })));
    names.forEach((n, i) => {
      const row = app.q(`[data-folder-id="a-${i}"]`);
      expect(row?.querySelector('.tree-name')?.textContent).toBe(n);
      expect(row?.querySelector('.tree-name')?.getAttribute('dir')).toBe('auto');
      expect(row?.title.startsWith(n)).toBe(true);
    });
    expect(app.q('.mailbox-tree b')).toBeNull();
  }, TIMEOUT);

  it('without an entry the section is not there; one mailbox needs no scope', async () => {
    const net: Net = { online: true };
    mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-sent', 'Sent', 'sent')], mails: [mail('m-a', 30, ['f-inbox'])] });
    const app = await openApp(net);
    const h = hands(app);
    await h.lists('m-a');
    expect(h.q('[data-section="provider-folders"]')).toBeNull();
    expect(h.texts('[data-section="accounts"] .tree-mailbox-name')).toHaveLength(1);
    feedOf(net, ACC).folders.set('f-user', folder('f-user', 'Projeler'));
    feedOf(net, ACC).emit('folder.created', 'f-user', 1, []);
    await act(async () => app.c.online());
    await h.shown('[data-folder-id="f-user"]');
    expect(h.q('[data-folder-id="f-user"]')?.title).toBe('Projeler');
    expect(h.q('[data-folder-id="f-user"]')?.hasAttribute('aria-describedby')).toBe(false);
  }, TIMEOUT);

  it("the provider's Drafts names the recipients", async () => {
    const app = await three([{ ...mail('a-d', 10, ['a-dr']), to: [{ name: 'Can', address: 'can@example.org' }], draft: true }],
      (net) => feedOf(net, ACC).folders.set('a-dr', folder('a-dr', 'Drafts', 'drafts')));
    const row = '[data-kind="group"][data-role="drafts"]';
    expect(app.q(`${row} .tree-name`)?.textContent).toBe('Drafts in your accounts');
    await app.press(row);
    await app.lists('a-d');
    await app.until(() => app.q('.inbox-row .inbox-sender')?.textContent === 'To: Can');
    expect(app.q('.inbox-row .inbox-sender')?.textContent).toBe('To: Can');
  }, TIMEOUT);
});

describe('accounts of the tree (P24.07)', () => {
  it('one row each with the address and its state in words, and no folders', async () => {
    const app = await three([], (net) => {
      const to = (id: string, connection_state: 'pending' | 'degraded') => { feedOf(net, id).account = { ...feedOf(net, id).account, connection_state }; };
      to(ACC2, 'pending');
      to(ACC3, 'degraded');
      net.routes?.unshift({ method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: [ACC, ACC2, ACC3].map((id) => feedOf(net, id).account) }) });
    });
    expect(app.texts('[data-section="accounts"] .tree-mailbox-name')).toEqual([A, G, J]);
    const state = (id: string) => app.q(`${box(id)} .tree-state`);
    expect([ACC, ACC2, ACC3].map((id) => [app.q(box(id))?.dataset['state'], state(id)?.textContent, state(id)?.classList.contains('visually-hidden'), state(id)?.querySelector('.icon') !== null])).toEqual([
      ['connected', 'Connected', true, false], ['pending', 'Connecting', false, false], ['degraded', 'Sync problems', false, true],
    ]);
    expect(app.q('[data-section="accounts"] .tree-item, [data-section="accounts"] .tree-count')).toBeNull();
  }, TIMEOUT);

  it('a press opens the details of the sync, and the focus comes back', async () => {
    const app = await start();
    const row = `${box(ACC2)} .account-row`;
    await app.shown(`${box(ACC2)} button.account-row`);
    expect(app.q(row)?.title).toBe('Sync details');
    app.q(row)?.focus();
    await app.press(row);
    expect(document.querySelectorAll('[role="dialog"] .sync-health-mailboxes li')).toHaveLength(2);
    await app.press('[data-action="sync-details-close"]');
    expect(document.activeElement).toBe(app.q(row));
  }, TIMEOUT);

  it('a refused sign-in is told in the tree and over the list, with the way to renew it', async () => {
    const net = world();
    const app = await start(net);
    expect(app.q('[data-problem="sign-in"]')).toBeNull();
    const refused = { ...account(ACC2, 2), connection_state: 'auth_required' as const };
    const feed = net.feeds?.get(ACC2);
    if (!feed) throw new Error('no second mailbox');
    feed.account = refused;
    net.routes?.unshift({ method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: [account(ACC), refused] }) });
    feed.emit('account.updated', ACC2, 2, [{ key: 'connection_state', type: 'code', value: 'auth_required' }]);
    await act(async () => app.c.online());
    await app.shown(`${box(ACC2)}[data-state="auth_required"]`);
    expect(app.q(`${box(ACC2)} .tree-state`)?.textContent).toBe('Needs sign-in');
    expect(app.q(`${box(ACC2)} .account-row`)?.tagName).toBe('BUTTON');
    expect(app.q(`.mail-list [data-account-id="${ACC2}"][data-problem="sign-in"] [data-action="mailbox-reconnect"]`)).not.toBeNull();
    await app.shown('[data-sync-foot][data-level="attention"]');
    expect(app.q('[data-sync-foot]')?.textContent).toMatch(/^generic 2: sign-in needed$/);
  }, TIMEOUT);
});

describe('offline and before the first folders (P24.07)', () => {
  /** Nothing in the page says that it is still loading. */
  const waiting = (el: HTMLElement) => [...el.querySelectorAll('.inbox-skeleton, .skeleton, [aria-busy="true"]')].map((x) => x.className);

  it('started offline the folders, their numbers and mail, and the accounts come from the device', async () => {
    const app = await three(BILLS);
    // the sign-in of this harness asks for the organization; a restored session knows it. Nothing else is answered
    const gone = () => { throw new TypeError('Failed to fetch'); };
    app.net.routes?.unshift({ method: 'GET', path: /^(?!\/v1\/me$)/, answer: gone }, { method: 'POST', path: /./, answer: gone });
    // what changed at the provider since then cannot be known
    feedOf(app.net, ACC2).deleteFolder('g-fa');
    await unmount();
    const next = await signedIn(app.store, app.seen, app.net, connectivity());
    const h = hands(next);
    await h.shown(group('faturalar'));
    await h.lists('a1', 'g1', 'j1');
    await next.settle();
    expect(h.texts('[data-section="provider-folders"] .tree-name')).toEqual(['All Mail', 'Faturalar', 'Işık', 'Vergi']);
    expect(h.q(group('faturalar'))?.textContent).toBe('FaturalarProvider folder22 unread');
    expect(h.texts('[data-section="accounts"] .tree-mailbox-name')).toEqual([A, G, J]);
    expect([ACC, ACC2, ACC3].map((id) => h.q(box(id))?.dataset['state'])).toEqual(['connected', 'connected', 'connected']);
    await next.press(group('faturalar'));
    await h.lists('g-f', 'j-f', 'a-f');
    expect(h.title()).toBe('Faturalar');
    expect(waiting(next.el)).toEqual([]);
  }, TIMEOUT);

  it('a mailbox without any folder has its row; the folders of the others stand, and its first one joins them', async () => {
    const app = await three([], (net) => {
      const feed = feedOf(net, ACC3);
      feed.folders.clear();
      feed.messages.clear();
    }, undefined, ['a1', 'g1']);
    expect(app.texts('[data-section="accounts"] .tree-mailbox-name')).toEqual([A, G, J]);
    expect(app.q(group('faturalar'))?.title).toBe(`Faturalar\nIn ${A}, ${G}`);
    await app.filter(ACC3);
    await app.shown('.mail-list .pane-empty');
    expect(app.rows()).toEqual([]);
    expect(waiting(app.el)).toEqual([]);
    const feed = feedOf(app.net, ACC3);
    feed.folders.set('j-fa', { ...folder('j-fa', 'faturalar'), path: ['faturalar'] });
    feed.emit('folder.created', 'j-fa', 1, []);
    await app.sync();
    await app.until(() => app.q(group('faturalar'))?.title.includes(J) === true);
    expect(app.q(group('faturalar'))?.title).toBe(`Faturalar\nIn ${A}, ${G}, ${J}`);
  }, TIMEOUT);

  it('the only mailbox has no folder yet: the boxes and its row, no empty section, no spinner', async () => {
    const net: Net = { online: true };
    mailbox(net, ACC, { folders: [], mails: [] });
    const app = await openApp(net);
    const h = hands(app);
    await h.shown('.mail-list .pane-empty');
    await app.settle();
    expect([...app.el.querySelectorAll('.tree-section')].map((x) => x.getAttribute('data-section'))).toEqual(['views', 'accounts']);
    expect(app.tree()).toEqual([ACC]);
    expect(h.title()).toBe('Primary');
    expect(waiting(app.el)).toEqual([]);
  }, TIMEOUT);
});

describe('sections and counts of the tree (P22.03b)', () => {
  it('without a decision model: the combined boxes, then the folders and the accounts; each number has its text', async () => {
    const app = await start();
    const sections = () => [...app.el.querySelectorAll('.tree-section')].map((x) => x.getAttribute('data-section'));
    expect(sections()).toEqual(['views', 'provider-folders', 'accounts']);
    const all = app.q('.tree-item[data-view="all"]');
    expect(all?.querySelector('.tree-count')?.textContent).toBe('3');
    expect(all?.querySelector('.tree-count')?.getAttribute('aria-hidden')).toBe('true');
    expect(all?.textContent).toContain('3 unread');
    expect(app.q('[data-section="views"] [data-library="drafts"] .tree-count')).toBeNull();
    expect(app.q('[data-folder-id="f-user"] .tree-count')).toBeNull();
    // the settings left the sidebar
    expect(app.q('.workspace-sidebar input, .workspace-sidebar select')).toBeNull();
    const entries = [...app.el.querySelectorAll<HTMLElement>('[data-section="views"] .tree-item')];
    expect(entries.map((x) => x.dataset['view'] ?? x.dataset['library'])).toEqual(['primary', 'all', 'starred', 'snoozed', 'drafts', 'sent', 'scheduled', 'archive', 'junk', 'trash']);
    for (const quiet of ['starred', 'sent', 'archive', 'junk', 'trash']) expect(app.q(`[data-view="${quiet}"] .tree-count`)).toBeNull();
  }, TIMEOUT);

  it('Primary first, then All Inbox; the account filter narrows the list, never the numbers (P26.01, row 13)', async () => {
    const app = await start();
    const numbers = () => app.texts('[data-view="primary"] .tree-count, [data-view="all"] .tree-count');
    expect(app.texts('[data-section="views"] .tree-name').slice(0, 2)).toEqual(['Primary', 'All Inbox']);
    expect(['primary', 'all'].map((v) => app.q(`[data-view="${v}"] .icon`)?.innerHTML).filter((x, i, all) => all.indexOf(x) === i)).toHaveLength(2);
    expect(numbers()).toEqual(['3', '3']);
    await app.press('[data-view="primary"]');
    await app.lists('m-a', 'n-a', 'n-b', 'n-c');
    expect([app.selection(), app.title()]).toEqual(['view:primary', 'Primary']);
    await app.filter(ACC);
    await app.lists('m-a');
    await app.settle();
    expect([app.selection(), ...numbers()]).toEqual(['view:primary', '3', '3']);
  }, TIMEOUT);

  it('a count above 99 is "99+" in every row and says the exact number (P24.06)', async () => {
    const net: Net = { online: true, accounts: [ACC, ACC2] };
    mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox')], mails: [mail('m-a', 30, ['f-inbox'])] });
    mailbox(net, ACC2, {
      folders: [folder('g-inbox', 'INBOX', 'inbox'), folder('g-user', 'Okul'), folder('g-junk', 'Spam', 'junk')],
      mails: Array.from({ length: 100 }, (_, i) => [mail(`n-${i}`, 10, ['g-inbox']), mail(`s-${i}`, 10, ['g-junk']), mail(`u-${i}`, 10, ['g-user'])]).flat(),
    });
    const app = await openApp(net);
    const h = hands(app);
    const says = (selector: string) => [h.q(`${selector} .tree-count`)?.textContent, h.q(`${selector} .tree-count + .visually-hidden`)?.textContent];
    await app.until(() => says('[data-view="all"]')[1] === '101 unread');
    expect(says('[data-view="primary"]')).toEqual(['99+', '101 unread']); // P26.01: without a folder both hold the same
    expect(says('[data-view="all"]')).toEqual(['99+', '101 unread']);
    expect(says('[data-view="junk"]')).toEqual(['99+', '100 unread']);
    expect(says('[data-folder-id="g-user"]')).toEqual(['99+', '100 unread']);
  }, TIMEOUT);

  it('snoozing raises Snoozed by one', async () => {
    const reminders: object[] = [];
    const net = world();
    net.routes?.push(
      { method: 'GET', path: '/v1/reminders', answer: () => ({ reminders }) },
      { method: 'POST', path: '/v1/reminders', answer: (s) => {
        const made = { ...(s.body as object), reminder_id: 'r-1', state: 'pending', notified: false };
        reminders.push(made);
        return made;
      } },
    );
    const app = await start(net);
    expect(app.q('[data-library="snoozed"] .tree-count')).toBeNull();
    await app.press('.inbox-row[data-message-id="n-a"]');
    await app.shown('.workspace-reader [data-action="snooze"]');
    await app.press('.workspace-reader [data-action="snooze"]');
    await app.press('[data-reminder-picker="snooze"] [data-preset]');
    await app.shown('[data-library="snoozed"] .tree-count');
    expect(app.q('[data-library="snoozed"]')?.textContent).toMatch(/1 message$/);
  }, TIMEOUT);

  it('"Not sent" comes with a failed send, stands first, and goes with it', async () => {
    const app = await start();
    const call = (app.store as unknown as { call(m: string, ...a: unknown[]): Promise<{ sendKey?: string }> }).call.bind(app.store);
    expect(app.q('[data-library="unsent"]')).toBeNull();
    const draftId = '00000000-0000-4000-8000-0000000000d1';
    await call('saveDraft', { draftId, accountId: ACC, to: ['can@example.org'], cc: [], subject: 'Teklif', body: 'Merhaba' });
    const { sendKey } = await call('queueSend', draftId);
    await call('failSend', draftId, sendKey, 'permission_denied', false);
    app.net.feeds?.get(ACC)?.createMessage(Date.parse('2026-12-21T09:00:00Z'), ['f-inbox']); // the next run reads the lists again
    await act(async () => app.c.online());
    await app.shown('[data-library="unsent"]');
    expect(app.q('[data-section="views"] .tree-item')?.getAttribute('data-library')).toBe('unsent');
    expect(app.q('[data-library="unsent"]')?.textContent).toMatch(/1 message$/);
    await app.press('[data-library="unsent"]');
    await app.press('[data-action="dismiss-send"]');
    await app.press('[data-action="dismiss-send-confirm"]');
    await app.shown('[data-library="unsent"]', false);
    expect(app.q('.workspace')?.getAttribute('data-selection')).toBe('view:primary');
  }, TIMEOUT);

  it('with a decision model its views stand under Focus', async () => {
    const net = world({ features: ['classification'] });
    const app = await openApp(net);
    const h = hands(app);
    await h.shown('.tree-item[data-view="important"]');
    await h.shown(box(ACC2));
    expect([...app.el.querySelectorAll('.tree-section')].map((x) => x.getAttribute('data-section'))).toEqual(['views', 'focus', 'library', 'provider-folders', 'accounts']);
    expect([...app.el.querySelectorAll('.tree-heading')].map((x) => [x.textContent, x.classList.contains('visually-hidden')]))
      .toEqual([['Views', true], ['Focus', false], ['Library', false], ['Folders in your accounts', false], ['Accounts', false]]);
  }, TIMEOUT);
});

describe('the state of the sync (P22.03b)', () => {
  it('the foot says it is up to date and opens the details; the list has a notice only offline', async () => {
    const app = await start();
    await app.shown('[data-sync-foot][data-level="ok"]');
    expect(app.q('[data-sync-foot]')?.textContent).toMatch(/^Up to date, /);
    expect(app.q('.sync-health')).toBeNull();
    app.q('[data-sync-foot]')?.focus();
    await app.press('[data-sync-foot]');
    const dialog = app.el.ownerDocument.querySelector('[role="dialog"] .sync-health-mailboxes');
    expect(dialog?.querySelectorAll('li')).toHaveLength(2);
    await app.press('[data-action="sync-details-close"]');
    expect(document.activeElement?.hasAttribute('data-sync-foot')).toBe(true);

    app.net.online = false;
    await act(async () => app.c.online());
    await app.shown('.mail-list .sync-health[data-level="offline"] [data-action="sync-retry"]');
    expect(app.q('[data-sync-foot]')?.textContent).toBe('Offline');
    expect(app.q('[data-sync-status="offline"]')?.getAttribute('role')).toBe('status');
  }, TIMEOUT);
});

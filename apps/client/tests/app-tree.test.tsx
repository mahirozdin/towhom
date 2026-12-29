// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03b — the sidebar of the shipped app (docs/development/live-mvp/p22-design.md, docs/product/ux.md UX-02, UX-13).
// Expected:
//   * the first mailbox is open, whatever the list shows; the user's choice is kept over a reload; a closed mailbox keeps
//     its folders in the page, hidden, and shows its unread mail; a folder that opens some other way opens its mailbox;
//   * a mailbox whose sign-in was refused says so, in the tree and over the list, with the way to renew it;
//   * counts of mail are unread messages, a count of 0 is not shown, and each number has its text;
//   * above 99 a count is "99+", in its text the exact number (P24.06);
//   * the sections stand in the order of the specification, those of a decision model only with one;
//   * the foot says how the sync stands; over the list there is a notice only while something is wrong.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, ACC2, cleanUpApps, connectivity, mailbox, openApp, signedIn, unmount, type Mail, type MountedApp, type Net, settle } from './app-support';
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

const box = (id: string) => `[data-section="mailbox"][data-account="${id}"]`;
function hands(app: Pick<MountedApp, 'el' | 'until'>) {
  const q = (selector: string) => app.el.querySelector<HTMLElement>(selector);
  const shown = async (selector: string, there = true) => {
    await app.until(() => (q(selector) !== null) === there);
    expect(q(selector) !== null, selector).toBe(there);
  };
  const open = () => [ACC, ACC2].map((id) => q(`${box(id)} .tree-mailbox`)?.getAttribute('aria-expanded'));
  const hidden = () => [ACC, ACC2].map((id) => q(`${box(id)} .tree-items`)?.hidden);
  return { q, shown, open, hidden };
}
async function start(net = world()) {
  const app = await openApp(net);
  const h = hands(app);
  await h.shown('.inbox-row[data-message-id="n-b"]');
  await app.settle();
  return Object.assign(app, h);
}

describe('mailboxes of the tree (P22.03b)', () => {
  it('the first is open; opening the other is kept after a reload', async () => {
    const app = await start();
    expect(app.q('.tree-item[data-view="all"]')?.getAttribute('aria-current')).toBe('page');
    expect(app.open()).toEqual(['true', 'false']);
    expect(app.hidden()).toEqual([false, true]);
    // closed, it stays in the page and says what is unread in its inbox
    expect(app.q('[data-folder-id="g-user"]')).not.toBeNull();
    expect(app.q(`${box(ACC2)} .tree-mailbox`)?.textContent).toContain('2 unread');
    await app.press(`${box(ACC2)} .tree-mailbox`);
    expect(app.open()).toEqual(['true', 'true']);
    expect(app.q(`${box(ACC2)} .tree-mailbox .tree-count`)).toBeNull();
    await app.press(`${box(ACC)} .tree-mailbox`);
    expect(app.open()).toEqual(['false', 'true']);
    await app.settle();
    await unmount();

    const again = await signedIn(app.store, app.seen, app.net, connectivity());
    const h = hands(again);
    await h.shown(`${box(ACC2)} .tree-mailbox[aria-expanded="true"]`);
    expect(h.open()).toEqual(['false', 'true']);
  }, TIMEOUT);

  it('a stored choice that is damaged falls back to the first mailbox', async () => {
    const app = await start();
    await (app.store as unknown as { call(m: string, ...a: unknown[]): Promise<unknown> }).call('setSetting', 'tree.open_accounts', { not: 'a list' });
    await unmount();
    const h = hands(await signedIn(app.store, app.seen, app.net, connectivity()));
    await h.shown(`${box(ACC2)} .tree-mailbox`);
    expect(h.open()).toEqual(['true', 'false']);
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
    expect(app.q(`${box(ACC2)} .tree-mailbox`)?.textContent).toContain('Needs sign-in');
    expect(app.q(`.mail-list [data-account-id="${ACC2}"][data-problem="sign-in"] [data-action="mailbox-reconnect"]`)).not.toBeNull();
    await app.shown('[data-sync-foot][data-level="attention"]');
    expect(app.q('[data-sync-foot]')?.textContent).toBe('Sign-in needed');
  }, TIMEOUT);
});

describe('sections and counts of the tree (P22.03b)', () => {
  it('without a decision model: the combined boxes, then the mailboxes; each number has its text', async () => {
    const app = await start();
    const sections = () => [...app.el.querySelectorAll('.tree-section')].map((x) => x.getAttribute('data-section'));
    expect(sections()).toEqual(['views', 'mailbox', 'mailbox']);
    const all = app.q('.tree-item[data-view="all"]');
    expect(all?.querySelector('.tree-count')?.textContent).toBe('3');
    expect(all?.querySelector('.tree-count')?.getAttribute('aria-hidden')).toBe('true');
    expect(all?.textContent).toContain('3 unread');
    expect(app.q('[data-section="views"] [data-library="drafts"] .tree-count')).toBeNull();
    expect(app.q('[data-folder-id="f-user"] .tree-count')).toBeNull();
    // the settings left the sidebar
    expect(app.q('.workspace-sidebar input, .workspace-sidebar select')).toBeNull();
    const entries = [...app.el.querySelectorAll<HTMLElement>('[data-section="views"] .tree-item')];
    expect(entries.map((x) => x.dataset['view'] ?? x.dataset['library'])).toEqual(['all', 'starred', 'snoozed', 'drafts', 'sent', 'scheduled', 'archive', 'junk', 'trash']);
    for (const quiet of ['starred', 'sent', 'archive', 'junk', 'trash']) expect(app.q(`[data-view="${quiet}"] .tree-count`)).toBeNull();
  }, TIMEOUT);

  it('a count above 99 is "99+" in every row and says the exact number (P24.06)', async () => {
    const net: Net = { online: true, accounts: [ACC, ACC2] };
    mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox')], mails: [mail('m-a', 30, ['f-inbox'])] });
    mailbox(net, ACC2, {
      folders: [folder('g-inbox', 'INBOX', 'inbox'), folder('g-user', 'Okul'), folder('g-junk', 'Spam', 'junk')],
      mails: Array.from({ length: 100 }, (_, i) => [mail(`n-${i}`, 10, ['g-inbox']), mail(`s-${i}`, 10, ['g-junk'])]).flat(),
    });
    const app = await openApp(net);
    const h = hands(app);
    const says = (selector: string) => [h.q(`${selector} .tree-count`)?.textContent, h.q(`${selector} .tree-count + .visually-hidden`)?.textContent];
    await app.until(() => says('[data-view="all"]')[1] === '101 unread');
    expect(says('[data-view="all"]')).toEqual(['99+', '101 unread']);
    expect(says('[data-view="junk"]')).toEqual(['99+', '100 unread']);
    expect(says(`${box(ACC2)} .tree-mailbox`)).toEqual(['99+', '100 unread']);
    expect(says('[data-folder-id="g-junk"]')).toEqual(['99+', '100 unread']);
    expect(says('[data-folder-id="f-inbox"]')).toEqual(['1', '1 unread']);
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
    expect(app.q('.workspace')?.getAttribute('data-selection')).toBe('view:all');
  }, TIMEOUT);

  it('with a decision model its views stand under Focus', async () => {
    const net = world({ features: ['classification'] });
    const app = await openApp(net);
    const h = hands(app);
    await h.shown('.tree-item[data-view="important"]');
    await h.shown(box(ACC2));
    expect([...app.el.querySelectorAll('.tree-section')].map((x) => x.getAttribute('data-section'))).toEqual(['views', 'focus', 'library', 'mailbox', 'mailbox']);
    expect([...app.el.querySelectorAll('.tree-heading')].map((x) => [x.textContent, x.classList.contains('visually-hidden')]))
      .toEqual([['Views', true], ['Focus', false], ['Library', false], ['Accounts', false]]);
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

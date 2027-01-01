// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P24.06 — Archive, Spam and Trash over every mailbox in the shipped app (docs/development/folders/p24-shared-boxes.md). Expected:
//   * a press shows the mail of all mailboxes, newest first, each row with the name of its mailbox; the account filter narrows
//     the list and never the number of the row;
//   * the rows are always there; an empty box says so in its own words; 0 has no number, above 99 it is "99+";
//   * a message moved out of Trash is in the inbox at once, and Undo brings it back; one that is deleted elsewhere leaves alone;
//   * offline, with a mailbox that needs a sign-in, after a restart and without a removed mailbox the lists stand.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACC, ACC2, ACC3, cleanUpApps, connectivity, openApp, signedIn, threeMailboxes, unmount, type Mail, type Net, type SignInOptions, settle } from './app-support';

cleanUpApps();
beforeEach(() => vi.stubGlobal('innerWidth', 1440));
// what the last step started ends before the page goes
afterEach(() => act(settle));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const TIMEOUT = 40_000;
const A = 'deniz@kuzeyatolye.example';
const G = 'deniz.aksoy@posta.example';
const J = 'iletisim@kiyidernegi.example';

const mail = (id: string, minute: number, folders: string[], over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-19T09:${String(minute).padStart(2, '0')}:00Z`, folders, from: { name: 'Çağrı Öz', address: 'cagri@firma.example' }, subject: `Konu ${id}`, ...over,
});
const MAILS = [
  mail('a-s', 10, ['a-ju']), mail('g-s', 30, ['g-ju']), mail('j-s', 20, ['j-ju'], { seen: true }),
  mail('a-t', 10, ['a-tr'], { seen: true }), mail('g-t', 30, ['g-tr'], { seen: true }), mail('j-t', 20, ['j-tr'], { seen: true }),
  mail('a-x', 10, ['a-ar']), mail('g-x', 30, ['g-all']), mail('j-x', 20, ['j-ar']),
];

function hands(app: Pick<Awaited<ReturnType<typeof openApp>>, 'el' | 'until' | 'press'>) {
  const q = (selector: string) => app.el.querySelector<HTMLElement>(selector);
  const rows = () => [...app.el.querySelectorAll<HTMLElement>('.inbox-row')].map((x) => x.dataset['messageId']);
  const lists = async (...ids: string[]) => {
    await app.until(() => rows().join() === ids.join());
    expect(rows()).toEqual(ids);
  };
  const shown = async (selector: string, there = true) => {
    await app.until(() => (q(selector) !== null) === there);
    expect(q(selector) !== null, selector).toBe(there);
  };
  const selection = () => q('.workspace')?.dataset['selection'];
  const box = async (view: string) => {
    await shown(`.tree-item[data-view="${view}"]`);
    await app.press(`.tree-item[data-view="${view}"]`);
    expect(selection()).toBe(`view:${view}`);
  };
  /** The number of a row, and its text. */
  const number = (view: string) => [q(`[data-view="${view}"] .tree-count`)?.textContent ?? null, q(`[data-view="${view}"] .tree-count + .visually-hidden`)?.textContent ?? null];
  const filter = (id: string) => act(async () => {
    const x = q('#workspace-account-filter') as HTMLSelectElement;
    x.value = id;
    x.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const empty = () => [q('.mail-list .pane-empty h2')?.textContent, q('.mail-list .pane-empty p')?.textContent];
  return { q, rows, lists, shown, selection, box, number, filter, empty };
}

async function start(mails: readonly Mail[] = MAILS, o: SignInOptions = {}) {
  const net: Net = { online: true };
  threeMailboxes(net, mails);
  const app = await openApp(net, o);
  const h = hands(app);
  await h.lists('a1', 'g1', 'j1');
  await app.settle();
  const sync = () => act(async () => app.c.online());
  const feed = (id: string) => {
    const f = net.feeds?.get(id);
    if (!f) throw new Error('no such mailbox');
    return f;
  };
  /** The page goes away and comes back on the same device. */
  const again = async () => {
    await unmount();
    const next = await signedIn(app.store, app.seen, net, connectivity());
    return Object.assign(next, hands(next));
  };
  return Object.assign(app, h, { sync, feed, again });
}

describe('one row for the mail of all mailboxes (P24.06)', () => {
  it.each([['junk', 's', 'Spam'], ['trash', 't', 'Trash'], ['archive', 'x', 'Archive']])('%s: newest first, each row names its mailbox, the title is that of the row', async (view, x, title) => {
    const app = await start();
    await app.box(view);
    await app.lists(`g-${x}`, `j-${x}`, `a-${x}`);
    expect(app.q('#workspace-list-title')?.textContent).toBe(title);
    expect(app.q(`[data-view="${view}"]`)?.getAttribute('aria-current')).toBe('page');
    const names = [...app.el.querySelectorAll('.inbox-row')].map((r) => r.querySelector('.inbox-account')?.getAttribute('title'));
    expect(names).toEqual([G, J, A]);
    expect(app.el.querySelectorAll('.inbox-row .account-dot')).toHaveLength(3);
  }, TIMEOUT);

  it('the account filter narrows the list in the same box and leaves the numbers alone', async () => {
    const app = await start();
    await app.box('junk');
    await app.lists('g-s', 'j-s', 'a-s');
    expect(app.number('junk')).toEqual(['2', '2 unread']);
    await app.filter(ACC2);
    await app.lists('g-s');
    expect(app.selection()).toBe('view:junk');
    expect(app.number('junk')).toEqual(['2', '2 unread']);
    await app.filter('');
    await app.lists('g-s', 'j-s', 'a-s');
    expect(app.selection()).toBe('view:junk');
    expect(app.number('junk')).toEqual(['2', '2 unread']);
  }, TIMEOUT);

  it('moved from Trash to the inbox it leaves at once and is in All Inbox; Undo brings it back', async () => {
    const app = await start();
    await app.box('trash');
    await app.lists('g-t', 'j-t', 'a-t');
    await app.press('[data-select="a-t"]');
    await app.onTicked('move');
    await app.press('[data-folder-target="a-in"]');
    expect(app.rows()).toEqual(['g-t', 'j-t']);
    await app.box('all');
    await app.lists('a1', 'g1', 'j1', 'a-t');
    await app.box('trash');
    await app.lists('g-t', 'j-t');
    await app.press('[data-action="undo"]');
    await app.lists('g-t', 'j-t', 'a-t');
    await app.settle();
    expect(app.feed(ACC).messages.get('a-t')?.folder_ids).toEqual(['a-tr']);
    expect(app.rows()).toEqual(['g-t', 'j-t', 'a-t']);
  }, TIMEOUT);

  it('a message without sender and subject, and a name in quotes with Turkish letters', async () => {
    const app = await start([
      mail('a-1', 20, ['a-ju'], { from: { name: '', address: '' }, subject: '' }),
      mail('g-1', 10, ['g-ju'], { from: { name: 'İpek Şahin', address: 'ipek@firma.example' } }),
    ]);
    await app.box('junk');
    await app.lists('a-1', 'g-1');
    const row = (id: string) => app.q(`.inbox-row[data-message-id="${id}"]`)?.textContent;
    await app.until(() => row('g-1')?.includes('İpek Şahin') === true);
    expect(row('a-1')).toContain('(unknown sender)');
    expect(row('a-1')).toContain('(no subject)');
    expect(row('g-1')).toContain('İpek Şahin');
  }, TIMEOUT);

  it('deleted on another device while Archive is open: that row leaves, the others stay in their order', async () => {
    const app = await start();
    await app.box('archive');
    await app.lists('g-x', 'j-x', 'a-x');
    const [first, , last] = app.el.querySelectorAll('.inbox-row');
    app.feed(ACC3).deleteMessage('j-x');
    await app.sync();
    await app.lists('g-x', 'a-x');
    expect([...app.el.querySelectorAll('.inbox-row')]).toEqual([first, last]);
  }, TIMEOUT);
});

describe('the rows of the tree (P24.06)', () => {
  it.each([[0, null, null], [1, '1', '1 unread'], [99, '99', '99 unread'], [100, '99+', '100 unread']])('%i unread in Spam', async (n, eye, text) => {
    const app = await start(Array.from({ length: n }, (_, i) => mail(`${i % 2 ? 'a' : 'g'}-${i}`, i % 60, [i % 2 ? 'a-ju' : 'g-ju'])));
    await app.until(() => app.number('junk')[1] === text);
    expect(app.number('junk')).toEqual([eye, text]);
    expect(app.number('trash')).toEqual([null, null]);
  }, TIMEOUT);

  it('without any such folder the rows are there, and each empty box has its own words', async () => {
    const net: Net = { online: true };
    threeMailboxes(net);
    for (const feed of net.feeds?.values() ?? []) for (const [id, f] of feed.folders) if (f.role && f.role !== 'inbox' && f.role !== 'all') feed.folders.delete(id);
    const app = await openApp(net);
    const h = hands(app);
    await h.lists('a1', 'g1', 'j1');
    for (const [view, title, text] of [
      ['archive', 'No archived messages.', 'What you archive shows up here.'], ['junk', 'No spam.', 'Messages reported as spam show up here.'],
      ['trash', 'Trash is empty.', 'Deleted messages stay here until your provider removes them.'],
    ] as const) {
      await h.box(view);
      await h.shown('.mail-list .pane-empty');
      expect(h.empty()).toEqual([title, text]);
      expect(h.number(view)).toEqual([null, null]);
    }
  }, TIMEOUT);

  it('in Turkish, with real buttons in their order: name, kind and number', async () => {
    const app = await start([mail('a-s', 10, ['a-ju'])], { language: 'tr-TR' });
    const of = ['archive', 'junk', 'trash'].map((v) => app.q(`[data-view="${v}"]`));
    expect(of.map((x) => x?.textContent)).toEqual(['ArşivGörünüm', 'SpamGörünüm11 okunmamış', 'Çöp KutusuGörünüm']);
    const buttons = [...app.el.querySelectorAll<HTMLButtonElement>('[data-section="views"] button')];
    expect(buttons.slice(-3)).toEqual(of);
    expect(buttons.slice(-3).every((b) => b.tabIndex === 0 && !b.disabled)).toBe(true);
    for (const [view, title, text] of [
      ['archive', 'Arşivlenmiş ileti yok.', 'Arşivledikleriniz burada görünür.'], ['trash', 'Çöp Kutusu boş.', 'Sildiğiniz iletiler, sağlayıcınız kaldırana kadar burada kalır.'],
    ] as const) {
      await app.box(view);
      await app.shown('.mail-list .pane-empty');
      expect(app.empty()).toEqual([title, text]);
    }
  }, TIMEOUT);
});

describe('when something is missing (P24.06)', () => {
  it('started offline the lists and numbers come from the device', async () => {
    const app = await start();
    // the sign-in of this harness asks for the organization; a restored session knows it. Nothing else is answered
    const gone = () => { throw new TypeError('Failed to fetch'); };
    app.net.routes?.unshift({ method: 'GET', path: /^(?!\/v1\/me$)/, answer: gone }, { method: 'POST', path: /./, answer: gone });
    const next = await app.again();
    await next.box('junk');
    await next.lists('g-s', 'j-s', 'a-s');
    expect(next.number('junk')).toEqual(['2', '2 unread']);
    await next.box('archive');
    await next.lists('g-x', 'j-x', 'a-x');
    expect(next.q('.inbox-skeleton')).toBeNull();
  }, TIMEOUT);

  it('a mailbox that needs a sign-in keeps its mail in the list, and the notice names it', async () => {
    const app = await start();
    const feed = app.feed(ACC2);
    feed.account = { ...feed.account, connection_state: 'auth_required', revision: 2 };
    feed.emit('account.updated', ACC2, 2, [{ key: 'connection_state', type: 'code', value: 'auth_required' }]);
    await app.box('junk');
    await app.sync();
    await app.shown(`.mail-list [data-account-id="${ACC2}"][data-problem="sign-in"]`);
    expect(app.q('.mail-list [data-problem="sign-in"]')?.textContent).toContain(G);
    await app.lists('g-s', 'j-s', 'a-s');
  }, TIMEOUT);

  it('closed in Spam it opens as when closed in Starred', async () => {
    const opened: unknown[] = [];
    for (const view of ['starred', 'junk']) {
      const app = await start();
      await app.box(view);
      await app.settle();
      const next = await app.again();
      await next.lists('a1', 'g1', 'j1');
      opened.push(next.selection());
      await unmount();
    }
    expect(opened).toEqual(['view:primary', 'view:primary']);
  }, TIMEOUT);

  it('a mailbox is removed while Trash is open: the list stays, without its mail', async () => {
    const app = await start();
    await app.box('trash');
    await app.lists('g-t', 'j-t', 'a-t');
    app.net.routes?.unshift({ method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: [ACC, ACC3].map((id) => app.feed(id).account) }) });
    await app.sync();
    await app.lists('j-t', 'a-t');
    expect(app.selection()).toBe('view:trash');
  }, TIMEOUT);
});

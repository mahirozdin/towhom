// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.09b — new mail is announced while the app is open (ADR-0030 "Without classification, every new unread INBOX
// message is notified while the app is open"; docs/development/live-mvp/p21-wiring.md). Expected:
//   * exactly one notification for a message that a change brought, unread, into the inbox and that was received after
//     the mailbox was first complete here; none for the first snapshot, history that is filled in, a reset, a read
//     message, another folder, a repeated change;
//   * more than three at once are one "{count} new messages";
//   * only with the device switch on, never asking for the permission by itself, not while the user looks at that inbox,
//     and not on a server that sorts mail (there only Important is announced);
//   * P22.02b: the first new message on a device where nobody chose asks, once, in the shell; only its button asks the browser;
//   * sender and subject only when the member and the policy allow it; the click opens the message.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { PlatformAdapter } from '../src/platform/adapter';
import { NewMailNotifier, type NewMailStore } from '../src/app/newMail';
import type { ListOnScreen } from '../src/features/mail/MailWorkspace';
import { ACC, ACC2, cleanUpApps, connectivity, mailbox, notifications, openApp, signedIn, unmount, type Mail, type Net, type SignInOptions } from './app-support';
import type { FolderOp } from '../src/store/userFolders';
import { FakeFolderServer, filterOf, folderRoutes } from './folder-support';
import { FakeLive } from './live-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 30_000;
let focused = false;
beforeEach(() => {
  focused = false;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
});
afterEach(() => vi.restoreAllMocks());

const FOLDERS = [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive')];
let minute = 0;
/** Received later than anything before it, and after the app was opened. */
const later = () => new Date(Date.now() + 60_000 * ++minute).toISOString().replace(/\.\d+Z/, 'Z');
const mail = (id: string, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: later(), folders: ['f-inbox'], from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Fatura ${id}`, snippet: 'Merhaba', ...over,
});
const OLD = '2026-11-01T09:00:00Z';
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;

interface Options {
  on?: boolean;
  permission?: string;
  answer?: string;
  features?: string[];
  previews?: { granted: boolean; allowed_by_policy: boolean };
  push?: Record<string, unknown>;
  adapter?: Partial<PlatformAdapter>;
  /** The user's own folders. */
  has?: FolderOp[];
  /** Wraps the device's store. */
  store?: SignInOptions['store'];
}

async function start(o: Options = {}) {
  const features = [...(o.features ?? []), ...(o.has ? ['user_folders'] : [])];
  const net: Net = { online: true, accounts: [ACC], ...(features.length > 0 ? { features } : {}), ...(o.push ? { push: o.push } : {}) };
  if (o.has) {
    const server = new FakeFolderServer();
    for (const op of o.has) server.other(op);
    folderRoutes(net, server);
  }
  const box = mailbox(net, ACC, { folders: FOLDERS, mails: [mail('m-1', { receivedAt: OLD })] });
  if (o.previews) net.routes?.push({ method: 'GET', path: '/v1/me/notification-previews', answer: () => ({ ...o.previews, version: 'v1' }) });
  const n = notifications(o.permission ?? 'granted', o.answer);
  if (o.push) n.adapter.capabilities = { ...n.adapter.capabilities, webPush: true };
  Object.assign(n.adapter, o.adapter);
  const live = new FakeLive();
  const app = await openApp(net, { adapter: n.adapter, webSocket: live.ctor, ...(o.store ? { store: o.store } : {}) });
  const store = app.store as unknown as MailStoreCaller;
  const has = (s: string) => app.el.querySelector(s) !== null;
  await app.until(() => has('.tree-item[data-view="all"]'));
  await app.press('.tree-item[data-view="all"]');
  await app.until(() => has(row('m-1')));
  if (o.on !== false) await store.call('setSetting', 'notify.new_mail', true);
  await app.settle();
  /** The server announces the mailbox's changes; the app reads them. */
  const sync = async (accountId = ACC) => {
    await act(async () => live.last.push({ type: 'changed', account_id: accountId }));
    await app.settle();
  };
  const arrives = async (...mails: Mail[]) => {
    box.deliver(...mails);
    await sync();
    await app.until(() => mails.every((m) => !m.folders.includes('f-inbox') || has(row(m.id))));
    await app.settle();
  };
  const titles = () => n.shown.map((s) => s.title);
  /** Nothing so far, and the next new message is announced: the quiet had a reason. */
  const quietUntilNow = async () => {
    expect(titles()).toEqual([]);
    await arrives(mail('m-proof'));
    expect(n.shown.map((s) => s.tag)).toEqual(['m-proof']);
  };
  return Object.assign(app, { ...n, live, box, has, sync, arrives, titles, quietUntilNow, device: store });
}

describe('which mail is announced (P21.09b)', () => {
  it('a new unread message in the inbox: once, opaque, also when its change comes twice', async () => {
    const app = await start();
    app.box.feed.faults = { duplicate: 1, lag: 0 };
    await app.arrives(mail('m-2'));
    await app.sync();
    expect(app.shown).toHaveLength(1);
    expect(app.shown[0]).toMatchObject({ title: 'New mail', tag: 'm-2' });
    expect(app.shown[0]?.body).toBeUndefined();
    app.box.feed.setFlags('m-2', { flagged: true });
    await app.sync();
    expect(app.shown).toHaveLength(1);
    expect(app.state.asked).toBe(0);
  }, TIMEOUT);

  it('nothing of a first snapshot, not even mail with a time to come', async () => {
    const app = await start();
    const many = mailbox(app.net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: Array.from({ length: 50 }, (_, i) => mail(`n-${i}`, { folders: ['g-inbox'] })) });
    app.net.accounts = [ACC, ACC2];
    await act(async () => app.c.online());
    await app.until(() => app.has(row('n-49')));
    await app.settle();
    expect(app.titles()).toEqual([]);
    many.deliver(mail('n-new', { folders: ['g-inbox'] }));
    await app.sync(ACC2);
    await app.until(() => app.shown.length > 0);
    expect(app.shown.map((s) => s.tag)).toEqual(['n-new']);
  }, TIMEOUT);

  it('not history that is filled in, not a read message, not another folder, not a draft', async () => {
    const app = await start();
    await app.arrives(mail('m-old', { receivedAt: '2025-12-20T09:00:00Z' }), mail('m-read', { seen: true }), mail('m-arch', { folders: ['f-archive'] }));
    await app.quietUntilNow();
  }, TIMEOUT);

  it('not a message that was read elsewhere, or is gone, before the change was read here', async () => {
    const app = await start();
    app.box.deliver(mail('m-2'), mail('m-3'));
    app.box.feed.setFlags('m-2', { seen: true });
    app.box.feed.deleteMessage('m-3');
    await app.sync();
    await app.quietUntilNow();
  }, TIMEOUT);

  it('a reset announces nothing and keeps the point in time', async () => {
    const app = await start();
    const between = new Date().toISOString().replace(/\.\d+Z/, 'Z');
    await act(() => new Promise((res) => setTimeout(res, 1100)));
    app.box.deliver(mail('m-2'));
    await act(async () => app.live.last.push({ type: 'reset_required', account_id: ACC }));
    await app.until(() => app.has(row('m-2')));
    await app.settle();
    expect(app.titles()).toEqual([]);
    // received before the reset, told by a change after it
    await app.arrives(mail('m-late', { receivedAt: between }));
    expect(app.shown.map((s) => s.tag)).toEqual(['m-late']);
  }, TIMEOUT);

  it('what a run brought before it broke off is announced', async () => {
    const app = await start();
    let asked = 0;
    app.net.routes?.unshift({ method: 'GET', path: `/v1/accounts/${ACC}/changes`, async answer(s) {
      if (asked++ > 0) return new Response('{}', { status: 503 });
      const page = await app.box.feed.getAccountChanges({ accountId: ACC, cursor: new URL(s.path, 'https://x.example').searchParams.get('cursor') ?? '' });
      return { ...page, has_more: true };
    } });
    app.box.deliver(mail('m-2'));
    await app.sync();
    await app.until(() => app.shown.length > 0);
    expect(asked).toBe(2);
    expect(app.shown.map((s) => s.tag)).toEqual(['m-2']);
  }, TIMEOUT);

  it('up to three one by one, more as one that says how many', async () => {
    const app = await start();
    await app.arrives(mail('a-1'), mail('a-2'), mail('a-3'));
    expect(app.titles()).toEqual(['New mail', 'New mail', 'New mail']);
    await app.arrives(mail('b-1'), mail('b-2'), mail('b-3'), mail('b-4'));
    expect(app.titles().slice(3)).toEqual(['4 new messages']);
  }, TIMEOUT);
});

describe('when nothing is announced (P21.09b)', () => {
  it('the switch is off', async () => {
    const app = await start({ on: false });
    await app.arrives(mail('m-2'));
    expect(app.titles()).toEqual([]);
  }, TIMEOUT);

  it('the permission is undecided: no notification and no question from the background', async () => {
    const app = await start({ permission: 'default' });
    await app.arrives(mail('m-2'));
    expect(app.titles()).toEqual([]);
    expect(app.state.asked).toBe(0);
  }, TIMEOUT);

  it('the window has the focus and shows that inbox; another view of it is announced', async () => {
    const app = await start();
    focused = true;
    await app.arrives(mail('m-2'));
    expect(app.titles()).toEqual([]);
    await app.openSettings();
    app.box.deliver(mail('m-3'));
    await app.sync();
    await app.until(() => app.shown.length > 0);
    expect(app.shown.map((s) => s.tag)).toEqual(['m-3']);
  }, TIMEOUT);

  it.each(['archive', 'junk', 'trash'])('the window has the focus and shows %s of all mailboxes: that is no inbox (P24.06)', async (view) => {
    const app = await start();
    await app.press(`.tree-item[data-view="${view}"]`);
    focused = true;
    app.box.deliver(mail('m-2'));
    await app.sync();
    await app.until(() => app.shown.length > 0);
    expect(app.shown.map((s) => s.tag)).toEqual(['m-2']);
  }, TIMEOUT);

  it('the server sorts mail: this path is off', async () => {
    const app = await start({ features: ['classification'] });
    await app.arrives(mail('m-2'));
    expect(app.titles()).toEqual([]);
  }, TIMEOUT);
});

describe('by the place of the message (P26.02)', () => {
  const A = 'a@firma.example';
  const B = 'b@banka.example';
  /** A pinned folder A, an unpinned folder B, and their switches. */
  const own = (a: boolean, b = false, more: FolderOp[] = []): FolderOp[] => [
    { kind: 'create', folder: 'A', name: 'Firma', definition: filterOf(A) }, { kind: 'setting', folder: 'A', set: { pinned: true } },
    { kind: 'create', folder: 'B', name: 'Banka', definition: filterOf(B) },
    ...(a ? [{ kind: 'setting', folder: 'A', set: { notify: true } } as const] : []), ...(b ? [{ kind: 'setting', folder: 'B', set: { notify: true } } as const] : []), ...more,
  ];
  const from = (id: string, address: string, over: Partial<Mail> = {}) => mail(id, { from: { name: '', address }, ...over });
  /** With the folders there and `list` on screen. */
  const placed = async (has: FolderOp[], list: string, o: Options = {}) => {
    const app = await start({ ...o, has });
    await app.until(() => app.has('[data-user-folder="B"]'));
    await app.press(list);
    await app.settle();
    /** New mail, given the time to be read and tested. */
    const comes = async (...mails: Mail[]) => {
      app.box.deliver(...mails);
      await app.sync();
      await app.until(() => app.shown.length > 0);
      await app.settle();
    };
    /** New mail that nothing should come of, and one that has to be announced after it. */
    const silent = async (...mails: Mail[]) => {
      app.box.deliver(...mails);
      await app.sync();
      await act(() => new Promise((res) => setTimeout(res, 300)));
      expect(app.shown.map((s) => s.tag)).toEqual([]);
      focused = false;
      await comes(from('m-proof', 'can@baska.example'));
      expect(app.shown.map((s) => s.tag)).toEqual(['m-proof']);
    };
    return Object.assign(app, { comes, silent, tags: () => app.shown.map((s) => s.tag) });
  };
  const PRIMARY = '.tree-item[data-view="primary"]';
  const ALL = '.tree-item[data-view="all"]';

  it('5: Primary has the focus and the message lands there: none', async () => {
    const app = await placed(own(true), PRIMARY);
    focused = true;
    await app.silent(from('m-2', 'can@baska.example'));
  }, TIMEOUT);

  it('6: Primary has the focus, the message is for a pinned folder: one with its switch on, none with it off', async () => {
    const on = await placed(own(true), PRIMARY);
    focused = true;
    await on.comes(from('m-2', A));
    expect(on.tags()).toEqual(['m-2']);
    await unmount();
    focused = false;
    const off = await placed(own(false), PRIMARY);
    focused = true;
    await off.silent(from('m-2', A));
  }, TIMEOUT);

  it('7: All Inbox has the focus: the list on screen holds it, none; so does the folder itself', async () => {
    const all = await placed(own(true), ALL);
    focused = true;
    await all.silent(from('m-2', A));
    await unmount();
    const folder = await placed(own(true), '[data-user-folder="A"]');
    focused = true;
    await folder.silent(from('m-2', A));
  }, TIMEOUT);

  it('8: in two folders with their switches on: one', async () => {
    const app = await placed(own(true, true, [{ kind: 'create', folder: 'C', name: 'Aynı', definition: filterOf(A) }, { kind: 'setting', folder: 'C', set: { pinned: true } }, { kind: 'setting', folder: 'C', set: { notify: true } }]), ALL);
    await app.comes(from('m-2', A));
    await app.sync();
    expect(app.tags()).toEqual(['m-2']);
  }, TIMEOUT);

  it('9: in an unpinned folder with its switch off: one, because it is in Primary too', async () => {
    const app = await placed(own(false), ALL);
    await app.comes(from('m-2', B));
    expect(app.tags()).toEqual(['m-2']);
  }, TIMEOUT);

  it('10: headers that never arrive: one after at most 5 s that names nobody, though the folder would be silent', async () => {
    const app = await placed(own(false), ALL, { previews: { granted: true, allowed_by_policy: true } });
    app.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: () => new Response('{}', { status: 503 }) });
    const at = Date.now();
    app.box.deliver(from('m-2', A));
    await app.sync();
    for (let i = 0; i < 3 && app.shown.length === 0; i++) await app.until(() => app.shown.length > 0);
    expect(app.titles()).toEqual(['New mail']);
    expect(app.shown[0]?.body).toBeUndefined();
    expect(Date.now() - at).toBeGreaterThan(4500);
    expect(Date.now() - at).toBeLessThan(8000);
  }, TIMEOUT);

  it('11: Primary of one account has the focus, the message comes to another: one', async () => {
    const app = await placed(own(false), PRIMARY);
    const other = mailbox(app.net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: [mail('n-1', { receivedAt: OLD, folders: ['g-inbox'] })] });
    app.net.accounts = [ACC, ACC2];
    await act(async () => app.c.online());
    await app.until(() => app.has(row('n-1')) && app.has('#workspace-account-filter'));
    const select = app.el.querySelector<HTMLSelectElement>('#workspace-account-filter');
    await act(async () => {
      if (select) select.value = ACC;
      select?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await app.until(() => app.has(`.workspace[data-filter="${ACC}"]`));
    focused = true;
    app.box.deliver(from('m-2', 'can@baska.example'));
    await app.sync();
    await app.until(() => app.has(row('m-2')));
    other.deliver(from('n-2', 'can@baska.example', { folders: ['g-inbox'] }));
    await app.sync(ACC2);
    await app.until(() => app.shown.length > 0);
    expect(app.tags()).toEqual(['n-2']);
  }, TIMEOUT);

  it('12: four in one run, two of them for a silent folder: two of their own', async () => {
    const app = await placed(own(false), ALL);
    await app.comes(from('m-2', A), from('m-3', 'can@baska.example'), from('m-4', A), from('m-5', B));
    expect(app.titles()).toEqual(['New mail', 'New mail']);
    expect(app.tags().sort()).toEqual(['m-3', 'm-5']);
  }, TIMEOUT);

  // Five in one run; the headers of the last are late, and the user comes to a list while they are waited for.
  it.each<[string, ListOnScreen | null, string[]]>([
    ['nowhere: one that says how many', null, ['5 new messages']],
    ['Primary, which holds them: none', { list: 'primary', accountId: null }, []],
    ['All Inbox, which holds them: none', { list: 'all', accountId: ACC }, []],
    ['Primary of another account: one that says how many', { list: 'primary', accountId: ACC2 }, ['5 new messages']],
    ['a folder that holds two of them: the other three', { list: { folderId: 'A' }, accountId: null }, ['p-3', 'p-4', 'p-5']],
  ])('a summary is checked against the list on screen when it is shown: %s', async (_name, then, expected) => {
    let on: ListOnScreen | null = null;
    let late = false;
    const shown: string[] = [];
    const call = async (method: string, id: string) => {
      if (method === 'getSetting') return true;
      if (method === 'getMessage') return { flags: { seen: false } };
      return { primary: true, folders: ['p-1', 'p-2'].includes(id) ? [{ folderId: 'A', notify: false }] : [], settled: id !== 'p-5' || late };
    };
    const notifier = new NewMailNotifier({
      host: {
        active: () => true, watching: () => on, open: () => undefined,
        notify: async (o) => { shown.push(o.title === 'New mail' ? o.tag ?? '' : o.title); return true; },
        text: (key, params) => (key === 'notify.newMailCount' ? `${params?.count} new messages` : 'New mail'),
      },
      store: { call } as unknown as NewMailStore, api: {}, organizationId: 'o-1', setting: 'notify.new_mail',
    });
    const run = notifier.arrived(ACC, ['p-1', 'p-2', 'p-3', 'p-4', 'p-5']);
    await new Promise((res) => setTimeout(res, 20)); // the first four are known now
    expect(shown).toEqual([]);
    on = then;
    late = true;
    notifier.changed();
    await run;
    expect(shown).toEqual(expected);
  });

  it('a place that cannot be read counts as Primary: a message is never dropped because the question failed', async () => {
    const app = await placed(own(false), ALL, { store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: (...args: unknown[]) => (args[0] === 'mailPlace' ? Promise.reject(new Error('no such page')) : call(...args)) });
    } });
    await app.comes(from('m-2', A));
    expect(app.tags()).toEqual(['m-2']);
  }, TIMEOUT);
});

describe('what it says and does (P21.09b)', () => {
  it.each([
    ['not allowed by the member', { granted: false, allowed_by_policy: true }],
    ['refused by the policy', { granted: true, allowed_by_policy: false }],
    ['not known (the server did not answer)', undefined],
  ])('no sender and no subject: %s', async (_name, previews) => {
    const app = await start(previews ? { previews } : {});
    await app.arrives(mail('m-2'));
    expect(app.shown).toHaveLength(1);
    expect(JSON.stringify(app.shown)).not.toMatch(/Ayşe|ayse|Fatura/);
  }, TIMEOUT);

  it('sender and subject once allowed, after waiting for the headers', async () => {
    const app = await start({ previews: { granted: true, allowed_by_policy: true } });
    let release: () => void = () => undefined;
    const held = new Promise<void>((res) => { release = res; });
    app.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, async answer(s) {
      await held;
      return app.box.envelopes(s);
    } });
    await app.arrives(mail('m-2', { from: { name: 'Çağrı\u0007 Öz', address: 'cagri@example.com' } }));
    expect(app.titles()).toEqual([]);
    await act(async () => release());
    await app.until(() => app.shown.length > 0);
    expect(app.shown[0]).toMatchObject({ title: 'Çağrı Öz', body: 'Fatura m-2', tag: 'm-2' });
  }, TIMEOUT);

  it('without headers after 5 s it says only that there is new mail', async () => {
    const app = await start({ previews: { granted: true, allowed_by_policy: true } });
    app.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: () => new Response('{}', { status: 503 }) });
    const from = Date.now();
    await app.arrives(mail('m-2'));
    for (let i = 0; i < 3 && app.shown.length === 0; i++) await app.until(() => app.shown.length > 0);
    expect(app.titles()).toEqual(['New mail']);
    expect(Date.now() - from).toBeGreaterThan(4500);
  }, TIMEOUT);

  it('the click brings the window forward and opens that message, also from Settings', async () => {
    const app = await start();
    await app.arrives(mail('m-2'));
    await app.openSettings();
    await act(async () => app.shown[0]?.onclick?.());
    await app.until(() => app.has('.reader-message[data-message-id="m-2"]'));
    expect(app.has('.reader-message[data-message-id="m-2"]')).toBe(true);
    expect(app.state.focus).toBe(1);
    expect(app.el.querySelector('.workspace')?.contains(document.activeElement)).toBe(true);
    // once: another visit to Mail does not open it again
    await app.press('.tree-item[data-view="all"]');
    await app.openSettings();
    await app.backToMail();
    await app.settle();
    expect(app.has('.reader-message')).toBe(false);
  }, TIMEOUT);

  it('the click on a summary shows Primary', async () => {
    const app = await start();
    await app.arrives(mail('b-1'), mail('b-2'), mail('b-3'), mail('b-4'));
    await app.press('.tree-item[data-view="archive"]');
    await act(async () => app.shown[0]?.onclick?.());
    await app.settle();
    expect(app.has('.workspace[data-selection="view:primary"]')).toBe(true);
  }, TIMEOUT);
});

describe('the switch in Settings (P21.09b)', () => {
  const box = 'input[name="notify-new-mail"]';
  const text = (app: Awaited<ReturnType<typeof start>>) => app.el.querySelector('#settings-notifications')?.textContent ?? '';

  it('its click asks for the permission; then new mail is announced; off is off', async () => {
    const app = await start({ on: false, permission: 'default' });
    await app.openSettings('notifications');
    await app.until(() => app.has(`${box}:not(:disabled)`));
    expect(app.state.asked).toBe(0);
    expect(text(app)).toContain('New mail is not announced while ToWhom is closed.');
    await app.press(box);
    await app.settle();
    expect(app.state.asked).toBe(1);
    expect(app.el.querySelector<HTMLInputElement>(box)?.checked).toBe(true);
    app.shown.length = 0;
    app.box.deliver(mail('m-2'));
    await app.sync();
    await app.until(() => app.shown.length > 0);
    expect(app.titles()).toEqual(['New mail']);
    await app.press(box);
    await app.settle();
    app.box.deliver(mail('m-3'));
    await app.sync();
    expect(app.shown).toHaveLength(1);
  }, TIMEOUT);

  it('a refused permission leaves it off and says so', async () => {
    const app = await start({ on: false, permission: 'default', answer: 'denied' });
    await app.openSettings('notifications');
    await app.until(() => app.has(`${box}:not(:disabled)`));
    await app.press(box);
    await app.settle();
    expect(app.el.querySelector<HTMLInputElement>(box)?.checked).toBe(false);
    expect(text(app)).toContain('Notifications were not allowed.');
    expect(await app.device.call('getSetting', 'notify.new_mail')).not.toBe(true);
  }, TIMEOUT);

  it('is not offered by a server that sorts mail', async () => {
    const app = await start({ features: ['classification'] });
    await app.openSettings('notifications');
    await app.until(() => app.has('[data-push-mode]'));
    await app.settle();
    expect(app.has(box)).toBe(false);
  }, TIMEOUT);
});

describe('the question at the first new message (P22.02b)', () => {
  const PROMPT = '.mail-prompt';
  const words = (app: Awaited<ReturnType<typeof start>>) => app.el.querySelector(PROMPT)?.textContent ?? '';
  const button = (app: Awaited<ReturnType<typeof start>>, action: string) => app.press(`${PROMPT} [data-action="${action}"]`);
  const PUSH = { web_push: true, mobile: 'none', vapid_public_key: btoa(`\u0004${'k'.repeat(64)}`).replace(/=+$/, '') };
  const subscriber = () => {
    const calls: string[] = [];
    return { calls, adapter: {
      registerServiceWorker: async () => 'registered' as const,
      subscribePush: async () => {
        calls.push('subscribe');
        return { endpoint: 'https://push.example.net/1', keys: { p256dh: 'p', auth: 'a' } };
      },
    } };
  };

  it('asks after a new message, not after the first sync, and asks the browser only on the click', async () => {
    const app = await start({ on: false, permission: 'default' });
    expect(app.has(PROMPT)).toBe(false);
    await app.arrives(mail('m-2'));
    await app.until(() => app.has(PROMPT));
    expect(words(app)).toContain('Notify you about new mail?');
    expect(words(app)).toContain('Only while ToWhom is open.');
    expect(app.state.asked).toBe(0);
    await button(app, 'notify-on');
    await app.settle();
    expect(app.state.asked).toBe(1);
    expect(app.has(PROMPT)).toBe(false);
    expect(await app.device.call('getSetting', 'notify.new_mail')).toBe(true);
    app.shown.length = 0;
    await app.arrives(mail('m-3'));
    expect(app.titles()).toEqual(['New mail']);
  }, TIMEOUT);

  it('"Not now" is the last word, also after a reload', async () => {
    const app = await start({ on: false, permission: 'default' });
    await app.arrives(mail('m-2'));
    await app.until(() => app.has(PROMPT));
    await act(async () => app.el.querySelector<HTMLElement>(`${PROMPT} [data-action="notify-later"]`)?.focus());
    await button(app, 'notify-later');
    await app.settle();
    expect(app.has(PROMPT)).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    await app.arrives(mail('m-3'));
    expect(app.has(PROMPT)).toBe(false);
    await unmount();
    const live = new FakeLive();
    const again = await signedIn(app.store, app.seen, app.net, connectivity(), { adapter: app.adapter, webSocket: live.ctor });
    await again.until(() => again.el.querySelector(row('m-3')) !== null);
    app.box.deliver(mail('m-4'));
    await act(async () => live.last.push({ type: 'changed', account_id: ACC }));
    await again.until(() => again.el.querySelector(row('m-4')) !== null);
    await again.settle();
    expect(again.el.querySelector(PROMPT)).toBeNull();
    expect(app.state.asked).toBe(0);
  }, TIMEOUT);

  it('a refusal of the browser says once where to allow it', async () => {
    const app = await start({ on: false, permission: 'default', answer: 'denied' });
    await app.arrives(mail('m-2'));
    await app.until(() => app.has(PROMPT));
    await button(app, 'notify-on');
    await app.until(() => app.has('.mail-notice[data-notice="notify-refused"]'));
    expect(app.el.querySelector('.mail-notice[data-notice="notify-refused"]')?.textContent).toContain('You can allow them in your browser settings.');
    await app.press('.mail-notice[data-notice="notify-refused"] [data-action="dismiss-notice"]');
    await app.arrives(mail('m-3'));
    expect(app.has('.mail-notice, .mail-prompt')).toBe(false);
  }, TIMEOUT);

  it('a server that sorts mail asks for important mail only when it can push, and the click registers push', async () => {
    const push = subscriber();
    const app = await start({ on: false, permission: 'default', features: ['classification'], push: PUSH, adapter: push.adapter });
    await app.arrives(mail('m-2'));
    await app.until(() => app.has(PROMPT));
    expect(words(app)).toContain('Get a notification when important mail arrives.');
    expect(push.calls).toEqual([]);
    app.net.routes?.push({ method: 'PUT', path: /^\/v1\/devices\/[^/]+\/push$/, answer: () => ({}) });
    await button(app, 'notify-on');
    await app.until(() => app.seen.some((s) => s.method === 'PUT' && s.path.endsWith('/push')));
    expect(push.calls).toEqual(['subscribe']);
    expect(app.has(PROMPT)).toBe(false);
  }, TIMEOUT);

  it('no question where nothing would be announced, where notifications are denied, or where the switch was used', async () => {
    const sorting = await start({ on: false, permission: 'default', features: ['classification'] });
    await sorting.arrives(mail('m-2'));
    expect(sorting.has(PROMPT)).toBe(false);
    await unmount();
    const denied = await start({ on: false, permission: 'denied' });
    await denied.arrives(mail('m-2'));
    expect(denied.has(PROMPT)).toBe(false);
    await unmount();
    const chosen = await start({ on: false, permission: 'default' });
    await chosen.openSettings('notifications');
    await chosen.until(() => chosen.has('input[name="notify-new-mail"]:not(:disabled)'));
    await chosen.press('input[name="notify-new-mail"]');
    await chosen.settle();
    await chosen.press('input[name="notify-new-mail"]');
    await chosen.settle();
    await chosen.backToMail();
    await chosen.arrives(mail('m-2'));
    expect(chosen.has(PROMPT)).toBe(false);
    expect(await chosen.device.call('getSetting', 'notify.asked')).toBe(true);
  }, TIMEOUT);

  it('waits until the notices are gone', async () => {
    const app = await start({ on: false, permission: 'default' });
    await app.press('.inbox-select[data-select="m-1"]');
    await app.press('.mail-list .mail-actions [data-action="archive"]');
    await app.until(() => app.has('.mail-notice'));
    app.box.deliver(mail('m-2'));
    await app.sync();
    await app.until(() => app.has(row('m-2')));
    await app.settle();
    expect(app.has(PROMPT)).toBe(false);
    await app.press('.mail-notice [data-action="dismiss-notice"]');
    await app.until(() => app.has(PROMPT));
    expect(app.has(PROMPT)).toBe(true);
  }, TIMEOUT);
});

// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.08b — what the shipped app shows when there is nothing, not yet anything, or nothing that could be read
// (docs/development/live-mvp/p22-design.md, docs/product/ux.md "States"). Each state says what happened and what is safe, and
// has at most one main action, which works. The faults are those of the device's store and of the fake server. Expected:
//   * an empty list says so in the words of that list; without an active mailbox the boxes stay;
//   * a list that is read for longer than 200 ms shows rows of the row height, a shorter wait nothing, and never over rows;
//   * a list that cannot be read says that the mail is safe on the server and is read again on request; rows that are
//     there stay; offline names the number of waiting changes; the composer says what Send does then;
//   * a search that could not run says that, never that nothing was found, and runs again on request (P22.10);
//   * a search without a result names the filters and takes them off, keeping the words;
//   * a text or file that is not there leaves reply, archive and save usable.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type MailStoreCaller, unavailableBodySource } from '../src/store/mailbox';
import { ACC, cleanUpApps, mailbox, mount, openApp, unmount, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 40_000;
const mail = (n: number, over: Partial<Mail> = {}): Mail => ({
  id: `01900000-0000-7000-8000-00000000000${n}`, receivedAt: `2026-12-20T09:0${n}:00Z`, folders: ['f-inbox'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${n}`, snippet: 'Merhaba', ...over,
});
const MAILS = [mail(1), mail(2), mail(3)];

const refusal = (status: number) => new Response(JSON.stringify({ error: { code: status === 404 ? 'not_found' : 'internal', message: 'x', retryable: false, request_id: 'req_fake' } }), { status });

/** Faults of the device's store: calls that fail, and how long a list takes to be read. */
interface Fault { fail: Set<string>; wait: number }
const broken = (fault: Fault) => (store: MailRuntimeStore): MailRuntimeStore => new Proxy(store, {
  get(target, key, receiver) {
    if (key !== 'call') return Reflect.get(target, key, receiver) as unknown;
    return async (method: string, ...args: unknown[]) => {
      if (fault.fail.has(method)) throw new Error(`${method}: no such page`);
      if (method === 'listInbox' && fault.wait > 0) await new Promise((r) => setTimeout(r, fault.wait));
      return (target.call as (m: string, ...a: unknown[]) => Promise<unknown>).call(target, method, ...args);
    };
  },
});

async function start(o: { mails?: Mail[]; net?: Partial<Net> } = {}) {
  vi.stubGlobal('innerWidth', 1440);
  const fault: Fault = { fail: new Set(), wait: 0 };
  const net: Net = { online: true, ...o.net };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-user', 'Projeler')], mails: o.mails ?? MAILS });
  const app = await openApp(net, { store: broken(fault) });
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await app.press(selector);
    await app.settle();
  };
  const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
  /** Title, sentence and actions of the one state in the list pane. */
  const state = () => {
    const all = [...app.el.querySelectorAll('.mail-list .pane-empty')];
    expect(all).toHaveLength(1);
    const at = all[0] as Element;
    expect(at.querySelectorAll('svg.icon').length).toBeGreaterThan(0);
    return { title: at.querySelector('h2')?.textContent, text: at.querySelector('p')?.textContent ?? null, actions: [...at.querySelectorAll('button')].map((b) => b.textContent) };
  };
  await shown('.workspace');
  await app.settle();
  return { ...app, fault, has, shown, tap, wait, state };
}

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('nothing in the list (P22.08b)', () => {
  it('a mailbox that has to be signed in again is not called empty, nor promised new mail', async () => {
    const app = await start({ mails: [] });
    app.net.feeds?.get(ACC)?.emit('account.updated', ACC, 2, [{ key: 'connection_state', type: 'code', value: 'auth_required' }]);
    await act(async () => app.c.online());
    await app.shown('[data-problem="sign-in"]');
    expect(app.state()).toEqual({ title: 'No inbox messages on this device', text: 'New mail comes once the mailbox is signed in again.', actions: [] });
  }, TIMEOUT);

  it('each list in its own words, without an action', async () => {
    const app = await start({ mails: [] });
    await app.shown('.mail-list .pane-empty');
    expect(app.state()).toEqual({ title: 'Your inbox is empty', text: 'New mail will show up here.', actions: [] });
    for (const [selector, title] of [
      ['[data-view="starred"]', 'No starred messages.'], ['[data-view="sent"]', 'No sent messages.'], ['[data-library="drafts"]', 'No drafts on this device.'],
      ['[data-view="archive"]', 'No archived messages.'], ['[data-view="junk"]', 'No spam.'], ['[data-view="trash"]', 'Trash is empty.'],
      ['[data-library="snoozed"]', 'Nothing is snoozed.'], ['[data-library="scheduled"]', 'No scheduled messages.'], ['[data-folder-id="f-user"]', 'This folder is empty at your provider.'],
      ['[data-folder-id="f-inbox"]', 'Your inbox is empty'],
    ] as const) {
      await app.tap(selector);
      await app.shown('.mail-list .pane-empty');
      expect(app.state(), selector).toMatchObject({ title, actions: [] });
    }
  }, TIMEOUT);

  it('the last mailbox is gone: onboarding comes; a workspace without one keeps its boxes and says what to do', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    app.net.accounts = [];
    await act(async () => app.c.online());
    await app.shown('.onboarding');
    const store = { call: async (m: string) => (m === 'boxCounts' ? { importantUnread: 0, review: 0 } : m === 'getSetting' ? null : []) } as unknown as MailStoreCaller;
    await unmount();
    const ui = await mount(<I18nProvider locale="en"><MailWorkspace store={store} bodySource={unavailableBodySource} classification={false} onSettings={() => undefined} width={1440} /></I18nProvider>);
    await ui.until(() => ui.el.querySelector('[data-unified="no-accounts"]') !== null);
    expect(ui.el.querySelector('[data-unified="no-accounts"]')?.textContent).toBe('No active mailboxConnect a mailbox to see your mail here.');
    expect(ui.el.querySelector('.workspace-sidebar [data-action="settings"]')).not.toBeNull();
  }, TIMEOUT);
});

describe('a list that is being read (P22.08b)', () => {
  it('nothing for 100 ms; after 200 ms rows of the row height and one status; the boxes work', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    app.fault.wait = 100;
    await app.press('[data-view="starred"]');
    let seen = false;
    for (let i = 0; i < 8; i++) {
      await app.wait(20);
      seen ||= app.has('.inbox-skeleton');
    }
    expect(seen).toBe(false);
    await app.shown('.mail-list .pane-empty');
    app.fault.wait = 700;
    await app.press('[data-view="all"]');
    await app.wait(300);
    const rows = [...app.el.querySelectorAll<HTMLElement>('.inbox-skeleton')];
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.map((r) => r.style.height)).toEqual(rows.map(() => '76px'));
    expect([...app.el.querySelectorAll('.inbox [role="status"]')].map((x) => x.textContent)).toEqual(['Loading messages…']);
    expect(app.has('.mail-list .pane-empty')).toBe(false);
    await app.tap('[data-library="drafts"]');
    expect(app.state().title).toBe('No drafts on this device.');
    await app.press('[data-view="all"]');
    await app.shown('.inbox-row');
    // read again: the rows stay and nothing is drawn over them
    await act(async () => app.c.online());
    await app.wait(400);
    expect(app.el.querySelectorAll('.inbox-row')).toHaveLength(3);
    expect(app.has('.inbox-skeleton')).toBe(false);
  }, TIMEOUT);
});

describe('a list that cannot be read (P22.08b)', () => {
  it('says that the mail is safe, and is read again', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    app.fault.fail.add('listInbox');
    await app.tap('[data-view="starred"]');
    await app.shown('.mail-list .pane-empty');
    expect(app.state()).toEqual({ title: 'Messages cannot be shown', text: 'The copy on this device could not be read. Your mail is safe on the server.', actions: ['Try again'] });
    expect(app.el.querySelector('.mail-list .pane-empty')?.getAttribute('role')).toBe('alert');
    app.fault.fail.clear();
    await app.tap('[data-action="list-retry"]');
    await app.shown('[data-action="list-retry"]', false);
    expect(app.state().title).toBe('No starred messages.');
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);

  it('rows that are there stay, under a notice with the same action', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    app.fault.fail.add('listInbox');
    app.el.querySelector<HTMLElement>('.inbox-select')?.click();
    await app.onTicked('archive');
    await app.shown('.mail-list .list-notice [data-action="list-retry"]');
    expect(app.el.querySelectorAll('.inbox-row').length).toBeGreaterThanOrEqual(2);
    expect(app.has('.mail-list .pane-empty')).toBe(false);
    app.fault.fail.clear();
    await app.tap('[data-action="list-retry"]');
    await app.shown('[data-action="list-retry"]', false);
    expect(app.el.querySelectorAll('.inbox-row')).toHaveLength(2);
  }, TIMEOUT);

  it('a first search that fails is not "no results", and Try again runs it (P22.10)', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    app.fault.fail.add('searchMail');
    await app.openSearch();
    await app.type('#mail-search-text', 'Konu');
    await app.press('[data-action="search"]');
    await app.shown('.mail-list .pane-empty');
    const failed = { title: 'Messages cannot be shown', text: 'The copy on this device could not be read. Your mail is safe on the server.', actions: ['Try again'] };
    expect(app.state()).toEqual(failed);
    // still broken: it goes on saying so
    await app.tap('[data-action="list-retry"]');
    expect(app.state()).toEqual(failed);
    app.fault.fail.clear();
    await app.tap('[data-action="list-retry"]');
    await app.shown('[data-action="list-retry"]', false);
    await app.shown('.inbox-row');
    expect(app.el.querySelectorAll('.inbox-row')).toHaveLength(3);
    // one that ran and found nothing says that
    await app.type('#mail-search-text', 'bulunmaz');
    await app.press('[data-action="search"]');
    await app.shown('.mail-list .pane-empty');
    expect(app.state()).toMatchObject({ title: 'No messages match this search.', actions: [] });
  }, TIMEOUT);

  it('reminders that could not be loaded are asked for again', async () => {
    const down = { method: 'GET', path: '/v1/reminders', answer: () => new Response('{}', { status: 503 }) };
    const app = await start({ net: { routes: [down] } });
    await app.tap('[data-library="snoozed"]');
    await app.shown('.mail-list .pane-empty [data-action="list-retry"]');
    expect(app.state()).toMatchObject({ title: 'Messages cannot be shown', actions: ['Try again'] });
    expect(app.state().text).toContain('They are kept on the server');
    app.net.routes?.splice(app.net.routes.indexOf(down), 1);
    await app.tap('[data-action="list-retry"]');
    await app.shown('[data-action="list-retry"]', false);
    expect(app.state().title).toBe('Nothing is snoozed.');
  }, TIMEOUT);
});

describe('offline (P22.08b)', () => {
  it('names the waiting changes, keeps on organizing, and the composer says what Send does', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    app.net.online = false;
    app.el.querySelector<HTMLElement>('.inbox-select')?.click();
    await app.onTicked('archive');
    await app.shown('.sync-health[data-level="offline"]');
    const notice = app.el.querySelector('.sync-health');
    expect(notice?.getAttribute('data-tone')).toBe('neutral');
    await app.until(() => notice?.textContent?.includes('Changes') === true);
    expect(notice?.textContent).toContain('Changes waiting to be sent: 1.');
    expect(app.el.querySelectorAll('.inbox-row')).toHaveLength(2);
    expect(notice?.querySelectorAll('button')).toHaveLength(1);
    await app.tap('.sidebar-compose [data-action="compose"]');
    expect(app.el.querySelector('.composer [data-part="offline"]')?.textContent).toBe('You are offline. If you press Send, the message is queued and sent once when you are back online.');
    app.net.online = true;
    await act(async () => app.c.online());
    await app.shown('.composer [data-part="offline"]', false);
  }, TIMEOUT);
});

describe('a search without a result (P22.08b)', () => {
  const search = async (app: Awaited<ReturnType<typeof start>>, text: string) => {
    await app.tap('.workspace-sidebar [data-action="search-open"]');
    await app.type('#mail-search-text', text);
  };
  it('says what is searched, names the filter, and takes it off with the words kept', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    await search(app, 'Konu');
    expect(app.el.querySelector('.search-scope')?.textContent).toBe('Searches all accounts. Spam and Trash are left out.');
    await app.submit('#mail-search-text');
    await app.shown('.inbox-row');
    await app.tap('[data-chip="files"]');
    await app.shown('.mail-list .pane-empty');
    expect(app.state()).toEqual({ title: 'No messages match this search.', text: 'Try removing the "Files" filter.', actions: ['Remove filters'] });
    await app.tap('[data-action="remove-filters"]');
    await app.shown('.inbox-row');
    expect(app.el.querySelectorAll('.inbox-row')).toHaveLength(3);
    expect(app.el.querySelector<HTMLInputElement>('#mail-search-text')?.value).toBe('Konu');
    expect(app.el.querySelector('[data-chip="files"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(document.activeElement?.id).toBe('mail-search-text');
  }, TIMEOUT);

  it('several filters are all named; filters alone, taken off, leave the empty search; words alone have no action', async () => {
    const app = await start();
    await app.shown('.inbox-row');
    await search(app, '');
    await app.tap('[data-chip="files"]');
    await app.tap('[data-chip="unread"]');
    await app.submit('#mail-search-text');
    await app.shown('.mail-list .pane-empty');
    expect(app.state()).toMatchObject({ text: 'Try removing a filter: Files, Unread.', actions: ['Remove filters'] });
    await app.tap('[data-action="remove-filters"]');
    await app.shown('.search-scope');
    expect(app.has('.mail-list .pane-empty')).toBe(false);
    await app.type('#mail-search-text', 'yokböyle');
    await app.submit('#mail-search-text');
    await app.shown('.mail-list .pane-empty');
    expect(app.state()).toEqual({ title: 'No messages match this search.', text: 'Check the spelling, or search with fewer words.', actions: [] });
  }, TIMEOUT);
});

describe('a text or file that is not there (P22.08b)', () => {
  it.each([
    [404, 'This message is not stored on this device and the server cannot provide it right now.'], [500, 'The message could not be loaded.'],
  ])('a text (%d): its own sentence and "Try again"; reply and archive stay', async (status, text) => {
    let answer = status;
    const app = await start({ net: { routes: [{ method: 'GET', path: /\/(stream-grant|body)\b/, answer: () => (answer === 200 ? { kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [] } : refusal(answer)) }] } });
    await app.tap('.inbox-row');
    await app.shown('[data-action="body-retry"]');
    expect(app.el.querySelector('.reader-message .notice > div')?.textContent).toBe(text);
    expect(app.has('.reply-actions [data-action="reply"]') && app.has('.reader-bar [data-action="archive"]')).toBe(true);
    answer = 200;
    await app.tap('[data-action="body-retry"]');
    await app.shown('iframe.reader-frame');
  }, TIMEOUT);

  it('a preview: what happened, "Try again", and Save beside it', async () => {
    const app = await start({ net: { routes: [{ method: 'GET', path: /\/stream-grant\b/, answer: () => refusal(404) }] }, mails: [mail(1, { attachments: [{ part_id: '2', filename: 'kuzey.png', content_type: 'image/png', size: 900, inline: false }] })] });
    await app.tap('.inbox-row');
    await app.tap('.attachment-open');
    await app.shown('[data-preview-error]');
    const at = app.el.querySelector('[data-preview-error]');
    expect(at?.querySelector('h3')?.textContent).toBe('The file could not be loaded.');
    expect(at?.querySelector('p')?.textContent).toBe('This file is not available from the server right now.');
    expect([...(at?.querySelectorAll('button') ?? [])].map((b) => b.getAttribute('data-action'))).toEqual(['attachment-retry']);
    expect(app.has('.file-preview header [data-action="attachment-save"]')).toBe(true);
  }, TIMEOUT);
});

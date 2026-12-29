// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.35 — a conversation is read and answered in place (docs/development/live-mvp/p22-walk-2.md, docs/product/ux.md): the
// real <App/> with one conversation of three people. Expected values from the points of the walk.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installPlatform, platform, resetPlatform } from '../src/platform';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
const { innerWidth } = window;
afterEach(() => {
  vi.restoreAllMocks();
  resetPlatform();
  window.innerWidth = innerWidth;
});

const TIMEOUT = 60_000;
const PEOPLE = { priya: 'Priya Nair', marcus: 'Marcus Hale', isil: 'Işıl Şahin' } as const;
const mail = (id: string, minute: number, who: keyof typeof PEOPLE, more: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['in'], seen: true, thread: 't-hall',
  from: { name: PEOPLE[who], address: `${who}@example.com` }, subject: 'Contract for the north hall', snippet: `Not ${id}`, ...more,
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const closed = (id: string) => `.reader-collapsed[data-message-id="${id}"]`;
const card = (id: string) => `.reader-message[data-message-id="${id}"]`;

async function start(o: { mails?: Mail[]; width?: number; html?: string } = {}) {
  window.innerWidth = o.width ?? 1440;
  const net: Net = { online: true };
  const box = mailbox(net, ACC, {
    folders: [folder('in', 'INBOX', 'inbox'), folder('dr', 'Drafts', 'drafts'), folder('ar', 'Archive', 'archive')],
    mails: o.mails ?? [mail('m-1', 10, 'isil'), mail('m-2', 20, 'priya', { seen: false }), mail('m-3', 30, 'marcus'), mail('m-x', 5, 'isil', { thread: 't-x', subject: 'Other' })],
  });
  const body = { up: true };
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: () => (body.up ? { kind: o.html ? 'html' : 'text', content: o.html ?? 'Merhaba', simplified: false, remote_images: 0, inline: [], headers: [], headers_truncated: false } : new Response('{}', { status: 503 })) },
  );
  const opened: string[] = [];
  installPlatform({ ...platform(), openExternalLink: async (url) => opened.push(url) > 0 });
  const app = await openApp(net);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    for (let i = 0; i < 3 && has(selector) !== there; i++) await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await app.press(selector);
    await app.settle();
  };
  const open = async (id: string) => {
    await tap('.tree-item[data-view="all"]');
    await tap(row(id));
    await shown(`${card(id)}[data-reader="ready"]`);
    await app.settle();
  };
  const key = async (k: string, code = `Key${k.toUpperCase()}`) => {
    const e = new KeyboardEvent('keydown', { key: k, code, bubbles: true, cancelable: true });
    await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
    await app.settle();
    return e;
  };
  /** An entry of the menu of one message. */
  const choose = async (id: string, action: string) => {
    await tap(`${card(id)} [data-action="more"]`);
    await tap(`${card(id)} [role^="menuitem"][data-action="${action}"]`);
  };
  const recipients = () => [...app.el.querySelectorAll<HTMLElement>('form.composer .composer-row[data-value]')].map((x) => x.dataset['value']).join(' ');
  const reads = () => app.seen.filter((s) => s.path === '/v1/actions').map((s) => s.body as { action: string; value?: boolean; message_ids: string[] }).filter((a) => a.action === 'set_read' && a.value === true).flatMap((a) => a.message_ids);
  return Object.assign(app, { box, body, opened, has, shown, tap, open, key, choose, recipients, reads });
}
const active = () => document.activeElement as HTMLElement | null;

describe('answering a message in the middle (thread-5)', () => {
  it('Reply in its menu goes to its sender and quotes it; the opened message keeps its own answers', async () => {
    const app = await start();
    await app.open('m-3');
    await app.tap(closed('m-2'));
    await app.choose('m-2', 'reply');
    await app.until(() => app.recipients().includes('priya@example.com'));
    expect(app.recipients()).toContain('priya@example.com');
    expect(app.recipients()).not.toContain('marcus@example.com');
    expect(active()?.closest('form.composer')).not.toBeNull();
    expect(app.has(card('m-3'))).toBe(true);
  }, TIMEOUT);

  it('the answer stands under its own message only: a window while another one is the open one, also after it was minimized (P22.40)', async () => {
    const app = await start();
    const frame = () => app.el.querySelector<HTMLElement>('form.composer')?.dataset['frame'];
    await app.open('m-3');
    await app.tap(closed('m-2'));
    await app.choose('m-2', 'reply');
    await app.until(() => app.recipients().includes('priya@example.com'));
    expect(frame()).toBe('window');
    expect(app.has('.reply-actions [data-action="reply"]')).toBe(true); // the open message can still be answered
    await app.type('#composer-body', 'Fine by me.');
    await app.tap('[data-action="composer-minimize"]');
    await app.tap('[data-action="composer-open"]');
    expect(frame()).toBe('window');

    await app.open('m-2');
    expect(frame()).toBe('min');
    await app.tap('[data-action="composer-open"]');
    expect(frame()).toBe('reply');
    expect(app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toBe('Fine by me.');
    expect(app.recipients()).toContain('priya@example.com');
  }, TIMEOUT);

  it('can be answered while its text cannot be read; Reply all and Forward are there too', async () => {
    const app = await start();
    await app.open('m-3');
    app.body.up = false;
    await app.tap(closed('m-2'));
    await app.shown(`${card('m-2')}[data-reader="error"]`);
    await app.tap(`${card('m-2')} [data-action="more"]`);
    expect([...app.el.querySelectorAll<HTMLElement>(`${card('m-2')} [role^="menuitem"]`)].map((x) => x.dataset['action'])).toEqual(['reply', 'reply-all', 'forward']);
  }, TIMEOUT);

  it('a draft in the conversation is not answered', async () => {
    const app = await start({ mails: [mail('m-1', 10, 'isil', { folders: ['dr'], draft: true }), mail('m-3', 30, 'marcus')] });
    await app.open('m-3');
    await app.tap(closed('m-1'));
    await app.shown(`${card('m-1')}[data-reader="ready"]`);
    await app.tap(`${card('m-1')} [data-action="more"]`);
    expect(app.has(`${card('m-1')} [role^="menuitem"][data-action="headers"]`)).toBe(true);
    expect(app.has(`${card('m-1')} [role^="menuitem"][data-action="reply"]`)).toBe(false);
  }, TIMEOUT);
});

describe('what was read in the conversation is read (thread-4)', () => {
  it('an unread message is marked once its text is there, and its row says it no longer', async () => {
    const app = await start();
    await app.open('m-3');
    expect(app.el.querySelector<HTMLElement>(closed('m-2'))?.dataset['unread']).toBe('true');
    expect(app.reads()).toEqual([]);
    await app.tap(closed('m-2'));
    await app.until(() => app.reads().length > 0);
    expect(app.reads()).toEqual(['m-2']);
    await app.until(() => app.el.querySelector<HTMLElement>(row('m-2'))?.dataset['unread'] === 'false');
    expect(app.el.querySelector<HTMLElement>(row('m-2'))?.dataset['unread']).toBe('false');
    await app.tap(`${card('m-2')} [data-action="collapse"]`);
    await app.until(() => app.el.querySelector<HTMLElement>(closed('m-2'))?.dataset['unread'] === 'false');
    expect(app.el.querySelector<HTMLElement>(closed('m-2'))?.dataset['unread']).toBe('false');
  }, TIMEOUT);

  it('a text that did not come leaves it unread', async () => {
    const app = await start();
    await app.open('m-3');
    app.body.up = false;
    await app.tap(closed('m-2'));
    await app.shown(`${card('m-2')}[data-reader="error"]`);
    await app.settle();
    expect(app.reads()).toEqual([]);
  }, TIMEOUT);

  it('"Mark as unread" on its row stays while it is open', async () => {
    const app = await start();
    await app.open('m-3');
    await app.tap(closed('m-2'));
    await app.until(() => app.reads().length > 0);
    await app.settle();
    await app.tap('[data-select="m-2"]');
    await app.onTicked('unread');
    await app.settle();
    await act(() => new Promise((res) => setTimeout(res, 200)));
    expect(app.reads()).toEqual(['m-2']);
    expect(app.el.querySelector<HTMLElement>(row('m-2'))?.dataset['unread']).toBe('true');
  }, TIMEOUT);
});

describe('the focus and the keys (thread-3, thread-8, thread-9)', () => {
  it('J from the page goes into the text; O and Enter on the row of the open message do too', async () => {
    const app = await start();
    await app.tap('.tree-item[data-view="all"]');
    await app.shown(row('m-3'));
    active()?.blur();
    await app.key('j');
    expect(app.has(`${row('m-3')}[aria-current="true"]`)).toBe(true);
    expect(active()?.className).toBe('reader-scroll');
    await app.key('j');
    expect(app.has(`${row('m-2')}[aria-current="true"]`)).toBe(true);
    expect(active()?.className).toBe('reader-scroll');
    expect(active()?.isConnected).toBe(true);
    // a focused row hands the focus to the next row, and O goes on into the text
    app.el.querySelector<HTMLElement>(row('m-2'))?.focus();
    await app.key('j');
    expect(active()?.dataset['messageId']).toBe('m-1');
    await app.key('o');
    expect(active()?.className).toBe('reader-scroll');
    app.el.querySelector<HTMLElement>(row('m-1'))?.focus();
    expect((await app.key('Enter', 'Enter')).defaultPrevented).toBe(true);
    expect(active()?.className).toBe('reader-scroll');
    // on another row Enter is the press of that row
    app.el.querySelector<HTMLElement>(row('m-3'))?.focus();
    expect((await app.key('Enter', 'Enter')).defaultPrevented).toBe(false);
  }, TIMEOUT);

  it('the Next button of the bar keeps the focus', async () => {
    const app = await start();
    await app.open('m-3');
    app.el.querySelector<HTMLElement>('.reader-bar [data-action="next"]')?.focus();
    await app.tap('.reader-bar [data-action="next"]');
    expect(active()?.dataset['action']).toBe('next');
  }, TIMEOUT);

  it('a message that opens has the focus, and its row when it is folded again', async () => {
    const app = await start();
    await app.open('m-3');
    app.el.querySelector<HTMLElement>(closed('m-1'))?.focus();
    await app.tap(closed('m-1'));
    expect(active()?.matches(card('m-1'))).toBe(true);
    expect(active()?.getAttribute('aria-label')).toBe('Işıl Şahin');
    expect(app.has(`${card('m-3')} [data-action="collapse"]`)).toBe(false);
    await app.tap(`${card('m-1')} [data-action="collapse"]`);
    expect(app.has(card('m-1'))).toBe(false);
    expect(active()?.matches(closed('m-1'))).toBe(true);
  }, TIMEOUT);
});

it('a reply that arrives is in the open conversation; what is open stays open (thread-11)', async () => {
  const app = await start();
  await app.open('m-3');
  await app.tap(closed('m-1'));
  app.box.deliver(mail('m-4', 40, 'priya', { seen: false }));
  await act(async () => app.c.online());
  await app.shown(closed('m-4'));
  expect(app.has(card('m-1'))).toBe(true);
  expect([...app.el.querySelectorAll<HTMLElement>('.reader-thread > li')].map((x) => x.dataset['messageId'])).toEqual(['m-1', 'm-2', 'm-3', 'm-4']);
}, TIMEOUT);

it('a mail address in a message starts a message here, with nothing hidden in it (thread-7)', async () => {
  const app = await start({ html: '<p><a id="m" href="mailto:office@halelegal.example?subject=North%20hall&amp;bcc=spy@evil.example">office</a> <a id="w" href="https://halelegal.example/">web</a></p>' });
  await app.open('m-3');
  const frame = app.el.querySelector<HTMLIFrameElement>(`${card('m-3')} iframe.reader-frame`);
  // jsdom loads no srcdoc: the document of the frame is put there as a browser does it
  await act(async () => {
    frame?.contentDocument?.write(frame.srcdoc);
    frame?.dispatchEvent(new Event('load'));
  });
  const click = (selector: string) => act(async () => void frame?.contentDocument?.querySelector<HTMLElement>(selector)?.click());
  await click('a[href^="https"]');
  expect(app.opened).toEqual(['https://halelegal.example/']);
  await click('a[href^="mailto"]');
  await app.shown('form.composer');
  await app.settle();
  expect(app.opened).toHaveLength(1);
  expect(app.recipients()).toContain('office@halelegal.example');
  expect(app.el.querySelector<HTMLInputElement>('#composer-subject')?.value).toBe('North hall');
  expect(app.el.textContent).not.toContain('spy@evil.example');
}, TIMEOUT);

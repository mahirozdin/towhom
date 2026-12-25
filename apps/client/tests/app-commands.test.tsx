// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.10 acceptance — the command palette and Gmail's keys in the shipped app (docs/product/ux.md UX-06, docs/development/
// live-mvp/p21-wiring.md). The real <App/> signed in against a fake mailbox (app-support.tsx); what a key did is read
// from the requests that leave and from what is on screen. Expected:
//   * a Gmail user triages with the usual keys, also on a Turkish Q keyboard (/ = Shift+7, # = AltGr+3, ? = Shift+*);
//   * U closes the message and asks nothing of the server; the next key goes on from that row;
//   * Z undoes the last action once, also after its notice closed, and never an older one;
//   * a key typed in a field is text; Reply puts the focus where the user writes, so the next letter is text too;
//   * Mod+Enter is the Send button: the review of a Reply all still asks;
//   * a browser on a Mac uses Cmd.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net, type SignInOptions } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const mail = (id: string, minute: number, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'],
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', seen: true, ...over,
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const reading = (id: string) => `.reader-message[data-message-id="${id}"]`;
const PALETTE = '.command-palette';

async function start(o: { mails?: Mail[] } & SignInOptions = {}) {
  const net: Net = { online: true };
  const mails = o.mails ?? [mail('m-a', 30), mail('m-b', 20), mail('m-c', 10)];
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-trash', 'Çöp', 'trash')], mails });
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'html', content: '<p>Merhaba</p>', simplified: false, remote_images: 0, inline: [] }) },
  );
  const app = await openApp(net, o);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  await shown(row(mails[0]?.id ?? ''));
  await app.settle();
  /** Presses a key where the focus is; says whether the app took it. */
  const key = async (k: string, over: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', { key: k, code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : '', bubbles: true, cancelable: true, ...over });
    await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
    await app.settle();
    return e.defaultPrevented;
  };
  const asked = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions')
    .map((s) => Object.fromEntries(Object.entries(s.body as object).filter(([k]) => k !== 'account_id')));
  const requests = async (n: number) => {
    await app.until(() => asked().length >= n);
    await app.settle();
    expect(asked()).toHaveLength(n);
    return asked();
  };
  const focus = (selector: string) => act(async () => app.el.querySelector<HTMLElement>(selector)?.focus());
  const field = () => document.activeElement?.id;
  const options = () => [...app.el.querySelectorAll<HTMLElement>(`${PALETTE} [role="option"]`)];
  return Object.assign(app, { has, shown, key, asked, requests, focus, field, options });
}
const SHIFT = { shiftKey: true };

describe('Gmail keys in the shipped app (P21.10)', () => {
  it('J, O, U: opens, goes back to the list on that row, asks the server for nothing, and J goes on from there', async () => {
    const app = await start();
    await app.key('j');
    await app.shown(reading('m-a'));
    await app.key('j');
    await app.shown(reading('m-b'));
    const actions = app.asked().length;
    await app.key('u');
    await app.shown('.reader-message', false);
    expect(document.activeElement).toBe(app.el.querySelector(row('m-b')));
    expect(app.asked()).toHaveLength(actions);
    await app.key('o');
    await app.shown(reading('m-b'));
    await app.key('u');
    await app.key('j');
    await app.shown(reading('m-c'));
  }, TIMEOUT);

  it('E archives, # and Delete delete, S stars, Shift+U and Shift+I set the read state', async () => {
    const app = await start({ mails: [mail('m-a', 40), mail('m-b', 30), mail('m-c', 20), mail('m-d', 10)] });
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.shown(reading('m-b'));
    await app.key('#', { code: 'Digit3', ...SHIFT });
    await app.requests(2);
    await app.shown(reading('m-c'));
    await app.key('Delete', { code: 'Delete' });
    await app.requests(3);
    await app.shown(reading('m-d'));
    await app.key('s');
    await app.key('U', SHIFT);
    await app.key('I', SHIFT);
    expect(await app.requests(6)).toEqual([
      { action: 'archive', message_ids: ['m-a'] },
      { action: 'trash', message_ids: ['m-b'] },
      { action: 'trash', message_ids: ['m-c'] },
      { action: 'set_flagged', message_ids: ['m-d'], value: true },
      { action: 'set_read', message_ids: ['m-d'], value: false },
      { action: 'set_read', message_ids: ['m-d'], value: true },
    ]);
  }, TIMEOUT);

  it('on a Turkish Q keyboard / searches, # deletes and ? shows the shortcuts', async () => {
    const app = await start({ language: 'tr-TR' });
    await app.key('/', { code: 'Digit7', ...SHIFT });
    expect(app.field()).toBe('mail-search-text');
    await act(async () => (document.activeElement as HTMLElement).blur());
    await app.key('j');
    await app.key('#', { code: 'Digit3', ctrlKey: true, altKey: true });
    expect(await app.requests(1)).toEqual([{ action: 'trash', message_ids: ['m-a'] }]);
    await app.key('?', { code: 'Minus', ...SHIFT });
    await app.shown('.shortcut-settings');
    expect(app.el.querySelector('[data-shortcut="mail.trash"]')?.textContent).toMatch(/Sil.*#.*Del/);
    for (const b of app.el.querySelectorAll<HTMLElement>('[data-shortcut]')) expect(b.querySelector('th')?.textContent).toBeTruthy();
  }, TIMEOUT);

  it('X selects the current row and the next key acts on the selection', async () => {
    const app = await start();
    await app.focus(row('m-b'));
    await app.key('x');
    expect(app.el.querySelector<HTMLInputElement>('[data-select="m-b"]')?.checked).toBe(true);
    await app.focus(row('m-c'));
    await app.key('x');
    await app.key('e');
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-b', 'm-c'] }]);
  }, TIMEOUT);

  it('Z undoes the last action after its notice closed, once', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="dismiss-notice"]');
    expect(app.has('.mail-notice')).toBe(false);
    await app.key('z');
    expect((await app.requests(2))[1]).toEqual({ action: 'move', message_ids: ['m-a'], target_folder_id: 'f-inbox' });
    await app.shown(row('m-a'));
    await app.shown('.mail-notice[data-notice="undone"]');
    expect(await app.key('z')).toBe(false);
    await app.requests(2);
  }, TIMEOUT);

  it('after the Undo button Z has nothing left, and it never undoes the action before the last one', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.key('s'); // the next message, open now
    await app.requests(2);
    await app.shown('.mail-notice[data-notice="done"]');
    await app.press('[data-action="undo"]');
    await app.shown('.mail-notice[data-notice="undone"]');
    await app.requests(3);
    expect(await app.key('z')).toBe(false);
    await app.requests(3);
    expect(app.has(row('m-a'))).toBe(false);
  }, TIMEOUT);

  it('Z after a deleted draft brings the draft back, not the mail archived before it', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.key('c');
    await app.type('#composer-body', 'Yarım kalan');
    await app.press('[data-section="library"] [data-library="drafts"]');
    await app.shown('[data-action="delete-draft"]');
    await app.press('[data-action="delete-draft"]');
    await app.shown('.mail-notice[data-notice="draft"]');
    await app.key('z');
    await app.shown('[data-action="delete-draft"]');
    expect(await app.key('z')).toBe(false);
    await app.requests(1);
  }, TIMEOUT);

  it('R answers the sender with the focus in the text, so the next letters are text', async () => {
    const app = await start();
    await app.key('j');
    await app.key('r');
    await app.shown('.composer');
    await app.until(() => app.field() === 'composer-body');
    expect(app.field()).toBe('composer-body');
    expect(app.el.querySelector<HTMLInputElement>('#composer-to')?.value).toContain('ayse@example.com');
    expect(await app.key('e')).toBe(false);
    expect(app.asked()).toEqual([]);
    // outside a field no key acts on the message behind the composer
    await app.focus('.composer [data-action="send"]');
    await app.key('e');
    await app.key('#', { code: 'Digit3', ...SHIFT });
    expect(app.asked()).toEqual([]);
    expect(app.has('.composer')).toBe(true);
  }, TIMEOUT);

  it('F and C start in the To field', async () => {
    const app = await start();
    await app.key('j');
    await app.key('f');
    await app.until(() => app.field() === 'composer-to');
    expect(app.el.querySelector<HTMLInputElement>('#composer-subject')?.value).toContain('Konu m-a');
    await app.focus('.composer [data-action="send"]');
    await app.key('c');
    expect(app.field()).toBe('composer-to');
    expect(app.el.querySelector<HTMLInputElement>('#composer-subject')?.value).toBe('');
  }, TIMEOUT);

  it('a letter typed in the search field is text', async () => {
    const app = await start();
    await app.key('j');
    await app.key('/', { code: 'Slash' });
    expect(app.field()).toBe('mail-search-text');
    for (const k of ['e', 'j', 'u']) expect(await app.key(k)).toBe(false);
    expect(await app.key('#', { code: 'Digit3', ctrlKey: true, altKey: true })).toBe(false);
    expect(app.asked()).toEqual([]);
    expect(app.has(reading('m-a'))).toBe(true);
  }, TIMEOUT);

  it('keys work while the focus is in the message text', async () => {
    const app = await start();
    await app.key('j');
    await app.shown('iframe.reader-frame');
    const frame = app.el.querySelector<HTMLIFrameElement>('iframe.reader-frame');
    // jsdom does not load `srcdoc`; the browser's own load is in e2e/a11y.spec.ts
    await act(async () => void frame?.dispatchEvent(new Event('load')));
    const e = new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', bubbles: true, cancelable: true });
    await act(async () => void frame?.contentDocument?.body.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(true);
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-a'] }]);
  }, TIMEOUT);
});

describe('Mod+Enter in the composer (P21.10)', () => {
  it('is the Send button: a Reply all is reviewed, then the send notice shows', async () => {
    const app = await start({ mails: [mail('01900000-0000-7000-8000-0000000000a1', 30)] }); // an answer names its original by UUID
    await app.key('Enter', { code: 'Enter', ctrlKey: true });
    expect(app.has('.composer')).toBe(false);
    await app.key('j');
    await app.key('a');
    await app.until(() => app.field() === 'composer-body');
    await app.type('#composer-body', 'Toplantı 15:00');
    expect(await app.key('Enter', { code: 'Enter', ctrlKey: true })).toBe(true);
    await app.shown('[data-action="confirm-send"]');
    // pressed again it does not answer the review
    await app.focus('[data-action="confirm-send"]');
    expect(await app.key('Enter', { code: 'Enter', ctrlKey: true })).toBe(true);
    expect(app.has('[data-action="confirm-send"]')).toBe(true);
    expect(app.has('.outgoing [data-send]')).toBe(false);
    await app.press('[data-action="confirm-send"]');
    await app.shown('.outgoing [data-send="held"]');
    await app.shown('.composer', false);
  }, TIMEOUT);

  it('does nothing outside the composer', async () => {
    const app = await start();
    await app.key('c');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.focus(row('m-a'));
    expect(await app.key('Enter', { code: 'Enter', ctrlKey: true })).toBe(false);
    expect(app.el.querySelector('.composer')?.getAttribute('data-composer')).toBe('editing');
  }, TIMEOUT);
});

describe('the command palette in the shipped app (P21.10)', () => {
  it('opens with Ctrl+K; in Turkish "arsiv" finds "Arşivle" and runs it', async () => {
    const app = await start({ language: 'tr-TR' });
    await app.key('j');
    await app.key('k', { ctrlKey: true });
    await app.shown(PALETTE);
    await app.type(`${PALETTE} input`, 'arsiv');
    expect(app.options().map((o) => o.querySelector('.command-palette-label')?.textContent)).toEqual(['Arşivle']);
    await app.key('Enter', { code: 'Enter' });
    expect(app.has(PALETTE)).toBe(false);
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-a'] }]);
  }, TIMEOUT);

  it('in a browser on a Mac Cmd is the modifier, and the keys are written so', async () => {
    const app = await start({ adapter: { appleBrowser: () => true } });
    await app.key('k', { ctrlKey: true });
    expect(app.has(PALETTE)).toBe(false);
    await app.key('k', { metaKey: true });
    await app.shown(PALETTE);
    await app.key('Escape', { code: 'Escape' });
    await app.key('?', { code: 'Slash', ...SHIFT });
    expect(app.el.querySelector('[data-shortcut="palette.open"] kbd')?.textContent).toBe('⌘K');
    // a key the browser keeps is refused with the reason
    await app.press('[data-shortcut="mail.archive"] [data-action="record"]');
    await app.focus('[data-shortcut="mail.archive"] [data-action="record"]');
    await app.key('t', { metaKey: true });
    expect(app.el.querySelector('.shortcut-settings-status')?.textContent).toContain('⌘T is kept by your browser');
  }, TIMEOUT);

  it('the open message has a button for U', async () => {
    const app = await start();
    expect(app.has('[data-action="close-reader"]')).toBe(false);
    await app.key('j');
    await app.shown(reading('m-a'));
    await app.press('[data-action="close-reader"]');
    await app.shown('.reader-message', false);
    expect(document.activeElement).toBe(app.el.querySelector(row('m-a')));
  }, TIMEOUT);
});

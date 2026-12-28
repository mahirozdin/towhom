// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.44 — what is ticked, sent and answered stays what the user meant (docs/development/live-mvp/p22-walk-3.md). The real
// <App/> against a fake server; expected values from the points of the walk:
//   * the ticks of snoozed mail are gone when the mail is back, and a key acts on the open message;
//   * Send pressed before the original is there sends once it is, and no letter gets into the text meanwhile;
//   * a message that waits in "Check before sending" never becomes a draft without a word;
//   * Back ends a selection and closes the reconnect form instead of leaving;
//   * Reply opens the answer that was begun, not a second, empty one;
//   * closing a composer does not scroll the message;
//   * the arrow key leads from the search field into the results.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBack } from '../src/design/back';
import type { LocalDraft } from '../src/store/drafts';
import { type MailStoreCaller, saveDraft } from '../src/store/mailbox';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net, type Seen } from './app-support';
import { account, folder } from './store-support';

cleanUpApps();

const TIMEOUT = 60_000;
const id = (n: number) => `01900000-0000-7000-8000-00000000000${n}`;
const [A, B, C, D] = [id(1), id(2), id(3), id(4)];
const mail = (message: string, minute: number): Mail => ({
  id: message, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: ['f-inbox'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${message.slice(-1)}`, snippet: 'Merhaba',
});
const row = (message: string) => `.inbox-row[data-message-id="${message}"]`;
const reading = (message: string) => `.reader-message[data-message-id="${message}"]`;
const composer = (frame: string) => `form.composer[data-frame="${frame}"]`;
const REPLY = '.reply-actions [data-action="reply"]';
const NOT_SENT = '[data-notice="not-sent"]';

let endBack: () => void = () => undefined;
beforeEach(() => {
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux');
  history.replaceState(null, '');
  endBack = startBack();
});
afterEach(() => {
  endBack();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function start(width = 1440, textsWait = false, over: Partial<Mail> = {}) {
  vi.stubGlobal('innerWidth', width);
  globalThis.dispatchEvent(new Event('resize'));
  const net: Net = { online: true };
  const box = mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-trash', 'Çöp', 'trash'), folder('f-drafts', 'Taslaklar', 'drafts')],
    mails: [{ ...mail(A, 40), ...over }, mail(B, 30), mail(C, 20), mail(D, 10)],
  });
  /** The texts of the messages wait here while it is set. */
  const texts = { wait: null as Promise<void> | null, come: (): void => undefined };
  if (textsWait) texts.wait = new Promise((res) => { texts.come = res; });
  let made: Record<string, unknown>[] = [];
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: async () => {
      await texts.wait;
      return { kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [] };
    } },
    { method: 'GET', path: '/v1/reminders', answer: () => ({ reminders: made }) },
    { method: 'POST', path: '/v1/reminders', answer: (s: Seen) => {
      const r = { ...(s.body as Record<string, unknown>), reminder_id: `r-${made.length + 1}`, state: 'pending', notified: false };
      made = [...made, r];
      return r;
    } },
    { method: 'POST', path: /^\/v1\/reminders\/[^/]+\/cancel$/, answer: (s: Seen) => {
      const gone = made.find((r) => r['reminder_id'] === s.path.split('/')[3]);
      made = made.filter((r) => r !== gone);
      return { ...gone, state: 'cancelled' };
    } },
  );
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
  /** Presses a key where the focus is; says whether the app took it. */
  const key = async (k: string, over: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', { key: k, code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : k, bubbles: true, cancelable: true, ...over });
    await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
    await app.settle();
    return e.defaultPrevented;
  };
  const send = () => key('Enter', { ctrlKey: true });
  const back = async () => {
    await act(async () => {
      history.back();
      await new Promise((res) => setTimeout(res, 50));
    });
    await app.settle();
  };
  const textsCome = async () => {
    await act(async () => texts.come());
    texts.wait = null;
    await app.settle();
  };
  const open = async (message: string) => {
    await tap(row(message));
    await shown(reading(message));
  };
  const tick = (...messages: string[]) => messages.reduce((before, m) => before.then(() => tap(`li:has(${row(m)}) input[type="checkbox"]`)), Promise.resolve());
  const ticked = () => [...app.el.querySelectorAll<HTMLInputElement>('.mail-list li input[type="checkbox"]')].filter((x) => x.checked).length;
  const drafts = () => app.store.call('listDrafts') as Promise<LocalDraft[]>;
  const text = (selector: string) => app.el.querySelector(selector)?.textContent ?? '';
  const body = () => app.el.querySelector<HTMLTextAreaElement>('#composer-body');
  const step = () => app.el.querySelector('form.composer')?.getAttribute('data-composer');
  const asked = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions').map((s) => s.body as { action: string; message_ids: string[] });
  await shown(row(A));
  await app.settle();
  return Object.assign(app, { box, has, shown, tap, key, send, back, textsCome, open, tick, ticked, drafts, text, body, step, asked });
}

describe('ticks of snoozed mail (day-1)', () => {
  it('are gone when the mail is back; a key then acts on the open message', async () => {
    const app = await start();
    await app.tick(A, B);
    await app.onTicked('snooze');
    await app.tap('[data-reminder-picker="snooze"] [data-preset="tomorrow"]');
    await app.shown(row(A), false);
    await app.open(D);
    await app.tap('.mail-notice [data-action="undo"]');
    await app.shown(row(A));
    await app.shown(row(B));
    expect(app.ticked()).toBe(0);
    expect(app.has('.mail-list [data-action="clear-selection"]')).toBe(false);
    await app.key('#', { code: 'Digit3', shiftKey: true });
    await app.until(() => app.asked().length > 0);
    expect(app.asked()).toMatchObject([{ action: 'trash', message_ids: [D] }]);
  }, TIMEOUT);
});

describe('Send while the original is still loading (day-2)', () => {
  /** Reply to `A` at once, with its text still on the way. */
  const early = async (typed = 'Tamam, olur.') => {
    const app = await start(1440, true);
    await app.open(A);
    await app.tap(REPLY);
    await app.type('#composer-body', typed);
    return app;
  };

  it.each(['key', 'button'])('by %s: it goes once the original is there, with it; nothing can be typed meanwhile', async (way) => {
    const app = await early();
    if (way === 'key') await app.send();
    else await app.tap('.composer [data-action="send"]');
    expect(app.text('.composer [data-action="send"]')).toBe('Sending…');
    expect(app.body()?.readOnly).toBe(true);
    expect((await app.drafts()).filter((d) => d.status !== 'draft')).toEqual([]);
    await app.shown('.composer [data-part="waiting"]');
    expect(app.text('.composer [data-part="waiting"]')).toContain('Your message will be sent as soon as it is here.');
    await app.textsCome();
    await app.shown('.outgoing [data-send="held"]');
    expect(app.has('form.composer')).toBe(false);
    const sent = await app.drafts();
    expect(sent).toMatchObject([{ status: 'pending_send', to: ['ayse@example.com'], originalMessageId: A }]);
    expect(sent[0]?.body).toMatch(/^Tamam, olur\.\n\n[^]*> Merhaba$/);
  }, TIMEOUT);

  it('"Back to editing" takes the press back', async () => {
    const app = await early();
    await app.send();
    await app.tap('.composer [data-part="waiting"] [data-action="send-stop"]');
    expect(app.body()?.readOnly).toBe(false);
    expect(document.activeElement?.id).toBe('composer-body');
    await app.textsCome();
    expect(app.step()).toBe('editing');
    expect(await app.drafts()).not.toContainEqual(expect.objectContaining({ status: 'pending_send' }));
  }, TIMEOUT);

  it('goes too when the user went on to another message', async () => {
    const app = await early();
    await app.send();
    await app.tap(row(B));
    await app.shown(composer('min'));
    expect(app.text('.composer-min [role="status"]')).toBe('Sending…');
    await app.textsCome();
    await app.shown('.outgoing [data-send="held"]');
    expect(await app.drafts()).toMatchObject([{ status: 'pending_send', to: ['ayse@example.com'] }]);
    expect(app.has(reading(B))).toBe(true);
  }, TIMEOUT);

  it('closed before that, it is not sent, and that is said', async () => {
    const app = await early();
    await app.send();
    await app.key('Escape');
    await app.shown('form.composer', false);
    await app.shown(NOT_SENT);
    await app.textsCome();
    expect(await app.drafts()).toMatchObject([{ status: 'draft' }]);
    await app.tap(`${NOT_SENT} [data-action="open-not-sent"]`);
    await app.shown('form.composer');
    expect(app.body()?.value).toMatch(/^Tamam, olur\./);
    expect(app.has(NOT_SENT)).toBe(false);
  }, TIMEOUT);

  it.each([['open', false], ['minimized', true]] as const)('%s, Settings close it: that is said there, and the way back brings the draft', async (_, small) => {
    const app = await early();
    await app.send();
    if (small) await app.tap('[data-action="composer-minimize"]');
    await app.key(',', { code: 'Comma', ctrlKey: true });
    await app.shown('[data-screen="settings"]');
    await app.shown(NOT_SENT);
    await app.textsCome();
    expect(await app.drafts()).toMatchObject([{ status: 'draft' }]);
    await app.backToMail();
    await app.shown(small ? composer('min') : composer('reply'));
    // the bar of a minimized one does not say it, so the notice stays until the message is on the screen again
    expect(app.has(NOT_SENT)).toBe(small);
    if (small) await app.tap('.composer-min [data-action="composer-open"]');
    await app.shown(composer('reply'));
    await app.shown(NOT_SENT, false);
    expect(app.body()?.value).toMatch(/^Tamam, olur\./);
  }, TIMEOUT);

  it('its notice in Settings opens the draft', async () => {
    const app = await early();
    await app.send();
    await app.key(',', { code: 'Comma', ctrlKey: true });
    await app.tap(`${NOT_SENT} [data-action="open-not-sent"]`);
    await app.shown('form.composer');
    expect(app.body()?.value).toMatch(/^Tamam, olur\./);
    expect(app.has(NOT_SENT)).toBe(false);
  }, TIMEOUT);

  it('a chosen time is kept: it says "Scheduling…"', async () => {
    const app = await early();
    await app.tap('[data-action="schedule-open"]');
    await app.tap('[role="menu"] [role^="menuitem"]');
    await app.send();
    expect(app.text('.composer [data-action="schedule-send"]')).toBe('Scheduling…');
    await app.shown('.composer [data-part="waiting"]');
    expect(app.text('.composer [data-part="waiting"]')).toContain('scheduled as soon as it is here');
    await app.textsCome();
    await app.shown('[data-notice="scheduled"]');
  }, TIMEOUT);
});

describe('Send pressed in a forward whose files cannot be listed (P22 review r1)', () => {
  /** Forward of `A` to one person, sent while the text is on the way; the server has no answer about the files. */
  const forwarded = async () => {
    const app = await start(1440, true, { headersOnly: true });
    await app.open(A);
    await app.tap('.reply-actions [data-action="forward"]');
    await app.type('#composer-to', 'can@example.com, ');
    await app.send();
    await app.shown('.composer [data-part="waiting"]');
    await app.textsCome();
    return app;
  };

  it('it does not leave without a word: the user decides', async () => {
    const app = await forwarded();
    await app.shown('[data-review="missing-files"]');
    expect(app.text('[data-review="missing-files"]')).toContain('could not be loaded, so they are not included');
    expect((await app.drafts()).filter((d) => d.status !== 'draft')).toEqual([]);
    await app.tap('[data-action="confirm-send"]');
    await app.shown('.outgoing [data-send="held"]');
    expect(await app.drafts()).toMatchObject([{ status: 'pending_send', to: ['can@example.com'] }]);
  }, TIMEOUT);

  it('"Back to editing" keeps it; the next Send is of a message whose warning was read', async () => {
    const app = await forwarded();
    await app.tap('[data-action="review-back"]');
    expect(app.step()).toBe('editing');
    expect(app.text('[data-part="attachments"]')).toContain('could not be loaded');
    await app.send();
    await app.shown('.outgoing [data-send="held"]');
  }, TIMEOUT);
});

describe('a message that waits in "Check before sending" (day-3)', () => {
  const reviewed = async (width?: number) => {
    const app = await start(width);
    await app.open(A);
    await app.tap('[data-action="reply-all"]');
    await app.shown('[data-field="to"] .chip');
    await app.type('#composer-body', 'Herkese merhaba');
    await app.send();
    await app.shown('#composer-review-title');
    return app;
  };

  it('minimized it says that it was not sent; the next answer puts it into Drafts and says so, with a way back', async () => {
    const app = await reviewed();
    await app.key('j');
    await app.shown(composer('min'));
    expect(app.text('.composer-min [role="status"]')).toBe('Not sent yet: check before sending');
    await app.tap(REPLY);
    await app.shown(NOT_SENT);
    expect(app.text(`${NOT_SENT} [role="status"]`)).toBe('Your message was not sent. It is in Drafts.');
    expect(app.body()?.value).toBe('');
    await app.tap(`${NOT_SENT} [data-action="open-not-sent"]`);
    await app.until(() => app.body()?.value.startsWith('Herkese merhaba') === true);
    expect(app.body()?.value).toMatch(/^Herkese merhaba/);
    expect(app.has(NOT_SENT)).toBe(false);
  }, TIMEOUT);

  it('one pane: Back closes it, and that is said', async () => {
    const app = await reviewed(390);
    await app.back();
    await app.shown('form.composer', false);
    await app.shown(NOT_SENT);
  }, TIMEOUT);

  it('minimized in a window that becomes as narrow as a phone, it closes, and that is said', async () => {
    const app = await reviewed();
    await app.tap('[data-action="composer-minimize"]');
    await app.shown(composer('min'));
    await act(async () => {
      vi.stubGlobal('innerWidth', 390);
      globalThis.dispatchEvent(new Event('resize'));
    });
    await app.shown('form.composer', false);
    await app.shown(NOT_SENT);
    expect(await app.drafts()).toMatchObject([{ status: 'draft' }]);
  }, TIMEOUT);

  it('Settings close it, and that is said there', async () => {
    const app = await reviewed();
    await app.key(',', { code: 'Comma', ctrlKey: true });
    await app.shown('[data-screen="settings"]');
    await app.shown(NOT_SENT);
  }, TIMEOUT);

  it('a draft that was only being written goes without a notice', async () => {
    const app = await start();
    await app.open(A);
    await app.tap(REPLY);
    await app.type('#composer-body', 'Yarım');
    await app.open(B);
    expect(app.text('.composer-min [role="status"]')).toBe('');
    await app.tap(REPLY);
    expect(app.has(NOT_SENT)).toBe(false);
    expect(await app.drafts()).toMatchObject([{ status: 'draft' }]);
  }, TIMEOUT);
});

describe('Back (mobile-1, recheck-w3-3)', () => {
  it('ends a selection', async () => {
    const app = await start(390);
    await app.tick(A, B);
    expect(app.ticked()).toBe(2);
    await app.back();
    expect(app.ticked()).toBe(0);
    expect(app.has(row(A))).toBe(true);
  }, TIMEOUT);

  it('closes the reconnect form over the list', async () => {
    const app = await start(390);
    const { feed } = app.box;
    const refused = { ...account(ACC, 2), connection_state: 'auth_required' as const };
    feed.account = refused;
    app.net.routes?.unshift({ method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: [refused] }) });
    feed.emit('account.updated', ACC, 2, [{ key: 'connection_state', type: 'code', value: 'auth_required' }]);
    await act(async () => app.c.online());
    await app.tap('.mail-list [data-action="mailbox-reconnect"]');
    await app.shown('[data-reconnect="open"]');
    await app.back();
    expect(app.has('[data-reconnect="open"]')).toBe(false);
    expect((document.activeElement as HTMLElement).dataset['action']).toBe('mailbox-reconnect');
  }, TIMEOUT);
});

describe('Reply to a message that has an unfinished answer (mobile-3)', () => {
  it.each([[390, 'at once'], [390, 'later'], [1440, 'at once'], [1440, 'later']] as const)('at %i px, %s: the same answer', async (width, when) => {
    const app = await start(width);
    await app.open(A);
    await app.tap(REPLY);
    await app.type('#composer-body', 'İkisi de tamam.');
    await app.press('[data-action="composer-close"]');
    if (when === 'later') await app.settle();
    await app.press(REPLY);
    await app.until(() => app.body() !== null);
    await app.settle();
    expect(app.body()?.value).toMatch(/^İkisi de tamam\./);
    expect(document.activeElement?.id).toBe('composer-body');
    await app.tap('[data-action="composer-close"]');
    expect(await app.drafts()).toHaveLength(1);
  }, TIMEOUT);

  it('minimized, it comes back; another kind of answer and another message start their own', async () => {
    const app = await start();
    await app.open(A);
    await app.tap(REPLY);
    await app.type('#composer-body', 'İkisi de tamam.');
    await app.tap('[data-action="composer-minimize"]');
    await app.tap(REPLY);
    expect(app.has(composer('reply'))).toBe(true);
    expect(app.body()?.value).toBe('İkisi de tamam.');
    await app.tap('[data-action="composer-close"]');
    await app.tap('.reply-actions [data-action="forward"]');
    expect(app.body()?.value).toBe('');
    await app.tap('[data-action="composer-close"]');
    await app.open(B);
    await app.tap(REPLY);
    expect(app.body()?.value).toBe('');
  }, TIMEOUT);

  it('a deleted one does not come back; of two the newest does', async () => {
    const app = await start();
    const save = (draftId: string, body: string) => saveDraft(app.store as unknown as MailStoreCaller, { draftId, accountId: ACC, to: ['ayse@example.com'], cc: [], subject: 'Re: Konu 1', body, originalMessageId: A, answers: 'reply' });
    await save(id(7), 'Eski');
    await new Promise((res) => setTimeout(res, 5));
    await save(id(8), 'Yeni');
    await app.open(A);
    await app.key('s'); // an action: the drafts are read again
    await app.tap(REPLY);
    await app.until(() => app.body() !== null);
    expect(app.body()?.value).toBe('Yeni');
    await app.tap('[data-action="composer-delete"]');
    await app.tap(REPLY);
    await app.until(() => app.body() !== null);
    expect(app.body()?.value).toBe('Eski');
    await app.tap('[data-action="composer-delete"]');
    await app.tap(REPLY);
    await app.until(() => app.body() !== null);
    expect(app.body()?.value).toBe('');
  }, TIMEOUT);
});

it('closing a composer does not scroll its message (recheck-w3-1)', async () => {
  const app = await start();
  await app.open(A);
  await app.tap(REPLY);
  await app.type('#composer-body', 'Uzun iletiye yanıt');
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  await app.key('Escape');
  await app.shown('form.composer', false);
  const at = focus.mock.contexts.findIndex((x) => (x as HTMLElement).id === 'reader-subject');
  expect(at).not.toBe(-1);
  expect(focus.mock.calls[at]).toEqual([{ preventScroll: true }]);
}, TIMEOUT);

it('the arrow key leads from the search field into the results, and the empty reader says so (day-4)', async () => {
  const app = await start();
  await app.openSearch();
  expect(document.activeElement?.id).toBe('mail-search-text');
  expect(await app.key('ArrowDown')).toBe(false); // nothing was searched for yet
  expect(document.activeElement?.id).toBe('mail-search-text');
  await app.type('#mail-search-text', 'Konu');
  await app.submit('#mail-search-text');
  await app.shown('.workspace[data-search="active"]');
  await app.shown(row(A));
  expect(app.text('.workspace-reader .pane-empty')).toContain('↓ for the results');
  expect(app.text('.workspace-reader .pane-empty')).not.toContain('to move');
  expect(await app.key('ArrowDown')).toBe(true);
  const first = app.el.querySelector<HTMLElement>('.inbox-row');
  expect(document.activeElement).toBe(first);
  await app.until(() => app.text('.workspace-reader .pane-empty').includes('to move'));
  expect(app.text('.workspace-reader .pane-empty')).toContain('J / K to move');
  await app.key('j');
  await app.shown('.reader-message');
  expect(document.activeElement?.closest('.mail-list')).not.toBeNull();
}, TIMEOUT);

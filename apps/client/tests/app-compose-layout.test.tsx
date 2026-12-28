// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.05a — the composer beside the message (docs/development/live-mvp/p22-design.md, docs/product/ux.md "Compose").
// The real <App/> against a fake server; expected values from the specification: what each command does while a composer
// is open, by whether it covers the message. The widths are 1440 (window over the message), 1100 (the window fills the
// pane) and 390 (one pane).
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDraft } from '../src/store/drafts';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 40_000;
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id.slice(-1)}`, snippet: 'Merhaba',
});
/** The IDs of the backend are UUIDs: a reply names the one it answers. */
const A = '01900000-0000-7000-8000-00000000000a';
const B = '01900000-0000-7000-8000-00000000000b';
const C = '01900000-0000-7000-8000-00000000000c';
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const reading = (id: string) => `.reader-message[data-message-id="${id}"]`;
const composer = (frame: string) => `form.composer[data-frame="${frame}"]`;

function resize(width: number) {
  vi.stubGlobal('innerWidth', width);
  globalThis.dispatchEvent(new Event('resize'));
}

async function start(width = 1440) {
  resize(width);
  const net: Net = { online: true };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Archive', 'archive'), folder('f-trash', 'Trash', 'trash'), folder('f-drafts', 'Drafts', 'drafts')], mails: [mail(A, 30), mail(B, 20), mail(C, 10)] });
  net.routes?.push(
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [] }) },
  );
  const app = await openApp(net);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const key = async (k: string, at?: string) => {
    await act(async () => {
      const target = at === undefined ? document.body : app.el.querySelector<HTMLElement>(at);
      if (at !== undefined) target?.focus();
      target?.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, bubbles: true, cancelable: true }));
    });
    await app.settle();
  };
  const value = (id: string) => app.el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#composer-${id}`)?.value;
  const drafts = () => app.store.call('listDrafts') as Promise<LocalDraft[]>;
  const open = async (id: string) => {
    await shown(row(id));
    await app.press(row(id));
    await shown(reading(id));
    await app.settle();
  };
  const reply = async () => {
    await app.press('[data-action="reply"]');
    await shown('form.composer');
  };
  const tap = async (action: string) => {
    await app.press(`[data-action="${action}"]`);
    await app.settle();
  };
  await shown('.inbox-row');
  await shown('[data-action="compose"]');
  return { ...app, has, shown, key, value, drafts, open, reply, tap };
}

beforeEach(() => {
  // jsdom draws nothing: the rich editor asks where its cursor is
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the message stays beside its answer (P22.05a)', () => {
  it('Reply shows the message and the composer under it, with the subject said and a way to change it', async () => {
    const app = await start();
    await app.open(B);
    await app.reply();
    expect(app.has(reading(B))).toBe(true);
    const form = app.el.querySelector(composer('reply'));
    expect(form?.getAttribute('data-mode')).toBe('reply');
    expect(document.activeElement?.id).toBe('composer-body');
    const subject = app.el.querySelector('.composer-row[data-field="subject"]');
    expect(subject?.hasAttribute('hidden')).toBe(true);
    expect(app.el.querySelector('.composer-head')?.textContent).toContain('Re: Konu b');
    await app.tap('change-subject');
    expect(app.el.querySelector('.composer-row[data-field="subject"]')?.hasAttribute('hidden')).toBe(false);
    expect(document.activeElement?.id).toBe('composer-subject');
    // the reply buttons would close the reply that is being written
    expect(app.has('.reply-actions')).toBe(false);
  }, TIMEOUT);

  it('another message minimizes the draft and saves it; opened again it has its text and the field with the cursor', async () => {
    const app = await start();
    await app.open(A);
    await app.reply();
    await app.type('#composer-body', 'Yarım yanıt');
    await act(async () => app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.setSelectionRange(3, 3));
    await app.open(B);
    expect(app.el.querySelector(composer('min'))?.hasAttribute('inert')).toBe(true);
    expect(app.el.querySelector('.composer-min')?.textContent).toContain('Re: Konu a');
    expect(await app.drafts()).toMatchObject([{ body: expect.stringContaining('Yarım yanıt') as string }]);
    await app.tap('composer-open');
    // it does not answer the message that is open now (P22.36)
    expect(app.has(composer('window'))).toBe(true);
    expect(app.value('body')).toBe('Yarım yanıt');
    expect(document.activeElement?.id).toBe('composer-body');
    expect((document.activeElement as HTMLTextAreaElement).selectionStart).toBe(3);
  }, TIMEOUT);

  it('a reply stands only under the message it answers: beside another one it is a window, back at its own it is docked (P22.36)', async () => {
    const app = await start();
    await app.open(A);
    await app.reply();
    await app.type('#composer-body', 'Fine by me.');
    await app.tap('composer-minimize');
    await app.open(B);
    await app.tap('composer-open');
    expect(app.has(composer('window'))).toBe(true);
    expect(app.has('.reply-actions')).toBe(true); // the open message can still be answered
    await app.open(A);
    await app.tap('composer-open');
    expect(app.has(composer('reply'))).toBe(true);
    expect(app.value('body')).toBe('Fine by me.');

    // the same for the draft of a reply, opened again beside another message
    await app.tap('composer-close');
    await app.open(B);
    await app.press('[data-library="drafts"]');
    await app.shown('.draft-row');
    await app.press('.draft-row');
    await app.shown(composer('window'));
    await app.press('.tree-item[data-view="all"]');
    await app.open(A);
    await app.tap('composer-open');
    expect(app.has(composer('reply'))).toBe(true);
  }, TIMEOUT);

  it('minimized, then Settings and back: still there, and no false conflict', async () => {
    const app = await start();
    await app.tap('compose');
    await app.type('#composer-body', 'Bekleyen taslak');
    await app.tap('composer-minimize');
    expect((document.activeElement as HTMLElement).dataset['action']).toBe('composer-open');
    await app.openSettings();
    await app.backToMail();
    await app.shown(composer('min'));
    expect(app.has('[data-autosave="conflict"]')).toBe(false);
    expect(app.value('body')).toBe('Bekleyen taslak');
  }, TIMEOUT);

  it('a second new message puts the first into Drafts', async () => {
    const app = await start();
    await app.tap('compose');
    await app.type('#composer-body', 'Birinci');
    await app.tap('compose');
    expect(app.el.querySelectorAll('form.composer')).toHaveLength(1);
    expect(app.value('body')).toBe('');
    expect(await app.drafts()).toMatchObject([{ status: 'draft', body: 'Birinci' }]);
  }, TIMEOUT);

  it('Close and Escape save and close; the message stays; Escape in the suggestion list closes only the list', async () => {
    const app = await start();
    await app.open(A);
    await app.tap('compose');
    await act(async () => app.el.querySelector<HTMLElement>('#composer-to')?.focus());
    await app.settle();
    await app.type('#composer-to', 'ay');
    await app.shown('#composer-to-suggestions [role="option"]');
    await app.key('Escape', '#composer-to');
    expect(app.has('#composer-to-suggestions [role="option"]')).toBe(false);
    expect(app.has('form.composer')).toBe(true);
    await app.type('#composer-body', 'Kalsın');
    await app.key('Escape', '#composer-body');
    expect(app.has('form.composer')).toBe(false);
    expect(app.has(reading(A))).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect(await app.drafts()).toMatchObject([{ body: 'Kalsın' }]);
    await app.tap('compose');
    await app.tap('composer-close');
    expect(app.has('form.composer')).toBe(false);
    expect(await app.drafts()).toHaveLength(1);
  }, TIMEOUT);

  it.each(['Escape', 'Delete draft'])('%s while a render has not run its effects yet: the focus goes to the message', async (way) => {
    const app = await start(1100); // the composer covers the message, which is inert until it closed
    await app.open(A);
    await app.tap('compose');
    await app.shown(composer('window'));
    // what jsdom does not know: nothing below `inert` takes the focus
    const focus = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, o) {
      if (!this.closest('[inert]')) focus.call(this, o);
    });
    // A busy machine: React gives the turn back after each piece of work, so a key can come between a commit and its effects.
    let now = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 10));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    let early = '';
    const pressed = new Promise<void>((done) => {
      const watch = new MutationObserver(() => {
        watch.disconnect();
        early = document.activeElement?.id ?? '';
        if (way === 'Escape') document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        else app.el.querySelector<HTMLElement>('[data-action="composer-delete"]')?.click();
        done();
      });
      watch.observe(app.el, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    vi.stubGlobal('innerWidth', 1000);
    setTimeout(() => globalThis.dispatchEvent(new Event('resize')), 0);
    await pressed;
    await new Promise((res) => setTimeout(res, 100));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await app.settle();
    expect(early).toBe('composer-to');
    expect(app.has('form.composer')).toBe(false);
    expect(document.activeElement?.id).toBe('reader-subject');
  }, TIMEOUT);

  it('Delete draft closes the composer, deletes what was saved and offers Undo', async () => {
    const app = await start();
    await app.tap('compose');
    await app.type('#composer-body', 'Silinecek');
    await app.tap('composer-delete');
    expect(app.has('form.composer')).toBe(false);
    await app.shown('[data-notice="draft"] [data-action="undo"]');
    expect((await app.drafts()).filter((d) => d.status === 'draft')).toEqual([]);
  }, TIMEOUT);

  it('the review of a reply gets the room of a window; Back to editing gives the size back', async () => {
    const app = await start();
    await app.open(A);
    await app.tap('reply-all');
    await app.shown(composer('reply'));
    await app.press('[data-action="send"]');
    await app.shown('#composer-review-title');
    expect(app.has(composer('reply'))).toBe(false);
    expect(app.has(composer('window'))).toBe(true);
    expect(document.activeElement?.id).toBe('composer-review-title');
    await app.tap('review-back');
    expect(app.has(composer('reply'))).toBe(true);
    expect(app.el.querySelector('form.composer')?.contains(document.activeElement)).toBe(true);
  }, TIMEOUT);
});

describe('the action bar and the undo delay (P22.05a)', () => {
  it('the undo delay is chosen in Settings and counts for the next send', async () => {
    const app = await start();
    expect(app.has('#composer-undo')).toBe(false);
    await app.openSettings('reading');
    await app.shown('#settings-undo-send');
    const choice = app.el.querySelector<HTMLSelectElement>('#settings-undo-send') as HTMLSelectElement;
    expect([choice.value, ...[...choice.options].map((o) => o.textContent)]).toEqual(['10', '5 s', '10 s', '20 s', '30 s']);
    await act(async () => {
      choice.value = '30';
      choice.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await app.backToMail();
    await app.tap('compose');
    await app.type('#composer-to', 'can@example.com');
    await app.press('[data-action="send"]');
    await app.until(() => app.has('[data-action="confirm-send"]') || app.has('.outgoing [data-part="countdown"]'));
    if (app.has('[data-action="confirm-send"]')) await app.press('[data-action="confirm-send"]');
    await app.shown('.outgoing [data-part="countdown"]');
    expect(app.el.querySelector('.outgoing [data-part="countdown"]')?.textContent).toMatch(/^(30|2\d) s/);
  }, TIMEOUT);

  it('Bold in plain text makes the text rich and marks what was selected', async () => {
    const app = await start();
    await app.tap('compose');
    await app.type('#composer-body', 'Bir satır\nöteki satır');
    await act(async () => app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.setSelectionRange(16, 21));
    await app.press('[data-rich="bold"]');
    await app.shown('[data-editor="ready"]');
    await app.settle();
    const text = app.el.querySelector('#composer-body');
    expect(text?.textContent).toBe('Bir satıröteki satır');
    expect(text?.querySelector('strong, b')?.textContent).toBe('satır');
  }, TIMEOUT);
});

type Frame = 'covers' | 'window' | 'reply' | 'min';
/** Opens A and a composer over it in that frame. */
async function over(frame: Frame) {
  const app = await start(frame === 'covers' ? 1100 : 1440);
  await app.open(A);
  if (frame === 'reply') await app.reply();
  else await app.tap('compose');
  await app.type('#composer-body', 'Yazılan');
  if (frame === 'min') await app.tap('composer-minimize');
  return app;
}
const ALL: Frame[] = ['covers', 'window', 'reply', 'min'];

describe('commands while a composer is open (P22.05a, the table)', () => {
  it.each(ALL)('%s: E acts on the open message only where it can be seen', async (frame) => {
    const app = await over(frame);
    await app.key('e');
    if (frame === 'covers') {
      expect(app.has(row(A))).toBe(true);
      expect(app.has(reading(A))).toBe(true);
      expect(app.has(composer('window'))).toBe(true);
      return;
    }
    await app.shown(row(A), false);
    await app.shown(reading(B)); // the next one opens
    expect(app.has(composer(frame === 'window' ? 'window' : 'min'))).toBe(true);
    expect(app.value('body')).toBe('Yazılan');
  }, TIMEOUT);

  it.each(ALL)('%s: U closes the composer, or only the message when it is minimized', async (frame) => {
    const app = await over(frame);
    await app.key('u');
    expect(app.has('form.composer')).toBe(frame === 'min');
    expect(app.has(reading(A))).toBe(frame !== 'min');
    expect(await app.drafts()).toHaveLength(1);
  }, TIMEOUT);

  it.each(ALL)('%s: J opens the next message and the draft is minimized', async (frame) => {
    const app = await over(frame);
    await app.key('j');
    await app.shown(reading(B));
    expect(app.has(composer('min'))).toBe(true);
    expect(app.value('body')).toBe('Yazılan');
  }, TIMEOUT);

  it.each(ALL)('%s: another box closes the message and minimizes the draft', async (frame) => {
    const app = await over(frame);
    await app.press('.tree-item[data-view="starred"]');
    await app.settle();
    expect(app.has('.reader-message')).toBe(false);
    expect(app.has(composer('min'))).toBe(true);
    expect(app.has('.composer-min')).toBe(true);
  }, TIMEOUT);

  it.each(ALL)('%s: R answers the message when it can be seen, and saves the draft before', async (frame) => {
    const app = await over(frame);
    await app.key('r');
    const answers = frame === 'window' || frame === 'min';
    await app.shown(composer(answers || frame === 'reply' ? 'reply' : 'window'));
    if (answers) await app.until(() => app.value('body') === '');
    expect(app.value('body')).toBe(answers ? '' : 'Yazılan');
    if (answers) expect(await app.drafts()).toHaveLength(1);
  }, TIMEOUT);

  it('ticked rows archived behind a composer that covers the message: the message closes, the composer stays', async () => {
    const app = await over('covers');
    await app.press(`.inbox-select[data-select="${A}"]`);
    await app.onTicked('archive');
    await app.shown(row(A), false);
    await app.settle();
    expect(app.has('.reader-message')).toBe(false);
    expect(app.has(composer('window'))).toBe(true);
  }, TIMEOUT);

  it('expanded it covers the message; made smaller it is the window again', async () => {
    const app = await over('window');
    await app.tap('composer-expand');
    expect(app.has(composer('full'))).toBe(true);
    await app.key('e');
    expect(app.has(row(A))).toBe(true);
    await app.tap('composer-shrink');
    expect(app.has(composer('window'))).toBe(true);
  }, TIMEOUT);

  it('one pane: leaving the composer saves and closes it, and nothing minimizes', async () => {
    const app = await start(390);
    await app.open(A);
    await app.reply();
    expect(app.has(composer('full'))).toBe(true);
    expect(app.has('[data-action="composer-minimize"]')).toBe(false);
    await app.type('#composer-body', 'Telefonda');
    await app.key('u');
    expect(app.has('form.composer')).toBe(false);
    expect(app.has(reading(A))).toBe(true);
    expect(await app.drafts()).toHaveLength(1);
  }, TIMEOUT);

  it('a window made narrow does not lose a minimized draft', async () => {
    const app = await over('min');
    await act(async () => resize(390));
    await app.settle();
    await act(async () => resize(1440));
    await app.settle();
    expect(await app.drafts()).toMatchObject([{ body: 'Yazılan' }]);
  }, TIMEOUT);
});

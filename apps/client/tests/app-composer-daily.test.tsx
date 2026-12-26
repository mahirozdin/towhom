// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.18 — the composer and its lists in the shipped app (docs/development/live-mvp/p22-walk.md). The real <App/> against a fake
// server; expected values from the points of the walk: an answer taken back or opened from Drafts is still an answer, with the focus
// in its text and under its message when that one is open; "Keep" in Not sent gives the focus back; the rows of Scheduled have their
// whole width; a draft without a recipient shows no initials.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDraft } from '../src/store/drafts';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
const TIMEOUT = 60_000;
const A = '01900000-0000-7000-8000-00000000000a';
const B = '01900000-0000-7000-8000-00000000000b';
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: ['f-inbox'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id.slice(-1)}`, snippet: 'Merhaba',
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;

async function start() {
  vi.stubGlobal('innerWidth', 1440);
  const net: Net = { online: true };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-drafts', 'Taslaklar', 'drafts')], mails: [mail(A, 30), mail(B, 20)] });
  net.routes?.push({ method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [] }) });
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
  const store = app.store as unknown as { call(m: string, ...a: unknown[]): Promise<LocalDraft> };
  await shown('.inbox-row');
  const open = async (id: string) => {
    await tap(row(id));
    await shown(`.reader-message[data-message-id="${id}"]`);
  };
  const answer = async (id: string, body: string, how = 'reply') => {
    await open(id);
    await tap(`.reply-actions [data-action="${how}"]`);
    await shown('form.composer');
    await app.until(() => has('[data-field="to"] .chip'));
    await app.type('#composer-body', body);
    await app.settle();
  };
  const form = () => app.el.querySelector('form.composer');
  return Object.assign(app, { has, shown, tap, open, answer, form, db: store, title: () => app.el.querySelector('#composer-title')?.textContent });
}

beforeEach(() => {
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('an answer comes back as an answer (write-7)', () => {
  it('after Undo of its send: under its message, the focus in the text', async () => {
    const app = await start();
    await app.db.call('setSetting', 'compose.undoSendSeconds', 30);
    await app.answer(A, 'Tamam');
    await app.tap('.composer button[type="submit"]');
    if (app.has('[data-action="confirm-send"]')) await app.tap('[data-action="confirm-send"]');
    await app.shown('form.composer', false);
    await app.tap('.outgoing [data-action="undo-send"]');
    await app.shown('form.composer');
    await app.settle();
    expect([app.title(), app.form()?.getAttribute('data-mode'), app.form()?.getAttribute('data-frame')]).toEqual(['Reply', 'reply', 'reply']);
    expect(app.has(`.reader-message[data-message-id="${A}"]`)).toBe(true);
    expect(document.activeElement?.id).toBe('composer-body');
  }, TIMEOUT);

  it('from Drafts: no message is open beside it, so it is a window, with the focus in its text', async () => {
    const app = await start();
    await app.answer(A, 'Yarım');
    await app.tap('[data-action="composer-close"]');
    await app.tap('[data-library="drafts"]');
    await app.tap('.draft-row');
    await app.shown('form.composer');
    await app.settle();
    expect([app.title(), app.form()?.getAttribute('data-frame')]).toEqual(['Reply', 'window']);
    expect(document.activeElement?.id).toBe('composer-body');
  }, TIMEOUT);

  it('a rich one too: the focus is in its text once the editor is there', async () => {
    const app = await start();
    await app.answer(A, 'Zengin');
    await app.tap('[data-rich="bold"]');
    await app.shown('[data-editor="ready"]');
    await app.tap('[data-action="composer-close"]');
    await app.tap('[data-library="drafts"]');
    await app.tap('.draft-row');
    await app.shown('[data-editor="ready"]');
    await app.until(() => document.activeElement?.id === 'composer-body');
    expect([app.title(), document.activeElement?.id]).toEqual(['Reply', 'composer-body']);
  }, TIMEOUT);
});

const D = (n: number) => `01900000-0000-7000-8000-0000000000d${n}`;

it('Keep and Escape in Not sent give the focus back to Dismiss of that row (write-11)', async () => {
  const app = await start();
  for (const n of [1, 2]) {
    await app.db.call('saveDraft', { draftId: D(n), accountId: ACC, to: ['can@example.org'], cc: [], subject: `Teklif ${n}`, body: 'x' });
    const { sendKey } = await app.db.call('queueSend', D(n));
    await app.db.call('failSend', D(n), sendKey, 'permission_denied', false);
  }
  await app.openSettings();
  await app.backToMail(); // the lists are read again
  await app.tap('[data-library="unsent"]');
  const at = `[data-draft-id="${D(1)}"]`;
  const focused = () => {
    const el = document.activeElement as HTMLElement | null;
    return [el?.dataset['action'], el?.closest('[data-draft-id]')?.getAttribute('data-draft-id')];
  };
  await app.tap(`${at} [data-action="dismiss-send"]`);
  expect(focused()).toEqual(['dismiss-send-cancel', D(1)]);
  await app.tap(`${at} [data-action="dismiss-send-cancel"]`);
  expect(focused()).toEqual(['dismiss-send', D(1)]);
  await app.tap(`${at} [data-action="dismiss-send"]`);
  await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  expect(focused()).toEqual(['dismiss-send', D(1)]);
}, TIMEOUT);

it('Scheduled: the button stands under the row; nobody is no person (write-10, write-16)', async () => {
  const app = await start();
  await app.db.call('saveDraft', { draftId: D(1), accountId: ACC, to: ['can@example.org'], cc: [], subject: 'Yarına', body: 'x' });
  await app.db.call('queueSend', D(1), undefined, 0, new Date(Date.now() + 86_400_000).toISOString());
  await app.db.call('saveDraft', { draftId: D(2), accountId: ACC, to: [], cc: [], subject: 'Alıcısız', body: 'x' });
  await app.db.call('saveDraft', { draftId: D(3), accountId: ACC, to: ['can@example.org'], cc: [], subject: 'Alıcılı', body: 'x' });
  await app.openSettings();
  await app.backToMail();
  await app.tap('[data-library="scheduled"]');
  await app.shown('.reminder-item');
  expect(app.el.querySelector('.reminder-item')?.getAttribute('data-below')).toBe('true');
  await app.tap('[data-library="drafts"]');
  await app.shown(`[data-draft-id="${D(2)}"]`);
  const avatar = (n: number) => app.el.querySelector(`[data-draft-id="${D(n)}"] .avatar`);
  expect([avatar(2)?.textContent, avatar(2)?.querySelector('.icon') !== null, avatar(2)?.hasAttribute('data-tint')]).toEqual(['', true, false]);
  expect(avatar(3)?.textContent).toBe('C');
}, TIMEOUT);

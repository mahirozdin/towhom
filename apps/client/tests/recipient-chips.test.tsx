// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.05b — recipients as chips (docs/development/live-mvp/p22-design.md, docs/product/ux.md "Compose"). Expected values from
// the specification: what finishes a recipient, that only the bare address is stored, sent and saved, that nothing typed is
// dropped or changed unsaid, and the keys. The composer in the real <App/>, the provider's Drafts on a fake server.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allRecipients, bareRecipients, readRecipient, splitRecipients } from '../src/composer/recipients';
import type { CreateDraftRequest } from '../src/generated/api';
import type { LocalDraft } from '../src/store/drafts';
import { ACC, cleanUpApps, mailbox, openApp, type Net, type Seen } from './app-support';
import { folder } from './store-support';

describe('the recipients of a field', () => {
  it.each([
    ['a@example.com, b@example.com;', ['a@example.com', 'b@example.com'], ''],
    ['a@example.com, b@exam', ['a@example.com'], ' b@exam'],
    ['"Yılmaz, Ayşe" <ayse@example.com>', [], '"Yılmaz, Ayşe" <ayse@example.com>'],
    ['"Yılmaz, Ayşe" <ayse@example.com>, x', ['"Yılmaz, Ayşe" <ayse@example.com>'], ' x'],
    ['"Yılmaz, Ay', [], '"Yılmaz, Ay'],
    ['"a \\" , b" <c@example.com>,', ['"a \\" , b" <c@example.com>'], ''],
    ['a@example.com\r\nb@example.com\n\n', ['a@example.com', 'b@example.com'], ''],
    [' ,; ', [], ' '],
    ['', [], ''],
  ])('%j', (field, done, rest) => expect(splitRecipients(field)).toEqual({ done, rest }));

  it('a quote or bracket that never closes swallows nothing once the field is left', () => {
    expect(allRecipients('"abc, d@example.com')).toEqual(['"abc', 'd@example.com']);
    expect(allRecipients('<a@example.com, b@example.com')).toEqual(['<a@example.com', 'b@example.com']);
  });

  it.each([
    ['ayse@example.com', 'ayse@example.com', ''],
    ['"Yılmaz, Ayşe" <ayse@example.com>', 'ayse@example.com', 'Yılmaz, Ayşe'],
    ['Ayşe Yılmaz <ayse@example.com>', 'ayse@example.com', 'Ayşe Yılmaz'],
    ['<ayse@example.com>', 'ayse@example.com', ''],
    ['"boss@example.com" <x@example.org>', 'x@example.org', ''],
  ])('%s is stored as the address alone', (text, address, name) => expect(readRecipient(text)).toEqual({ text: address, address, name }));

  it.each(['half@', 'Name <half@>', 'Ayşe ayse@example.com', 'boss@example.com <x@example.org>', 'A <a@example.com> B <b@example.com>', '"A" <a@example.com> x', '"abc'])(
    '%s stays as typed and is no address', (text) => expect(readRecipient(text)).toEqual({ text, address: null, name: '' }));

  it('a field without a name keeps its text', () => {
    expect(bareRecipients('a@example.com,half@ ;')).toBe('a@example.com,half@ ;');
    expect(bareRecipients('Ayşe <ayse@example.com>; half@')).toBe('ayse@example.com, half@');
  });
});

cleanUpApps();
const TIMEOUT = 40_000;

/** The provider's Drafts: keeps what it was given and takes every send. */
function drafts(net: Net) {
  const id = (s: Seen) => s.path.split('?')[0]?.split('/')[3] ?? '';
  const view = (draftId: string, revision: number) => ({ draft_id: draftId, account_id: ACC, revision, held: false });
  let revision = 1;
  net.routes?.push(
    { method: 'POST', path: '/v1/drafts', answer: (s) => view((s.body as CreateDraftRequest).draft_id, 1) },
    { method: 'GET', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => view(id(s), revision) },
    { method: 'PATCH', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => view(id(s), ++revision) },
  );
}

async function composer() {
  const net: Net = { online: true };
  mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox'), folder('dr', 'Drafts', 'drafts')], mails: [
    { id: 'm-1', receivedAt: '2026-12-20T09:00:00Z', folders: ['in'], seen: true, from: { name: 'Işık Demir', address: 'isik@acme.com.tr' }, subject: 'Merhaba' },
  ] });
  drafts(net);
  const app = await openApp(net);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  await app.until(() => has('[data-action="compose"]') && has('.inbox-row'));
  await app.press('[data-action="compose"]');
  const to = () => app.el.querySelector('#composer-to') as HTMLInputElement;
  const row = (field = 'to') => app.el.querySelector(`.composer-row[data-field="${field}"]`) as HTMLElement;
  const chips = () => [...row().querySelectorAll('.chip')].map((c) => (c.getAttribute('data-invalid') ? '!' : '') + (c.querySelector('.chip-name')?.textContent ?? ''));
  const names = () => [...row().querySelectorAll('.chip-name')].map((c) => c.getAttribute('aria-label'));
  const value = () => row().getAttribute('data-value');
  const type = async (text: string) => {
    await act(async () => to().focus());
    await app.type('#composer-to', text);
  };
  const key = (k: string, init: KeyboardEventInit = {}) => act(async () => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    document.activeElement?.dispatchEvent(e);
  });
  const paste = (text: string) => act(async () => {
    const e = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', { value: { getData: (k: string) => (k === 'text/plain' ? text : '') } });
    to().dispatchEvent(e);
  });
  const leave = () => act(async () => app.el.querySelector<HTMLElement>('#composer-subject')?.focus());
  const stored = () => app.store.call('listDrafts') as Promise<LocalDraft[]>;
  const created = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/drafts').map((s) => (s.body as CreateDraftRequest).content);
  return { ...app, has, to, row, chips, names, value, type, key, paste, leave, stored, created };
}

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('chips in the composer (P22.05b)', () => {
  it('a comma and a semicolon finish a recipient; the input holds only what is being typed', async () => {
    const c = await composer();
    await c.type('a@example.com, b@example.com;');
    expect(c.chips()).toEqual(['a@example.com', 'b@example.com']);
    expect(c.to().value).toBe('');
    await c.type('c@exam');
    expect(c.chips()).toHaveLength(2);
    expect(c.to().value).toBe('c@exam');
    expect(c.value()).toBe('a@example.com, b@example.com, c@exam');
    await c.type('c@example.com');
    await c.key('Enter');
    expect(c.chips()).toHaveLength(3);
    expect(c.has('.composer[data-composer="editing"]')).toBe(true); // Enter never sends
    await c.type('d@example.com');
    await c.leave();
    expect(c.chips()).toEqual(['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com']);
  }, TIMEOUT);

  it('a name with a comma is one chip; the autosave and the send have the address alone', async () => {
    const c = await composer();
    await c.type('"Yılmaz, Ayşe" <ayse@example.com>');
    await c.leave();
    expect(c.chips()).toEqual(['Yılmaz, Ayşe']);
    expect(c.names()).toEqual(['Yılmaz, Ayşe <ayse@example.com>']);
    expect(c.value()).toBe('ayse@example.com');
    await c.until(() => c.has('[data-autosave="saved"]'));
    expect(c.created()).toMatchObject([{ to: ['ayse@example.com'] }]);
    const [draft] = await c.stored();
    expect(draft).toMatchObject({ to: ['ayse@example.com'] });
    expect(draft?.raw).toBeUndefined();
    await c.press('.composer [data-action="send"]');
    await c.until(() => c.has('[data-action="confirm-send"]') || !c.has('.composer'));
    if (c.has('[data-action="confirm-send"]')) await c.press('[data-action="confirm-send"]');
    await c.until(() => !c.has('.composer'));
    expect(await c.stored()).toMatchObject([{ status: 'pending_send', to: ['ayse@example.com'] }]);
  }, TIMEOUT);

  it('Send finishes what is typed, also without leaving the field', async () => {
    const c = await composer();
    await c.type('Ayşe Yılmaz <ayse@example.com>');
    await act(async () => c.el.querySelector<HTMLFormElement>('form.composer')?.requestSubmit());
    await c.until(() => c.has('[data-action="confirm-send"]') || !c.has('.composer'));
    if (c.has('[data-action="confirm-send"]')) await c.press('[data-action="confirm-send"]');
    await c.until(() => !c.has('.composer'));
    expect(await c.stored()).toMatchObject([{ status: 'pending_send', to: ['ayse@example.com'] }]);
  }, TIMEOUT);

  it('a name that looks like another address is not shown; a known person has the name of this device', async () => {
    const c = await composer();
    await c.type('"boss@example.com" <x@example.org>, isik@acme.com.tr,');
    await c.until(() => c.chips().includes('Işık Demir'));
    expect(c.chips()).toEqual(['x@example.org', 'Işık Demir']);
    expect(c.names()).toEqual(['x@example.org', 'Işık Demir <isik@acme.com.tr>']);
  }, TIMEOUT);

  it('a wrong address keeps its text, is said to be wrong, stops Send and can be typed on; reopened it is the same', async () => {
    const c = await composer();
    await c.type('a@example.com, Name <half@>, half@,');
    expect(c.chips()).toEqual(['a@example.com', '!Name <half@>', '!half@']);
    expect(c.names()?.[2]).toBe('half@, invalid address');
    await c.press('.composer [data-action="send"]');
    await c.until(() => c.has('.composer [role="alert"]'));
    expect(c.el.querySelector('.composer [role="alert"]')?.textContent).toBe('One of the addresses is not a valid email address.');
    expect((await c.stored()).map((d) => d.status)).toEqual(['draft']);
    const before = c.value();
    await c.press('[data-action="composer-close"]');
    await c.settle();
    await c.press('[data-library="drafts"]');
    await c.until(() => c.has('.draft-row'));
    await c.press('.draft-row');
    await c.until(() => c.has('.composer'));
    expect(c.value()).toBe(before);
    expect(c.chips()).toEqual(['a@example.com', '!Name <half@>', '!half@']);
    await act(async () => c.row().querySelectorAll<HTMLElement>('.chip-name')[2]?.click());
    expect(c.to().value).toBe('half@');
    expect(document.activeElement).toBe(c.to());
    await c.type('half@example.com');
    await c.leave();
    expect(c.chips()).toEqual(['a@example.com', '!Name <half@>', 'half@example.com']);
  }, TIMEOUT);

  it('40 pasted addresses with line breaks are 40 chips; a piece of one is typed on; a duplicate stays visible', async () => {
    const c = await composer();
    const many = Array.from({ length: 40 }, (_, i) => `kisi${i}@example.com`);
    await c.paste(`${many.join('\r\n')}\r\n`);
    expect(c.chips()).toEqual(many);
    await c.paste('ayse@exa');
    expect(c.to().value).toBe('ayse@exa');
    await c.type('kisi0@example.com,');
    expect(c.chips()).toHaveLength(41);
  }, TIMEOUT);

  it('Backspace in the empty input goes to the last chip, a second one removes it; the arrow keys walk the chips', async () => {
    const c = await composer();
    await c.type('a@example.com, b@example.com, c@example.com,');
    await c.key('Backspace');
    expect(c.chips()).toHaveLength(3);
    expect(document.activeElement?.textContent).toBe('c@example.com');
    await c.key('ArrowLeft');
    expect(document.activeElement?.textContent).toBe('b@example.com');
    await c.key('Backspace');
    expect(c.chips()).toEqual(['a@example.com', 'c@example.com']);
    expect(document.activeElement).toBe(c.to());
    await c.key('ArrowLeft');
    await c.key('ArrowRight');
    expect(document.activeElement).toBe(c.to());
    await act(async () => c.row().querySelector<HTMLElement>('[data-action="remove-recipient"]')?.click());
    expect(c.value()).toBe('c@example.com');
  }, TIMEOUT);

  it('a composition is not cut by a comma or finished by Enter', async () => {
    const c = await composer();
    await act(async () => c.to().focus());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(c.to(), 'にほ,');
      c.to().dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    });
    await c.key('Enter', { isComposing: true });
    expect(c.chips()).toEqual([]);
    expect(c.to().value).toBe('にほ,');
  }, TIMEOUT);
});

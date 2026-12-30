// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P25.07 rows 9 to 13 in the mail screen over a real store (docs/development/folders/p25-folders-and-filters.md): the order, pins that
// another device set, the keyboard alone, long names and many folders.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { FOLDER_COLORS, FOLDER_ICONS } from '../src/features/folders/folderLook';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type MailStoreCaller, unavailableBodySource } from '../src/store/mailbox';
import { createUserFolderSource } from '../src/sync/userFolders';
import type { UserFolder } from '../src/generated/api';
import { storeDevice } from './app-support';
import { EMPTY, PROFILE } from './folder-support';
import { account, folder } from './store-support';

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

const of = (id: string, position: number, over: Partial<UserFolder> = {}): UserFolder =>
  ({ folder_id: id, name: id, icon: 'folder', color: 0, definition: EMPTY, position, notify: false, revision: 1, ...over });

async function show(folders: UserFolder[], width = 1280) {
  const device = await storeDevice();
  await device.open(PROFILE, { persistent: false });
  const store = device as unknown as MailStoreCaller;
  await store.call('upsertAccount', account('acc'));
  await store.call('upsertFolders', 'acc', [folder('in', 'INBOX', 'inbox')]);
  await store.call('applyUserFolders', folders);
  const el = document.createElement('div');
  document.body.append(el);
  root = createRoot(el);
  const r = root;
  const source = createUserFolderSource(store, () => undefined);
  const settle = () => act(async () => { for (let i = 0; i < 30; i++) await new Promise((res) => { setTimeout(res, 0); }); });
  await act(async () => r.render(<I18nProvider locale="en"><MailWorkspace store={store} bodySource={unavailableBodySource} classification={false} width={width} userFolders={source} /></I18nProvider>));
  await settle();
  const ui = {
    el, store, settle,
    q: <T extends HTMLElement = HTMLElement>(s: string) => el.querySelector<T>(s),
    names: () => [...el.querySelectorAll('[data-section="folders"] .tree-name')].map((x) => x.textContent),
    at: () => document.activeElement as HTMLElement,
    /** A key on what has the focus; `Enter` and Space press a button, as a browser does. */
    async key(name: string) {
      const at = ui.at();
      expect(at).not.toBe(document.body);
      const e = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
      await act(async () => {
        at.dispatchEvent(e);
        if (name === 'Enter' && !e.defaultPrevented) {
          if (at instanceof HTMLButtonElement) at.click();
          else if (at instanceof HTMLInputElement) at.form?.requestSubmit();
        }
      });
      await settle();
      expect(document.activeElement, `after ${name}`).not.toBe(document.body);
    },
    async type(text: string) {
      const input = ui.at() as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    },
  };
  return ui;
}
/** With its second line (P25.09). */
const DELETE = 'Delete folderYour messages are not deleted';
const items = (ui: Awaited<ReturnType<typeof show>>) => [...ui.el.querySelectorAll('.menu-item')].map((x) => x.textContent);

describe('the order of the folders', () => {
  it('9: Move earlier and Move later write the next place; the first and the last have only the way there is', async () => {
    const ui = await show([of('A', 1), of('B', 2), of('C', 3)]);
    const menu = async (id: string) => {
      ui.q(`li:has([data-user-folder="${id}"]) [data-action="folder-more"]`)?.focus();
      await ui.key('Enter');
    };
    await menu('A');
    expect(items(ui)).toEqual(['Add filter', 'Rename', 'Icon and color', 'Move later', DELETE]);
    await ui.key('Escape');
    await menu('C');
    expect(items(ui)).toEqual(['Add filter', 'Rename', 'Icon and color', 'Move earlier', DELETE]);
    await act(async () => ui.q('[data-menu-item="earlier"]')?.click());
    await ui.settle();
    expect(ui.names()).toEqual(['A', 'C', 'B']);
    expect((await ui.store.call('listFolderOps')).map((q) => q.op)).toEqual([{ kind: 'setting', folder: 'C', set: { position: 2 } }]);
  });

  it('10: pins of another device change neither the order nor any text', async () => {
    const ui = await show([of('A', 1), of('B', 2, { pin_position: 1 }), of('C', 3, { pin_position: 2 })]);
    expect(ui.names()).toEqual(['A', 'B', 'C']);
    await act(async () => ui.q('li:has([data-user-folder="B"]) [data-action="folder-more"]')?.click());
    expect(ui.q('[data-section="folders"]')?.innerHTML).not.toMatch(/pin/i);
    expect(ui.el.querySelector('[data-section="folders"] [aria-pressed]')).toBeNull();
  });
});

describe('11: the keyboard alone', () => {
  it('makes a folder, opens its menu, moves it later twice and deletes it; the focus is never lost', async () => {
    const ui = await show([of('A', 1), of('B', 2)]);
    ui.q('[data-action="folder-new"]')?.focus();
    await ui.key('Enter');
    expect(ui.at().id).toBe('folder-name');
    await ui.type('Yeni');
    await ui.key('Enter');
    expect([ui.names(), ui.at().id]).toEqual([['A', 'B', 'Yeni'], 'workspace-list-title']);
    const more = () => ui.q('li:has([data-user-folder="A"]) [data-action="folder-more"]');
    more()?.focus();
    for (const names of [['B', 'A', 'Yeni'], ['B', 'Yeni', 'A']]) {
      await ui.key('Enter');
      expect(ui.at().textContent).toBe('Add filter');
      while (ui.at().dataset['menuItem'] !== 'later') await ui.key('ArrowDown');
      await ui.key('Enter');
      expect([ui.names(), ui.at() === more()]).toEqual([names, true]);
    }
    await ui.key('Enter');
    await ui.key('End');
    expect(ui.at().textContent).toBe(DELETE);
    await ui.key('Enter');
    expect(ui.at().dataset['action']).toBe('folder-cancel');
    await ui.key('Escape');
    expect(ui.at()).toBe(more());
    await ui.key('Enter');
    await ui.key('End');
    await ui.key('Enter');
    ui.q('[data-action="folder-delete"]')?.focus();
    await ui.key('Enter');
    expect([ui.names(), ui.at().dataset['action']]).toEqual([['B', 'Yeni'], 'folder-new']);
  });

  it('on a phone too, where the boxes stand alone; the open folder deleted there leads to the start list', async () => {
    const ui = await show([of('A', 1), of('B', 2)], 390);
    const remove = async (id: string) => {
      ui.q(`li:has([data-user-folder="${id}"]) [data-action="folder-more"]`)?.focus();
      await ui.key('Enter');
      await ui.key('End');
      await ui.key('Enter');
      ui.q('[data-action="folder-delete"]')?.focus();
      await ui.key('Enter');
    };
    await act(async () => ui.q('[data-action="boxes"]')?.click());
    await remove('A');
    expect([ui.names(), ui.at().dataset['action']]).toEqual([['B'], 'folder-new']);
    await act(async () => ui.q('[data-user-folder="B"]')?.click());
    await ui.settle();
    expect(ui.q('.workspace')?.dataset['selection']).toBe('user-folder:B');
    await act(async () => ui.q('[data-action="boxes"]')?.click());
    await remove('B');
    expect([ui.q('.workspace')?.dataset['stage'], ui.q('.workspace')?.dataset['selection'], ui.at().id]).toEqual(['list', 'view:primary', 'workspace-list-title']);
  });
});

describe('12: many folders and long names', () => {
  it('200 rows; a name of 80 characters is whole in the tooltip and plain text; an unknown icon is a folder; one more is refused', async () => {
    const long = `<b>${'Ş'.repeat(77)}`;
    const ui = await show([of('L', 1, { name: long, icon: 'from-a-newer-app' }), ...Array.from({ length: 199 }, (_, i) => of(`F${i}`, i + 2))]);
    expect(ui.names()).toHaveLength(200);
    const row = ui.q('[data-user-folder="L"]');
    expect([row?.title, row?.querySelector('.tree-name')?.textContent, row?.querySelector('b')]).toEqual([long, long, null]);
    expect(row?.querySelector('.icon')?.innerHTML).toBe(ui.q('[data-user-folder="F1"] .icon')?.innerHTML);
    await act(async () => ui.q('[data-action="folder-new"]')?.click());
    await ui.type('Bir daha');
    await ui.key('Enter');
    expect(ui.q('.field-error')?.textContent).toBe('You can have up to 200 folders.');
  });

  it('every icon and colour is a named choice', async () => {
    const ui = await show([of('A', 1, { icon: 'bell', color: 3 })]);
    await act(async () => ui.q('li:has([data-user-folder="A"]) [data-action="folder-more"]')?.click());
    await act(async () => ui.q('[data-menu-item="look"]')?.click());
    const radios = [...ui.el.querySelectorAll<HTMLInputElement>('.folder-fields input[type="radio"]')];
    expect(radios).toHaveLength(FOLDER_ICONS.length + FOLDER_COLORS.length);
    expect([FOLDER_ICONS.length, FOLDER_ICONS[0]]).toEqual([12, 'folder']);
    const names = radios.map((r) => r.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((n) => n && !n.startsWith('folders.'))).toBe(true);
    expect(radios.filter((r) => r.checked).map((r) => r.value)).toEqual(['bell', '3']);
    expect((ui.at() as HTMLInputElement).value).toBe('bell');
  });
});

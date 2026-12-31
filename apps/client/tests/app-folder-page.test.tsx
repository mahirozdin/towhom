// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P25.09 through the real <App/> (docs/development/folders/p25-folders-and-filters.md "The folder's page", rows 1 to 12): the filter under
// the title, edited in place; the states of a folder; its list of changes with their undo; what the rows say. Over a fake server that
// keeps folders and their history, and a real local store.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rowHeight } from '../src/design/appearance';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, ACC2, type Mail, type Net, type SignInOptions, cleanUpApps, mailbox, openApp } from './app-support';
import { FakeFolderServer, add, apiError, filterOf, folderRoutes, operation, place, sendersOf } from './folder-support';
import { folder } from './store-support';

cleanUpApps();
const wide = window.innerWidth;
afterEach(() => {
  vi.restoreAllMocks();
  window.innerWidth = wide;
});

const TIMEOUT = 40_000;
const S = 'ayse@firma.example';
const M = 'mehmet@firma.example';
const B = 'can@baska.example';
const BULUT = 'a@bulutbayi.example';
const mail = (id: string, minute: number, address = S, over: Partial<Mail> = {}): Mail =>
  ({ id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['in'], from: { name: '', address }, subject: `Konu ${id}`, ...over });
const create = (id: string, name = id, definition?: string): FolderOp => ({ kind: 'create', folder: id, name, ...(definition === undefined ? {} : { definition }) });

async function start(o: SignInOptions & { has?: FolderOp[]; mails?: Mail[]; second?: Mail[]; width?: number } = {}) {
  window.innerWidth = o.width ?? 1440;
  const net: Net = { online: true, accounts: o.second ? [ACC, ACC2] : [ACC], features: ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  folderRoutes(net, server);
  const box = mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), folder('tr', 'Çöp', 'trash')], mails: o.mails ?? [] });
  if (o.second) mailbox(net, ACC2, { folders: [folder('in2', 'INBOX', 'inbox')], mails: o.second });
  const b = await openApp(net, o);
  const q = <T extends HTMLElement = HTMLElement>(s: string) => b.el.querySelector<T>(s);
  const all = (s: string) => [...b.el.querySelectorAll<HTMLElement>(s)];
  const a = {
    ...b, box, server, q, all,
    /** A gesture of this device that has no control yet (moving is P26); its place in the history. */
    async does(op: FolderOp) {
      const n = server.log.length;
      await a.call('enqueueFolderOp', op);
      await a.online();
      await a.sees('done', () => server.log.length > n);
      await b.settle();
      server.requests.length = 0;
      return server.log.at(-1)?.id ?? '';
    },
    call: (b.store as unknown as MailStoreCaller).call.bind(b.store) as MailStoreCaller['call'],
    async sees(what: string, done: () => boolean) {
      await b.until(done);
      if (!done()) throw new Error(`${what}\n${q('.dialog')?.textContent ?? q('.mail-list')?.textContent ?? b.el.textContent}`);
    },
    shown: (s: string) => a.sees(`no ${s}`, () => q(s) !== null),
    gone: (s: string) => a.sees(`still ${s}`, () => q(s) === null),
    online: () => act(async () => b.c.online()),
    async open(id: string) {
      if (o.width !== undefined && o.width < 640) await b.press('[data-action="boxes"]');
      await a.shown(`[data-user-folder="${id}"]`);
      await b.press(`[data-user-folder="${id}"]`);
      await a.shown('.folder-filter');
    },
    async menu(item: string) {
      await b.press('[data-action="folder-page-more"]');
      await b.press(`[data-menu-item="${item}"]`);
    },
    async edit() {
      await b.press('[data-action="filter-line"]');
      await a.shown('.filter-place');
    },
    async key(key: string) {
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
      await b.settle();
    },
    async value(row: string, text: string) {
      if (!q(`${row} .value-input`)) await b.press(`${row} [data-action="add-value"]`);
      await b.type(`${row} .value-input`, text);
      await act(async () => { q(`${row} .value-input`)?.focus(); });
      await a.key('Enter');
    },
    /** What a screen reader reads of the line: the whole sentence, never the shortened one beside it (P26.16). */
    line: () => {
      const line = q('.filter-line')?.cloneNode(true) as HTMLElement | undefined;
      for (const el of line?.querySelectorAll('[aria-hidden="true"]') ?? []) el.remove();
      return line?.textContent;
    },
    list: () => all('.mail-list .inbox-row').map((x) => x.dataset['messageId']),
    async lists(...ids: string[]) { await a.sees(`the list is ${a.list().join()}, not ${ids.join()}`, () => a.list().join() === ids.join()); },
    row: (id: string) => q(`.inbox-row[data-message-id="${id}"]`),
    preview: () => all('.preview-row').map((x) => [x.dataset['messageId'], x.dataset['change'], x.querySelector('.preview-badge')?.textContent ?? null]),
    changes: () => all('.change-row').map((x) => x.querySelector('.change-what')?.textContent),
    said: () => q('.change-said')?.textContent,
    at: () => document.activeElement as HTMLElement | null,
    /** Mail actions sent or waiting to be sent: a folder, its filter and an undo make none (I-07, E09). */
    mailActions: async () => [...b.seen.filter((r) => r.path.startsWith('/v1/actions')).map((r) => r.body), ...await a.call('listActions')],
    filters: () => server.requests.filter((r) => r.what.startsWith('filter')),
  };
  await a.shown(window.innerWidth < 640 ? '.mail-list' : '[data-section="folders"]');
  return a;
}
const LIST = '.filter-card:not(.filter-except) [data-field="from"]';

describe('the filter on the page', () => {
  it('1: the line opens the editor in its place; one PUT, no Settings, and the list shows what the preview promised', async () => {
    const a = await start({ has: [create('F', 'Tedarikçi', filterOf(S))], mails: [mail('m1', 1), mail('m2', 2, BULUT), mail('m3', 3, BULUT, { subject: 'Haftalık özet' }), mail('m4', 4, B)] });
    await a.open('F');
    await a.lists('m1');
    expect([a.q('.workspace')?.dataset['selection'], a.line(), a.q('.filter-line')?.tagName]).toEqual(['user-folder:F', `From ${S}. Edit`, 'BUTTON']);
    await a.edit();
    expect([a.q('.dialog'), a.q('.inbox'), a.at()?.closest('.filter-place') !== null]).toEqual([null, null, true]);
    await a.value(LIST, 'bulutbayi.example');
    await a.press('[data-action="add-except"]');
    await a.press('[data-menu-item="subject"]');
    await a.value('.filter-except [data-field="subject"]', 'haftalık özet');
    await a.sees('the preview', () => a.q('[data-action="folder-save"]')?.textContent === 'Save: 1 in, 0 out');
    expect(a.preview()).toEqual([['m2', 'in', 'Comes in'], ['m1', 'stay', null]]);
    expect(a.all('.preview-kinds button').map((x) => x.textContent)).toEqual(['All', '1 comes in', '0 go out']);
    expect(a.q('[data-new] .value-text')?.textContent).toBe('bulutbayi.example');
    await a.press('[data-action="folder-save"]');
    await a.gone('.filter-place');
    await a.lists('m2', 'm1');
    expect(a.at()?.dataset['action']).toBe('filter-line');
    expect(a.line()).toBe(`From ${S} or bulutbayi.example; except subject contains "haftalık özet". Edit`);
    await a.sees('sent', () => a.filters().length === 1);
    await a.settle();
    expect(a.server.requests.map((r) => r.what)).toEqual(['filter F']);
    expect(await a.mailActions()).toEqual([]); // I-07
  }, TIMEOUT);

  it('2: "Widen" and back: the same draft, what is still typed, and the focus on the same field; nothing is asked', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1)] });
    await a.open('F');
    await a.edit();
    await a.value(LIST, M);
    await a.type(`${LIST} .value-input`, 'zeyn');
    await act(async () => a.q(`${LIST} .value-input`)?.focus());
    const draft = () => [a.all('.value-text').map((x) => x.textContent), a.q<HTMLInputElement>('.value-input')?.value, a.at()?.classList.contains('value-input')];
    const was = draft();
    expect(was).toEqual([[S, M], 'zeyn', true]);
    await a.press('[data-action="filter-frame"]');
    expect([a.q('.dialog.folder-editor') !== null, a.q('.filter-place'), draft()]).toEqual([true, null, was]);
    expect(a.list()).toEqual(['m1']); // the list is back under the dialog
    await a.press('[data-action="filter-frame"]');
    await a.shown('.filter-place');
    expect([a.q('.dialog'), draft()]).toEqual([null, was]);
    expect(a.q('[data-action="filter-frame"]')?.textContent).toBe('Widen');
  }, TIMEOUT);

  it('P26.17: in place the foot has Cancel and Save, and the sentence is there for screen readers only; the large form has both, and "Pause filter"', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.open('F');
    await a.edit();
    expect([a.q('.filter-sentence')?.textContent, a.q('.filter-sentence')?.classList.contains('visually-hidden')]).toEqual([`From ${S}.`, true]);
    await a.press('[data-action="filter-frame"]');
    await a.shown('.dialog-actions [data-action="folder-pause"]');
    expect(a.q('.filter-sentence')?.classList.contains('visually-hidden')).toBe(false);
    await a.press('[data-action="filter-frame"]');
    expect(a.all('.filter-place-foot button').map((x) => x.dataset['action'])).toEqual(['folder-cancel', 'folder-save']);
  }, TIMEOUT);

  it('Escape closes it, asks about unsaved changes, and the focus goes back to the line; the menu of the sidebar takes it into the dialog', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.open('F');
    await a.edit();
    await a.key('Escape');
    expect([a.q('.filter-place, [role="alertdialog"]'), a.at()?.dataset['action']]).toEqual([null, 'filter-line']);
    await a.edit();
    await a.value(LIST, M);
    await a.press('li:has([data-user-folder="F"]) [data-action="folder-more"]');
    await a.press('[data-menu-item="filter"]');
    await a.shown('.dialog.folder-editor');
    expect(a.all('.value-text').map((x) => x.textContent)).toEqual([S, M]);
    await a.press('[data-action="folder-close"]');
    await a.press('[data-action="folder-discard"]');
    expect([a.q('.dialog, .filter-place'), a.line()]).toEqual([null, `From ${S}. Edit`]);
    expect(a.server.requests).toEqual([]);
  }, TIMEOUT);

  it('another list with unsaved changes asks: "Keep editing" goes back, "Close" stays there; "+" waits for the answer too', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S)), create('G')] });
    await a.open('F');
    await a.edit();
    await a.value(LIST, M);
    await a.press('[data-user-folder="G"]');
    await a.shown('[role="alertdialog"]');
    expect(a.q('[role="alertdialog"] h2')?.textContent).toBe('Close without saving?');
    await a.press('[data-action="folder-keep"]');
    await a.shown('.filter-place');
    expect([a.q('.workspace')?.dataset['selection'], a.all('.value-text').map((x) => x.textContent)]).toEqual(['user-folder:F', [S, M]]);
    await a.press('[data-action="folder-new"]');
    await a.shown('[role="alertdialog"]');
    await a.press('[data-action="folder-discard"]');
    await a.shown('.folder-editor #folder-name');
    expect([a.q('.folder-editor h2')?.textContent, a.q('.filter-place')]).toEqual(['New folder', null]);
    await a.press('[data-action="folder-cancel"]');
    await a.edit();
    await a.press('[data-user-folder="G"]');
    await a.gone('.filter-place');
    expect([a.q('[role="alertdialog"]'), a.q('.workspace')?.dataset['selection']]).toEqual([null, 'user-folder:G']);
  }, TIMEOUT);

  it('P26.13, 7: only a wrong text was typed: Cancel, Escape and another folder ask, and "Keep editing" goes back with it; Save in place and widened keeps it', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S)), create('G')] });
    await a.open('F');
    await a.edit();
    await a.press(`${LIST} [data-action="add-value"]`);
    await a.type(`${LIST} .value-input`, 'Dogan@ornek');
    const field = () => a.q<HTMLInputElement>(`${LIST} .value-input`);
    for (const leave of [() => a.press('[data-action="folder-cancel"]'), () => a.key('Escape'), () => a.press('[data-user-folder="G"]')]) {
      await act(async () => field()?.focus());
      await leave();
      await a.shown('[role="alertdialog"]');
      await a.press('[data-action="folder-keep"]');
      await a.shown('.filter-place');
      expect([a.q('.workspace')?.dataset['selection'], field()?.value, a.at() === field()]).toEqual(['user-folder:F', 'Dogan@ornek', true]);
    }
    for (const frame of ['.filter-place', '.dialog.folder-editor']) {
      await act(async () => a.q('[data-action="folder-save"]')?.focus());
      await a.press('[data-action="folder-save"]');
      await a.settle();
      expect([a.q(frame) !== null, a.q(`${LIST} .field-error`)?.textContent, a.at() === field()], frame).toEqual([true, 'Enter an address or a domain, such as firma.example.', true]);
      if (frame === '.filter-place') await a.press('[data-action="filter-frame"]');
    }
    expect(a.server.requests).toEqual([]);
    // the folder goes on another device: the text is an unsaved change there too
    a.server.other({ kind: 'delete', folder: 'F' });
    await a.online();
    await a.shown('.folder-editor .notice');
    expect(field()?.value).toBe('Dogan@ornek');
  }, TIMEOUT);

  it('3: without a filter: the list of what was put there by hand, and "Add filter" in the line', async () => {
    const a = await start({ has: [create('F', 'Firma')], mails: [mail('m1', 1), mail('m2', 2), mail('m3', 3), mail('m4', 4)] });
    await a.does(operation(place('F', 'm1', 'm2', 'm3')));
    await a.open('F');
    await a.lists('m3', 'm2', 'm1');
    expect(a.all('.inbox-folders').map((x) => x.textContent)).toEqual(['Moved by hand', 'Moved by hand', 'Moved by hand']);
    expect(a.line()).toBe('No filter. Only messages you move here stay in this folder. Add filter');
    await a.edit();
    expect(a.q('.value-input')).toBe(a.at());
  }, TIMEOUT);

  it('without a filter and without mail: how a message gets here, "Add filter", and where folders live; a row of the preview opens its message', async () => {
    const a = await start({ has: [create('F', 'Firma')], mails: [mail('m1', 1)] });
    await a.open('F');
    await a.shown('.folder-empty');
    expect(a.q('.folder-empty')?.textContent).toBe("Firma is empty.Move a message here, or add a filter and matching messages come by themselves.Add filterFolders exist only in ToWhom. The folders in your accounts don't change.");
    await a.press('[data-action="add-filter"]');
    await a.shown('.filter-place');
    await a.value(LIST, S);
    await a.shown('.preview-row');
    expect(a.q('.preview-row')?.style.height).toBe(`${rowHeight()}px`); // as high as a row of the list
    await a.press('[data-message-id="m1"] [data-action="preview-open"]');
    await a.shown('.reader-message[data-message-id="m1"]');
    expect(a.all('.value-text').map((x) => x.textContent)).toEqual([S]);
  }, TIMEOUT);
});

describe('states', () => {
  it('4: never "empty" while the scan runs, with grouped numbers; then that nothing matches', async () => {
    let progress = { folderId: 'F', done: 6400, total: 20_000, complete: false };
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1, B)], store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: (...args: unknown[]) => (args[0] === 'folderScanProgress' ? Promise.resolve([progress]) : call(...args)) });
    } });
    await a.open('F');
    await a.sees('scanning', () => a.q('.inbox-empty h2')?.textContent === 'Still scanning: 6,400 of 20,000 messages');
    expect(a.q('[data-action="add-filter"]')).toBeNull();
    // some match, and the scan goes on
    a.box.deliver(mail('m2', 2));
    await a.online();
    await a.lists('m2');
    expect(a.q('.folder-scan')?.textContent).toBe('at least 1 message · Still scanning: 6,400 of 20,000 messages');
    progress = { ...progress, done: 20_000, complete: true };
    a.box.deliver(mail('m3', 3, B));
    await a.online();
    await a.gone('.folder-scan');
    await a.press('[data-select="m2"]');
    await a.onTicked('trash');
    await a.sees('empty', () => a.q('.inbox-empty h2')?.textContent === 'No message matches this filter yet.');
  }, TIMEOUT);

  it('P26.16: the eye sees the line that begins with the field, the tooltip has the whole sentence; nothing of the measure stays', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1)] });
    await a.open('F');
    const seen = a.q('.filter-line-sentence:not(.filter-line-measure)');
    expect([seen?.textContent, seen?.title, seen?.getAttribute('aria-hidden'), a.q('.filter-line-measure')?.textContent]).toEqual([`From: ${S}`, `From ${S}.`, 'true', '']);
  }, TIMEOUT);

  it('5: paused: the line says so, new mail does not come; "Resume" lets it in, and the focus stays on the line', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1)] });
    await a.open('F');
    await a.lists('m1');
    await a.menu('pause');
    await a.sees('paused', () => a.q('.filter-line')?.dataset['tone'] === 'warning');
    expect(a.line()).toBe(`Filter paused. New messages don't come here.From ${S}.Resume`);
    a.box.deliver(mail('m2', 2, S, { receivedAt: new Date(Date.now() + 60_000).toISOString() }));
    await a.online();
    await a.settle();
    expect(a.list()).toEqual(['m1']);
    await act(async () => a.q('[data-action="folder-resume"]')?.focus());
    await a.press('[data-action="folder-resume"]');
    await a.lists('m2', 'm1');
    expect([a.line(), a.at()?.dataset['action']]).toEqual([`From ${S}. Edit`, 'filter-line']);
    await a.sees('sent', () => a.server.requests.length === 2);
    expect(a.server.requests.map((r) => Object.keys((r.body as { changes: object[] }).changes[0] ?? {}))).toEqual([['pause'], ['resume']]);
    await a.settle();
    expect(await a.mailActions()).toEqual([]); // I-07: nor for a pause
  }, TIMEOUT);

  it('10: a public computer says that it scans again; a newer filter has no way to edit it; offline the list of changes says what it needs', async () => {
    const newer = JSON.stringify({ version: 1, senders: [{ kind: 'address', value: S }], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'newsletter', is: true }] }], except: { senders: [], rows: [] } });
    const a = await start({ publicComputer: true, mails: [mail('m1', 1, B)], store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: (...args: unknown[]) => (args[0] === 'folderScanProgress' ? Promise.resolve([{ folderId: 'F', done: 1, total: 2, complete: false }]) : call(...args)) });
    } });
    a.server.state = { ...a.server.state, list: [{ folder_id: 'F', name: 'Firma', icon: 'folder', color: 0, definition: newer, position: 1, notify: false, revision: 1 }] };
    await a.online();
    await a.open('F');
    await a.sees('the text', () => a.q('.inbox-empty p')?.textContent === 'Folders are scanned again in this session, because this computer keeps nothing.');
    expect(a.q('.filter-line')?.tagName).toBe('DIV');
    expect(a.line()).toBe(`Something this version doesn't know; or else from ${S}.This filter was made with a newer version. Update the app to edit it.`);
    a.net.online = false;
    await a.menu('changes');
    await a.shown('.folder-changes .notice');
    expect(a.q('.folder-changes .notice')?.textContent).toBe('The list of changes needs a connection.Try again');
    expect(a.q('[data-action="undo-change"]')).toBeNull();
    a.net.online = true;
    await a.press('[data-action="changes-again"]');
    await a.shown('[data-changes="none"]');
    expect(a.q('[data-changes="none"]')?.textContent).toBe('No changes in the last 90 days.');
  }, TIMEOUT);

  it('a saved filter that waits for an answer: the line says so, and the question stands in the place of the line', async () => {
    const card = (...any: string[]) => JSON.stringify({ version: 1, senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any }] }], except: { senders: [], rows: [] } });
    const a = await start({ has: [create('F', 'Firma', card('fatura'))] });
    await a.open('F');
    a.net.online = false;
    await a.edit();
    await a.value('[data-field="subject"]', 'makbuz');
    await a.press('[data-action="folder-save"]');
    await a.gone('.filter-place');
    a.server.other({ kind: 'filter', folder: 'F', base: card('fatura'), definition: card('dekont') });
    a.net.online = true;
    await a.online();
    await a.shown('[data-action="open-filter"]');
    await a.press('[data-action="open-filter"]');
    await a.shown('.filter-place .filter-question');
    await a.press('[data-action="use-mine"]');
    await a.press('[data-action="folder-save"]');
    await a.gone('.filter-place');
    await a.sees('saved', () => a.server.folder('F')?.definition === card('fatura', 'makbuz'));
  }, TIMEOUT);

  it('on a phone the line says the number and its scope, and opens the whole screen', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1), mail('m2', 2)], width: 390 });
    await a.open('F');
    await a.sees('the number', () => a.line() === `From ${S}.2 messages · All accounts, all mail Edit`);
    await a.press('[data-action="filter-line"]');
    await a.shown('.dialog.folder-editor');
    expect(a.q('.filter-place, [data-action="filter-frame"]')).toBeNull();
    expect(a.at()?.dataset['action']).toBe('add-value'); // the filter, not the name, and no keyboard over it (P26.13)
    await a.key('Escape');
    expect(a.at()?.dataset['action']).toBe('filter-line');
  }, TIMEOUT);
});

describe('the list of changes', () => {
  it('6: five entries, the newest first; undoing the second leaves the later ones, and says what stayed (case 9)', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S)), create('C')], mails: [mail('m1', 1), mail('m2', 2, M), mail('m3', 3, M), mail('m4', 4, B)] });
    // another device: M goes from C to F for good with two messages, one of them moves on; then an edit and a pause
    const { server } = a;
    server.other({ kind: 'filter', folder: 'F', base: filterOf(S), definition: filterOf(S, B) });
    const moved = server.other(operation(place('F', 'm2', 'm3'), add('F', M)));
    server.other(operation(place('C', 'm3')));
    server.other({ kind: 'filter', folder: 'F', base: server.folder('F')?.definition ?? '', definition: filterOf(S, M) });
    server.other(operation({ pause: { folder: 'F', at: '2026-12-30T09:00:00Z' } }));
    await a.online();
    await a.call('applyUserFolders', [...(await server.listUserFolders({})).folders]);
    await a.open('F');
    await a.menu('changes');
    await a.sees('five', () => a.changes().length === 5);
    expect(a.changes()).toEqual(['Filter paused', `${B} removed`, `2 messages moved here${M} added`, `${B} added`, 'Folder created']);
    expect(a.q('.folder-changes h2')?.textContent).toBe('Changes in Firma');
    const row = `[data-operation="${moved}"]`;
    expect(a.q(`${row} [data-action="undo-change"]`)?.getAttribute('aria-label')).toBe(`Undo: 2 messages moved here, ${M} added`);
    // this device knows where the messages are now
    await a.call('settleFolderOp', 'x', { type: 'done', folders: [], placements: [{ message_id: 'm2', placement: 'F' }, { message_id: 'm3', placement: 'C' }] });
    await a.press(`${row} [data-action="undo-change"]`);
    await a.sees('undone', () => a.q(row)?.dataset['undone'] === 'true');
    expect(a.said()).toBe('Filter change undone. 1 message you moved later stays where it is.');
    expect([a.q(`${row} .badge`)?.textContent, a.q(`${row} [data-action="undo-change"]`), a.changes().length]).toEqual(['Undone', null, 5]);
    expect(a.at()).toBe(a.q(row));
    expect(sendersOf(server.folder('F')?.definition)).toEqual([S]);
    expect([server.folder('F')?.paused_at, server.state.placements.get('m3'), server.state.placements.has('m2')]).toEqual(['2026-12-30T09:00:00Z', 'C', false]);
    expect(a.all('.folder-changes [role="status"]').map((x) => x.textContent)).toEqual([a.said()]); // announced once
    expect(a.q('[data-notice="folder"]')).toBeNull();
    await a.settle();
    expect(await a.mailActions()).toEqual([]); // I-07: the undo moved m2 back in ToWhom only
  }, TIMEOUT);

  it('7: undone on two devices: one undo and no error; an entry that left the history says that it cannot be undone', async () => {
    const a = await start({ has: [create('F', 'Firma'), operation(add('F', S)), operation(add('F', M))], mails: [mail('m1', 1)] });
    await a.open('F');
    await a.menu('changes');
    await a.sees('three', () => a.changes().length === 3);
    const undo = (id: string) => a.press(`[data-operation="${id}"] [data-action="undo-change"]`);
    a.server.takeBack('other-3');
    await undo('other-3');
    await a.sees('undone', () => a.q('[data-operation="other-3"]')?.dataset['undone'] === 'true');
    expect([a.said(), sendersOf(a.server.folder('F')?.definition)]).toEqual(['Filter change undone.', [S]]);
    a.server.prune(2);
    await undo('other-2');
    await a.sees('refused', () => a.q('.change-said')?.dataset['failed'] === 'true');
    expect(a.said()).toBe("The change to the folder Firma was not undone. Older changes can't be undone.");
    expect(sendersOf((await a.call('listUserFolders'))[0]?.definition)).toEqual([S]);
    expect(await a.call('listFolderOps')).toEqual([]);
    await a.settle();
    expect(await a.mailActions()).toEqual([]); // I-07: nor for an undo that was too late or refused
  }, TIMEOUT);

  it('an undo while the connection goes away waits in the queue, is sent once, and is told when the list is closed by then', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1, B)] });
    expect(await a.does(operation(place('F', 'm1')))).toBe('op-1');
    await a.open('F');
    await a.lists('m1');
    await a.menu('changes');
    await a.sees('two', () => a.changes().length === 2);
    a.net.online = false;
    await a.press('[data-operation="op-1"] [data-action="undo-change"]');
    await a.sees('later', () => a.said() === 'It is undone as soon as there is a connection.');
    await a.press('[data-action="changes-close"]');
    a.net.online = true;
    await a.online();
    await a.shown('[data-notice="folder"]');
    expect(a.q('[data-notice="folder"] .mail-notice-text')?.textContent).toBe('Undone. 1 message is back where it was.');
    expect([a.server.requests.map((r) => r.what), a.q('[data-notice="folder"] [data-action="undo"]')]).toEqual([['undo op-1'], null]);
    await a.lists();
    await a.settle();
    expect(await a.mailActions()).toEqual([]); // I-07: nor for an undo that waited
  }, TIMEOUT);

  it('60 changes come in pages of 50; the creation is taken back by the question of a deletion', async () => {
    const a = await start({ has: [create('F', 'Firma'), create('G'), ...Array.from({ length: 59 }, (_, i) => operation(add('F', `k${i}@firma.example`)))] });
    await a.open('F');
    await a.menu('changes');
    await a.sees('a page', () => a.changes().length === 50);
    expect(a.q('.change-end')).toBeNull();
    await a.press('[data-action="changes-older"]');
    await a.sees('all', () => a.changes().length === 60);
    expect([a.changes()[0], a.changes().at(-1), a.q('.change-end')?.textContent]).toEqual(['k58@firma.example added', 'Folder created', "Older changes can't be undone."]);
    await a.press('.change-row:last-child [data-action="undo-change"]');
    await a.shown('[role="alertdialog"]');
    expect(a.q('[role="alertdialog"] h2')?.textContent).toBe('Delete the folder Firma?');
    await a.press('[data-action="folder-cancel"]');
    expect([a.server.requests, a.changes().length]).toEqual([[], 60]);
  }, TIMEOUT);

  it('the changes in Turkish; a server that fails is not "no connection"', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S)), { kind: 'filter', folder: 'F', base: filterOf(S), definition: JSON.stringify({ version: 1, senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any: ['fatura'] }] }], except: { senders: [{ kind: 'address', value: M }], rows: [] } }) }], language: 'tr-TR' });
    await a.sees('Turkish', () => a.q('[data-section="folders"] h2')?.textContent === 'Klasörler');
    await a.open('F');
    expect(a.line()).toBe(`Konusunda "fatura" geçen iletiler; ${M} adresinden gelen iletiler hariç. Düzenle`);
    a.net.routes?.unshift({ method: 'GET', path: '/v1/folder-operations', answer: () => new Response('{"error":{"code":"internal","message":"x","retryable":false,"request_id":"r"}}', { status: 500 }) });
    await a.menu('changes');
    await a.shown('.folder-changes .notice');
    expect(a.q('.folder-changes .notice > div')?.textContent).toBe('Değişiklikler okunamadı.');
    a.net.routes?.shift();
    await a.press('[data-action="changes-again"]');
    await a.sees('two', () => a.changes().length === 2);
    expect([a.q('.folder-changes h2')?.textContent, ...a.changes()]).toEqual(['Firma klasöründeki değişiklikler', `${S} çıkarıldı${M} Hariç bölümüne eklendiKoşul değişti`, 'Klasör oluşturuldu']);
  }, TIMEOUT);
});

describe('the folder and its rows', () => {
  it('8: Delete from the menu of the page: Escape changes nothing; deleted and undone, everything is back', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S)), create('G')], mails: [mail('m1', 1), mail('m2', 2, B)] });
    await a.does(operation(place('F', 'm2')));
    await a.open('F');
    await a.press('[data-action="folder-page-more"]');
    expect(a.all('.menu-item').map((x) => x.textContent)).toEqual(['Edit filter', 'Pause filterNew messages stop coming, the ones here stay', 'Rename', 'Icon and color', 'ChangesSee what was changed and undo it', 'Move later', 'Delete folderYour messages are not deleted']);
    await a.press('[data-menu-item="delete"]');
    await a.shown('[role="alertdialog"]');
    expect(a.at()?.dataset['action']).toBe('folder-cancel');
    await a.key('Escape');
    expect([a.q('[role="alertdialog"]'), a.server.requests, a.at()?.dataset['action']]).toEqual([null, [], 'folder-page-more']);
    await a.menu('delete');
    await a.shown('[data-action="folder-delete"]');
    await a.press('[data-action="folder-delete"]');
    await a.gone('[data-user-folder="F"]');
    await a.press('[data-notice="folder"] [data-action="undo"]');
    await a.open('F');
    await a.sees('both', () => a.list().length === 2);
    expect(a.all('[data-user-folder]').map((x) => x.dataset['userFolder'])).toEqual(['F', 'G']);
    expect(a.line()).toBe(`From ${S}. Edit`);
    await a.settle();
    expect(await a.mailActions()).toEqual([]); // I-07: nor for a deletion and its undo
  }, TIMEOUT);

  it('9: a message in four folders names the first of the others and counts the rest (P26.16, 10), in the row and in its accessible name; every text is plain and the row keeps its height', async () => {
    const long = `${'Ş'.repeat(290)}<i>`;
    const a = await start({
      has: [create('F', 'Firma', filterOf(S)), create('A', 'Banka <b>Co</b>', filterOf(S)), create('Z', 'Boş'), create('B', 'Vergi', filterOf(S)), create('C', 'Yedek', filterOf(S))],
      mails: [mail('m1', 1, S, { from: { name: long, address: S }, subject: 'Fatura <b>x</b>' }), mail('m2', 2, '', {})],
    });
    await a.does(operation(place('F', 'm2')));
    await a.open('F');
    await a.sees('the folders', () => a.all('.inbox-folders').length === 2);
    expect(a.row('m1')?.querySelector('.inbox-folders')?.textContent).toBe('Also in Banka <b>Co</b> and 2 more');
    expect(a.row('m1')?.textContent).toContain('Also in Banka <b>Co</b> and 2 more');
    expect(a.row('m1')?.querySelector<HTMLElement>('.inbox-folders')?.title).toBe('Also in Banka <b>Co</b>, Vergi, Yedek');
    expect([a.row('m1')?.querySelector('.inbox-sender')?.textContent, a.row('m1')?.querySelector('b, i')]).toEqual([long, null]);
    expect([a.row('m2')?.querySelector('.inbox-folders')?.textContent, a.row('m2')?.querySelector('.inbox-sender')?.textContent]).toEqual(['Moved by hand', '(unknown sender)']);
    expect(new Set(a.all('.inbox-item').map((x) => x.style.height)).size).toBe(1);
    await a.press('[data-view="all"]');
    await a.sees('All Inbox', () => a.list().length === 2);
    expect(a.q('.inbox-folders')).toBeNull();
  }, TIMEOUT);

  it.each([
    ['en', 'Also in Müşteri sözleşme… and 1 more', 'Also in Müşteri sözleşmeleri and 1 more', 'Also in Vergi'],
    ['tr', 'Müşteri sözleşme… ve 1 klasörde daha var', 'Müşteri sözleşmeleri ve 1 klasörde daha var', 'Vergi klasöründe de var'],
  ] as const)('P26.16, 10 and 11 (%s): 16 characters of the first name to the eye, the whole one to a screen reader; one other folder has no number', async (locale, seen, read, one) => {
    const a = await start({
      language: locale, has: [create('F', 'Firma', filterOf(S, B)), create('A', 'Müşteri sözleşmeleri', filterOf(S)), create('B', 'Vergi', filterOf(S, B))],
      mails: [mail('m1', 1, S), mail('m2', 2, B)],
    });
    await a.open('F');
    await a.sees('the folders', () => a.all('.inbox-folders').length === 2);
    const text = (id: string, without: string) => {
      const el = a.row(id)?.querySelector('.inbox-folders')?.cloneNode(true) as HTMLElement;
      for (const x of el.querySelectorAll(without)) x.remove();
      return el.textContent;
    };
    expect([text('m1', '.visually-hidden'), text('m1', '[aria-hidden]'), text('m2', '.none')]).toEqual([seen, read, one]);
    expect(a.row('m1')?.querySelector<HTMLElement>('.inbox-folders')?.title).toContain('Müşteri sözleşmeleri, Vergi');
  }, TIMEOUT);

  it('11: archived the open message stays; deleted, the next one opens; another device deletes one', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1), mail('m2', 2), mail('m3', 3), mail('m4', 4)] });
    await a.open('F');
    await a.lists('m4', 'm3', 'm2', 'm1');
    await a.press('.inbox-row[data-message-id="m4"]');
    await a.shown('.reader-message[data-message-id="m4"]');
    await a.onOpen('archive');
    await a.settle();
    expect([a.list(), a.q('.reader-message')?.dataset['messageId']]).toEqual([['m4', 'm3', 'm2', 'm1'], 'm4']);
    expect(await a.mailActions()).not.toEqual([]); // what the other tests count is seen here
    await a.onOpen('trash');
    await a.lists('m3', 'm2', 'm1');
    await a.shown('.reader-message[data-message-id="m3"]');
    await a.box.feed.createAction({ idempotencyKey: 'other', body: { account_id: ACC, action: 'trash', message_ids: ['m2'] } as never });
    await a.online();
    await a.lists('m3', 'm1');
  }, TIMEOUT);

  it('12: the account filter narrows the list, not the number in the sidebar', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1), mail('m2', 2)], second: [mail('n1', 3, S, { folders: ['in2'] })] });
    await a.open('F');
    await a.lists('n1', 'm2', 'm1');
    const count = () => a.q('[data-user-folder="F"] .tree-count')?.textContent;
    await a.sees('3', () => count() === '3');
    await act(async () => {
      const select = a.q<HTMLSelectElement>('#workspace-account-filter');
      if (!select) throw new Error('no filter');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, ACC2);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await a.lists('n1');
    await a.settle();
    expect([count(), a.q('.workspace')?.dataset['selection']]).toEqual(['3', 'user-folder:F']);
  }, TIMEOUT);

  it('Primary: without the mail of a pinned folder; a row names the unpinned one; a pinned folder deleted without a connection gives its mail back (P26.01)', async () => {
    const pinned: FolderOp = { kind: 'setting', folder: 'F', set: { pinned: true } };
    const a = await start({ has: [create('F', 'Firma', filterOf(S)), pinned, create('V', 'Vergi', filterOf(M))], mails: [mail('m1', 1), mail('m2', 2, M), mail('m3', 3, B)] });
    await a.press('[data-view="primary"]');
    await a.lists('m3', 'm2');
    const count = () => a.q('[data-view="primary"] .tree-count')?.textContent;
    await a.sees('2', () => count() === '2');
    await a.sees('the folder', () => a.q('.inbox-tag') !== null);
    expect(a.all('.inbox-tag').map((x) => [x.closest<HTMLElement>('.inbox-row')?.dataset['messageId'], x.querySelector('.visually-hidden')?.textContent])).toEqual([['m2', 'Folder: Vergi']]);
    a.net.online = false;
    await a.press('[data-user-folder="F"] ~ .menu-layer [data-action="folder-more"]');
    await a.press('[data-menu-item="delete"]');
    await a.shown('[data-action="folder-delete"]');
    await a.press('[data-action="folder-delete"]');
    await a.lists('m3', 'm2', 'm1');
    await a.sees('3', () => count() === '3');
    // All Inbox names no folder
    await a.press('[data-view="all"]');
    await a.lists('m3', 'm2', 'm1');
    expect(a.q('.inbox-tag')).toBeNull();
    expect(await a.mailActions()).toEqual([]); // I-07
  }, TIMEOUT);

  it('what the server refuses after "Pause" is told and taken back', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.open('F');
    a.server.failWith = [apiError(403, 'scope_required')];
    await a.menu('pause');
    await a.shown('[data-notice="folder"][data-phase="failed"]');
    await a.shown('button.filter-line');
  }, TIMEOUT);
});

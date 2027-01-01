// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P25.08 through the real <App/> (docs/development/folders/p25-folders-and-filters.md "Filter editor with live preview", rows 1, 6, 7,
// 9 to 12 and 14 to 18): the editor of a folder's filter over a fake server that keeps folders, and a real local store.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, type Mail, type Net, type SignInOptions, cleanUpApps, mailbox, openApp } from './app-support';
import { EMPTY, FakeFolderServer, apiError, filterOf, folderRoutes, operation, place, sendersOf } from './folder-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => { vi.restoreAllMocks(); });

const TIMEOUT = 40_000;
const S = 'ayse@firma.example';
const M = 'mehmet@firma.example';
const B = 'can@baska.example';
const mail = (id: string, minute: number, address = S, over: Partial<Mail> = {}): Mail =>
  ({ id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['in'], from: { name: '', address }, subject: `Konu ${id}`, ...over });
const create = (id: string, name = id, definition?: string): FolderOp => ({ kind: 'create', folder: id, name, ...(definition === undefined ? {} : { definition }) });
const domains = (...values: string[]) => JSON.stringify({ version: 1, senders: values.map((value) => ({ kind: 'domain', value })), cards: [], except: { senders: [], rows: [] } });

async function start(o: SignInOptions & { has?: FolderOp[]; mails?: Mail[]; also?: ReturnType<typeof folder>[] } = {}) {
  const net: Net = { online: true, accounts: [ACC], features: ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  folderRoutes(net, server);
  const box = mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), ...(o.also ?? [])], mails: o.mails ?? [] });
  const b = await openApp(net, o);
  const q = <T extends HTMLElement = HTMLElement>(s: string) => b.el.querySelector<T>(s);
  const a = {
    ...b, box, server, q,
    call: (b.store as unknown as MailStoreCaller).call.bind(b.store) as MailStoreCaller['call'],
    async sees(what: string, done: () => boolean) {
      await b.until(done);
      if (!done()) throw new Error(`${what}\n${q('.folder-editor')?.textContent ?? b.el.textContent}`);
    },
    shown: (s: string) => a.sees(`no ${s}`, () => q(s) !== null),
    gone: (s: string) => a.sees(`still ${s}`, () => q(s) === null),
    online: () => act(async () => b.c.online()),
    /** Opens the editor of a folder from its menu. */
    async edit(id: string) {
      await a.shown(`[data-user-folder="${id}"]`);
      await b.press(`li:has([data-user-folder="${id}"]) [data-action="folder-more"]`);
      await b.press('[data-menu-item="filter"]');
      await a.shown('.folder-editor');
    },
    /** A key on what has the focus. */
    async key(key: string) {
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
      await b.settle();
    },
    /** A value into the open field of a row, finished with Enter. */
    async value(row: string, text: string) {
      if (!q(`${row} .value-input`)) await b.press(`${row} [data-action="add-value"]`);
      await b.type(`${row} .value-input`, text);
      await act(async () => { q(`${row} .value-input`)?.focus(); });
      await a.key('Enter');
    },
    values: (row = '.filter-card:not(.filter-except)') => [...b.el.querySelectorAll(`${row} .value-text > span`)].map((x) => x.textContent),
    /** A press with the mouse: the button takes the focus, unless the press is held back. */
    async mouse(s: string) {
      await act(async () => {
        if (q(s)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))) q(s)?.focus();
      });
      await act(async () => q(s)?.click());
      await b.settle();
    },
    /** Types into the field of a row, without Enter; the focus stays there. */
    async write(row: string, text: string) {
      if (!q(`${row} .value-input`)) await b.press(`${row} [data-action="add-value"]`);
      await act(async () => { q(`${row} .value-input`)?.focus(); });
      await b.type(`${row} .value-input`, text);
    },
    /** What a row says is wrong, and what stands in its field. */
    wrong: (row: string) => [q(`${row} .field-error`)?.textContent, q<HTMLInputElement>(`${row} .value-input`)?.value],
    button: () => q('[data-action="folder-save"]')?.textContent,
    async counted(text: string) { await a.sees(`the button is "${a.button()}", not "${text}"`, () => a.button() === text); },
    save: () => b.press('[data-action="folder-save"]'),
    head: () => q('.preview-count .preview-number')?.textContent,
    sentence: () => q('.filter-sentence')?.textContent,
    rows: () => [...b.el.querySelectorAll<HTMLElement>('.preview-row')].map((x) => [x.dataset['messageId'], x.dataset['change']]),
    list: () => [...b.el.querySelectorAll<HTMLElement>('.mail-list .inbox-row')].map((x) => x.dataset['messageId']),
    filters: () => server.requests.filter((r) => r.what.startsWith('filter')),
  };
  await a.shown('[data-section="folders"]');
  return a;
}
const LIST = '.filter-card:not(.filter-except) [data-field="from"]';

describe('a new folder', () => {
  it('1: the first suggestion: the domain is in the request, and the folder opens with its mail', async () => {
    const a = await start({ mails: [mail('m1', 1), mail('m2', 2, 'b@mail.firma.example'), mail('m3', 3, B)] });
    await a.press('[data-action="folder-new"]');
    await a.shown('.folder-editor #folder-name');
    expect(document.activeElement?.id).toBe('folder-name');
    await a.type('#folder-name', 'Firma');
    await a.shown('[data-suggestion="domain"]');
    await a.sees('counted', () => a.q('.folder-suggestion:nth-child(2)')?.textContent?.includes('0 messages') === true);
    const texts = () => [...a.el.querySelectorAll('.folder-suggestion')].map((x) => x.textContent);
    expect(texts()).toEqual(['Mail from firma.exampleSubdomains included2 messages', 'Subject contains "Firma"0 messages', 'Folder without a filterYou move messages here yourself.']);
    expect(a.q<HTMLInputElement>('[data-suggestion="none"]')?.checked).toBe(true); // what Create does now is what is chosen
    expect(a.button()).toBe('Create');
    await a.press('[data-suggestion="domain"]');
    expect([a.values(), a.sentence()]).toEqual([['firma.example'], 'From firma.example.']);
    await a.counted('Create and take in 2 messages');
    expect([a.head(), a.rows()]).toEqual(['2 messages in the folder after saving', [['m2', 'in'], ['m1', 'in']]]);
    await a.submit('#folder-name');
    await a.gone('.folder-editor');
    await a.sees('the list', () => a.list().join() === 'm2,m1');
    expect(a.server.requests.map((r) => [r.what, r.body])).toEqual([['create', expect.objectContaining({ name: 'Firma', definition: domains('firma.example') })]]);
    expect(document.activeElement?.id).toBe('workspace-list-title');
  }, TIMEOUT);

  it('6: a public domain is accepted, with the hint that it takes mail from everyone there; a company domain has no such hint', async () => {
    const a = await start({ mails: [mail('m1', 1, 'veli@gmail.com'), mail('m2', 2)] });
    await a.press('[data-action="folder-new"]');
    await a.shown('.folder-editor #folder-name');
    await a.type('#folder-name', 'Aile');
    const hints = () => [...a.el.querySelectorAll(`${LIST} .filter-hint`)].map((x) => x.textContent);
    await a.value(LIST, 'firma.example');
    expect([a.values(), hints()]).toEqual([['firma.example'], ['Subdomains included']]);
    await a.value(LIST, 'gmail.com');
    expect([a.values(), hints()]).toEqual([['firma.example', 'gmail.com'], ['Subdomains included', 'gmail.com is a public mail service. This takes mail from everyone there.']]);
    expect(a.q(`${LIST} .field-error`)).toBeNull();
    await a.counted('Create and take in 2 messages');
    await a.save();
    await a.gone('.folder-editor');
    await a.sees('sent', () => a.server.requests.length === 1);
    expect(a.server.requests[0]?.body).toMatchObject({ definition: domains('firma.example', 'gmail.com') });
  }, TIMEOUT);

  it('11: mail without a sender or a subject is drawn with the texts of the list, and a message in two provider folders once', async () => {
    const card = JSON.stringify({ version: 1, senders: [{ kind: 'address', value: S }], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any: ['fatura'] }] }], except: { senders: [], rows: [] } });
    const a = await start({ has: [create('F', 'Firma', card)], mails: [mail('m1', 1, '', { subject: 'Fatura' }), mail('m2', 2, S, { subject: '' }), mail('m3', 3, S, { folders: ['in', 'ar'] })] });
    await a.edit('F');
    await a.sees('counted', () => a.head() === '3 messages in the folder after saving, 3 now');
    const drawn = () => [...a.el.querySelectorAll('.preview-row')].map((x) => [x.querySelector('.preview-name')?.textContent, x.querySelector('.preview-subject')?.textContent]);
    expect(drawn()).toEqual([[S, 'Konu m3'], [S, '(no subject)'], ['(unknown sender)', 'Fatura']]);
    expect(a.q('.preview-row[data-message-id="m1"] [data-action="refuse-sender"]')).toBeNull(); // there is no address to keep out
    await a.press(`${LIST} [aria-label="Remove ${S}"]`);
    await a.sees('goes out', () => a.q('.preview-row[data-message-id="m2"]')?.dataset['change'] === 'out');
    expect(a.q('.preview-row[data-message-id="m2"] s')?.textContent).toBe('(no subject)');
  }, TIMEOUT);

  it('12: headers still arrive: every number says "at least" and grows, and the focus and what is typed stay', async () => {
    const a = await start({ mails: [mail('m1', 1), mail('m2', 2)] });
    await a.settle();
    let release: () => void = () => undefined;
    const held = new Promise<void>((res) => { release = res; });
    a.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, async answer(s) {
      await held;
      return a.box.envelopes(s);
    } });
    a.box.deliver(mail('m3', 3), mail('m4', 4));
    await a.online();
    await a.press('[data-action="folder-new"]');
    await a.shown('.folder-editor #folder-name');
    await a.type('#folder-name', 'Firma');
    await a.shown('[data-suggestion="domain"]');
    await a.press('[data-suggestion="domain"]');
    await a.counted('Create and take in at least 2 messages');
    expect([a.q('.folder-suggestion-count')?.textContent, a.head()]).toEqual(['at least 2 messages', 'at least 2 messages in the folder after saving']);
    await act(async () => { a.q('#folder-name')?.focus(); });
    release();
    await vi.waitFor(async () => {
      await a.settle();
      expect(a.button()).toBe('Create and take in 4 messages');
    }, 15_000);
    expect([a.q('.folder-suggestion-count')?.textContent, document.activeElement?.id, a.q<HTMLInputElement>('#folder-name')?.value]).toEqual(['4 messages', 'folder-name', 'Firma']);
  }, TIMEOUT);

  it('a filter made by hand takes the place of the suggestions; what is still typed counts; a wrong value keeps the focus', async () => {
    const a = await start({ mails: [mail('m1', 1)] });
    await a.press('[data-action="folder-new"]');
    await a.type('#folder-name', 'Firma');
    await a.shown('.folder-suggestions');
    await a.type(`${LIST} .value-input`, 'com');
    await act(async () => { a.q(`${LIST} .value-input`)?.focus(); });
    await a.save();
    expect([a.q(`${LIST} .field-error`)?.textContent, a.q<HTMLInputElement>(`${LIST} .value-input`)?.value]).toEqual(['Enter an address or a domain, such as firma.example.', 'com']);
    expect(document.activeElement).toBe(a.q(`${LIST} .value-input`));
    await a.type(`${LIST} .value-input`, S);
    await a.save();
    await a.gone('.folder-editor');
    await a.sees('sent', () => a.server.requests.length === 1);
    expect(a.server.requests[0]?.body).toMatchObject({ definition: filterOf(S) });
  }, TIMEOUT);

  it('Backspace takes the last value away; the bin of the last row leaves an empty filter; the focus is never lost', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S, M))] });
    await a.edit('F');
    await a.press(`${LIST} [data-action="add-value"]`);
    expect(document.activeElement).toBe(a.q(`${LIST} .value-input`));
    await a.key('Backspace');
    expect(a.values()).toEqual([S]);
    await a.press(`${LIST} [aria-label="Remove ${S}"]`);
    expect([a.values(), document.activeElement]).toEqual([[], a.q(`${LIST} .value-input`)]);
    expect(a.sentence()).toBe('No filter. Only messages you move here stay in this folder.');
    await a.save();
    await a.sees('sent', () => a.filters().length === 1);
    expect(a.server.folder('F')?.definition).toBe(EMPTY);
  }, TIMEOUT);
});

describe('a folder that is there', () => {
  it('9: the number after saving, the button, one PUT, and the list has what was promised; name and look only when they changed', async () => {
    const mails = [...Array.from({ length: 6 }, (_, i) => mail(`s${i}`, i)), mail('r1', 10, 'reklam@firma.example'), mail('b1', 11, B), mail('b2', 12, B), mail('x', 13, 'x@yabanci.example')];
    const a = await start({ has: [create('F', 'Firma', domains('firma.example'))], mails });
    await a.sees('scanned', () => a.q('[data-user-folder="F"] .tree-count')?.textContent === '7');
    await a.edit('F');
    await a.sees('counted', () => a.head() === '7 messages in the folder after saving, 7 now');
    expect(a.button()).toBe('Save');
    await a.value(LIST, B);
    await a.press('[data-action="add-except"]');
    await a.press('[data-menu-item="from"]');
    expect(document.activeElement).toBe(a.q('.filter-except .value-input'));
    await a.value('.filter-except', 'reklam@firma.example');
    await a.counted('Save: 2 in, 1 out');
    expect([a.head(), a.q('.preview-count')?.textContent]).toEqual(['8 messages in the folder after saving, 7 now', '8 messages in the folder after saving, 7 nowAll accounts, all mail']);
    expect(a.sentence()).toBe('From firma.example or can@baska.example; except from reklam@firma.example.');
    expect([...a.el.querySelectorAll('.preview-kinds button')].map((x) => x.textContent)).toEqual(['All', '2 come in', '1 goes out']);
    await a.press('[data-preview-kind="out"]');
    expect(a.rows()).toEqual([['r1', 'out']]);
    expect(a.q('.preview-why')?.textContent).toBe('Goes out: except reklam@firma.example');
    await a.save();
    await a.gone('.folder-editor');
    await a.sees('counted again', () => a.q('[data-user-folder="F"] .tree-count')?.textContent === '8');
    expect(await a.call('countUserFolder', 'F')).toBe(8);
    expect(a.server.requests.map((r) => r.what)).toEqual(['filter F']);

    await a.edit('F');
    await a.type('#folder-name', 'Firma A.Ş.');
    await a.press('[data-action="folder-look"]');
    await a.press('[data-choice="color"] input[value="3"]');
    await a.counted('Save');
    await a.save();
    await a.gone('.folder-editor');
    await a.sees('sent', () => a.server.requests.length === 3);
    expect(a.server.requests.slice(1).map((r) => [r.what, r.body])).toEqual([['update F', { name: 'Firma A.Ş.' }], ['update F', { icon: 'folder', color: 3 }]]);
    expect(a.seen.some((s) => s.path === '/v1/actions')).toBe(false); // I-07
  }, TIMEOUT);

  it('10: matches in Spam and Trash and what was moved by hand are named apart, and are in no number', async () => {
    const at = (id: string, minute: number, ...folders: string[]) => mail(id, minute, S, { folders });
    const a = await start({
      has: [create('F', 'Firma'), create('G', 'Diğer')], also: [folder('ju', 'Spam', 'junk'), folder('tr', 'Çöp', 'trash')],
      mails: [mail('m1', 1), at('j1', 2, 'ju'), at('t1', 3, 'tr'), mail('h1', 4), mail('h2', 5), mail('h3', 6)],
    });
    const notes = () => [...a.el.querySelectorAll<HTMLElement>('[data-preview-note]')].map((x) => [x.dataset['previewNote'], x.textContent]);
    await a.edit('F');
    await a.value(LIST, S);
    await a.counted('Save: 4 in, 0 out');
    expect(notes()).toEqual([['blocked', '2 more matches are in Spam or Trash and are not added.']]);
    await a.press('[data-action="folder-close"]');
    await a.press('[data-action="folder-discard"]');
    await a.call('enqueueFolderOp', operation(place('G', 'h1', 'h2'), place('primary', 'h3')));
    await a.edit('F');
    await a.value(LIST, S);
    await a.counted('Save: 1 in, 0 out');
    expect(notes()).toEqual([['blocked', '2 more matches are in Spam or Trash and are not added.'], ['byHand', '3 messages were moved by hand and stay where they are.']]);
    expect([a.head(), a.rows()]).toEqual(['1 message in the folder after saving, 0 now', [['m1', 'in']]]);
  }, TIMEOUT);

  it('7: the same value in the filter and under Except: refused at both', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S, M))], mails: [mail('m1', 1), mail('m2', 2, M)] });
    await a.edit('F');
    await a.press('[data-action="add-except"]');
    await a.press('[data-menu-item="from"]');
    await a.value('.filter-except', S);
    await a.counted('Save: 0 in, 1 out'); // the other senders stay in the preview
    await a.save();
    expect([...a.el.querySelectorAll('.filter-wrong')].map((x) => x.textContent)).toEqual(Array(2).fill(`${S} is both in the filter and under Except. Remove one.`));
    expect(a.filters()).toEqual([]);
    expect(a.q('.folder-editor')).not.toBeNull();
  }, TIMEOUT);

  it('14: "Don\'t let in": the address is under Except, the row goes out, the focus stays in the list', async () => {
    const a = await start({ has: [create('F', 'Firma', domains('firma.example'))], mails: [mail('m1', 1), mail('m2', 2, M), mail('m3', 3, B)] });
    await a.edit('F');
    await a.sees('rows', () => a.rows().length === 2);
    const refuse = a.q('.preview-row[data-message-id="m2"] [data-action="refuse-sender"]');
    expect(refuse?.getAttribute('aria-label')).toBe(`Don't let in ${M}`);
    await act(async () => { refuse?.focus(); refuse?.click(); });
    await a.sees('goes out', () => a.q('.preview-row[data-message-id="m2"]')?.dataset['change'] === 'out');
    expect(a.values('.filter-except')).toEqual([M]);
    expect(document.activeElement).toBe(a.q('.preview-row[data-message-id="m2"]'));
    expect(a.q('.preview-row[data-message-id="m2"] s')?.textContent).toBe('Konu m2');
    await a.counted('Save: 0 in, 1 out');
  }, TIMEOUT);

  it('14: in a new folder the row goes, and the next one has the focus; a listed address leaves the list', async () => {
    const a = await start({ mails: [mail('m1', 1), mail('m2', 2, M), mail('m3', 3, B)] });
    await a.press('[data-action="folder-new"]');
    await a.shown('.folder-editor #folder-name');
    await a.value(LIST, `${S}, ${M}, ${B}`);
    await a.sees('rows', () => a.rows().length === 3);
    const refuse = a.q('.preview-row[data-message-id="m2"] [data-action="refuse-sender"]');
    await act(async () => { refuse?.focus(); refuse?.click(); });
    await a.sees('it is gone', () => a.rows().length === 2);
    expect([a.values(), a.q('.filter-except')]).toEqual([[S, B], null]);
    expect(document.activeElement).toBe(a.q('.preview-row[data-message-id="m1"]'));
  }, TIMEOUT);

  it('15: earlier mail off: nothing moves now, and the sentence has the date', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1), mail('m2', 2, B)] });
    await a.edit('F');
    await a.value(LIST, B);
    await a.counted('Save: 1 in, 0 out');
    await a.press('[data-action="earlier-mail"]');
    await a.counted('Save');
    expect(a.sentence()).toMatch(/^From ayse@firma\.example; or else from can@baska\.example since .+\.$/);
    await a.save();
    await a.sees('sent', () => a.filters().length === 1);
    expect(JSON.parse(a.server.folder('F')?.definition ?? '')).toMatchObject({ senders: [{ value: S }, { value: B, after: expect.stringMatching(/^\d{4}-.*:\d\dZ$/) as string }] });
  }, TIMEOUT);

  it('15: only new mail: what the preview lets in comes in, also when it arrived before Save', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1), mail('m2', 2, B)] });
    await a.edit('F');
    vi.useFakeTimers({ now: new Date('2026-12-20T10:00:00Z'), toFake: ['Date'] });
    try {
      await a.press('[data-action="earlier-mail"]');
      await a.value(LIST, B);
      await a.counted('Save');
      vi.setSystemTime(new Date('2026-12-20T10:01:30Z'));
      a.box.deliver(mail('m3', 0, B, { receivedAt: '2026-12-20T10:01:00Z' }));
      await a.online();
      await a.counted('Save: 1 in, 0 out');
      vi.setSystemTime(new Date('2026-12-20T10:02:00Z'));
      await a.save();
      await a.sees('sent', () => a.filters().length === 1);
      const saved = a.server.folder('F')?.definition ?? '';
      expect(JSON.parse(saved)).toMatchObject({ senders: [{ value: S }, { value: B, after: '2026-12-20T10:00:00Z' }] });
      await a.press('[data-user-folder="F"]');
      await a.sees('the list has it', () => a.list().includes('m3'));
      expect(a.list().toSorted()).toEqual(['m1', 'm3']);
    } finally {
      vi.useRealTimers();
    }
  }, TIMEOUT);

  it('P26.17, 7: "Remove this group" is a text; its press takes the group, and the focus goes on', async () => {
    const card = (n: number, ...rows: object[]) => ({ id: `0193d3c2-7a10-7000-8000-00000000c00${n}`, rows });
    const subject = (word: string) => ({ field: 'subject', any: [word] });
    const definition = JSON.stringify({ version: 1, senders: [], cards: [card(1, subject('bir'), { field: 'has_attachment', is: true }), card(2, subject('iki'))], except: { senders: [], rows: [] } });
    const a = await start({ has: [create('F', 'Firma', definition)] });
    await a.edit('F');
    expect([...a.el.querySelectorAll('[data-action="remove-card"]')].map((x) => [x.textContent, x.querySelector('.icon')])).toEqual([['Remove this group', null]]);
    expect(a.el.querySelectorAll('[data-action="remove-row"]')).toHaveLength(3);
    await a.press('[data-action="remove-card"]');
    expect([a.el.querySelectorAll('.filter-card').length, a.values()]).toEqual([1, ['iki']]);
    expect((document.activeElement as HTMLElement | null)?.dataset['action']).toBe('add-card');
  }, TIMEOUT);

  it('pause and delete stand in the foot; Delete asks over the editor', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.shown('[data-action="folder-pause"]');
    await a.press('[data-action="folder-pause"]');
    await a.sees('paused', () => a.q('[data-action="folder-pause"]')?.textContent === 'Resume');
    await a.sees('sent', () => a.server.folder('F')?.paused_at !== undefined);
    await act(async () => { a.q('[data-action="folder-remove"]')?.focus(); });
    await a.press('[data-action="folder-remove"]');
    await a.shown('[data-action="folder-delete"]');
    await a.key('Escape');
    expect([a.q('[role="alertdialog"]'), document.activeElement]).toEqual([null, a.q('[data-action="folder-remove"]')]);
    await a.press('[data-action="folder-remove"]');
    await a.press('[data-action="folder-delete"]');
    await a.gone('.folder-editor');
    await a.gone('[data-user-folder="F"]');
    expect(document.activeElement?.getAttribute('data-action')).toBe('folder-new'); // its row went, and the editor with it
  }, TIMEOUT);
});

// docs/development/folders/p26-walkthrough-fixes.md "P26.13", rows 1 to 8, 10 and 11
describe('P26.13: a typed value is never dropped', () => {
  const EXCEPT = '.filter-except [data-field="from"]';
  const WRONG = 'Enter an address or a domain, such as firma.example.';
  const D = 'Dogan@ornek';
  async function fresh() {
    const a = await start({ mails: [mail('m1', 1)] });
    await a.press('[data-action="folder-new"]');
    await a.shown('.folder-editor');
    await a.type('#folder-name', 'Yanlış');
    return a;
  }
  const refused = async (a: Awaited<ReturnType<typeof start>>) => {
    await a.settle();
    expect([a.q('.folder-editor') !== null, a.wrong(LIST), document.activeElement === a.q(`${LIST} .value-input`)]).toEqual([true, [WRONG, D], true]);
    expect(a.server.requests).toEqual([]);
  };

  it('1: a new folder with a wrong sender, Create by mouse: the editor stays with the reason, nothing is sent', async () => {
    const a = await fresh();
    await a.write(LIST, D);
    await a.mouse('[data-action="folder-save"]');
    await refused(a);
    await a.mouse('[data-action="folder-save"]'); // not on the second press either
    await refused(a);
  }, TIMEOUT);

  it.each(['Enter', 'Tab'])('2: %s in the field first: the same', async (key) => {
    const a = await fresh();
    await a.write(LIST, D);
    if (key === 'Enter') await a.key('Enter');
    else await act(async () => { a.q('[data-action="folder-save"]')?.focus(); });
    expect(a.wrong(LIST)).toEqual([WRONG, D]);
    await a.mouse('[data-action="folder-save"]');
    await refused(a);
  }, TIMEOUT);

  it('2: Enter in the name: the same', async () => {
    const a = await fresh();
    await a.write(LIST, D);
    await a.submit('#folder-name');
    await refused(a);
  }, TIMEOUT);

  it('3: an existing folder in the dialog: the same with Save', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.write(LIST, D);
    await a.mouse('[data-action="folder-save"]');
    await refused(a);
  }, TIMEOUT);

  it('4: two wrong values: both reasons, the focus in the first', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.press('[data-action="add-except"]');
    await a.press('[data-menu-item="from"]');
    await a.write(LIST, D);
    await a.write(EXCEPT, 'yanlis@');
    await a.mouse('[data-action="folder-save"]');
    await refused(a);
    expect(a.wrong(EXCEPT)).toEqual([WRONG, 'yanlis@']);
  }, TIMEOUT);

  it('5: a value typed without Enter is in the filter', async () => {
    const a = await fresh();
    await a.write(LIST, 'firma.example');
    await a.mouse('[data-action="folder-save"]');
    await a.gone('.folder-editor');
    await a.sees('sent', () => a.server.requests.length === 1);
    expect(a.server.requests[0]?.body).toMatchObject({ name: 'Yanlış', definition: domains('firma.example') });
  }, TIMEOUT);

  it('6: of two values the wrong one stays in the field with the reason, and nothing is saved', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.write(LIST, 'a@firma.example, yanlis@');
    await a.mouse('[data-action="folder-save"]');
    expect([a.values(), a.wrong(LIST)]).toEqual([[S, 'a@firma.example'], [WRONG, 'yanlis@']]);
    await a.settle();
    expect([a.q('.folder-editor') !== null, a.server.requests]).toEqual([true, []]);
  }, TIMEOUT);

  it.each(['folder-cancel', 'folder-close', 'Escape'])('7: only a wrong text was typed, then %s: the question, and "Keep editing" goes back with the text', async (how) => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.write(LIST, D);
    if (how === 'Escape') await a.key('Escape');
    else await a.mouse(`[data-action="${how}"]`);
    expect(a.q('[role="alertdialog"] h2')?.textContent).toBe('Close without saving?');
    await a.press('[data-action="folder-keep"]');
    expect([a.q('[role="alertdialog"]'), a.q<HTMLInputElement>(`${LIST} .value-input`)?.value, a.q('.folder-editor')?.contains(document.activeElement)]).toEqual([null, D, true]);
    expect(a.server.requests).toEqual([]);
  }, TIMEOUT);

  it('7: a size that is none asks too; a text that was taken away again does not', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.press('[data-action="add-card"]');
    await a.press('[data-menu-item="size"]');
    await a.type('[data-field="size"] .value-input', '5 elma');
    await a.press('[data-action="folder-cancel"]');
    await a.shown('[role="alertdialog"]');
    await a.press('[data-action="folder-keep"]');
    await a.type('[data-field="size"] .value-input', '');
    await a.write(LIST, D);
    await a.type(`${LIST} .value-input`, ' ');
    await a.press('[data-action="folder-cancel"]');
    expect(a.q('.folder-editor, [role="alertdialog"]')).toBeNull();
  }, TIMEOUT);

  it('8: a wrong text in a row that was removed or asks for something else now does not stop Save', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.press('[data-action="add-except"]');
    await a.press('[data-menu-item="from"]');
    await a.write(EXCEPT, D);
    await a.press('.filter-except [data-action="remove-row"]');
    await a.press('[data-action="add-except"]');
    await a.press('[data-menu-item="from"]');
    await a.write(EXCEPT, D);
    await a.press('.filter-except [data-action="filter-field"]');
    await a.press('.filter-except [data-menu-item="has_attachment"]');
    await a.mouse('[data-action="folder-save"]');
    await a.gone('.folder-editor');
    await a.sees('sent', () => a.filters().length === 1);
    expect(JSON.parse(a.server.folder('F')?.definition ?? '')).toMatchObject({ senders: [{ value: S }], except: { senders: [], rows: [{ field: 'has_attachment' }] } });
  }, TIMEOUT);

  it('"Don\'t let in" and the answer to a question leave a wrong text where it is', async () => {
    const card = (...any: string[]) => JSON.stringify({ version: 1, senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any }] }], except: { senders: [], rows: [] } });
    const a = await start({ has: [create('F', 'Firma', card('konu'))], mails: [mail('m1', 1)] });
    await a.edit('F');
    await a.press('[data-action="add-card"]');
    await a.press('[data-menu-item="from"]');
    await a.write(LIST, D);
    await a.shown('[data-action="refuse-sender"]');
    await a.mouse('[data-action="refuse-sender"]');
    expect([a.values(EXCEPT), a.wrong(LIST)]).toEqual([[S], [WRONG, D]]);
    // both devices change the subject; the wrong text is typed while the question stands
    await a.press(`${LIST} [data-action="filter-field"]`);
    await a.press(`${LIST} [data-menu-item="from"]`);
    await a.type(`${LIST} .value-input`, M);
    await a.value('[data-field="subject"]', 'makbuz');
    a.server.other({ kind: 'filter', folder: 'F', base: card('konu'), definition: card('konu', 'dekont') });
    await a.save();
    await a.shown('.filter-question');
    await a.write(LIST, D);
    await a.mouse('[data-action="use-mine"]');
    expect([a.q('.filter-question') !== null, a.wrong(LIST), document.activeElement === a.q(`${LIST} .value-input`)]).toEqual([true, [WRONG, D], true]);
    await a.type(`${LIST} .value-input`, B);
    await a.mouse('[data-action="use-mine"]');
    expect([a.q('.filter-question'), a.values(LIST), document.activeElement === document.body]).toEqual([null, [M, B], false]);
  }, TIMEOUT);

  it('10, 11: "Edit filter" starts in the filter: on "+ or", in the empty field without a filter, on the title when it cannot be edited here', async () => {
    const newer = JSON.stringify({ version: 1, senders: [{ kind: 'address', value: S }], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'newsletter', is: true }] }], except: { senders: [], rows: [] } });
    const size = JSON.stringify({ version: 1, senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'size', larger_than: 5_000_000 }] }], except: { senders: [], rows: [] } });
    const a = await start({ has: [create('F', 'Firma', filterOf(S)), create('G', 'Boş'), create('H', 'Büyük', size)] });
    await a.edit('F');
    expect(document.activeElement).toBe(a.q(`${LIST} [data-action="add-value"]`));
    await a.key('Escape');
    await a.edit('G');
    expect(document.activeElement).toBe(a.q(`${LIST} .value-input`));
    await a.key('Escape');
    await a.edit('H'); // no "+ or" here, and a field that has its value is not to be typed into
    expect(document.activeElement).toBe(a.q('[data-field="size"]')?.closest('.filter-card')?.querySelector('.filter-add'));
    await a.key('Escape');
    a.server.state = { ...a.server.state, list: [{ folder_id: 'F', name: 'Firma', icon: 'folder', color: 0, definition: newer, position: 1, notify: false, revision: 9 }] };
    await a.online();
    await a.gone('[data-user-folder="G"]');
    await a.edit('F');
    expect(document.activeElement).toBe(a.q('.folder-editor h2'));
  }, TIMEOUT);
});

describe('16: another device changes the filter while the editor is open', () => {
  const other = (a: Awaited<ReturnType<typeof start>>, definition: string) => a.server.other({ kind: 'filter', folder: 'F', base: a.server.folder('F')?.definition ?? '', definition });

  it('another entry: merged without a word', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.value(LIST, B);
    other(a, filterOf(S, M));
    await a.save();
    await a.gone('.folder-editor');
    await a.sees('both', () => a.server.folder('F')?.revision === 3);
    expect(sendersOf(a.server.folder('F')?.definition).toSorted()).toEqual([S, B, M].toSorted());
  }, TIMEOUT);

  const card = (...any: string[]) => JSON.stringify({ version: 1, senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any }] }], except: { senders: [], rows: [] } });
  const SUBJECT = '[data-field="subject"]';
  it.each([['mine', ['fatura', 'makbuz']], ['theirs', ['fatura', 'dekont']]] as const)('the same entry: the question stands at it, and "%s" is saved', async (which, words) => {
    const a = await start({ has: [create('F', 'Firma', card('fatura'))] });
    await a.edit('F');
    await a.value(SUBJECT, 'makbuz');
    other(a, card('fatura', 'dekont'));
    await a.save();
    await a.shown('.filter-card .filter-question');
    expect(a.q('.filter-question')?.textContent).toBe('This condition was changed on another device.Here: subject contains "fatura" or "makbuz"Use this oneThere: subject contains "fatura" or "dekont"Use the other one');
    expect(document.activeElement?.getAttribute('data-action')).toBe('use-mine');
    await a.save();
    expect(a.q('.filter-failure')?.textContent).toBe('Choose first which of the two conditions counts.');
    await a.press(`[data-action="use-${which}"]`);
    expect([a.values(SUBJECT), a.q('.filter-question')]).toEqual([[...words], null]);
    expect(document.activeElement).not.toBe(document.body);
    await a.save();
    await a.gone('.folder-editor');
    await a.sees('saved', () => a.server.folder('F')?.definition === card(...words));
    await a.sees('the queue is empty', () => a.q('.sidebar-scroll') !== null);
    expect((await a.call('listUserFolders'))[0]?.conflicts).toEqual([]);
  }, TIMEOUT);

  it('three refusals in a row: an error with Try again, and nothing is lost', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.value(LIST, B);
    let n = 0;
    a.server.before = (r) => { if (r.what === 'filter F' && n < 3) other(a, filterOf(S, ...Array.from({ length: ++n }, (_, i) => `k${i}@firma.example`))); };
    await a.save();
    await a.shown('[data-action="folder-again"]');
    expect(a.q('.filter-failure')?.textContent).toContain('Your filter is not saved yet, and nothing is lost.');
    expect(a.values()).toEqual([S, B]);
    expect(document.activeElement?.getAttribute('data-action')).toBe('folder-again');
    a.server.before = null;
    await a.press('[data-action="folder-again"]');
    await a.gone('.folder-editor');
    expect(sendersOf(a.server.folder('F')?.definition).toSorted()).toEqual([S, B, 'k0@firma.example', 'k1@firma.example', 'k2@firma.example'].toSorted());
  }, TIMEOUT);

  it('saved offline, the same entry changed elsewhere: the folder says that a change waits, and the editor opens with it and the question', async () => {
    const a = await start({ has: [create('F', 'Firma', card('fatura'))] });
    await a.shown('[data-user-folder="F"]');
    await a.press('[data-user-folder="F"]');
    a.net.online = false;
    await a.edit('F');
    await a.value(SUBJECT, 'makbuz');
    await a.save();
    await a.gone('.folder-editor');
    expect((await a.call('listUserFolders'))[0]?.definition).toBe(card('fatura', 'makbuz')); // it counts here already
    other(a, card('dekont'));
    a.net.online = true;
    await a.online();
    await a.shown('[data-action="open-filter"]');
    expect(a.q('.filter-line')?.textContent).toBe('Your change to this filter waits: the same condition was changed on another device.Subject contains "dekont".Subject: "dekont"Open filter');
    expect((await a.call('listUserFolders'))[0]?.definition).toBe(card('dekont'));
    await a.press('[data-action="open-filter"]');
    await a.shown('.filter-question');
    await a.press('[data-action="use-mine"]');
    await a.save();
    await a.gone('.filter-place'); // it stands in the page since P25.09
    await a.gone('[data-action="open-filter"]');
    expect(a.server.folder('F')?.definition).toBe(card('fatura', 'makbuz'));
    expect(await a.call('listFolderOps')).toEqual([]);
  }, TIMEOUT);
});

describe('17, 18: closing, a folder that is gone, a newer filter', () => {
  it('Escape with changes asks; without, it closes; the focus goes back to the row', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.key('Escape');
    expect(a.q('.folder-editor')).toBeNull();
    expect(document.activeElement?.getAttribute('data-action')).toBe('folder-more');
    await a.edit('F');
    await a.value(LIST, B);
    await a.key('Escape');
    expect(a.q('[role="alertdialog"] h2')?.textContent).toBe('Close without saving?');
    expect(document.activeElement?.getAttribute('data-action')).toBe('folder-keep');
    await a.press('[data-action="folder-keep"]');
    expect(a.values()).toEqual([S, B]);
    expect(a.q('.folder-editor')?.contains(document.activeElement)).toBe(true);
    await a.press('[data-action="folder-close"]');
    await a.press('[data-action="folder-discard"]');
    expect(a.q('.folder-editor, [role="alertdialog"]')).toBeNull();
    expect(document.activeElement?.getAttribute('data-action')).toBe('folder-more');
    await a.settle();
    expect(a.server.requests).toEqual([]);
  }, TIMEOUT);

  it('deleted on another device while it is open: a notice, and the filter lives on as a new folder', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1)] });
    await a.edit('F');
    await a.value(LIST, B);
    a.server.other({ kind: 'delete', folder: 'F' });
    await a.online();
    await a.sees('the notice', () => a.q('.folder-editor .notice')?.textContent === 'This folder was deleted on another device.');
    expect(a.button()).toBe('Create as new folder');
    await a.save();
    await a.gone('.folder-editor');
    await a.sees('made', () => a.server.requests.length === 1);
    expect(a.server.requests[0]).toMatchObject({ what: 'create', body: { name: 'Firma', definition: filterOf(S, B) } });
    expect((a.server.requests[0]?.body as { folder_id: string }).folder_id).not.toBe('F');
    await a.sees('open', () => a.list().join() === 'm1');
  }, TIMEOUT);

  it('what the server refuses is said in the editor, and the edit stays', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.edit('F');
    await a.value(LIST, B);
    a.server.failWith = [apiError(422, 'invalid_policy', 'too_many_senders')];
    await a.save();
    await a.shown('.filter-failure');
    expect([a.q('.filter-failure')?.textContent, a.values()]).toEqual(['The server did not accept it.', [S, B]]);
    await a.save();
    await a.gone('.folder-editor');
    expect(sendersOf(a.server.folder('F')?.definition)).toEqual([S, B]);
  }, TIMEOUT);

  it('18: a filter from a newer app: sentence and preview, the text, and no way to change it', async () => {
    const newer = JSON.stringify({ version: 1, senders: [{ kind: 'address', value: S }], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'newsletter', is: true }] }], except: { senders: [], rows: [] } });
    const a = await start({ mails: [mail('m1', 1), mail('m2', 2, B)] });
    a.server.state = { ...a.server.state, list: [{ folder_id: 'F', name: 'Firma', icon: 'folder', color: 0, definition: newer, position: 1, notify: false, revision: 1 }] };
    await a.online();
    await a.edit('F');
    await a.sees('counted', () => a.head() === '1 message in the folder after saving, 1 now');
    expect(a.q('.folder-editor .notice')?.textContent).toBe('This filter was made with a newer version. Update the app to edit it.');
    expect(a.sentence()).toBe('Something this version doesn\'t know; or else from ayse@firma.example.');
    expect(a.q('.filter-cards, .value-input, [data-action="refuse-sender"], [data-action="earlier-mail"]')).toBeNull();
    expect(a.rows()).toEqual([['m1', 'stay']]);
    await a.type('#folder-name', 'Aile');
    await a.save();
    await a.gone('.folder-editor');
    await a.sees('sent', () => a.server.requests.length === 1);
    expect([a.server.requests[0]?.what, a.server.folder('F')?.definition]).toEqual(['update F', newer]);
  }, TIMEOUT);
});

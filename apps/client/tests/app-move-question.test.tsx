// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P26.06 through the real <App/> (docs/development/folders/p26-primary-strip-drag.md, rows 1–4 and 6–18), by keyboard: V, type, Enter moves
// a message to a folder of the user, one panel says so, and one Undo takes it back. The fake server keeps the folders and places. Expected
// texts and places come from docs/product/folders.md (scenarios 1a, 2a, 3, 5a, 11a, 12b). Rows 5 and 9 are in folder-moves.test.ts, 19 in
// e2e/folders-support.ts.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, ACC2, type Mail, type Net, type SignInOptions, cleanUpApps, mailbox, openApp, settle } from './app-support';
import { FakeFolderServer, filterOf, folderRoutes, operation, place } from './folder-support';
import { folder } from './store-support';

cleanUpApps();
// what the last step started ends before the page goes
afterEach(() => act(settle));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const TIMEOUT = 40_000;
const S = 'ayse@firma.example';
const CAN = 'can@baska.example';
const mail = (id: string, minute: number, address = CAN, over: Partial<Mail> = {}): Mail =>
  ({ id, receivedAt: new Date(Date.parse('2026-12-20T09:00:00Z') + minute * 60_000).toISOString(), folders: ['in'], from: { name: `Kişi ${id}`, address }, subject: `Konu ${id}`, seen: true, ...over });
const make = (id: string, name = id, pinned = true, definition?: string): FolderOp =>
  ({ kind: 'create', folder: id, name, ...(pinned ? { pinned } : {}), ...(definition === undefined ? {} : { definition }) });
const row = (id: string) => `.mail-list .inbox-row[data-message-id="${id}"]`;
const reading = (id: string) => `.reader-message[data-message-id="${id}"]`;
const OPTION = '.menu-search [role="option"]';

async function start(o: SignInOptions & { has?: FolderOp[]; mails?: Mail[]; places?: [string, string][]; two?: boolean; width?: number; at?: string } = {}) {
  vi.stubGlobal('innerWidth', o.width ?? 1440);
  const net: Net = { online: true, accounts: o.two ? [ACC, ACC2] : [ACC], features: ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  folderRoutes(net, server);
  mailbox(net, ACC, {
    folders: [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), folder('ju', 'Spam', 'junk'), folder('tr', 'Çöp', 'trash'), folder('se', 'Sent', 'sent'), folder('dr', 'Drafts', 'drafts'), folder('fa', 'Faturalar')],
    mails: o.mails ?? [mail('m1', 1), mail('m2', 2), mail('m3', 3)],
  });
  if (o.two) mailbox(net, ACC2, { folders: [folder('in2', 'INBOX', 'inbox')], mails: [mail('n1', 9, 'zeynep@posta.example', { folders: ['in2'] })] });
  const b = await openApp(net, o);
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => b.el.querySelector<T>(selector);
  const a = {
    ...b, net, server, q,
    call: (b.store as unknown as MailStoreCaller).call.bind(b.store) as MailStoreCaller['call'],
    async sees(what: string, done: () => boolean) {
      await b.until(done);
      if (!done()) throw new Error(`${what}\n${b.el.textContent}`);
    },
    shown: (s: string) => a.sees(`no ${s}`, () => q(s) !== null),
    gone: (s: string) => a.sees(`still ${s}`, () => q(s) === null),
    /** A key where the focus is; says whether the app took it. */
    async key(key: string, init: KeyboardEventInit = {}) {
      const e = new KeyboardEvent('keydown', { key, code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : '', bubbles: true, cancelable: true, ...init });
      await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
      await b.settle();
      return e.defaultPrevented;
    },
    async list(selector: string) {
      await a.shown(selector);
      const before = q('.workspace')?.dataset['selection'];
      await b.press(selector);
      await a.sees('the list did not change', () => q('.workspace')?.dataset['selection'] !== before);
      await b.settle();
    },
    rows: () => [...b.el.querySelectorAll<HTMLElement>('.mail-list .inbox-row')].map((x) => x.dataset['messageId']),
    async lists(...ids: string[]) {
      await b.until(() => a.rows().join() === ids.join());
      expect(a.rows()).toEqual(ids);
    },
    async open(id: string) {
      await a.shown(row(id));
      q(row(id))?.focus(); // a press of the mouse gives it the focus
      await b.press(row(id));
      await a.shown(reading(id));
      await a.shown('.reader-bar [data-action="move"]'); // the folders were read
    },
    /** What the open menu offers: the text, and what is off. */
    options: () => [...b.el.querySelectorAll<HTMLElement>(OPTION)].map((x) => `${x.textContent}${x.getAttribute('aria-disabled') === 'true' ? ' (off)' : ''}`),
    /** V, the name, Enter. */
    async move(name: string) {
      await a.key('v');
      await a.shown('.menu-search input');
      expect(document.activeElement).toBe(q('.menu-search input'));
      await b.type('.menu-search input', name);
      await a.key('Enter');
    },
    title: () => q('.move-question-title')?.textContent ?? null,
    async says(text: string | null) {
      await b.until(() => a.title() === text);
      expect(a.title()).toBe(text);
    },
    async notice(text: string) {
      const now = () => q('.shell-notices .mail-notice-text')?.textContent;
      await b.until(() => now() === text);
      expect(now()).toBe(text);
    },
    /** Message → where the user put it, as this device shows it. */
    async spot(id: string) {
      return (await a.call('mailSpots', [id]))[id];
    },
    async ends() {
      await b.press('[data-action="move-question-close"]');
      await a.gone('.move-question');
    },
    async scanned() {
      await vi.waitFor(async () => {
        await b.settle();
        expect((await a.call('folderScanProgress')).every((p) => p.complete)).toBe(true);
      }, 10_000);
    },
    asked: () => server.requests.map((r) => [r.what, r.body]),
    /** No provider was asked for anything (I-07). */
    async untouched() {
      expect(b.seen.filter((s) => s.method === 'POST' && s.path.startsWith('/v1/actions'))).toEqual([]);
      expect(await a.call('listActions')).toEqual([]);
    },
  };
  for (const [id, to] of o.places ?? []) await a.call('enqueueFolderOp', operation(place(to, id)));
  if ((o.places ?? []).length > 0) await act(async () => b.c.online());
  if ((o.has ?? []).length > 0) await a.shown('[data-section="folders"]');
  await a.shown('[data-action="compose"]');
  if (!o.at) await a.shown('.mail-list .inbox-row');
  if (o.at) await a.list(o.at);
  return a;
}
const placed = (to: string, ...messages: string[]) => ['operation', { changes: [{ place: { messages, to } }] }];
const F = make('F', 'Faturalar');

describe('a move to a folder, once (P26.06)', () => {
  it.each([['en', 'Moved to Faturalar'], ['tr', 'Faturalar klasörüne taşındı']])('1: V, "fat", Enter in Primary: the row leaves, the next one opens and has the focus, the title names the folder (%s)', async (language, title) => {
    const a = await start({ language, has: [F] });
    await a.lists('m3', 'm2', 'm1');
    await a.open('m2');
    await a.move('fat');
    expect(a.rows()).toEqual(['m3', 'm1']);
    await a.shown(reading('m1'));
    expect(document.activeElement).toBe(a.q(row('m1')));
    await a.says(title);
    const panel = a.q('.move-question');
    expect([panel?.getAttribute('role'), panel?.hasAttribute('aria-modal'), panel?.hasAttribute('data-menu-open')]).toEqual(['group', false, false]);
    expect(document.getElementById(panel?.getAttribute('aria-labelledby') ?? '')).toBe(a.q('.move-question-title'));
    expect(a.q('.move-question-title')?.getAttribute('role')).toBe('status');
    expect(a.q('.move-question-card')?.textContent).toContain('Kişi m2');
    expect(a.q('.move-question-card')?.textContent).toContain('Konu m2');
    expect(a.q('.mail-detail')?.lastElementChild?.contains(panel)).toBe(true);
    expect(a.q('.shell-notices .mail-notice')).toBeNull(); // no second notice
    expect(a.asked()).toEqual([]); // held
    await a.ends();
    await a.until(() => a.server.requests.length === 1);
    expect(a.asked()).toEqual([placed('F', 'm2')]);
    expect(await a.spot('m2')).toEqual({ primary: false, folders: ['F'] });
    await a.untouched();
  }, TIMEOUT);

  it('2: into a folder that is not pinned: the title says that it left Primary', async () => {
    const a = await start({ has: [make('F', 'Faturalar', false)] });
    await a.open('m2');
    await a.move('fat');
    expect(a.rows()).toEqual(['m3', 'm1']);
    await a.says('Moved to Faturalar and out of Primary');
  }, TIMEOUT);

  it('3: from A to B, then from A to Primary: gone from A, with the text of each', async () => {
    const a = await start({ has: [make('A', 'Aile'), F], places: [['m1', 'A'], ['m2', 'A']] });
    await a.list('[data-user-folder="A"]');
    await a.lists('m2', 'm1');
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    expect(a.q('.move-question-also')).toBeNull(); // the folder it came from is no news
    await a.lists('m1');
    await a.shown(reading('m1'));
    await a.move('prim');
    await a.says('Moved to Primary');
    await a.lists();
    // nothing follows: the heading has the focus
    expect(document.activeElement?.id).toBe('workspace-list-title');
    expect([(await a.spot('m1'))?.primary, (await a.spot('m2'))?.folders]).toEqual([true, ['F']]);
  }, TIMEOUT);

  it('4: from All Inbox and from a search the row stays, and the folder has it', async () => {
    const a = await start({ has: [F], at: '[data-view="all"]' });
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    expect([a.rows(), a.q(reading('m2')) !== null]).toEqual([['m3', 'm2', 'm1'], true]);
    expect(await a.spot('m2')).toEqual({ primary: false, folders: ['F'] });
    await a.openSearch();
    await a.type('#mail-search-text', 'Konu');
    await a.submit('#mail-search-text');
    await a.lists('m3', 'm2', 'm1');
    await a.open('m1');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await a.sees('not in the folder', () => a.q('.move-question-card')?.textContent?.includes('Konu m1') === true);
    expect(a.rows()).toEqual(['m3', 'm2', 'm1']);
    expect((await a.spot('m1'))?.folders).toEqual(['F']);
  }, TIMEOUT);

  it.each([['ju', 'junk', 'Move it out of Spam first.'], ['tr', 'trash', 'Move it out of Trash first.']])('6: a message in %s: every folder is off and says why, and Enter does nothing', async (at, view, reason) => {
    const a = await start({ has: [F, make('G', 'Gezi')], mails: [mail('s1', 1, CAN, { folders: [at] }), mail('m2', 2)], at: `[data-view="${view}"]` });
    await a.open('s1');
    await a.key('v');
    expect(a.options().slice(0, 2)).toEqual([`Faturalar${reason} (off)`, `Gezi${reason} (off)`]);
    await a.type('.menu-search input', 'gezi');
    await a.key('Enter');
    expect(a.q('.menu-search')).not.toBeNull();
    expect(a.server.requests).toEqual([]);
  }, TIMEOUT);

  it('7: an archived message: the folders are offered, Primary is off beside "Move to inbox", which is a real move', async () => {
    const a = await start({ has: [F], mails: [mail('r1', 1, CAN, { folders: ['ar'] }), mail('m2', 2)], at: '[data-view="archive"]' });
    await a.open('r1');
    await a.key('v');
    expect(a.options().slice(0, 3)).toEqual(['PrimaryThis message is archived. (off)', 'Move to inbox', 'Faturalar']);
    expect([...a.el.querySelectorAll('.menu-search .menu-group')].map((x) => x.textContent)).toEqual(['Folders', 'Moves in your account']);
    await a.press('[data-folder-move="inbox"]');
    await a.notice('Moved: 1 message');
    await a.until(() => a.seen.some((s) => s.path.startsWith('/v1/actions')));
    expect(a.seen.find((s) => s.path.startsWith('/v1/actions'))?.body).toMatchObject({ action: 'move', message_ids: ['r1'], target_folder_id: 'in' });
    expect([a.q('.move-question'), a.server.requests]).toEqual([null, []]);
  }, TIMEOUT);

  it.each([['a draft', 'dr', '[data-folder]'], ['mail only in Sent', 'se', '[data-view="sent"]']])('8: %s: no folder of the user is offered', async (_, at) => {
    const a = await start({ has: [F], mails: [mail('d1', 1, CAN, { folders: [at], draft: at === 'dr' }), mail('m2', 2)] });
    if (at === 'se') await a.list('[data-view="sent"]');
    else await a.sees('no Drafts folder', () => {
      const x = [...a.el.querySelectorAll<HTMLElement>('[data-section="provider-folders"] .tree-item')].find((y) => y.textContent?.includes('Drafts'));
      if (x && a.rows()[0] !== 'd1') x.click();
      return a.rows()[0] === 'd1';
    });
    await a.open('d1');
    await a.key('v');
    expect(a.q('[data-folder-move]')).toBeNull();
    expect(a.q('.menu-search .menu-group')).toBeNull();
    expect(a.q('[data-folder-target="fa"]')).not.toBeNull();
  }, TIMEOUT);

  it('9: in its only folder that folder is not offered; Primary is', async () => {
    const a = await start({ has: [make('A', 'Aile'), F], places: [['m2', 'A']] });
    await a.list('[data-user-folder="A"]');
    await a.open('m2');
    await a.key('v');
    await a.sees('the folder is still offered', () => a.q('[data-folder-move="A"]') === null);
    expect([...a.el.querySelectorAll<HTMLElement>('[data-folder-move]')].map((x) => x.dataset['folderMove'])).toEqual(['primary', 'F']);
    // the provider's own folder of that name says whose it is, and stands after it
    expect(a.options().filter((x) => x.startsWith('Faturalar'))).toEqual(['Faturalar', 'Faturalargeneric']);
  }, TIMEOUT);

  it('9b: a message of A and C by filter, moved to B in A, also left C, and the panel says so', async () => {
    const a = await start({ has: [make('A', 'Aile', true, filterOf(S)), F, make('C', 'Ceviz', true, filterOf(S))], mails: [mail('x', 1, S), mail('m2', 2)] });
    await a.scanned();
    await a.list('[data-user-folder="A"]');
    await a.open('x');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    expect(a.q('.move-question-also')?.textContent).toBe('Also removed from Ceviz');
    expect(await a.spot('x')).toEqual({ primary: false, folders: ['F'] });
  }, TIMEOUT);

  it('10: four messages of three senders and two accounts are one operation; Z brings each to its own place', async () => {
    const a = await start({ two: true, has: [make('A', 'Aile', false), F], mails: [mail('m1', 1, S), mail('m2', 2), mail('m3', 3)], places: [['m1', 'A']], at: '[data-view="all"]' });
    await a.lists('n1', 'm3', 'm2', 'm1');
    for (const id of ['n1', 'm3', 'm2', 'm1']) await a.press(`[data-select="${id}"]`);
    await a.move('fat');
    await a.says('4 messages moved to Faturalar');
    expect(a.q('.move-question-card')?.textContent).toContain('4 messages from 3 senders');
    expect(a.el.querySelectorAll('[data-select]:checked')).toHaveLength(0);
    expect(document.activeElement).not.toBe(document.body);
    await a.ends();
    await a.until(() => a.asked().length === 2);
    expect(a.asked()[1]).toEqual(placed('F', 'n1', 'm3', 'm2', 'm1'));
    expect(await a.key('z')).toBe(true);
    await a.notice('Undone. 4 messages are back where they were.');
    expect([await a.spot('m1'), await a.spot('n1')]).toEqual([{ primary: false, folders: ['A'] }, { primary: true, folders: [] }]);
    await a.until(() => a.server.requests.length === 3);
    expect(a.server.requests[2]?.what).toMatch(/^undo /);
  }, TIMEOUT);

  it('11: Z at once takes the move back and nothing was sent; the second Z does nothing more', async () => {
    const a = await start({ has: [F] });
    await a.open('m2');
    await a.move('fat');
    expect(await a.key('z')).toBe(true);
    await a.gone('.move-question');
    await a.notice('Undone. 1 message is back where it was.');
    await a.lists('m3', 'm2', 'm1');
    expect(await a.key('z')).toBe(false);
    expect(a.server.requests).toEqual([]);
    expect(await a.spot('m2')).toEqual({ primary: true, folders: [] });
  }, TIMEOUT);

  it('11: Undo in the panel does the same and the focus stays in the list', async () => {
    const a = await start({ has: [F] });
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    a.q('[data-action="undo-move"]')?.focus();
    await a.press('[data-action="undo-move"]');
    await a.gone('.move-question');
    await a.lists('m3', 'm2', 'm1');
    expect(document.activeElement?.closest('.mail-list')).not.toBeNull();
    expect(await a.key('z')).toBe(false);
  }, TIMEOUT);

  it('12: move x, archive y, Z twice: y is back, the second does nothing and x stays moved', async () => {
    const a = await start({ has: [F] });
    await a.open('m3');
    await a.move('fat');
    await a.shown(reading('m2'));
    await a.key('e');
    await a.lists('m1');
    expect(await a.key('z')).toBe(true);
    await a.lists('m2', 'm1');
    expect(await a.key('z')).toBe(false);
    expect((await a.spot('m3'))?.folders).toEqual(['F']);
  }, TIMEOUT);

  it('13: a second move sends the first as it is; one panel, the newest', async () => {
    const a = await start({ has: [F, make('G', 'Gezi')] });
    await a.open('m3');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await a.shown(reading('m2'));
    await a.move('gezi');
    await a.says('Moved to Gezi');
    expect(a.el.querySelectorAll('.move-question')).toHaveLength(1);
    await a.until(() => a.server.requests.length === 1);
    expect(a.asked()).toEqual([placed('F', 'm3')]);
    await a.key('z');
    await a.notice('Undone. 1 message is back where it was.');
    expect([(await a.spot('m2'))?.primary, (await a.spot('m3'))?.folders]).toEqual([true, ['F']]);
    expect(a.server.requests).toHaveLength(1);
  }, TIMEOUT);

  it('14: it leaves by itself after 10 s; the time stands still while the pointer or the focus is on it', async () => {
    const a = await start({ has: [F] });
    await a.open('m2');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    await a.move('fat');
    await a.says('Moved to Faturalar');
    const panel = a.q('.move-question') as HTMLElement;
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await act(async () => void panel.dispatchEvent(new Event('pointerenter')));
    await pass(30_000);
    expect(a.q('.move-question')).toBe(panel);
    await act(async () => void panel.dispatchEvent(new Event('pointerleave')));
    await act(async () => a.q('[data-action="undo-move"]')?.focus());
    await pass(30_000);
    expect(a.q('.move-question')).toBe(panel);
    expect(a.server.requests).toEqual([]);
    await act(async () => a.q(row('m3'))?.focus());
    await pass(5_000);
    expect(a.q('.move-question')).toBe(panel);
    await pass(6_000);
    expect(a.q('.move-question')).toBeNull();
    vi.useRealTimers();
    await a.until(() => a.server.requests.length === 1);
    expect(a.asked()).toEqual([placed('F', 'm2')]);
    // and Z still takes it back
    await a.key('z');
    await a.notice('Undone. 1 message is back where it was.');
    await a.until(() => a.server.requests.length === 2);
    await a.lists('m3', 'm2', 'm1');
  }, TIMEOUT);

  it('Escape closes it only from inside, and the focus goes to the list', async () => {
    const a = await start({ has: [F] });
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    a.q('[data-action="move-question-close"]')?.focus();
    await a.key('Escape');
    await a.gone('.move-question');
    expect(document.activeElement).toBe(a.q(row('m1')));
  }, TIMEOUT);

  it('15: J, E and / work as without the panel', async () => {
    const a = await start({ has: [F], mails: [1, 2, 3, 4].map((n) => mail(`m${n}`, n)) });
    await a.open('m4');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await a.shown(reading('m3'));
    await a.key('j');
    await a.shown(reading('m2'));
    await a.key('e');
    await a.lists('m3', 'm1');
    await a.key('/');
    expect(document.activeElement?.id).toBe('mail-search-text');
    expect(a.title()).toBe('Moved to Faturalar');
  }, TIMEOUT);

  it('16: offline it is the same, and goes out later', async () => {
    const a = await start({ has: [F] });
    a.net.online = false;
    a.server.online = false;
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    expect(a.rows()).toEqual(['m3', 'm1']);
    await a.ends();
    expect(a.q('.shell-notices .mail-notice')).toBeNull();
    a.net.online = true;
    a.server.online = true;
    await act(async () => a.c.online());
    await a.until(() => a.server.requests.length === 1);
    expect(a.asked()).toEqual([placed('F', 'm2')]);
  }, TIMEOUT);

  it('17: without a folder of the user the menu is what it was', async () => {
    const a = await start({});
    await a.open('m2');
    await a.key('v');
    expect(a.q('[data-folder-move], .menu-group')).toBeNull();
    expect(a.options()).toEqual(['Drafts', 'Sent', 'Archive', 'Spam', 'Trash', 'Faturalar']);
  }, TIMEOUT);

  it('18: a message without a sender or a subject says so in the card', async () => {
    const a = await start({ has: [F], mails: [mail('m1', 1), mail('m2', 2, '', { from: { name: '', address: '' }, subject: '' })] });
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    expect(a.q('.move-question-card')?.textContent).toContain('(unknown sender)');
    expect(a.q('.move-question-card')?.textContent).toContain('(no subject)');
  }, TIMEOUT);

  it('Settings ends it as only this message, and Z still takes it back', async () => {
    const a = await start({ has: [F] });
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await a.openSettings();
    await a.until(() => a.server.requests.length === 1);
    expect(a.asked()).toEqual([placed('F', 'm2')]);
    await a.backToMail();
    expect(a.q('.move-question')).toBeNull();
    await a.key('z');
    await a.notice('Undone. 1 message is back where it was.');
  }, TIMEOUT);

  it('while a composer lies in the reader pane the panel stands in the list pane', async () => {
    const a = await start({ has: [F] });
    await a.press('[data-action="compose"]');
    await a.shown('form.composer');
    await a.press('[data-select="m2"]');
    await a.press('.mail-list .mail-actions [data-action="move"]');
    await a.press('[data-folder-move="F"]');
    await a.says('Moved to Faturalar');
    expect(a.q('.mail-list .move-question')).not.toBeNull();
    expect(a.q('form.composer')).not.toBeNull();
  }, TIMEOUT);

  it('10d: the server refuses the move, because the folder is gone: the message is back, the notice says why, and Z has nothing', async () => {
    const a = await start({ has: [F, make('G', 'Gezi')] });
    a.server.before = (r) => {
      if (r.what === 'operation' && a.server.folder('F')) a.server.other({ kind: 'delete', folder: 'F' });
    };
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await a.ends();
    await a.notice('Faturalar was deleted on another device. The message is back where it was.');
    await a.lists('m3', 'm2', 'm1');
    expect(await a.key('z')).toBe(false);
  }, TIMEOUT);
});

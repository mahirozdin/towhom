// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P26.06 through the real <App/> (docs/development/folders/p26-primary-strip-drag.md, rows 1–4 and 6–18), by keyboard: V, type, Enter moves
// a message to a folder of the user, one panel says so, and one Undo takes it back. The fake server keeps the folders and places. Expected
// texts and places come from docs/product/folders.md (scenarios 1a, 2a, 3, 5a, 11a, 12b). Rows 5 and 9 are in folder-moves.test.ts, 19 in
// e2e/folders-support.ts. P26.07: the question of the panel and its lasting answer (rows 1–5, 7, 8, 11–15, 19, 21–24 of that task); the
// table of the rules is in move-choices.test.ts, the counting in sender-mail.test.ts.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, ACC2, type Mail, type Net, type SignInOptions, cleanUpApps, leavingOnTime, mailbox, openApp, settle, signedIn, unmount } from './app-support';
import { FakeFolderServer, filterOf, folderRoutes, operation, place, sendersOf } from './folder-support';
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

async function start(o: SignInOptions & { has?: FolderOp[]; mails?: Mail[]; places?: [string, string][]; two?: boolean; width?: number; at?: string; folders?: ReturnType<typeof folder>[]; features?: string[]; prepare?(net: Net): void } = {}) {
  vi.stubGlobal('innerWidth', o.width ?? 1440);
  const net: Net = { online: true, accounts: o.two ? [ACC, ACC2] : [ACC], features: o.features ?? ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  folderRoutes(net, server);
  o.prepare?.(net);
  const box = mailbox(net, ACC, {
    folders: o.folders ?? [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), folder('ju', 'Spam', 'junk'), folder('tr', 'Çöp', 'trash'), folder('se', 'Sent', 'sent'), folder('dr', 'Drafts', 'drafts'), folder('fa', 'Faturalar')],
    mails: o.mails ?? [mail('m1', 1), mail('m2', 2), mail('m3', 3)],
  });
  if (o.two) mailbox(net, ACC2, { folders: [folder('in2', 'INBOX', 'inbox')], mails: [mail('n1', 9, 'zeynep@posta.example', { folders: ['in2'] })] });
  const b = await openApp(net, o);
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => b.el.querySelector<T>(selector);
  const a = {
    ...b, net, server, q, box,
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
  if ((o.has ?? []).length > 0) await a.shown('[data-section="folders"] [data-user-folder]');
  // only once this device knows the folder: before, the move is refused
  for (const [id, to] of o.places ?? []) expect(await a.call('enqueueFolderOp', operation(place(to, id)))).toMatchObject({ notPinned: [] });
  if ((o.places ?? []).length > 0) await act(async () => b.c.online());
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
    else {
      const drafts = () => [...a.el.querySelectorAll<HTMLElement>('[data-section="provider-folders"] .tree-item')].find((x) => x.textContent?.includes('Drafts'));
      await a.sees('no Drafts folder', () => drafts() !== undefined);
      await act(async () => drafts()?.click()); // once: each press reads the list anew
      await a.lists('d1');
    }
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
    leavingOnTime();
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
    expect(a.options()).toEqual(['Archive', 'Spam', 'Trash', 'Faturalar']);
  }, TIMEOUT);

  it('P26.18: Sent is offered for a message in Archive that came from an alias, on a desktop by V and on a phone in the sheet', async () => {
    for (const width of [1440, 390]) {
      const a = await start({ mails: [mail('m1', 1, 'Satis@firma.example', { folders: ['ar'] }), mail('m2', 2)], width, prepare: (net) => net.routes?.unshift({
        method: 'GET', path: /^\/v1\/accounts\/[^/]+\/sender-addresses/, answer: () => ({ declarable: true, addresses: [
          { address: 'ben@firma.example', source: 'account', status: 'verified', usable: true }, { address: 'satis@firma.example', source: 'declared', status: 'verified', usable: true },
        ] }),
      }) });
      if (width === 390) await a.press('[data-action="boxes"]');
      await a.list('[data-view="archive"]');
      await a.open('m1');
      await a.press('.reader-bar [data-action="move"]');
      await a.shown('[data-folder-target][data-role="sent"]');
      expect(a.q('[data-folder-target][data-role="drafts"]')).toBeNull();
      unmount();
    }
  }, TIMEOUT);

  it('P26.18: when Sent is the only place left, a message from an alias still has its Move button and V, open or ticked', async () => {
    for (const ticked of [false, true]) {
      const a = await start({ features: [], folders: [folder('in', 'INBOX', 'inbox'), folder('se', 'Sent', 'sent')], mails: [mail('m1', 1, 'Satis@firma.example'), mail('m2', 2)], prepare: (net) => net.routes?.unshift({
        method: 'GET', path: /^\/v1\/accounts\/[^/]+\/sender-addresses/, answer: () => ({ declarable: true, addresses: [{ address: 'satis@firma.example', source: 'declared', status: 'verified', usable: true }] }),
      }) });
      await a.shown(row('m1'));
      await a.press(ticked ? '[data-select="m1"]' : row('m1'));
      await a.shown(ticked ? '.mail-list .mail-actions [data-action="move"]' : '.reader-bar [data-action="move"]');
      expect(await a.key('v')).toBe(true);
      await a.shown('[data-folder-target][data-role="sent"]');
      expect(a.options()).toEqual(['Sent']);
      unmount();
    }
  }, TIMEOUT);

  it.each(['ticked', 'open'])('P26.24: a message of another mailbox is ticked when one from an alias opens, or ticked after it (%s first): the open one has its Move button', async (first) => {
    const a = await start({ two: true, features: [], folders: [folder('in', 'INBOX', 'inbox'), folder('se', 'Sent', 'sent')], mails: [mail('m1', 1, 'Satis@firma.example'), mail('m2', 2)], prepare: (net) => net.routes?.unshift({
      method: 'GET', path: /^\/v1\/accounts\/[^/]+\/sender-addresses/, answer: () => ({ declarable: true, addresses: [{ address: 'satis@firma.example', source: 'declared', status: 'verified', usable: true }] }),
    }) });
    await a.shown(row('m1'));
    await a.shown(row('n1'));
    for (const selector of first === 'ticked' ? ['[data-select="n1"]', row('m1')] : [row('m1'), '[data-select="n1"]']) await a.press(selector);
    await a.shown(reading('m1'));
    await a.shown('.reader-bar [data-action="move"]');
    expect(a.el.querySelector<HTMLInputElement>('[data-select="n1"]')?.checked).toBe(true);
    await a.press('.reader-bar [data-action="move"]');
    await a.shown('[data-folder-target][data-role="sent"]');
    expect(a.options()).toEqual(['Sent']);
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

/** The changes of the last request, beside the move. */
const add = (folderId: string, value: string, more: object = {}) => ({ add: { folder: folderId, sender: { kind: value.includes('@') ? 'address' : 'domain', value }, ...more } });
const close = (folderId: string, value: string, release: string[] = [], more: object = {}) => ({ close: { folder: folderId, sender: { kind: value.includes('@') ? 'address' : 'domain', value }, release, ...more } });

describe('make it lasting (P26.07)', () => {
  type App = Awaited<ReturnType<typeof start>>;
  const radio = (value: string) => `.move-question input[type="radio"][value="${value}"]`;
  const choose = async (a: App, value: 'once' | 'senders' | 'domain') => {
    await a.shown(radio(value));
    await a.press(radio(value));
  };
  const text = (a: App, selector: string) => a.q(selector)?.textContent ?? null;
  const under = (a: App, value: string) => a.q(radio(value))?.closest('label')?.querySelector('small')?.textContent ?? null;
  const reads = async (a: App, what: () => unknown, want: unknown) => {
    await a.until(() => JSON.stringify(what()) === JSON.stringify(want));
    expect(what()).toEqual(want);
  };
  const button = (a: App) => text(a, '[data-action="move-apply"]');
  const result = (a: App) => text(a, '.move-question-result');
  const operation = (...changes: object[]) => ['operation', { changes }];
  const placeOf = (to: string, ...messages: string[]) => ({ place: { messages, to } });
  const five = () => [mail('m1', 1, S), mail('m2', 2, S), mail('m3', 3), mail('m4', 4, S), mail('m5', 5, S)];

  it.each([['en', { q: 'What about the next ones?', once: 'The next ones keep coming to Primary', line: `${S} · 4 messages, this one included`, add: 'Add to filter and move 4 messages', earlier: 'Also apply to earlier mail: 3 messages', done: `4 messages moved. Mail from ${S} now goes to Faturalar.`, back: 'Undone. 4 messages are back where they were.' }],
    ['tr', { q: 'Bundan sonra gelenler ne olsun?', once: "Sonrakiler Birincil'e gelmeye devam eder", line: `${S} · bu ileti dahil 4 ileti`, add: 'Filtreye ekle ve 4 iletiyi taşı', earlier: 'Geçmişteki iletilere de uygula: 3 ileti', done: `4 ileti taşındı. ${S} adresinden gelenler artık Faturalar klasörüne düşer.`, back: 'Geri alındı. 4 ileti eski yerine döndü.' }]] as const)('1, 22: everything from this sender: the number, the last three, one request with all of it; Undo takes back all, once (%s)', async (language, words) => {
    const a = await start({ language, has: [F], mails: five() });
    await a.open('m4');
    await a.move('fat');
    await a.shown('.move-choices');
    expect([text(a, '.move-choices legend'), under(a, 'once'), a.q<HTMLInputElement>(radio('once'))?.checked, a.q('.move-more')]).toEqual([words.q, words.once, true, null]);
    await reads(a, () => under(a, 'senders'), words.line);
    await choose(a, 'senders');
    await reads(a, () => button(a), words.add);
    expect(text(a, '.move-earlier .check-row')).toBe(words.earlier);
    expect([...a.el.querySelectorAll('.move-earlier li > span')].map((x) => x.textContent)).toEqual(['Konu m5', 'Konu m2', 'Konu m1']);
    expect(a.server.requests).toEqual([]);
    a.q('[data-action="move-apply"]')?.focus();
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), words.done);
    expect(document.activeElement?.closest('.mail-list')).not.toBeNull();
    await a.until(() => a.server.requests.length === 1);
    expect(a.asked()).toEqual([operation(placeOf('F', 'm4'), add('F', S))]);
    await a.lists('m3');
    for (const id of ['m1', 'm2', 'm4', 'm5']) expect(await a.spot(id)).toEqual({ primary: false, folders: ['F'] });
    a.box.deliver(mail('m6', 6, S), mail('m7', 7));
    await act(async () => a.c.online());
    await a.lists('m7', 'm3');
    await a.until(() => a.server.requests.length === 1);
    expect(await a.spot('m6')).toEqual({ primary: false, folders: ['F'] });
    await a.press('[data-action="undo-move"]');
    await a.gone('.move-question');
    await a.notice(words.back);
    await a.lists('m7', 'm6', 'm5', 'm4', 'm3', 'm2', 'm1');
    expect(await a.key('z')).toBe(false);
    expect(a.server.folder('F')?.definition).toBe(JSON.stringify({ version: 1, senders: [], cards: [], except: { senders: [], rows: [] } }));
  }, TIMEOUT);

  it('2: a target that is not pinned: the earlier mail is in both; with the box ticked it leaves Primary, B is in the strip, and Undo takes the pin back too', async () => {
    const a = await start({ has: [make('F', 'Faturalar', false)], mails: five() });
    await a.open('m4');
    await a.move('fat');
    await a.says('Moved to Faturalar and out of Primary'); // P26.15, row 9: of this one message it is true
    await choose(a, 'senders');
    // P26.15, rows 1, 2, 4 and 5: the note and the result say where the mail is
    const note = () => text(a, '.move-pin p');
    expect(text(a, '.move-pin')).toBe("Faturalar isn't pinned: earlier and new mail also shows in Primary.Pin Faturalar");
    await a.press('[data-action="move-earlier"]');
    expect(note()).toBe("Faturalar isn't pinned: new mail also shows in Primary.");
    await a.press('[data-action="move-earlier"]');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `Mail from ${S} now goes to Faturalar. 3 earlier messages and new mail also show in Primary.`);
    expect(a.title()).toBe('Moved to Faturalar');
    await a.scanned();
    expect([await a.spot('m4'), await a.spot('m1')]).toEqual([{ primary: false, folders: ['F'] }, { primary: true, folders: ['F'] }]);
    await a.lists('m5', 'm3', 'm2', 'm1'); // the three of the text, and another sender
    await a.press('[data-action="undo-move"]');
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-action="move-pin"]');
    expect(note()).toBe('Once Faturalar is pinned, this mail leaves Primary.');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `4 messages moved. Mail from ${S} now goes to Faturalar.`);
    expect(a.title()).toBe('Moved to Faturalar and out of Primary');
    await a.shown('[data-strip="F"]');
    await a.lists('m3');
    expect(a.asked().at(-1)).toEqual(operation(placeOf('F', 'm4'), add('F', S), { pin: { folder: 'F' } }));
    await a.press('[data-action="undo-move"]');
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    await a.gone('[data-strip="F"]');
  }, TIMEOUT);

  it('P26.15, 6 and 15: from a pinned A for good into a folder that is not pinned; the number is what Primary shows then, and Undo brings all back', async () => {
    const a = await start({ has: [make('A', 'Aile', true, filterOf(S)), make('F', 'Faturalar', false)], mails: five() });
    await a.scanned();
    await a.lists('m3');
    await a.list('[data-user-folder="A"]');
    await a.open('m4');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await choose(a, 'senders');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `Mail from ${S} now goes to Faturalar, not Aile. 3 earlier messages and new mail also show in Primary.`);
    await a.scanned();
    for (const id of ['m1', 'm2', 'm5']) expect(await a.spot(id)).toEqual({ primary: true, folders: ['F'] });
    await a.press('[data-action="undo-move"]');
    await a.lists('m5', 'm4', 'm2', 'm1');
    await a.scanned();
    for (const id of ['m1', 'm2', 'm4', 'm5']) expect(await a.spot(id)).toEqual({ primary: false, folders: ['A'] });
  }, TIMEOUT);

  it('P26.15, 7: a pinned C lists the sender and keeps it: nothing about Primary in note and result', async () => {
    const a = await start({ has: [make('C', 'Ceviz', true, filterOf(S)), make('F', 'Faturalar', false)], mails: five(), at: '[data-view="all"]' });
    await a.scanned();
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    expect(text(a, '.move-pin')).toBe('Pin Faturalar');
    await a.press('[data-action="move-also"]');
    expect(text(a, '.move-pin')).toBe("Faturalar isn't pinned: earlier and new mail also shows in Primary.Pin Faturalar");
    await a.press('[data-action="move-also"]');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `Mail from ${S} now goes to Faturalar.`);
    expect(a.title()).toBe('Moved to Faturalar');
  }, TIMEOUT);

  it('P26.15, 7: with the box ticked the sender leaves C, and the number has the mail that was only there', async () => {
    const a = await start({ has: [make('C', 'Ceviz', true, filterOf(S)), make('F', 'Faturalar', false)], mails: five(), at: '[data-view="all"]' });
    await a.scanned();
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-action="move-also"]');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `Mail from ${S} now goes to Faturalar. 3 earlier messages and new mail also show in Primary.`);
    await a.scanned();
    for (const id of ['m1', 'm2', 'm5']) expect(await a.spot(id)).toEqual({ primary: true, folders: ['F'] });
  }, TIMEOUT);

  it.each([['en', '1 message was put in Primary by hand and stays there.', '1 message was put in another folder by hand and stays there.'],
    ['tr', "1 ileti elle Birincil'e konmuş, orada kalır.", '1 ileti elle başka klasöre konmuş, orada kalır.']] as const)('P26.15, 12: what was put by hand into Primary and into D stays, each with its line (%s)', async (language, primary, other) => {
    const a = await start({ language, has: [make('D', 'Defter'), make('F', 'Faturalar', false)], mails: five(), places: [['m1', 'primary'], ['m2', 'D']] });
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await reads(a, () => [...a.el.querySelectorAll('.move-earlier > p')].map((x) => x.textContent), [other, primary]);
  }, TIMEOUT);

  it('3: with eight pins the note has no box; when another device takes the eighth place first, the move counts and the panel says so', async () => {
    const seven = Array.from({ length: 7 }, (_, i) => make(`P${i}`));
    const late = "Faturalar wasn't pinned: 8 folders are pinned already. Its mail also shows in Primary.";
    const a = await start({ has: [...seven, make('F', 'Faturalar', false), make('Q', 'Son', false)], mails: five() });
    a.server.before = (r) => {
      if (r.what === 'operation' && a.server.folder('Q')?.pin_position === undefined) a.server.other({ kind: 'setting', folder: 'Q', set: { pinned: true } });
    };
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-action="move-pin"]');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `Mail from ${S} now goes to Faturalar.${late}`);
    expect(a.title()).toBe('Moved to Faturalar');
    expect(a.q('.shell-notices .mail-notice')).toBeNull(); // told once
    expect((await a.spot('m1'))?.folders).toEqual(['F']);
    await a.ends();
    await a.open('m3');
    await a.move('fat');
    await choose(a, 'senders');
    expect(text(a, '.move-pin')).toBe("Faturalar isn't pinned: earlier and new mail also shows in Primary.");
    expect(a.q('[data-action="move-pin"]')).toBeNull();
  }, TIMEOUT);

  it.each([['en', `Mail from ${S} now goes to Faturalar.Faturalar wasn't pinned: 8 folders are pinned already.`],
    ['tr', `${S} adresinden gelenler artık Faturalar klasörüne düşer.Faturalar sabitlenemedi: 8 yerin hepsi dolu.`]] as const)('P26.15, 7 and 13: the pin came too late and a pinned C keeps the sender: nothing about Primary (%s)', async (language, said) => {
    const six = Array.from({ length: 6 }, (_, i) => make(`P${i}`));
    const a = await start({ language, has: [...six, make('C', 'Ceviz', true, filterOf(S)), make('F', 'Faturalar', false), make('Q', 'Son', false)], mails: five(), at: '[data-view="all"]' });
    a.server.before = (r) => {
      if (r.what === 'operation' && a.server.folder('Q')?.pin_position === undefined) a.server.other({ kind: 'setting', folder: 'Q', set: { pinned: true } });
    };
    await a.scanned();
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-action="move-pin"]');
    await a.press('[data-action="move-apply"]');
    await a.until(() => /pinned:|sabitlenemedi/.test(result(a) ?? '')); // both sentences are there
    expect(result(a)).toBe(said);
  }, TIMEOUT);

  it('4b, 4d: from A, which lists the domain and holds one by hand: A gets the exception and lets that one go', async () => {
    const a = await start({ has: [make('A', 'Aile', true, JSON.stringify({ version: 1, senders: [{ kind: 'domain', value: 'firma.example' }], cards: [], except: { senders: [], rows: [] } })), F], mails: [...five(), mail('k', 6, 'mehmet@firma.example')], places: [['m1', 'A']] });
    await a.scanned();
    await a.list('[data-user-folder="A"]');
    await a.open('m4');
    await a.move('fat');
    await a.shown('.move-choices');
    expect(under(a, 'once')).toBe('The next ones keep coming to Aile');
    await choose(a, 'senders');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `Mail from ${S} now goes to Faturalar. Others at firma.example stay in Aile.`);
    await a.until(() => a.asked().length === 2);
    expect(a.asked()[1]).toEqual(operation(placeOf('F', 'm4'), add('F', S), close('A', S, ['m1'])));
    await a.lists('k');
    for (const id of ['m1', 'm2', 'm5']) expect((await a.spot(id))?.folders).toEqual(['F']);
  }, TIMEOUT);

  it('5: from A to Primary the only lasting choice is "not anymore"', async () => {
    const a = await start({ has: [make('A', 'Aile', true, filterOf(S)), F], mails: five() });
    await a.scanned();
    await a.list('[data-user-folder="A"]');
    await a.open('m4');
    await a.move('prim');
    await a.shown('.move-choices');
    expect([...a.el.querySelectorAll('.move-option b')].map((x) => x.textContent)).toEqual(['Only this message', "Don't put this sender in Aile anymore"]);
    await choose(a, 'senders');
    expect(button(a)).toBe('Done');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `Mail from ${S} won't go to Aile anymore.`);
    await a.lists();
    for (const id of ['m1', 'm4']) expect(await a.spot(id)).toEqual({ primary: true, folders: [] });
  }, TIMEOUT);

  it('7: from All Inbox nothing leaves C by itself; the box takes the sender out of there', async () => {
    const a = await start({ has: [make('C', 'Ceviz', true, filterOf(S)), F], mails: five(), at: '[data-view="all"]' });
    await a.scanned();
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    expect(text(a, '.move-also')).toBe('This sender also goes to Ceviz.Take it out of there');
    await a.press('[data-action="move-also"]');
    await a.press('[data-action="move-apply"]');
    await a.until(() => a.asked().length === 1);
    expect(a.asked()).toEqual([operation(placeOf('F', 'm4'), add('F', S), close('C', S))]);
  }, TIMEOUT);

  it('8: only new mail, answered 40 s after the move: it counts from the move on, so what came in between goes along', async () => {
    const a = await start({ has: [F], mails: five() });
    await a.open('m4');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-20T10:00:00.700Z') });
    await a.move('fat');
    await choose(a, 'senders');
    vi.setSystemTime(Date.parse('2026-12-20T10:00:40Z'));
    a.box.deliver(mail('m6', 60, S, { receivedAt: '2026-12-20T10:00:20Z' }));
    await act(async () => a.c.online());
    await a.shown(row('m6'));
    await a.press('[data-action="move-earlier"]');
    expect([button(a), a.q('.move-earlier li')]).toEqual(['Add to filter', null]);
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), 'Only new mail goes to Faturalar. Earlier mail stayed where it was.');
    vi.useRealTimers();
    await a.until(() => a.asked().length === 1);
    expect(a.asked()).toEqual([operation(placeOf('F', 'm4'), add('F', S, { after: '2026-12-20T10:00:00Z' }))]);
    await a.lists('m5', 'm3', 'm2', 'm1');
    expect((await a.spot('m6'))?.folders).toEqual(['F']);
  }, TIMEOUT);

  it('10, 11: a public domain is no choice and the panel says why; a sender the folder has already is not asked about', async () => {
    const a = await start({ has: [F, make('G', 'Gezi', true, filterOf(CAN))], mails: [mail('m1', 1), mail('m2', 2, 'a@GMAIL.com')] });
    await a.open('m2');
    await a.move('fat');
    await a.shown('.move-choices');
    expect(a.el.querySelectorAll('.move-question input[type="radio"]')).toHaveLength(2);
    expect(text(a, '.move-option-note')).toBe("gmail.com is a public mail service, so it can't be chosen as a whole.");
    await a.scanned();
    await a.list('[data-user-folder="G"]');
    await a.open('m1');
    await a.move('fat');
    await a.shown('.move-choices');
    await a.move('gezi').catch(() => undefined);
    await a.list('[data-view="all"]');
    await a.open('m1');
    await a.move('gezi');
    await a.says('Moved to Gezi');
    expect([a.q('.move-choices'), a.q('[data-action="move-apply"]'), a.q('[data-action="undo-move"]') !== null]).toEqual([null, null, true]);
  }, TIMEOUT);

  it('11: a message from another address of the user is not asked about', async () => {
    const mine = 'deniz.takma@kendi.example';
    const a = await start({ has: [F], mails: [mail('m1', 1), mail('m2', 2, mine)] });
    a.net.routes?.push({ method: 'GET', path: /^\/v1\/accounts\/[^/]+\/sender-addresses/, answer: () => ({ declarable: true, addresses: [
      { address: 'deniz@kendi.example', source: 'account', status: 'verified', usable: true }, { address: mine, source: 'declared', status: 'verified', usable: true }] }) });
    await a.open('m1');
    await a.move('fat');
    await a.shown('.move-choices');
    await a.open('m2');
    await a.move('fat');
    await a.sees('it is still asked', () => a.q('.move-question-card')?.textContent?.includes('Kişi m2') === true && a.q('.move-choices') === null);
  }, TIMEOUT);

  it('12, 13: while headers arrive every number is "at least"; one message alone names no plural', async () => {
    const a = await start({ has: [F], mails: [mail('m1', 1), mail('m2', 2, S)] });
    await a.open('m2');
    await a.move('fat');
    await reads(a, () => under(a, 'senders'), `${S} · 1 message, this one included`);
    await choose(a, 'senders');
    expect([button(a), text(a, '.move-earlier .check-row')]).toEqual(['Add to filter', 'Also apply to earlier mail']);
    await a.key('z');
    await a.lists('m2', 'm1');
    // one more whose headers are on their way
    a.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: () => new Promise(() => undefined) });
    a.box.deliver(mail('m3', 3, S));
    await act(async () => a.c.online());
    await a.shown(row('m3'));
    await a.open('m2');
    await a.move('fat');
    await reads(a, () => under(a, 'senders'), `${S} · at least 1 message, this one included`);
    await choose(a, 'senders');
    expect(button(a)).toBe('Add to filter and move at least 1 message');
  }, TIMEOUT);

  it('14, 15: of three senders two stay ticked, and label, sum and button follow; none ticked: the button is off and says why', async () => {
    const a = await start({ has: [F], mails: [mail('m1', 1, S), mail('m2', 2, S), mail('m3', 3), mail('m4', 4, 'zeynep@posta.example'), mail('m5', 5, 'zeynep@posta.example')] });
    for (const id of ['m2', 'm3', 'm5']) await a.press(`[data-select="${id}"]`);
    await a.move('fat');
    await a.says('3 messages moved to Faturalar');
    await a.shown('.move-choices');
    expect(a.q(radio('once'))?.closest('label')?.querySelector('b')?.textContent).toBe('Only these 3 messages');
    const label = () => a.q(radio('senders'))?.closest('label')?.querySelector('b')?.textContent;
    expect(label()).toBe('Everything from these 3 senders');
    await choose(a, 'senders');
    await reads(a, () => button(a), 'Add to filter and move 5 messages');
    expect([...a.el.querySelectorAll('.move-sender')].map((x) => x.textContent)).toEqual(['Kişi m5zeynep@posta.example2 messages', `Kişi m3${CAN}1 message`, `Kişi m2${S}2 messages`]);
    await a.press(`[data-sender="${S}"]`);
    expect([label(), under(a, 'senders'), button(a)]).toEqual(['Everything from 2 chosen senders', '3 messages', 'Add to filter and move 3 messages']);
    for (const s of [CAN, 'zeynep@posta.example']) await a.press(`[data-sender="${s}"]`);
    const apply = a.q('[data-action="move-apply"]');
    expect([apply?.getAttribute('aria-disabled'), document.getElementById(apply?.getAttribute('aria-describedby') ?? '')?.textContent]).toEqual(['true', 'Choose at least one sender.']);
    await a.press('[data-action="move-apply"]');
    expect([result(a), a.server.requests]).toEqual(['', []]);
    for (const s of [CAN, 'zeynep@posta.example']) await a.press(`[data-sender="${s}"]`);
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), '3 messages moved. Mail from these 2 senders now goes to Faturalar.');
    await a.lists('m1');
    expect((await a.spot('m2'))?.folders).toEqual(['F']);
    await a.press('[data-action="undo-move"]');
    await a.notice('Undone. 4 messages are back where they were.');
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
  }, TIMEOUT);

  it.each([['one open message', ['m2']], ['three ticked ones', ['m2', 'm3', 'm5']]])('moved before their headers were there (%s): the question comes with the headers, once they all are', async (_, ids) => {
    const answers: (() => void)[] = [];
    const a = await start({ has: [F], mails: [mail('m1', 1, S), mail('m2', 2, S), mail('m3', 3), mail('m4', 4, 'zeynep@posta.example'), mail('m5', 5, 'zeynep@posta.example')], prepare: (net) => net.routes?.unshift({
      method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: (s) => new Promise((res) => { answers.push(() => res(a.box.envelopes(s))); }),
    }) });
    if (ids.length === 1) await a.open('m2');
    else for (const id of ids) await a.press(`[data-select="${id}"]`);
    await a.move('fat');
    await a.says(ids.length === 1 ? 'Moved to Faturalar' : '3 messages moved to Faturalar');
    await a.settle();
    expect(a.q('.move-choices')).toBeNull(); // whose mail it is, nobody knows yet
    await act(async () => answers.splice(0).forEach((go) => go()));
    await a.shown('.move-choices');
    expect(a.q(radio('senders'))?.closest('label')?.querySelector('b')?.textContent).toBe(ids.length === 1 ? 'Everything from this sender' : 'Everything from these 3 senders');
    expect(a.q('.move-question-card')?.textContent).toContain(ids.length === 1 ? 'Kişi m2' : '3 messages from 3 senders');
  }, TIMEOUT);

  it('a question that comes 8 s after the move, with the headers, has its own 10 s', async () => {
    const answers: (() => void)[] = [];
    const a = await start({ has: [F], mails: five(), prepare: (net) => net.routes?.unshift({
      method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: (s) => new Promise((res) => { answers.push(() => res(a.box.envelopes(s))); }),
    }) });
    await a.open('m4');
    leavingOnTime();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 2000 && !done(); i++) await act(() => new Promise<void>((res) => { setImmediate(res); }));
    };
    const e = (key: string) => act(async () => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, code: key === 'v' ? 'KeyV' : '', bubbles: true, cancelable: true })));
    await e('v');
    await until(() => a.q('.menu-search input') !== null);
    await a.type('.menu-search input', 'fat');
    await e('Enter');
    await until(() => a.title() !== null);
    await pass(8000);
    expect([a.title(), a.q('.move-choices')]).toEqual(['Moved to Faturalar', null]);
    answers.splice(0).forEach((go) => go());
    for (let i = 0; i < 20 && a.q('.move-choices') === null; i++) { await pass(50); await until(() => a.q('.move-choices') !== null); }
    expect(a.q('.move-choices')).not.toBeNull();
    await pass(8500);
    expect(a.q('.move-choices')).not.toBeNull();
    await pass(1600);
    expect(a.q('.move-question')).toBeNull();
  }, TIMEOUT);

  it('19: once a lasting choice was selected the panel waits, also after going back; then Done sends the move alone', async () => {
    const a = await start({ has: [F], mails: five() });
    await a.open('m4');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    await a.move('fat');
    leavingOnTime();
    await choose(a, 'senders');
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await pass(300_000);
    expect(a.q('.move-question')).not.toBeNull();
    await choose(a, 'once');
    await pass(60_000);
    expect(button(a)).toBe('Done');
    expect(a.server.requests).toEqual([]);
    await a.press('[data-action="move-apply"]');
    await a.gone('.move-question');
    vi.useRealTimers();
    await a.until(() => a.server.requests.length === 1);
    expect(a.asked()).toEqual([placed('F', 'm4')]);
  }, TIMEOUT);

  it('the result leaves after 10 s, and Z still takes everything back', async () => {
    const a = await start({ has: [F], mails: five() });
    await a.open('m4');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    await a.move('fat');
    await choose(a, 'senders');
    leavingOnTime();
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `4 messages moved. Mail from ${S} now goes to Faturalar.`);
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    await a.gone('.move-question');
    vi.useRealTimers();
    await a.until(() => a.server.requests.length === 1);
    expect(await a.key('z')).toBe(true);
    await a.notice('Undone. 4 messages are back where they were.');
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
  }, TIMEOUT);

  it('21: another device deleted the folder: the button moves nothing, the message is back, and the notice says why', async () => {
    const a = await start({ has: [F, make('G', 'Gezi')], mails: five() });
    a.server.before = (r) => {
      if (r.what === 'operation' && a.server.folder('F')) a.server.other({ kind: 'delete', folder: 'F' });
    };
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-action="move-apply"]');
    await a.notice('Faturalar was deleted on another device. The message is back where it was.');
    await a.gone('.move-question');
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    expect(await a.key('z')).toBe(false);
  }, TIMEOUT);

  it('22: Undo from the result offline: all is back at once and nothing was sent', async () => {
    const a = await start({ has: [F], mails: five() });
    a.net.online = false;
    a.server.online = false;
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `4 messages moved. Mail from ${S} now goes to Faturalar.`);
    await a.lists('m3');
    await a.press('[data-action="undo-move"]');
    await a.notice('Undone. 4 messages are back where they were.');
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    a.net.online = true;
    a.server.online = true;
    await act(async () => a.c.online());
    await a.settle();
    expect(sendersOf(a.server.folder('F')?.definition)).toEqual([]);
  }, TIMEOUT);

  it('23: one of them went to C on another device meanwhile: it stays there, and the Undo says so', async () => {
    const a = await start({ has: [F, make('C', 'Ceviz')], mails: five() });
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-action="move-apply"]');
    await a.until(() => a.server.requests.length === 1);
    await a.shown('.move-question-after');
    // what another screen of this device does is no action of this panel
    await a.call('enqueueFolderOp', { kind: 'operation', changes: [{ place: { messages: ['m1'], to: 'C' } }] });
    await a.press('[data-action="undo-move"]');
    await a.notice('Filter change undone. 1 message you moved later stays where it is.');
    expect([(await a.spot('m1'))?.folders, (await a.spot('m2'))?.primary]).toEqual([['C'], true]);
  }, TIMEOUT);

  it('24: the palette puts the focus on the chosen button, Enter answers, and the focus is on the list', async () => {
    const a = await start({ has: [F], mails: five() });
    const command = async () => {
      await a.key('k', { ctrlKey: true });
      await a.shown('.command-palette input');
      await a.type('.command-palette input', 'permanent');
    };
    await a.open('m4');
    await command();
    expect(a.q('.command-palette [role="option"]')?.textContent ?? '').not.toContain('Make this move permanent');
    await a.key('Escape');
    await a.move('fat');
    await a.shown('.move-choices');
    await command();
    await a.key('Enter');
    expect(document.activeElement).toBe(a.q(radio('once')));
    await a.press(radio('senders'));
    a.q(radio('senders'))?.focus();
    await a.key('Enter');
    await reads(a, () => result(a), `4 messages moved. Mail from ${S} now goes to Faturalar.`);
    expect(document.activeElement?.closest('.mail-list')).not.toBeNull();
  }, TIMEOUT);

  it('something else let the move go before the answer: the answer is sent after it, and one Undo takes back both', async () => {
    const a = await start({ has: [F, make('G', 'Gezi', false)], mails: five() });
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-pin="G"]');
    await a.until(() => a.server.requests.length === 2);
    await a.press('[data-action="move-apply"]');
    await reads(a, () => result(a), `4 messages moved. Mail from ${S} now goes to Faturalar.`);
    await a.until(() => a.server.requests.length === 3);
    expect(a.asked().filter(([what]) => what === 'operation')).toEqual([placed('F', 'm4'), operation(add('F', S))]);
    await a.lists('m3');
    await a.press('[data-action="undo-move"]');
    await a.notice('Undone. 4 messages are back where they were.');
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    await a.until(() => a.server.requests.length === 5);
    expect([sendersOf(a.server.folder('F')?.definition), a.server.folder('G')?.pin_position]).toEqual([[], 2]);
  }, TIMEOUT);

  it('the store cannot be read when the button is pressed: the move goes out alone at once, the notice says so, and Z takes it back', async () => {
    const a = await start({ has: [F], mails: five() });
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await reads(a, () => button(a), 'Add to filter and move 4 messages');
    const real = a.call;
    vi.spyOn(a.store as unknown as MailStoreCaller, 'call').mockImplementation(((method: string, ...args: unknown[]) =>
      (method === 'senderMail' ? Promise.reject(new Error('disk I/O error')) : (real as (...x: unknown[]) => Promise<unknown>)(method, ...args))) as never);
    await a.press('[data-action="move-apply"]');
    await a.gone('.move-question');
    await a.notice('The change to the folder Faturalar was not saved. Only the move itself was made.');
    await a.until(() => a.server.requests.length === 1);
    expect(a.asked()).toEqual([placed('F', 'm4')]);
    await a.lists('m5', 'm3', 'm2', 'm1');
    expect(await a.key('z')).toBe(true);
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    await a.until(() => a.server.requests.length === 2);
    expect(await a.spot('m4')).toEqual({ primary: true, folders: [] });
  }, TIMEOUT);

  it('"Open filter" opens the editor of the folder with the new sender in it', async () => {
    const a = await start({ has: [F], mails: five() });
    await a.open('m4');
    await a.move('fat');
    await choose(a, 'senders');
    await a.press('[data-action="move-apply"]');
    await a.shown('[data-action="move-filter"]');
    await a.press('[data-action="move-filter"]');
    await a.shown('.folder-editor');
    await a.sees('the sender is not in the filter', () => text(a, '.folder-editor')?.includes(S) === true);
  }, TIMEOUT);
});

describe('a hidden page sends the held move (P26.21)', () => {
  const hide = (hidden: boolean) => act(async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const leave = () => act(async () => void window.dispatchEvent(new Event('pagehide')));
  const five = () => [mail('m1', 1, S), mail('m2', 2, S), mail('m3', 3), mail('m4', 4, S), mail('m5', 5, S)];

  it.each([['hidden', () => hide(true)], ['closed', leave]])('11: the page is %s: the move is on its way, and the panel stands when it is back', async (_, go) => {
    const a = await start({ has: [F] });
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    const at = performance.now();
    await go();
    await a.until(() => a.server.requests.length > 0);
    expect(performance.now() - at).toBeLessThan(5000);
    expect(a.asked()).toEqual([placed('F', 'm2')]);
    await hide(false);
    await a.says('Moved to Faturalar');
    // 14: its end sends nothing more, and neither does the next time
    await a.ends();
    await hide(true);
    await a.settle();
    expect(a.asked()).toHaveLength(1);
  }, TIMEOUT);

  it('11: hidden while the device still writes the move down: it goes out as soon as it is there', async () => {
    let go: () => void = () => undefined;
    const gate = new Promise<void>((res) => { go = res; });
    const a = await start({ has: [F], store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: async (...args: unknown[]) => {
        if (args[0] === 'enqueueFolderOp' && args[3] === true) await gate;
        return call(...args);
      } });
    } });
    await a.open('m2');
    await a.move('fat');
    await hide(true);
    expect(a.asked()).toEqual([]);
    const at = performance.now();
    await act(async () => go());
    await a.says('Moved to Faturalar');
    await a.until(() => a.server.requests.length > 0);
    expect(performance.now() - at).toBeLessThan(5000);
    expect(a.asked()).toEqual([placed('F', 'm2')]);
  }, TIMEOUT);

  it('12: a lasting answer after that is an operation of its own, and one Undo takes back both', async () => {
    const a = await start({ has: [F], mails: five() });
    await a.open('m4');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await hide(true);
    await a.until(() => a.server.requests.length === 1);
    await hide(false);
    await a.press('.move-question input[type="radio"][value="senders"]');
    await a.press('[data-action="move-apply"]');
    await a.until(() => a.server.requests.length === 2);
    expect(a.asked()[0]).toEqual(placed('F', 'm4'));
    expect(sendersOf(a.server.folder('F')?.definition)).toEqual([S]);
    await a.lists('m3');
    await a.press('[data-action="undo-move"]');
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    await a.until(() => a.server.requests.length === 4);
    expect([sendersOf(a.server.folder('F')?.definition), a.server.state.placements.get('m4')]).toEqual([[], undefined]);
  }, TIMEOUT);

  it('13: hidden without a connection and closed: the next start sends it, once', async () => {
    const a = await start({ has: [F] });
    a.net.online = false;
    a.server.online = false;
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await hide(true);
    await a.settle();
    await unmount();
    expect(a.asked()).toEqual([]);
    a.net.online = true;
    a.server.online = true;
    const b = await signedIn(a.store, a.seen, a.net, a.c);
    await b.until(() => a.server.requests.length > 0);
    await b.settle();
    expect(a.asked()).toEqual([placed('F', 'm2')]);
  }, TIMEOUT);

  it('14: ended or taken back before, a hidden page sends nothing more', async () => {
    const a = await start({ has: [F] });
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    expect(await a.key('z')).toBe(true);
    await a.lists('m3', 'm2', 'm1');
    await hide(true);
    await a.settle();
    expect(a.asked()).toEqual([]);
    await hide(false);
    await a.open('m2');
    await a.move('fat');
    await a.says('Moved to Faturalar');
    await a.ends();
    await a.until(() => a.server.requests.length === 1);
    await hide(true);
    await a.settle();
    expect(a.asked()).toEqual([placed('F', 'm2')]);
  }, TIMEOUT);
});

// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P26.08 through the real <App/> (docs/development/folders/p26-primary-strip-drag.md, rows 1, 2, 4–6, 9–12, 14, 16–20): rows are dragged onto
// folders with the mouse, and folders and pins among themselves. P26.14 (p26-walkthrough-fixes.md, rows 1–6): the card names the real target. jsdom has no layout: what lies under the pointer is said by the test
// (`under`); the real mouse is in e2e/folders-support.ts (rows 7, 8, 13, 15), the recogniser in gestures.test.ts.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, ACC2, ACC3, type Mail, type Net, type SignInOptions, cleanUpApps, mailbox, openApp, settle } from './app-support';
import { FakeFolderServer, folderRoutes, operation, place } from './folder-support';
import { folder } from './store-support';

const renders = vi.hoisted(() => ({ tree: 0, reader: 0, workspace: 0, rows: 0 }));
vi.mock('../src/features/mail/MailboxTree', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/features/mail/MailboxTree')>();
  return { ...m, MailboxTree: (p: Parameters<typeof m.MailboxTree>[0]) => (renders.tree++, m.MailboxTree(p)) };
});
vi.mock('../src/features/mail/MessageReader', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/features/mail/MessageReader')>();
  return { ...m, MessageReader: (p: Parameters<typeof m.MessageReader>[0]) => (renders.reader++, m.MessageReader(p)) };
});
vi.mock('../src/features/mail/InboxRow', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/features/mail/InboxRow')>();
  return { ...m, InboxRowView: (p: Parameters<typeof m.InboxRowView>[0]) => (renders.rows++, m.InboxRowView(p)) };
});
vi.mock('../src/features/folders/useFolderMoves', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/features/folders/useFolderMoves')>();
  return { ...m, useFolderMoves: (o: Parameters<typeof m.useFolderMoves>[0]) => (renders.workspace++, m.useFolderMoves(o)) };
});

cleanUpApps();
let under: Element | null = null;
beforeEach(() => {
  under = null;
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => under });
});
afterEach(() => act(settle));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const TIMEOUT = 40_000;
const mail = (id: string, minute: number, over: Partial<Mail> = {}): Mail =>
  ({ id, receivedAt: new Date(Date.parse('2026-12-20T09:00:00Z') + minute * 60_000).toISOString(), folders: ['in'], from: { name: `Kişi ${id}`, address: `${id}@firma.example` }, subject: `Konu ${id}`, seen: true, ...over });
const make = (id: string, name = id, pinned = true): FolderOp => ({ kind: 'create', folder: id, name, ...(pinned ? { pinned } : {}) });
const row = (id: string) => `.mail-list .inbox-row[data-message-id="${id}"]`;
const inTree = (id: string) => `.folder-row > [data-user-folder="${id}"]`;
const inStrip = (id: string) => `.folder-strip [data-strip="${id}"]`;
const view = (name: string) => `.tree-item[data-view="${name}"]`;
const CARD = '.drag-card';
const F = make('F', 'Faturalar');

interface Options extends SignInOptions { has?: FolderOp[]; mails?: Mail[]; places?: [string, string][]; three?: boolean; projects?: boolean; at?: string; account?: ReturnType<typeof folder>[] }
async function start(o: Options = {}) {
  vi.stubGlobal('innerWidth', 1440);
  const net: Net = { online: true, accounts: o.three ? [ACC, ACC2, ACC3] : [ACC], features: ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  folderRoutes(net, server);
  mailbox(net, ACC, {
    folders: [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), folder('ju', 'Spam', 'junk'), folder('tr', 'Çöp', 'trash'), folder('dr', 'Drafts', 'drafts'), { ...folder('pr', 'Projeler'), path: ['Projeler'] }, ...(o.account ?? [])],
    mails: o.mails ?? [mail('m1', 1), mail('m2', 2), mail('m3', 3), mail('m4', 4)],
  });
  if (o.three) for (const [id, n] of [[ACC2, 2], [ACC3, 3]] as const) mailbox(net, id, { folders: [folder(`in${n}`, 'INBOX', 'inbox'), folder(`ar${n}`, 'Archive', 'archive'), folder(`tr${n}`, 'Trash', 'trash'), ...(o.projects && n === 2 ? [{ ...folder('pr2', 'Projeler'), path: ['Projeler'] }] : [])], mails: [mail(`n${n}`, 10 + n, { folders: [`in${n}`] })] });
  const b = await openApp(net, o);
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => b.el.querySelector<T>(selector);
  let holder: Element = b.el;
  const pointer = (type: string, on: Element, x: number, y: number, over: PointerEventInit = {}) =>
    on.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y, ...over }));
  const find = (selector: string) => {
    const x = q(selector);
    if (!x) throw new Error(`no ${selector}`);
    return x;
  };
  const a = {
    ...b, net, server, q,
    call: (b.store as unknown as MailStoreCaller).call.bind(b.store) as MailStoreCaller['call'],
    async is(what: string, is: () => unknown, expected: unknown) {
      await b.until(() => JSON.stringify(is()) === JSON.stringify(expected));
      expect(is(), what).toEqual(expected);
    },
    shown: (s: string) => a.is(s, () => q(s) !== null, true),
    gone: (s: string) => a.is(s, () => q(s) === null, true),
    rows: () => [...b.el.querySelectorAll<HTMLElement>('.mail-list .inbox-row')].map((x) => x.dataset['messageId']),
    lists: (...ids: string[]) => a.is('rows', a.rows, ids),
    ticked: () => [...b.el.querySelectorAll<HTMLElement>('[data-select]:checked')].map((x) => x.dataset['select']),
    async tick(...ids: string[]) { for (const id of ids) await b.press(`[data-select="${id}"]`); },
    dragging: () => [...b.el.querySelectorAll('[data-dragged] .inbox-row')].map((x) => (x as HTMLElement).dataset['messageId']),
    async key(key: string) {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
      await b.settle();
    },
    /** Presses and pulls it 40 px away; the list then has the pointer. */
    async grab(selector: string, px = 40, over: PointerEventInit = {}) {
      const x = find(selector);
      holder = x.closest('.mail-list, [data-section="folders"], .folder-strip') ?? x;
      await act(async () => {
        x.focus();
        pointer('pointerdown', x, 100, 100, over);
        pointer('pointermove', holder, 100 + px, 100, over);
      });
      await b.settle();
    },
    /** Moves over an element, or over nothing; `before`: to its first half. */
    async over(selector: string | null, before = false) {
      under = selector === null ? null : find(selector);
      await act(async () => {
        pointer('pointermove', holder, before ? -1 : 300, before ? -1 : 300);
        await new Promise((res) => requestAnimationFrame(res));
      });
    },
    /** Lets go where the pointer is; the browser sends the click to what holds the pointer. */
    async release(before = false, on: Element = holder) {
      await act(async () => {
        pointer('pointerup', holder, before ? -1 : 300, before ? -1 : 300);
        on.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      });
      await b.settle();
    },
    async drop(selector: string | null, before = false) {
      await a.over(selector, before);
      await a.release(before);
    },
    pointer: (type: string, over: PointerEventInit = {}) => act(async () => void pointer(type, holder, 300, 300, over)),
    title: () => q('.move-question-title')?.textContent ?? null,
    says: (text: string | null) => a.is('title', a.title, text),
    notice: (text: string) => a.is('notice', () => q('.shell-notices .mail-notice-text')?.textContent, text),
    async spot(id: string) { return (await a.call('mailSpots', [id]))[id]; },
    asked: () => server.requests.map((r) => [r.what, r.body]),
    real: () => b.seen.filter((s) => s.method === 'POST' && s.path.startsWith('/v1/actions')).map((s) => s.body as { action: string; message_ids: string[] }),
    /** Nothing came of it: no card, no panel, no notice, no request. */
    async nothing() {
      expect([q(CARD), document.documentElement.dataset['dragging'], a.title(), q('.shell-notices .mail-notice-text')?.textContent ?? null, a.asked(), a.real()]).toEqual([null, undefined, null, null, [], []]);
      expect(await a.call('listFolderOps')).toEqual([]);
    },
    tree: () => [...b.el.querySelectorAll<HTMLElement>('.folder-row > [data-user-folder]')].map((x) => x.dataset['userFolder']),
    strip: () => [...b.el.querySelectorAll<HTMLElement>('.folder-strip [data-strip]')].map((x) => x.dataset['strip']),
    lines: () => [...b.el.querySelectorAll<HTMLElement>('[data-line]')].map((x) => [x.dataset['sortId'], x.dataset['line']]),
  };
  if ((o.has ?? []).length > 0) await a.shown('[data-section="folders"] .folder-row');
  // only once this device knows the folder: before, the move is refused
  for (const [id, to] of o.places ?? []) expect(await a.call('enqueueFolderOp', operation(place(to, id)))).toMatchObject({ notPinned: [] });
  if ((o.places ?? []).length > 0) await act(async () => b.c.online());
  await a.shown('[data-action="compose"]');
  if (o.at) {
    await a.shown(o.at);
    await b.press(o.at);
    await b.settle();
  }
  await a.shown('.mail-list .inbox-row');
  await a.gone('.mail-list .inbox-row[data-loading]');
  await b.settle();
  return a;
}
const placed = (to: string, ...messages: string[]) => ({ changes: [{ place: { messages, to } }] });

describe('dragging messages (P26.08 a)', () => {
  it('1: an unticked row while two others are ticked: only that row moves, the two stay ticked', async () => {
    const a = await start({ has: [F] });
    await a.lists('m4', 'm3', 'm2', 'm1');
    await a.tick('m1', 'm4');
    await a.grab(row('m2'));
    expect(a.dragging()).toEqual(['m2']);
    expect(a.q(CARD)?.textContent).toContain('Konu m2');
    await a.over(inTree('F'));
    expect(a.q(inTree('F'))?.dataset['drop']).toBe('over');
    expect([a.q(`${inTree('F')} .tree-name`)?.textContent, a.q('.drag-card-note')?.textContent]).toEqual(['Faturalar', 'Drop in Faturalar']); // P26.14: the sentence is on the card only
    expect(a.q(inStrip('F'))?.dataset['drop']).toBe('on'); // the same folder, but not under the pointer
    await a.release();
    await a.lists('m4', 'm3', 'm1');
    expect(a.ticked()).toEqual(['m4', 'm1']);
    await a.says('Moved to Faturalar');
    expect((await a.spot('m2'))?.folders).toEqual(['F']);
    expect([a.q(CARD), a.dragging(), a.q('[data-drop]')]).toEqual([null, [], null]);
    expect(document.activeElement?.closest('.mail-list')).not.toBeNull();
    expect(a.real()).toEqual([]);
  }, TIMEOUT);

  it.each([['en', '4 messages', 'Drop in Faturalar'], ['tr', '4 ileti', 'Faturalar klasörüne bırak']])('2: four ticked rows, one of them dragged onto the strip: "4 messages", one operation, one Undo (%s)', async (language, count, drop) => {
    const a = await start({ language, has: [F] });
    await a.tick('m1', 'm2', 'm3', 'm4');
    await a.grab(row('m3'));
    expect(a.q('.drag-card-name')?.textContent).toBe(count);
    expect(a.dragging()).toEqual(['m4', 'm3', 'm2', 'm1']);
    await a.over(inStrip('F'));
    expect(a.q('.drag-card-note')?.textContent).toBe(drop);
    expect(a.q(`${inStrip('F')} .strip-name`)?.textContent).toBe('Faturalar'); // no item changes its width
    await a.release();
    await a.lists();
    expect(await a.call('listFolderOps')).toMatchObject([{ state: 'held', op: placed('F', 'm4', 'm3', 'm2', 'm1') }]);
    await a.press('[data-action="undo-move"]');
    await a.lists('m4', 'm3', 'm2', 'm1');
    expect(a.asked()).toEqual([]);
  }, TIMEOUT);

  it('3 and 4: after 3 px the click opens the message; the click after a drag opens nothing, and the next one does', async () => {
    const a = await start({ has: [F] });
    await a.grab(row('m2'));
    await a.over(row('m1'));
    await a.release(false, a.q(row('m1')) ?? undefined);
    expect(a.q('.reader-message')).toBeNull();
    await a.nothing();
    await a.grab(row('m1'), 3);
    expect(a.q(CARD)).toBeNull();
    await a.release(false, a.q(row('m1')) ?? undefined);
    await a.shown('.reader-message[data-message-id="m1"]');
  }, TIMEOUT);

  it('5: Escape ends the drag and keeps the three ticks; the next Escape clears them; what is let go then does nothing', async () => {
    const a = await start({ has: [F] });
    await a.tick('m1', 'm2', 'm3');
    await a.grab(row('m2'));
    await a.over(inTree('F'));
    await a.key('Escape');
    expect([a.q(CARD), a.ticked()]).toEqual([null, ['m3', 'm2', 'm1']]);
    await a.drop(inTree('F'));
    await a.nothing();
    await a.key('Escape');
    expect(a.ticked()).toEqual([]);
  }, TIMEOUT);

  it.each<[string, (a: Awaited<ReturnType<typeof start>>) => Promise<unknown>]>([
    ['the window loses the focus', () => act(async () => void window.dispatchEvent(new Event('blur')))],
    ['the pointer is taken away', (a) => a.pointer('lostpointercapture')],
    ['the pointer is cancelled', (a) => a.pointer('pointercancel')],
    ['the right button', (a) => a.pointer('pointermove', { button: 2, buttons: 3 })],
    ['a dialog opens', () => act(async () => {
      const dialog = document.createElement('div');
      dialog.setAttribute('aria-modal', 'true');
      document.body.append(dialog);
      await new Promise((res) => setTimeout(res, 20));
      dialog.remove();
    })],
  ])('6: %s: cancelled, no card stays', async (_, happens) => {
    const a = await start({ has: [F] });
    await a.grab(row('m2'));
    await a.over(inTree('F'));
    expect(a.q(CARD)).not.toBeNull();
    await happens(a);
    expect(a.q(CARD)).toBeNull();
    await a.drop(inTree('F'));
    await a.nothing();
  }, TIMEOUT);

  it('no key is a command while something is dragged', async () => {
    const a = await start({ has: [F] });
    await a.tick('m1');
    await a.grab(row('m2'));
    await a.key('e');
    await a.key('1');
    await a.lists('m4', 'm3', 'm2', 'm1');
    await a.drop(null);
    await a.nothing();
  }, TIMEOUT);

  it('9: a dragged message is gone meanwhile: the others move, and nothing is said of it', async () => {
    const a = await start({ has: [F] });
    await a.tick('m1', 'm2');
    await a.grab(row('m1'));
    await a.call('removeMessages', ['m2']);
    await a.drop(inTree('F'));
    await a.says('Moved to Faturalar');
    expect(await a.call('listFolderOps')).toMatchObject([{ op: placed('F', 'm1') }]);
    expect(a.q('.shell-notices .mail-notice-text')).toBeNull();
  }, TIMEOUT);

  it.each([
    ['ju', 'junk', inTree('F'), 'Move it out of Spam first.'],
    ['ar', 'archive', view('primary'), 'This message is archived.'],
  ])('10: from %s: the target is dim with its reason, and the drop does nothing', async (at, list, target, reason) => {
    const a = await start({ has: [F], mails: [mail('x', 1, { folders: [at] }), mail('m2', 2)], at: view(list) });
    await a.grab(row('x'));
    await a.over(target);
    expect([a.q(target)?.dataset['drop'], a.q('.drag-card-note')?.textContent]).toEqual(['off', reason]);
    await a.release();
    await a.nothing();
    await a.lists('x');
  }, TIMEOUT);

  it('11: the open folder, Primary from Primary, the rows, the reader, and lists that are no target: nothing, no notice', async () => {
    const a = await start({ has: [F], places: [['m1', 'F']] });
    for (const at of [view('primary'), inStrip('primary'), view('all'), view('starred'), view('sent'), '[data-library="drafts"]', row('m3'), '.mail-detail', '.account-row', null]) {
      await a.grab(row('m2'));
      await a.over(at);
      expect([at, a.q('.drag-card-note'), a.el.querySelector('[data-drop="over"]')]).toEqual([at, null, null]);
      await a.release();
    }
    await a.press(inTree('F'));
    await a.lists('m1');
    const before = (await a.call('listFolderOps')).length;
    await a.grab(row('m1'));
    for (const at of [inTree('F'), inStrip('F')]) {
      await a.over(at);
      expect(a.q(at)?.dataset['drop']).toBeUndefined();
    }
    await a.release();
    expect([(await a.call('listFolderOps')).length, a.title(), a.q('.shell-notices .mail-notice-text')]).toEqual([before, null, null]);
    // Primary is one here: the message lies only in the folder
    await a.grab(row('m1'));
    await a.drop(view('primary'));
    await a.says('Moved to Primary');
    await a.lists();
  }, TIMEOUT);

  it('a message in Primary dragged from All Inbox: Primary says that it is there', async () => {
    const a = await start({ has: [F], at: view('all') });
    await a.grab(row('m2'));
    await a.over(view('primary'));
    await a.is('note', () => a.q('.drag-card-note')?.textContent, 'Already there.');
    await a.release();
    await a.nothing();
  }, TIMEOUT);

  it('12: onto Trash, then Archive, over three accounts: real moves with their notice and Undo, and no question', async () => {
    const a = await start({ three: true, has: [F] });
    await a.lists('n3', 'n2', 'm4', 'm3', 'm2', 'm1');
    await a.tick('n3', 'n2', 'm4');
    await a.grab(row('n2'));
    await a.over(view('trash'));
    expect([a.q(`${view('trash')} .tree-name`)?.textContent, a.q('.drag-card-note')?.textContent]).toEqual(['Trash', 'Drop in Trash']);
    await a.release();
    await a.lists('m3', 'm2', 'm1');
    await a.notice('Moved to Trash: 3 messages');
    expect(a.title()).toBeNull();
    await a.press('.shell-notices [data-action="undo"]');
    await a.lists('n3', 'n2', 'm4', 'm3', 'm2', 'm1');
    await a.tick('n3', 'n2', 'm4');
    await a.grab(row('n3'));
    await a.drop(view('archive'));
    await a.notice('Archived: 3 messages');
    await a.lists('m3', 'm2', 'm1');
    expect(a.title()).toBeNull();
    await a.until(() => new Set(a.real().filter((x) => x.action === 'archive').flatMap((x) => x.message_ids)).size === 3);
    expect(a.asked()).toEqual([]);
  }, TIMEOUT);

  it('onto Spam and onto a folder of the account: a real move there; Spam that one mailbox lacks is dim and names it', async () => {
    const a = await start({ three: true, has: [F] });
    await a.grab(row('m4'));
    await a.drop('[data-kind="group"][data-folder-id="pr"]');
    await a.notice('Moved: 1 message');
    await a.grab(row('m3'));
    await a.drop(view('junk'));
    await a.notice('Moved to Spam: 1 message');
    await a.until(() => a.real().length === 2);
    expect(a.real()).toMatchObject([{ action: 'move', message_ids: ['m4'], target_folder_id: 'pr' }, { action: 'move', message_ids: ['m3'], target_folder_id: 'ju' }]);
    await a.grab(row('n2'));
    await a.over(view('junk'));
    expect([a.q(view('junk'))?.dataset['drop'], a.q('.drag-card-note')?.textContent]).toEqual(['off', expect.stringMatching(/^Not in /)]);
    await a.release();
    await a.lists('n3', 'n2', 'm2', 'm1');
  }, TIMEOUT);

  it('one of two mailboxes loses the folder while its row is under the pointer: nothing is moved, not a part either', async () => {
    const PROJECTS = '[data-kind="group"][data-role="none"]';
    const a = await start({ three: true, projects: true });
    await a.shown(PROJECTS);
    await a.tick('n2', 'm4');
    await a.grab(row('n2'));
    await a.over(PROJECTS);
    expect(a.q(PROJECTS)?.dataset['drop']).toBe('over');
    a.net.feeds?.get(ACC2)?.emit('folder.deleted', 'pr2', 2, []);
    await act(async () => a.c.online());
    await vi.waitFor(async () => expect((await a.call('listMailboxFolders')).some((f) => f.folderId === 'pr2')).toBe(false), 10_000);
    await settle();
    await a.release();
    await a.lists('n3', 'n2', 'm4', 'm3', 'm2', 'm1');
    await a.nothing();
    expect(await a.call('listActions')).toEqual([]);
    expect(a.ticked().sort()).toEqual(['m4', 'n2']);
  }, TIMEOUT);

  const GROUP = '[data-kind="group"][data-folder-id="fa"]';
  type Does = { place: string } | { action: string; target_folder_id?: string };
  const DROPS: [string, string, string, string, Does][] = [
    ['Archive', view('archive'), 'Drop in Archive', 'Arşive bırak', { action: 'archive' }],
    ['Spam', view('junk'), 'Drop in Spam', "Spam'e bırak", { action: 'move', target_folder_id: 'ju' }],
    ['Trash', view('trash'), 'Drop in Trash', "Çöp Kutusu'na bırak", { action: 'trash' }],
    ['a folder of the account', GROUP, 'Drop in Faturalar in your account', 'Hesabınızdaki Faturalar klasörüne bırak', { action: 'move', target_folder_id: 'fa' }],
    ['the folder of the user with the same name', inTree('F'), 'Drop in Faturalar', 'Faturalar klasörüne bırak', { place: 'F' }],
    ['Primary in the sidebar', view('primary'), 'Drop in Primary', "Birincil'e bırak", { place: 'primary' }],
    ['Primary in the strip', inStrip('primary'), 'Drop in Primary', "Birincil'e bırak", { place: 'primary' }],
  ];
  it.each(DROPS.flatMap(([where, target, en, tr, does]) => [['en', where, target, en, does], ['tr', where, target, tr, does]] as const))(
    'P26.14, 1–3 and 5 (%s): over %s the card says what the drop then does', async (language, _, target, sentence, does) => {
      // to Primary only what is not there can go
      const from = 'place' in does && does.place === 'primary' ? { places: [['m2', 'F']] as [string, string][], at: inTree('F') } : {};
      const a = await start({ language, has: [F], account: [{ ...folder('fa', 'Faturalar'), path: ['Faturalar'] }], ...from });
      const ops = (await a.call('listFolderOps')).length;
      const name = () => a.q(`${target} :is(.tree-name, .strip-name)`)?.textContent;
      const before = name();
      await a.grab(row('m2'));
      await a.over(target);
      expect([a.q('.drag-card-note')?.textContent, name()]).toEqual([sentence, before]);
      await a.release();
      if ('place' in does) {
        expect((await a.call('listFolderOps')).slice(ops)).toMatchObject([{ op: placed(does.place, 'm2') }]);
        expect(a.real()).toEqual([]);
      } else {
        await a.until(() => a.real().length === 1);
        expect(a.real()).toMatchObject([{ message_ids: ['m2'], ...does }]);
        expect((await a.call('listFolderOps')).length).toBe(ops);
      }
    }, TIMEOUT);

  it('P26.14, 6: the row under the pointer shows its whole name and nothing else', async () => {
    const a = await start({ language: 'tr', has: [make('O', 'Okunacaklar')] });
    await a.grab(row('m2'));
    await a.over(inTree('O'));
    expect([a.q(inTree('O'))?.dataset['drop'], a.q(`${inTree('O')} .tree-name`)?.textContent, a.q('.drag-card-note')?.textContent]).toEqual(['over', 'Okunacaklar', 'Okunacaklar klasörüne bırak']);
    await a.drop(null);
    await a.nothing();
  }, TIMEOUT);

  it('14: subjects are text with their own direction; an empty one says so', async () => {
    const long = 'uzun '.repeat(60).trim();
    const subjects: [string, string, string][] = [['m1', '<img src=x>', '<img src=x>'], ['m2', '', '(no subject)'], ['m3', long, long], ['m4', 'مرحبا بالعالم', 'مرحبا بالعالم']];
    const a = await start({ has: [F], mails: subjects.map(([id, subject], i) => mail(id, i, { subject })) });
    for (const [id, , shown] of subjects) {
      await a.grab(row(id));
      const name = a.q('.drag-card-name');
      expect([name?.textContent, name?.getAttribute('dir'), a.q(`${CARD} img`)]).toEqual([shown, 'auto', null]);
      await a.release();
    }
    await a.nothing();
  }, TIMEOUT);

  it.each(['touch', 'pen'])('16: %s: a swipe as before, and no drag', async (pointerType) => {
    const a = await start({ has: [F] });
    await a.grab(row('m2'), -40, { pointerType });
    expect(a.q(CARD)).toBeNull();
    under = a.q(inTree('F'));
    await a.pointer('pointerup', { pointerType, clientX: -200, clientY: 100, buttons: 0 });
    await a.lists('m4', 'm3', 'm1');
    await a.notice('Archived: 1 message');
  }, TIMEOUT);

  it('the box of a row ticks and does not drag', async () => {
    const a = await start({ has: [F] });
    await a.grab('.inbox-item:has([data-select="m2"]) .inbox-select-hit');
    expect(a.q(CARD)).toBeNull();
  }, TIMEOUT);

  it('17: the folder is deleted elsewhere under the pointer: no target, and the drop does nothing', async () => {
    const a = await start({ has: [F, make('G', 'Gezi')] });
    await a.grab(row('m2'));
    await a.over(inTree('G'));
    a.server.other({ kind: 'delete', folder: 'G' });
    await act(async () => a.c.online());
    await a.gone(inTree('G'));
    expect([a.q(CARD) !== null, a.q('.drag-card-note')]).toEqual([true, null]); // the drag goes on; what nobody can name is not named (P26.14, row 4)
    under = a.q('.tree-heading');
    await a.release();
    await a.lists('m4', 'm3', 'm2', 'm1');
    await a.nothing();
  }, TIMEOUT);

  it('"{n} more" opens when the pointer rests on it, takes no focus, and its folders are targets', async () => {
    const real = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const w = this.matches('.strip-items > li') ? 100 : this.matches('.strip-more') ? 90 : this.matches('.folder-strip') ? 330 : null;
      return w === null ? real.call(this) : new DOMRect(0, 0, this.hasAttribute('hidden') ? 0 : w, 44);
    });
    const a = await start({ has: ['A', 'B', 'C', 'D'].map((x) => make(x, `Klasör ${x}`)) });
    await a.grab(row('m2'));
    const focus = document.activeElement;
    await a.over('[data-action="strip-more"]');
    expect(a.q('.drop-menu')).toBeNull();
    await a.shown('.drop-menu [data-drop-target="own:D"]');
    expect(document.activeElement).toBe(focus);
    await a.drop('.drop-menu [data-drop-target="own:D"]');
    await a.says('Moved to Klasör D');
    expect(a.q('.drop-menu')).toBeNull();
  }, TIMEOUT);

  it('a hundred moves of the pointer draw no row, not the tree, not the reader and not the workspace', async () => {
    const a = await start({ has: [F, make('G', 'Gezi')] });
    await a.press(row('m1'));
    await a.shown('.reader-message');
    await a.settle();
    await a.grab(row('m2'));
    await a.settle();
    const before = { ...renders };
    for (let i = 0; i < 100; i++) await a.over(i % 3 === 0 ? inTree('F') : i % 3 === 1 ? inTree('G') : null);
    expect(renders).toEqual(before);
    await a.drop(null);
  }, TIMEOUT);
});

describe('sorting folders and pins (P26.08 b)', () => {
  const FOUR = ['A', 'B', 'C', 'D'].map((x) => make(x));

  it('18: the third folder above the first; the last item of the strip onto place 2; each order is its own, here and on the server', async () => {
    const a = await start({ has: FOUR });
    await a.is('tree', a.tree, ['A', 'B', 'C', 'D']);
    await a.grab(inTree('C'));
    expect(a.q(CARD)).toBeNull();
    await a.over(inTree('A'), true);
    expect(a.lines()).toEqual([['A', 'before']]);
    await a.release(true);
    await a.is('tree', a.tree, ['C', 'A', 'B', 'D']);
    expect([a.strip(), a.lines()]).toEqual([['primary', 'A', 'B', 'C', 'D'], []]);
    await a.grab(inStrip('D'));
    await a.drop(inStrip('A'));
    await a.is('strip', a.strip, ['primary', 'A', 'D', 'B', 'C']);
    await a.until(() => a.server.requests.length === 2);
    await act(async () => a.c.online());
    await a.settle();
    expect([a.server.state.list.map((f) => f.folder_id), a.server.state.pins]).toEqual([['C', 'A', 'B', 'D'], ['A', 'D', 'B', 'C']]);
    expect([a.tree(), a.strip()]).toEqual([['C', 'A', 'B', 'D'], ['primary', 'A', 'D', 'B', 'C']]);
    expect(a.q('.workspace')?.dataset['selection']).toBe('view:primary'); // neither opened
  }, TIMEOUT);

  it('19: Escape, a drop in the list, on Primary, on the other list or where it was: nothing changes; 3 px open it', async () => {
    const a = await start({ has: FOUR });
    await a.is('tree', a.tree, ['A', 'B', 'C', 'D']);
    await a.grab(inTree('C'));
    await a.over(inTree('A'));
    await a.key('Escape');
    await a.drop(inTree('A'));
    for (const [from, to, before] of [[inTree('C'), row('m1'), false], [inTree('C'), view('primary'), false], [inTree('C'), inStrip('A'), false], [inTree('C'), inTree('C'), false], [inTree('C'), inTree('B'), false],
      [inTree('C'), inTree('D'), true], [inStrip('B'), inStrip('primary'), false], [inStrip('B'), inStrip('A'), false], [inStrip('B'), inTree('D'), false]] as const) {
      await a.grab(from);
      await a.over(to, before);
      expect([from, to, a.lines()]).toEqual([from, to, []]);
      await a.release(before);
    }
    expect([a.tree(), a.strip(), a.server.requests, a.q('.workspace')?.dataset['selection']]).toEqual([['A', 'B', 'C', 'D'], ['primary', 'A', 'B', 'C', 'D'], [], 'view:primary']);
    await a.grab(inTree('C'), 3);
    await a.release(false, a.q(inTree('C')) ?? undefined);
    await a.is('list', () => a.q('.workspace')?.dataset['selection'], 'user-folder:C');
  }, TIMEOUT);

  it('20: the order changes elsewhere during the drag: the folder goes to the shown place, and none is lost', async () => {
    const a = await start({ has: FOUR });
    await a.is('tree', a.tree, ['A', 'B', 'C', 'D']);
    await a.grab(inTree('D'));
    await a.over(inTree('A'));
    expect(a.lines()).toEqual([['A', 'after']]);
    a.server.other({ kind: 'setting', folder: 'C', set: { position: 1 } });
    await act(async () => a.c.online());
    await a.is('tree', a.tree, ['C', 'A', 'B', 'D']);
    expect(a.lines()).toEqual([['A', 'after']]);
    await a.release();
    await a.is('tree', a.tree, ['C', 'A', 'D', 'B']);
    await a.until(() => a.server.requests.length === 1);
    await a.settle();
    expect(a.server.state.list.map((f) => f.folder_id)).toEqual(['C', 'A', 'D', 'B']);
  }, TIMEOUT);

  it('20: the dragged folder is deleted elsewhere: the drop does nothing', async () => {
    const a = await start({ has: FOUR });
    await a.is('tree', a.tree, ['A', 'B', 'C', 'D']);
    await a.grab(inTree('D'));
    await a.over(inTree('A'));
    a.server.other({ kind: 'delete', folder: 'D' });
    await act(async () => a.c.online());
    await a.is('tree', a.tree, ['A', 'B', 'C']);
    await a.release();
    expect([a.tree(), a.server.requests]).toEqual([['A', 'B', 'C'], []]);
  }, TIMEOUT);

  it('the pin and the menu button of a row drag nothing', async () => {
    const a = await start({ has: FOUR });
    for (const at of ['[data-pin="B"]', '.folder-row [data-action="folder-more"]']) {
      await a.grab(at);
      await a.over(inTree('A'), true);
      expect(a.lines()).toEqual([]);
      await a.release(true);
    }
    expect(a.server.requests).toEqual([]);
  }, TIMEOUT);
});

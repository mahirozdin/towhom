// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P26.09 through the real <App/> at 390 px (docs/development/folders/p26-primary-strip-drag.md, rows 1, 3–5, 7–10, 12, 14): a long press ticks a
// row, the sheet "Move to folder" moves, and the question after the move is a sheet that takes neither the focus nor the list. The fake server
// keeps the folders and places. The recogniser is in gestures.test.ts (rows 1, 2, 13); real fingers, sizes and the on-screen keyboard are in
// e2e/{phone,small-phone,overflow,back}.spec.ts (rows 1, 2, 6, 8, 11, 13).
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBack } from '../src/design/back';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, ACC2, type Mail, type Net, type SignInOptions, cleanUpApps, leavingOnTime, mailbox, openApp, settle, signedIn, unmount } from './app-support';
import { FakeFolderServer, filterOf, folderRoutes } from './folder-support';
import { folder } from './store-support';

cleanUpApps();
let endBack: () => void = () => undefined;
beforeEach(() => {
  history.replaceState(null, '');
  endBack = startBack();
});
afterEach(() => act(settle));
afterEach(() => {
  endBack();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const TIMEOUT = 40_000;
const S = 'ayse@firma.example';
const mail = (id: string, minute: number, address = `${id}@baska.example`, over: Partial<Mail> = {}): Mail =>
  ({ id, receivedAt: new Date(Date.parse('2026-12-20T09:00:00Z') + minute * 60_000).toISOString(), folders: ['in'], from: { name: `Kişi ${id}`, address }, subject: `Konu ${id}`, seen: true, ...over });
const make = (id: string, name = id, pinned = true, definition?: string): FolderOp => ({ kind: 'create', folder: id, name, ...(pinned ? { pinned } : {}), ...(definition === undefined ? {} : { definition }) });
const F = make('F', 'Faturalar');
const row = (id: string) => `.mail-list .inbox-row[data-message-id="${id}"]`;
const box = (id: string) => `[data-select="${id}"]`;
const SHEET = '[role="dialog"].move-sheet';
const OPTION = `${SHEET} [role="option"]`;
const PANEL = '.move-question[data-sheet]';
const BAR = '.selection-bar';
const HEAD = '.selection-head';
const placed = (to: string, ...messages: string[]) => ['operation', { changes: [{ place: { messages, to } }] }];

function resize(width: number) {
  vi.stubGlobal('innerWidth', width);
  globalThis.dispatchEvent(new Event('resize'));
}

async function start(o: SignInOptions & { has?: FolderOp[]; mails?: Mail[]; width?: number; signIn?: boolean } = {}) {
  resize(o.width ?? 390);
  const net: Net = { online: true, accounts: o.signIn ? [ACC, ACC2] : [ACC], features: ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? [F]) server.other(op);
  folderRoutes(net, server);
  mailbox(net, ACC, {
    folders: [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), folder('ju', 'Spam', 'junk'), folder('tr', 'Çöp', 'trash'), folder('pr', 'Projeler')],
    mails: o.mails ?? [1, 2, 3, 4, 5].map((n) => mail(`m${n}`, n)),
  });
  if (o.signIn) {
    const { feed } = mailbox(net, ACC2, { folders: [folder('in2', 'INBOX', 'inbox')], mails: [] });
    const summary = (account_id: string, connection_state: 'connected' | 'auth_required') => ({ account_id, kind: 'personal' as const, protocol: 'imap' as const, provider_preset: 'generic', connection_state, revision: 1 });
    feed.account = summary(ACC2, 'auth_required');
    net.routes?.push({ method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: [summary(ACC, 'connected'), summary(ACC2, 'auth_required')] }) });
  }
  const b = await openApp(net, o);
  const a = ways(b, server);
  await a.is('the mail', () => a.rows().length > 0, true);
  await b.settle();
  return { ...a, net, server, c: b.c, seen: b.seen, store: b.store };
}

/** What a user does and sees, on the app as it is mounted now. */
function ways(b: Pick<Awaited<ReturnType<typeof openApp>>, 'el' | 'until' | 'press' | 'type' | 'settle' | 'store'>, server: FakeFolderServer) {
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => b.el.querySelector<T>(selector);
  const find = (selector: string) => {
    const x = q(selector);
    if (!x) throw new Error(`no ${selector} in ${b.el.textContent}`);
    return x;
  };
  const a = {
    q, el: b.el, type: b.type, settle: b.settle, until: b.until,
    call: (b.store as unknown as MailStoreCaller).call.bind(b.store) as MailStoreCaller['call'],
    async is(what: string, now: () => unknown, expected: unknown) {
      await b.until(() => JSON.stringify(now()) === JSON.stringify(expected));
      expect(now(), what).toEqual(expected);
    },
    shown: (s: string) => a.is(s, () => q(s) !== null, true),
    gone: (s: string) => a.is(s, () => q(s) === null, true),
    /** As a finger does: it gives a button no focus of its own here. */
    async tap(selector: string) {
      await a.shown(selector);
      await b.press(selector);
      await b.settle();
    },
    /** A finger that rests on it: down, wait, up, and the click the browser makes of it. Says whether the context menu was stopped. */
    async hold(selector: string, ms: number) {
      const x = find(selector);
      const at = { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', button: 0, clientX: 100, clientY: 100 };
      await act(async () => {
        x.dispatchEvent(new PointerEvent('pointerdown', { ...at, buttons: 1 }));
        await new Promise((res) => setTimeout(res, ms));
      });
      const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      await act(async () => {
        x.dispatchEvent(menu);
        x.dispatchEvent(new PointerEvent('pointerup', { ...at, buttons: 0 }));
        x.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      });
      await b.settle();
      return menu.defaultPrevented;
    },
    back: () => act(async () => {
      history.back();
      await new Promise((res) => setTimeout(res, 80));
    }),
    ticked: () => [...b.el.querySelectorAll<HTMLElement>('[data-select]:checked')].map((x) => x.dataset['select']),
    rows: () => [...b.el.querySelectorAll<HTMLElement>('.mail-list .inbox-row')].map((x) => x.dataset['messageId']),
    lists: (...ids: string[]) => a.is('rows', a.rows, ids),
    stage: () => q('.workspace')?.dataset['stage'],
    selection: () => q('.workspace')?.dataset['selection'],
    title: () => q('.move-question-title')?.textContent ?? null,
    says: (text: string | null) => a.is('title', a.title, text),
    actions: (selector: string) => [...b.el.querySelectorAll<HTMLElement>(`${selector} [data-action]`)].map((x) => x.dataset['action']),
    names: (selector: string) => [...b.el.querySelectorAll(selector)].map((x) => x.textContent),
    asked: () => server.requests.map((r) => [r.what, r.body]),
    requests: (...all: unknown[]) => a.is('requests', a.asked, all),
    async spot(id: string) { return (await a.call('mailSpots', [id]))[id]; },
    /** Opens the message, then the sheet from its bar. */
    async fromReader(id: string) {
      await a.tap(row(id));
      await a.tap('.reader-bar [data-action="move"]');
      await a.shown(SHEET);
    },
    async moveTicked(target: string, ...ids: string[]) {
      for (const id of ids) await a.tap(box(id));
      await a.tap(`${BAR} [data-action="move"]`);
      await a.tap(`${SHEET} [data-folder-move="${target}"]`);
    },
  };
  return a;
}

describe('a long press selects (P26.09)', () => {
  it('1: 600 ms on a row: it is ticked and not opened, and no context menu comes', async () => {
    const a = await start();
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    expect(await a.hold(row('m4'), 600)).toBe(true);
    expect([a.stage(), a.ticked()]).toEqual(['list', ['m4']]);
    expect(a.q(`${HEAD} [data-count="selected"]`)?.textContent).toBe('Selected: 1');
    // the box is under the finger as well
    expect(await a.hold(box('m2'), 600)).toBe(true);
    expect(a.ticked()).toEqual(['m4', 'm2']);
    // one that is ticked stays so
    await a.hold(row('m2'), 600);
    expect(a.ticked()).toEqual(['m4', 'm2']);
  }, TIMEOUT);

  it('a short press opens; while rows are ticked it ticks and unticks, and the last one ends the selection', async () => {
    const a = await start();
    await a.hold(row('m4'), 100);
    expect(a.stage()).toBe('reader');
    await a.tap('.reader-bar [data-action="back"]');
    await a.tap(box('m3'));
    await a.tap(row('m1'));
    expect([a.stage(), a.ticked()]).toEqual(['list', ['m3', 'm1']]);
    await a.tap(row('m3'));
    await a.tap(row('m1'));
    expect([a.stage(), a.ticked(), a.q(HEAD), a.q(BAR)]).toEqual(['list', [], null, null]);
    await a.tap(row('m1'));
    expect(a.stage()).toBe('reader');
  }, TIMEOUT);

  it('on a tablet it ticks too, and a press then opens as before', async () => {
    const a = await start({ width: 1440 });
    await a.hold(row('m4'), 600);
    expect(a.ticked()).toEqual(['m4']);
    await a.tap(row('m3'));
    expect([a.ticked(), a.q('.reader-message')?.dataset['messageId']]).toEqual([['m4'], 'm3']);
  }, TIMEOUT);
});

describe('the selection on a phone (P26.09)', () => {
  it('3: a head with Clear and the count, a bar in place of the other one, the strip off; every action once, each with its name', async () => {
    const a = await start();
    await a.tap(box('m4'));
    expect(a.q('.list-bar')).toBeNull();
    expect(a.q('.folder-strip')?.hasAttribute('inert')).toBe(true);
    expect(a.actions(HEAD)).toEqual(['clear-selection']);
    expect(a.actions(BAR)).toEqual(['move', 'archive', 'trash', 'unread', 'more']);
    expect(a.q(`${BAR} [data-action="move"]`)?.textContent).toBe('Move to folder');
    const icons = [...a.el.querySelectorAll<HTMLElement>(`${HEAD} .btn-icon, ${BAR} .btn-icon`)];
    expect(icons.map((x) => x.getAttribute('aria-label'))).toEqual(['Clear selection', 'Archive', 'Delete', 'Mark as unread', 'More actions']);
    for (const x of icons) {
      await act(async () => {
        x.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await new Promise((res) => setTimeout(res, 550));
      });
      expect(x.closest('.tooltip-anchor')?.querySelector('[role="tooltip"]')?.textContent).toContain(x.getAttribute('aria-label') ?? '?');
      await act(async () => void x.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
    }
    await a.tap(`${BAR} [data-action="more"]`);
    expect([...a.el.querySelectorAll<HTMLElement>(`${BAR} [role="menuitem"]`)].map((x) => x.dataset['action'])).toEqual(['star', 'spam', 'snooze']);
    await a.tap(`${BAR} [data-action="star"]`);
    expect([a.q(HEAD), a.q('.list-bar') !== null, a.q('.folder-strip')?.hasAttribute('inert')]).toEqual([null, true, false]);
  }, TIMEOUT);

  it.each([['en', 'Move to folder', 'Moved to Faturalar', '3 messages', '3 messages moved to Faturalar', 'Only these 3 messages'], ['tr', 'Klasöre taşı', '', '3 ileti', '3 ileti Faturalar klasörüne taşındı', 'Yalnız bu 3 ileti']] as const)('4: three ticked, "Move to folder", "fat", pressed: moved, and the question for these three stands at the lower edge (%s)', async (language, title, _, count, moved, once) => {
    const a = await start({ language });
    for (const id of ['m5', 'm3', 'm1']) await a.tap(box(id));
    await a.tap(`${BAR} [data-action="move"]`);
    await a.shown(SHEET);
    const sheet = a.q(SHEET);
    expect([sheet?.getAttribute('aria-modal'), sheet?.querySelector('h2')?.textContent, a.q('.menu-search')]).toEqual(['true', title, null]);
    expect(a.q(`${SHEET} .move-sheet-card`)?.textContent).toContain(count);
    expect(a.q(`${SHEET} [data-action="move-sheet-close"]`)?.getAttribute('aria-label')).toBeTruthy();
    await a.type(`${SHEET} input`, 'fat');
    expect(a.names(OPTION)).toEqual(['Faturalar']);
    await a.tap(OPTION);
    await a.gone(SHEET);
    await a.lists('m4', 'm2');
    await a.says(moved);
    expect(a.q(PANEL)?.textContent).toContain(once);
    expect([a.q(PANEL)?.getAttribute('role'), a.q(PANEL)?.hasAttribute('aria-modal'), a.ticked(), a.stage()]).toEqual(['group', false, [], 'list']);
    expect(document.activeElement?.id).toBe('workspace-list-title');
    // what lies under it takes neither a press nor the focus
    expect(a.q('.list-bar')?.hasAttribute('inert')).toBe(true);
    expect(a.asked()).toEqual([]); // held
    await a.tap(`${PANEL} [data-action="move-apply"]`);
    await a.requests(placed('F', 'm5', 'm3', 'm1'));
    expect(a.q('.list-bar')?.hasAttribute('inert')).toBe(false);
  }, TIMEOUT);

  it('the groups of the sheet; Archive, Spam and Trash are real moves with their notice', async () => {
    const a = await start({ has: [F, make('G', 'Gezi', false)] });
    await a.tap(box('m2'));
    await a.tap(`${BAR} [data-action="move"]`);
    await a.shown(SHEET);
    expect(a.q(`${SHEET} .move-sheet-card`)?.textContent).toContain('Konu m2');
    expect([a.names(`${SHEET} .menu-group`), a.names(OPTION)]).toEqual([['Folders', 'Moves in your account'], ['Faturalar', 'Gezi', 'Archive', 'Spam', 'Trash', 'Projeler']]);
    await a.tap(`${SHEET} [data-role="archive"]`);
    await a.lists('m5', 'm4', 'm3', 'm1');
    expect([a.title(), a.asked()]).toEqual([null, []]);
    await a.is('the action', () => a.seen.filter((s) => s.path.startsWith('/v1/actions')).map((s) => (s.body as { message_ids: string[] }).message_ids), [['m2']]);
  }, TIMEOUT);

  it('5: from the reader: moved, and back at the list with the focus on its heading', async () => {
    const a = await start();
    await a.fromReader('m2');
    expect(a.q(`${SHEET} .move-sheet-card`)?.textContent).toContain('Konu m2');
    await a.tap(`${SHEET} [data-folder-move="F"]`);
    await a.lists('m5', 'm4', 'm3', 'm1');
    await a.says('Moved to Faturalar');
    expect([a.stage(), a.q(PANEL)?.closest('.mail-list') !== null, document.activeElement?.id]).toEqual(['list', true, 'workspace-list-title']);
    await a.tap(`${PANEL} [data-action="undo-move"]`);
    await a.lists('m5', 'm4', 'm3', 'm2', 'm1');
    expect(a.asked()).toEqual([]);
  }, TIMEOUT);

  it('5: out of All Inbox the row stays, and the list is on the screen all the same', async () => {
    const a = await start();
    await a.tap('.list-bar [data-action="boxes"]');
    await a.tap('.tree-item[data-view="all"]');
    await a.fromReader('m2');
    await a.tap(`${SHEET} [data-folder-move="F"]`);
    await a.says('Moved to Faturalar');
    expect([a.stage(), a.rows(), document.activeElement?.id]).toEqual(['list', ['m5', 'm4', 'm3', 'm2', 'm1'], 'workspace-list-title']);
  }, TIMEOUT);
});

describe('the question on a phone (P26.09)', () => {
  it('7: a message opens and closes under it, rows can be ticked; the next move ends it as only this message', async () => {
    const a = await start();
    await a.fromReader('m5');
    await a.tap(`${SHEET} [data-folder-move="F"]`);
    await a.says('Moved to Faturalar');
    await a.tap(row('m3'));
    expect([a.stage(), a.title(), a.q('.reader-message')?.dataset['messageId']]).toEqual(['reader', 'Moved to Faturalar', 'm3']);
    await a.tap('.reader-bar [data-action="back"]');
    expect([a.stage(), a.title()]).toEqual(['list', 'Moved to Faturalar']);
    expect(a.asked()).toEqual([]);
    await a.moveTicked('F', 'm1');
    await a.is('the card', () => a.q('.move-question-card')?.textContent?.includes('Konu m1'), true);
    await a.requests(placed('F', 'm5'));
  }, TIMEOUT);

  it('each touch in it starts the 10 s again; the finger that left its focus there does not stop them', async () => {
    const a = await start();
    await a.fromReader('m5');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    await a.tap(`${SHEET} [data-folder-move="F"]`);
    await a.says('Moved to Faturalar');
    const panel = a.q(PANEL) as HTMLElement;
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const touch = () => act(async () => {
      const once = panel.querySelector<HTMLElement>('input[value="once"]');
      for (const type of ['pointerover', 'pointerenter', 'pointerdown', 'pointerup', 'pointerleave']) once?.dispatchEvent(new PointerEvent(type, { bubbles: !/enter|leave/.test(type), pointerType: 'touch', pointerId: 9 }));
      for (const type of ['pointerenter', 'pointerleave']) panel.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', pointerId: 9 }));
      once?.focus();
    });
    leavingOnTime();
    await touch();
    await pass(8_000);
    await touch();
    await pass(8_000);
    expect(a.q(PANEL)).toBe(panel);
    await pass(3_000);
    expect(a.q(PANEL)).toBeNull();
    vi.useRealTimers();
    await a.requests(placed('F', 'm5'));
  }, TIMEOUT);

  it('8: Back closes the sheet, the question, the selection, each alone, the last one opened first', async () => {
    const a = await start();
    const depth = () => (history.state as { towhomLayers?: number } | null)?.towhomLayers ?? 0;
    await a.tap(box('m5'));
    await a.tap(`${BAR} [data-action="move"]`);
    await a.is('entries', depth, 2);
    await a.back();
    expect([a.q(SHEET), a.ticked()]).toEqual([null, ['m5']]);
    await a.moveTicked('F');
    await a.says('Moved to Faturalar');
    await a.is('entries', depth, 1);
    await a.tap(box('m4'));
    await a.is('entries', depth, 2);
    await a.back();
    expect([a.ticked(), a.title()]).toEqual([[], 'Moved to Faturalar']);
    expect(a.asked()).toEqual([]);
    await a.back();
    expect([a.title(), a.stage(), a.selection()]).toEqual([null, 'list', 'view:primary']);
    await a.requests(placed('F', 'm5')); // only this message
    await a.is('entries', depth, 0);
  }, TIMEOUT);

  it('the close button ends it too, and the focus goes to the list', async () => {
    const a = await start();
    await a.fromReader('m5');
    await a.tap(`${SHEET} [data-folder-move="F"]`);
    await a.shown(PANEL);
    await act(async () => a.q('[data-action="move-question-close"]')?.focus());
    await a.tap('[data-action="move-question-close"]');
    await a.requests(placed('F', 'm5'));
    expect(document.activeElement?.closest('.mail-list')).not.toBeNull();
  }, TIMEOUT);

  it('12: in flight mode, for good, then the app is closed: opened with a connection it is sent once and shown where it was', async () => {
    const a = await start({ mails: [mail('m1', 1, S), mail('m2', 2, S), mail('m3', 3)] });
    a.net.online = false;
    a.server.online = false;
    await a.fromReader('m2');
    await a.tap(`${SHEET} [data-folder-move="F"]`);
    await a.tap(`${PANEL} input[value="senders"]`);
    await a.is('the button', () => a.q(`${PANEL} [data-action="move-apply"]`)?.textContent, 'Add to filter and move 2 messages');
    await a.tap(`${PANEL} [data-action="move-apply"]`);
    await a.is('the result', () => a.q('.move-question-result')?.textContent, `2 messages moved. Mail from ${S} now goes to Faturalar.`);
    expect([...a.el.querySelectorAll<HTMLElement>(`${PANEL} .move-question-after ~ .btn, ${PANEL} .move-question-after .btn, ${PANEL} [data-action="move-finish"]`)].map((x) => x.dataset['action']).filter((x, i, all) => all.indexOf(x) === i)).toEqual(['undo-move', 'move-filter', 'move-finish']);
    await a.tap(`${PANEL} [data-action="move-finish"]`);
    await a.gone(PANEL);
    await a.lists('m3');
    expect(a.asked()).toEqual([]);
    await unmount();
    a.net.online = true;
    a.server.online = true;
    const again = await signedIn(a.store, [], a.net, a.c);
    const b = ways({ ...again, store: a.store }, a.server);
    await b.shown('.mail-list .inbox-row');
    await b.lists('m3');
    const sent = ['operation', { changes: [{ place: { messages: ['m2'], to: 'F' } }, { add: { folder: 'F', sender: { kind: 'address', value: S } } }] }];
    await act(async () => a.c.online());
    await b.requests(sent);
    await act(async () => a.c.online());
    await b.settle();
    expect(b.asked()).toEqual([sent]);
    for (const id of ['m1', 'm2']) expect(await b.spot(id)).toEqual({ primary: false, folders: ['F'] });
  }, TIMEOUT);

  it('14: a window that becomes narrow shows the same question with the same answer as a sheet, and back again', async () => {
    const a = await start({ width: 1200, mails: [mail('m1', 1, S), mail('m2', 2, S), mail('m3', 3)] });
    await a.tap(row('m2'));
    await a.tap('.reader-bar [data-action="move"]');
    await a.tap('.menu-search [data-folder-move="F"]');
    await a.tap('.move-question input[value="senders"]');
    await a.tap('.move-question [data-action="move-earlier"]');
    const chosen = () => [a.title(), a.q<HTMLInputElement>('.move-question input[type="radio"]:checked')?.value, a.q<HTMLInputElement>('.move-question [data-action="move-earlier"]')?.checked, a.q('.move-question')?.hasAttribute('data-sheet')];
    expect(chosen()).toEqual(['Moved to Faturalar', 'senders', false, false]);
    await act(async () => resize(390));
    await a.settle();
    expect(chosen()).toEqual(['Moved to Faturalar', 'senders', false, true]);
    if (a.stage() === 'reader') { // the pane under it is another one now
      await a.tap('.reader-bar [data-action="back"]');
      expect(chosen()).toEqual(['Moved to Faturalar', 'senders', false, true]);
    }
    await act(async () => resize(1200));
    await a.settle();
    expect(chosen()).toEqual(['Moved to Faturalar', 'senders', false, false]);
    expect(a.asked()).toEqual([]);
  }, TIMEOUT);
});

describe('what P24.08 gave the phone stays beside the strip (guards)', () => {
  it('9: the boxes opened from a pinned folder and closed: that folder again, at the same place, current in the strip', async () => {
    const a = await start({ mails: Array.from({ length: 60 }, (_, i) => mail(`m${i + 1}`, i + 1, i < 50 ? S : undefined)), has: [make('F', 'Faturalar', true, filterOf(S)), make('G', 'Gezi')] });
    await a.tap('[data-strip="F"]');
    await a.is('the folder', () => a.rows().length > 10, true);
    await act(async () => {
      const list = a.q('.inbox') as HTMLElement;
      list.scrollTop = 1000;
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await a.tap('.list-bar [data-action="boxes"]');
    await a.tap('[data-action="boxes-close"]');
    expect([a.selection(), a.q('.inbox')?.scrollTop, a.q('.folder-strip [aria-current="page"]')?.dataset['strip'], document.activeElement?.id]).toEqual(['user-folder:F', 1000, 'F', 'workspace-list-title']);
  }, TIMEOUT);

  it('10: one of two mailboxes waits for a sign-in: the notice stands between the strip and the first row', async () => {
    const a = await start({ signIn: true, has: ['A', 'B', 'C', 'D'].map((x) => make(x)) });
    await a.shown('.mail-list .list-notice[data-problem="sign-in"]');
    const at = ['.folder-strip', '.list-notice[data-problem="sign-in"]', '.inbox'].map((s) => a.q(s) as HTMLElement);
    for (const [i, x] of at.slice(1).entries()) expect((at[i] as HTMLElement).compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(a.q('.folder-strip')?.querySelectorAll('[data-strip]')).toHaveLength(5);
  }, TIMEOUT);
});

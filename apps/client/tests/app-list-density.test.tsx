// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03a — density and text size of the shipped list (docs/development/live-mvp/p22-design.md "Density"). Expected:
//   * comfortable rows are 76 px, compact ones 48, and at text size 1.5 comfortable ones 114; a smaller text makes no row lower;
//   * the first visible message stays the first when the height changes;
//   * a higher window shows more rows without a scroll;
//   * lower rows before the next page is there do not cut the place (P22.25): the message at the top stays there before and
//     after the page comes, no empty space is left behind, and a list that is over ends at its last row;
//   * a window that changes while that room is kept has it measured again (P22.29): a lower one leaves no empty space below
//     the rows, a higher one still keeps the place, and a list hidden meanwhile loses neither.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveAppearance } from '../src/design/appearance';
import { InboxList } from '../src/features/mail/InboxList';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { PagerState } from '../src/store/mailbox';
import { ACC, cleanUpApps, mailbox, openApp, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
const TIMEOUT = 60_000;
afterEach(() => {
  saveAppearance(null, { density: 'comfortable', textScale: 1 });
  vi.restoreAllMocks();
});
const id = (i: number) => `m-${String(i).padStart(3, '0')}`;

async function start() {
  const net: Net = { online: true };
  mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox')],
    mails: Array.from({ length: 50 }, (_, i) => ({
      id: id(i), receivedAt: new Date(Date.parse('2026-12-01T00:00:00Z') + i * 60_000).toISOString(), folders: ['f-inbox'], from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${i}`, seen: true,
    })),
  });
  const app = await openApp(net);
  await app.until(() => app.el.querySelector(`.inbox-row[data-message-id="${id(49)}"]`) !== null);
  await app.settle();
  const list = () => app.el.querySelector('.inbox') as HTMLElement;
  const items = () => [...app.el.querySelectorAll<HTMLElement>('.inbox li')];
  /** The first message whose row is not above the edge, and how far its row is cut. */
  const first = () => {
    const at = items().map((li) => ({ id: li.querySelector('.inbox-row')?.getAttribute('data-message-id'), y: parseFloat(li.style.top) - list().scrollTop, h: parseFloat(li.style.height) }));
    const x = at.find((r) => r.y + r.h > 0);
    return x && { id: x.id, cut: -x.y / x.h };
  };
  const change = (c: Parameters<typeof saveAppearance>[1]) => act(async () => saveAppearance(null, c));
  const scroll = (top: number) => act(async () => {
    list().scrollTop = top;
    list().dispatchEvent(new Event('scroll'));
  });
  return Object.assign(app, { list, items, first, change, scroll });
}

describe('row height (P22.03a)', () => {
  it('compact and back keep the first visible message', async () => {
    const app = await start();
    await app.scroll(20 * 76 + 38);
    expect(app.first()).toEqual({ id: id(29), cut: 0.5 });
    await app.change({ density: 'compact' });
    expect(new Set(app.items().map((li) => li.style.height))).toEqual(new Set(['48px']));
    expect(app.first()).toEqual({ id: id(29), cut: 0.5 });
    await app.change({ density: 'comfortable' });
    expect(app.first()).toEqual({ id: id(29), cut: 0.5 });
  }, TIMEOUT);

  it('grows with the text, and never gets lower than its lines', async () => {
    const app = await start();
    await app.change({ textScale: 1.5 });
    expect(app.items()[1]?.style.top).toBe('114px');
    await app.change({ textScale: 0.9 });
    expect(app.items()[1]?.style.top).toBe('76px');
  }, TIMEOUT);

  it('a higher window shows more rows', async () => {
    const app = await start();
    const before = app.items().length;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(1520);
    await act(async () => void window.dispatchEvent(new Event('resize')));
    // 20 rows fit; one is cut and five more wait below
    expect(app.items().length).toBe(26);
    expect(before).toBeLessThan(26);
  }, TIMEOUT);
});

/** The list alone in a pane, 640 px high until `resize`, that, like a browser, never stands below the end of its content. */
async function pane(count: number, hasMore: boolean) {
  let height = 640;
  const rows = (n: number) => Array.from({ length: n }, (_, i): StoredMessage => ({
    messageId: id(i), accountId: ACC, threadId: `t-${i}`, receivedAt: new Date(Date.parse('2026-12-01T00:00:00Z') - i * 60_000).toISOString(),
    size: 1, revision: 1, flags: { seen: true, flagged: false, answered: false, draft: false }, folderIds: ['f-inbox'], envelope: null, pending: false, importance: pendingImportance(),
  }));
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const more = vi.fn();
  const show = (state: Partial<PagerState> & Pick<PagerState, 'items' | 'hasMore'>) => act(async () => root.render(
    <I18nProvider locale="en"><InboxList state={{ loading: false, error: false, ...state }} selectedId={null} onOpen={() => undefined} onLoadMore={more} /></I18nProvider>,
  ));
  await show({ items: rows(count), hasMore });
  const list = host.querySelector('.inbox') as HTMLElement;
  const content = () => {
    const ul = list.querySelector('ul') as HTMLElement;
    return Math.max(parseFloat(ul.style.height), parseFloat(ul.style.minHeight) || 0);
  };
  let stands = 0;
  const cut = () => (stands = Math.max(0, Math.min(stands, content() - height)));
  Object.defineProperty(list, 'scrollHeight', { get: content });
  Object.defineProperty(list, 'scrollTop', { get: cut, set: (v: number) => { stands = v; cut(); } });
  /** The browser tells of a place it changed itself. */
  const frame = () => act(async () => void list.dispatchEvent(new Event('scroll')));
  const change = async (density: 'compact' | 'comfortable') => {
    await act(async () => saveAppearance(null, { density }));
    await frame();
  };
  const scroll = async (top: number) => {
    list.scrollTop = top;
    await frame();
  };
  const resize = async (to: number, order?: 'scroll first') => {
    height = to;
    if (order) await frame();
    await act(async () => void window.dispatchEvent(new Event('resize')));
    await frame();
  };
  const close = () => act(async () => root.unmount()).then(() => host.remove());
  return { rows, show, list, content, change, scroll, more, close, frame, resize };
}

describe('another density while the list still loads (P22.25)', () => {
  it('keeps the first visible message until the next page is there, and after it', async () => {
    const p = await pane(50, true);
    await p.scroll(40 * 76 + 38);
    await p.change('compact');
    // 50 rows of 48 px end at 2400: without room below, the list would stand at 1760, message 36
    expect(p.list.scrollTop).toBe(40 * 48 + 24);
    expect(p.more).toHaveBeenCalled();
    await p.show({ items: p.rows(50), hasMore: true, loading: true });
    await p.frame();
    expect(p.list.scrollTop).toBe(40 * 48 + 24);
    await p.show({ items: p.rows(100), hasMore: true });
    await p.frame();
    expect(p.list.scrollTop).toBe(40 * 48 + 24);
    expect(p.content()).toBe(100 * 48);
    await p.close();
  });

  it('and back before the page came leaves the place and no empty space', async () => {
    const p = await pane(50, true);
    await p.scroll(40 * 76 + 38);
    await p.change('compact');
    await p.change('comfortable');
    expect(p.list.scrollTop).toBe(40 * 76 + 38);
    expect(p.content()).toBe(50 * 76);
    await p.close();
  });

  it('a last page that is short, or a list that is over, ends at its last row', async () => {
    const p = await pane(50, true);
    await p.scroll(40 * 76);
    await p.change('compact');
    await p.show({ items: p.rows(51), hasMore: false });
    await p.frame();
    expect(p.content()).toBe(51 * 48);
    expect(p.list.scrollTop).toBe(51 * 48 - 640);
    await p.close();
    saveAppearance(null, { density: 'comfortable' });
    const over = await pane(50, false);
    await over.scroll(40 * 76);
    await over.change('compact');
    expect(over.content()).toBe(50 * 48);
    expect(over.list.scrollTop).toBe(50 * 48 - 640);
    await over.close();
  });
});

describe('another window height while the list still loads (P22.29)', () => {
  /** 50 compact rows end at 2400; the place, 1944, needs a pane of at most 456 px to have rows down to its foot. */
  const TOP = 40 * 48 + 24;
  async function kept() {
    const p = await pane(50, true);
    await p.scroll(40 * 76 + 38);
    await p.change('compact');
    expect(p.content()).toBe(TOP + 640);
    return p;
  }

  it('a lower window leaves no empty space the rows do not need', async () => {
    const p = await kept();
    await p.resize(500);
    expect(p.content()).toBe(TOP + 500);
    expect(p.list.scrollTop).toBe(TOP);
    await p.resize(400);
    expect(p.content()).toBe(50 * 48);
    expect(p.list.scrollTop).toBe(TOP);
    // and back
    await p.resize(640);
    expect(p.list.scrollTop).toBe(TOP);
    await p.close();
  });

  it('a higher window keeps the place too', async () => {
    const p = await kept();
    await p.resize(900);
    expect(p.content()).toBe(TOP + 900);
    expect(p.list.scrollTop).toBe(TOP);
    await p.show({ items: p.rows(100), hasMore: true });
    expect(p.content()).toBe(100 * 48);
    expect(p.list.scrollTop).toBe(TOP);
    await p.close();
  });

  it('also when the browser tells of the place it cut before it tells of the height', async () => {
    const p = await kept();
    await p.resize(400);
    await p.resize(640, 'scroll first');
    expect(p.list.scrollTop).toBe(TOP);
    expect(p.content()).toBe(TOP + 640);
    await p.close();
  });

  it('a list that is not shown (no height) keeps its room', async () => {
    const p = await kept();
    await p.resize(0);
    expect(p.content()).toBe(TOP + 640);
    await p.resize(640);
    expect(p.list.scrollTop).toBe(TOP);
    await p.close();
  });
});

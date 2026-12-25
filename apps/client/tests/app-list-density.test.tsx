// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03a — density and text size of the shipped list (docs/development/live-mvp/p22-design.md "Density"). Expected:
//   * comfortable rows are 76 px, compact ones 48, and at text size 1.5 comfortable ones 114; a smaller text makes no row lower;
//   * the first visible message stays the first when the height changes;
//   * a higher window shows more rows without a scroll.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveAppearance } from '../src/design/appearance';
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

// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P25.13: the list of changes of a folder while other devices go on changing it. Whatever was loaded and however much came since,
// scrolling back by "older" meets every change once, the newest first. P25.14: a page that came ends the failure of the one before. Over a server that pages as the real one does (50 a page).
import { act, StrictMode } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { FolderChanges } from '../src/features/folders/FolderChanges';
import type { FolderHistoryItem, FolderOperationPage } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { UserFolderView } from '../src/store/userFolders';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

const PAGE = 50;
const item = (n: number): FolderHistoryItem => ({ operation_id: `op-${n}`, kind: 'pause', changes: '[]', message_count: 0, applied_at: '2026-12-30T09:00:00Z' });
/** `op-from` down to `op-to`. */
const ids = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => `op-${from - i}`);

async function open(newest: number) {
  const s = { newest, oldest: 1, asked: [] as (string | undefined)[], broken: false, hold: false };
  const held: (() => void)[] = [];
  const history = async (_folder: string, cursor?: string): Promise<FolderOperationPage> => {
    s.asked.push(cursor);
    const top = cursor === undefined ? s.newest : Number(cursor) - 1;
    const end = Math.max(top - PAGE + 1, s.oldest);
    const page = { operations: ids(top, end).map((id) => item(Number(id.slice(3)))), ...(end > s.oldest ? { next_cursor: String(end) } : {}) };
    const broken = s.broken;
    if (s.hold) await new Promise<void>((done) => held.push(done));
    if (broken) throw new Error('500');
    return page;
  };
  const el = document.body.appendChild(document.createElement('div'));
  const r = createRoot(el);
  root = r;
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  const folder: UserFolderView = { folderId: 'F', name: 'Firma', icon: 'folder', color: 0, definition: '', editable: true, filtered: false, pausedAt: null, position: 1, pinPosition: null, notify: false, revision: 1, conflicts: [] };
  const show = async (revision: number) => {
    await act(async () => r.render(<StrictMode><I18nProvider locale="en"><FolderChanges folder={{ ...folder, revision }} history={history} days={90} said={null} onUndo={async () => true} onClose={() => undefined} /></I18nProvider></StrictMode>));
    await settle();
  };
  await show(1);
  let revision = 1;
  const q = (x: string) => el.querySelector<HTMLElement>(x);
  const d = {
    s, q, settle,
    rows: () => [...el.querySelectorAll<HTMLElement>('.change-row')].map((x) => x.dataset['operation']),
    press: async (action: string) => {
      await act(async () => q(`[data-action="${action}"]`)?.click());
      await settle();
    },
    /** Another device makes `n` changes, and this one hears of it. */
    async others(n: number) {
      s.newest += n;
      s.asked.length = 0;
      await show(++revision);
    },
    /** The answer to the request with this place in the queue arrives. */
    async answer(n: number) {
      held[n]?.();
      await settle();
    },
    async toTheEnd() {
      for (let i = 0; i < 20 && q('[data-action="changes-older"]'); i++) await d.press('changes-older');
    },
  };
  return d;
}

describe('the list of changes, read again', () => {
  it('more new changes than a page: none is skipped, what was shown stays with the focus, and older pages go on from there', async () => {
    const d = await open(120);
    expect(d.rows()).toEqual(ids(120, 71));
    const row = d.q('[data-operation="op-75"]');
    row?.focus();
    await d.others(60);
    expect(d.rows()).toEqual(ids(180, 71));
    expect(document.activeElement).toBe(row);
    await d.press('changes-older');
    expect(d.rows()).toEqual(ids(180, 21));
    await d.toTheEnd();
    expect(d.rows()).toEqual(ids(180, 1));
    expect(d.q('.change-end')).not.toBeNull();
  });

  it.each([
    [1, 1], [49, 1],
    [50, 2], // the first page ends just above the newest known one
    [51, 2], [230, 5],
  ])('%i new changes take %i requests, no more', async (n, requests) => {
    const d = await open(120);
    await d.others(n);
    expect(d.s.asked.length).toBe(requests);
    expect(d.rows()).toEqual(ids(120 + n, 71));
    await d.toTheEnd();
    expect(d.rows()).toEqual(ids(120 + n, 1));
  });

  it('what was shown has left the history meanwhile: the list is what the server still has', async () => {
    const d = await open(120);
    d.s.oldest = 121;
    await d.others(60);
    expect(d.rows()).toEqual(ids(180, 121));
    expect([d.q('[data-action="changes-older"]'), d.q('.change-end') !== null]).toEqual([null, true]);
  });

  it('a list that was read to its end stays so after many new changes', async () => {
    const d = await open(120);
    await d.toTheEnd();
    await d.others(60);
    expect(d.rows()).toEqual(ids(180, 1));
    expect(d.q('[data-action="changes-older"]')).toBeNull();
  });

  it('"older" while the list is read again: both answers count, in either order', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const d = await open(120);
      d.s.hold = true;
      await d.others(3);
      await d.press('changes-older');
      for (const n of order) await d.answer(n);
      expect(d.rows()).toEqual(ids(123, 21));
      d.s.hold = false;
      await d.toTheEnd();
      expect(d.rows()).toEqual(ids(123, 1));
      await act(async () => root?.unmount());
    }
  });

  it('a second press on "older" before the answer adds nothing twice and skips nothing', async () => {
    const d = await open(170);
    d.s.hold = true;
    await d.press('changes-older');
    await d.press('changes-older');
    await d.answer(0);
    await d.answer(1);
    expect(d.rows()).toEqual(ids(170, 71));
    d.s.hold = false;
    await d.toTheEnd();
    expect(d.rows()).toEqual(ids(170, 1));
  });

  it('reading again fails: it is said, and "Try again" brings all of them', async () => {
    const d = await open(120);
    d.s.broken = true;
    await d.others(60);
    expect([d.q('.notice') !== null, d.rows()]).toEqual([true, ids(120, 71)]);
    d.s.broken = false;
    await d.press('changes-again');
    expect([d.q('.notice'), d.rows()]).toEqual([null, ids(180, 71)]);
  });

  // P26 close review
  it('an older page fails: "Try again" asks for that page, until it comes', async () => {
    const d = await open(120);
    await d.press('changes-older');
    d.s.broken = true;
    d.s.asked.length = 0;
    await d.press('changes-older');
    await d.press('changes-again');
    expect([d.q('.notice') !== null, d.rows()]).toEqual([true, ids(120, 21)]);
    d.s.broken = false;
    await d.press('changes-again');
    expect([d.q('.notice'), d.rows(), d.s.asked]).toEqual([null, ids(120, 1), ['21', '21', '21']]);
  });

  // P25.14
  describe('an older page that came after one that failed', () => {
    /** "Older" twice before the first answer: one request fails, the other brings the page. */
    const twice = async () => {
      const d = await open(170);
      d.s.hold = true;
      d.s.broken = true;
      await d.press('changes-older');
      d.s.broken = false;
      await d.press('changes-older');
      d.s.hold = false;
      return d;
    };
    it('ends the failure, and the next page can be asked for', async () => {
      const d = await twice();
      await d.answer(0);
      expect([d.q('.notice') !== null, d.rows()]).toEqual([true, ids(170, 121)]);
      await d.answer(1);
      expect([d.q('.notice'), d.rows()]).toEqual([null, ids(170, 71)]);
      await d.toTheEnd();
      expect(d.rows()).toEqual(ids(170, 1));
    });
    it('the failure comes last: it does not count', async () => {
      const d = await twice();
      await d.answer(1);
      await d.answer(0);
      expect([d.q('.notice'), d.rows()]).toEqual([null, ids(170, 71)]);
    });
    it.each([[[0, 1, 2]], [[1, 0, 2]], [[2, 0, 1]], [[0, 2, 1]]])('says nothing about the newest ones, which failed too: answers %j', async (order) => {
      const d = await twice();
      d.s.hold = true;
      d.s.broken = true;
      await d.others(3);
      for (const n of order) await d.answer(n);
      expect([d.q('.notice') !== null, d.rows()]).toEqual([true, ids(170, 71)]);
      d.s.hold = d.s.broken = false;
      await d.press('changes-again');
      expect([d.q('.notice'), d.rows()]).toEqual([null, ids(173, 71)]);
      await d.toTheEnd();
      expect(d.rows()).toEqual(ids(173, 1));
    });
  });
});

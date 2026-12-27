// SPDX-License-Identifier: AGPL-3.0-only
// The browser's Back closes what is open (P22.30, docs/product/ux.md "Back"). Each thing that opens over another (a
// message, a box, the search, a menu, a dialog, Settings, the composer) is a layer: `useBack`. The history of the page has
// one entry for each, so Back, its gesture and the back key of a shell close the last layer and leave the app only when
// nothing is open. An entry holds the number of layers and nothing else, and the address never changes: nothing in the
// browser's history says what was read.
//   - A layer closed in the app takes its entry along; one that takes the place of another in the same turn takes its entry
//     over. A step is never needed twice.
//   - A layer that stays although Back was pressed (a dialog that is busy) keeps its entry: the page goes forward again.
//     A new entry would be one the browser skips, because nobody touched the page since.
//   - Layers are held by insertion effects: those of a screen that waits behind another one (`<Activity>`) stay.
import { useInsertionEffect, useRef } from 'react';

interface Layer {
  close(): void;
  /** What opens it again as it is now; asked for right before it closes. */
  again(): (() => void) | undefined;
}

const KEY = 'towhomLayers';
/** The browser did not answer a step through the history: the page goes on from the entry it is on. */
const LOST_MS = 1_000;

const layers: Layer[] = [];
let changed: () => void = () => undefined;

const depthOf = (state: unknown): number => {
  const n = (state as Record<string, unknown> | null | undefined)?.[KEY];
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0;
};
const nextTask = () => new Promise<void>((resolve) => {
  setTimeout(resolve, 0);
});

/** Ties the layers to the history of the page. Called once, before the app renders; returns the way to end it (tests). */
export function startBack(page: Window = window): () => void {
  const { history } = page;
  /** The entry the page is on, and the last one there is. */
  let at = depthOf(history.state);
  let end = at;
  /** The entry this module asked the browser for. */
  let asked: number | null = null;
  let lost: ReturnType<typeof setTimeout> | undefined;
  let later: ReturnType<typeof setTimeout> | undefined;
  let closing = false;
  /** Back was pressed again meanwhile. */
  let more = false;
  let live = true;
  /** What Back closed and Forward can open again, by its entry. */
  const closed = new Map<number, () => void>();
  history.scrollRestoration = 'manual';

  const put = (depth: number, how: 'pushState' | 'replaceState'): boolean => {
    try {
      history[how]({ [KEY]: depth }, '');
    } catch {
      return false; // some browsers refuse too many in a short time
    }
    return depthOf(history.state) === depth;
  };
  const go = (to: number) => {
    asked = to;
    history.go(to - at);
    lost = setTimeout(() => {
      asked = null;
      at = depthOf(history.state);
      if (at > layers.length && put(layers.length, 'replaceState')) at = end = layers.length;
      settle();
    }, LOST_MS);
  };
  const settle = () => {
    if (!live || asked !== null || closing) return;
    while (at < layers.length && put(at + 1, 'pushState')) {
      at += 1;
      end = at;
      for (const depth of closed.keys()) if (depth >= at) closed.delete(depth);
    }
    if (at > layers.length) go(layers.length);
  };
  const close = async () => {
    closing = true;
    do {
      more = false;
      // what comes in the place of one that closed (the screen before it) was not asked to close
      for (const top of layers.slice(at).reverse()) {
        const depth = layers.indexOf(top) + 1;
        if (depth === 0) continue;
        const again = top.again();
        top.close();
        await nextTask(); // the page shows it
        if (layers.includes(top)) break;
        if (again) closed.set(depth, again);
      }
    } while (more);
    closing = false;
    if (!live || asked !== null) return;
    if (layers.length > at && end > at) go(Math.min(layers.length, end));
    else settle();
  };
  const forward = async (from: number) => {
    closing = true;
    for (let depth = from + 1; depth <= at; depth++) {
      const again = closed.get(depth);
      closed.delete(depth);
      if (!again) break;
      again();
      await nextTask();
    }
    closing = false;
    settle();
  };
  const onPop = (e: PopStateEvent) => {
    const from = at;
    const mine = asked === depthOf(e.state);
    at = depthOf(e.state);
    end = Math.max(end, at);
    asked = null;
    clearTimeout(lost);
    more = true;
    if (closing) return; // it goes on from here
    if (mine) settle();
    else if (at < layers.length) void close();
    else if (at > from) void forward(from);
    else settle();
  };

  page.addEventListener('popstate', onPop);
  // an entry at once, while the press that opened the layer counts; a step back only when nothing takes the place
  changed = () => {
    queueMicrotask(() => {
      if (layers.length > at) settle();
      clearTimeout(later);
      later = setTimeout(settle, 0);
    });
  };
  changed(); // after a reload the entries of what was open are still there
  return () => {
    live = false;
    changed = () => undefined;
    clearTimeout(lost);
    clearTimeout(later);
    page.removeEventListener('popstate', onPop);
  };
}

/**
 * While `open`, Back calls `close` instead of leaving. `close` may refuse by doing nothing. `again`, when there is one, opens
 * the same thing once more after Forward; it is the one of the last render before `close`.
 */
export function useBack(open: boolean, close: () => void, again?: () => void): void {
  const latest = useRef({ close, again });
  useInsertionEffect(() => {
    latest.current = { close, again };
  });
  useInsertionEffect(() => {
    if (!open) return undefined;
    const layer: Layer = { close: () => latest.current.close(), again: () => latest.current.again };
    layers.push(layer);
    changed();
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      changed();
    };
  }, [open]);
}

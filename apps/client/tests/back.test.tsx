// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.30 — Back closes what is open (docs/development/live-mvp/p22-walk-2.md). Expected values from the specification: one
// entry of the history for each thing that is open, Back closes the last one, what cannot be closed keeps its entry, and an
// entry says nothing about what was open. The app itself in three browsers: e2e/back.spec.ts.
import { Activity, act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBack, useBack } from '../src/design/back';

let root: Root;
let stop: () => void = () => undefined;
const calls: string[] = [];
const page: { show(names: readonly string[]): void; hide(on: boolean): void } = { show: () => undefined, hide: () => undefined };
const busy = new Set<string>();

function Thing({ name, close }: { name: string; close(): void }) {
  useBack(true, () => {
    calls.push(name);
    if (!busy.has(name)) close();
  }, name === 'message' ? () => page.show(['message']) : undefined);
  return <p>{name}</p>;
}
function Things() {
  const [open, setOpen] = useState<readonly string[]>([]);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    Object.assign(page, { show: setOpen, hide: setHidden });
  }, []);
  return (
    <Activity mode={hidden ? 'hidden' : 'visible'}>
      {open.map((name) => <Thing key={name} name={name} close={() => setOpen((all) => all.flatMap((x) => (x !== name ? [x] : name === 'step 2' ? ['step 1'] : [])))} />)}
    </Activity>
  );
}
/** The page goes through its history in tasks of their own. */
const rest = () => act(async () => {
  await new Promise((r) => setTimeout(r, 40));
});
const open = async (...names: string[]) => {
  await act(async () => page.show(names));
  await rest();
};
/** Outside `act`, which would hold what a press changes until the wait is over. */
const back = async (by = -1) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  history.go(by);
  await new Promise((r) => setTimeout(r, 60));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
};
const shown = () => [...document.querySelectorAll('p')].map((x) => x.textContent);
/** How many entries of open things the page stands on. */
const depth = () => (history.state as { towhomLayers?: number } | null)?.towhomLayers ?? 0;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  history.pushState(null, '', '/');
  calls.length = 0;
  busy.clear();
  const el = document.body.appendChild(document.createElement('div'));
  root = createRoot(el);
  stop = startBack();
  await act(async () => root.render(<Things />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await rest();
  stop();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('Back (P22.30)', () => {
  it('closes the last thing that opened, one at a time', async () => {
    await open('box');
    await open('box', 'message');
    await open('box', 'message', 'menu');
    expect(depth()).toBe(3);
    await back();
    expect(shown()).toEqual(['box', 'message']);
    await back();
    expect(shown()).toEqual(['box']);
    await back();
    expect(shown()).toEqual([]);
    expect(calls).toEqual(['menu', 'message', 'box']);
    expect(depth()).toBe(0);
  });

  it('two steps at once close two things', async () => {
    await open('box');
    await open('box', 'message');
    await open('box', 'message', 'menu');
    await back(-2);
    expect(shown()).toEqual(['box']);
    expect(depth()).toBe(1);
  });

  it('what was closed in the app needs no Back any more', async () => {
    await open('box');
    await open('box', 'menu');
    await open('box');
    expect(depth()).toBe(1);
    await open();
    expect(depth()).toBe(0);
    expect(calls).toEqual([]);
  });

  it('what takes the place of another thing takes its entry over', async () => {
    await open('menu');
    const entries = history.length;
    await open('dialog');
    expect([depth(), history.length]).toEqual([1, entries]);
    await back();
    expect(shown()).toEqual([]);
  });

  it('a dialog that cannot be closed now keeps its entry, without a new one', async () => {
    await open('box');
    await open('box', 'dialog');
    const entries = history.length;
    busy.add('dialog');
    const push = vi.spyOn(history, 'pushState');
    await back();
    expect(shown()).toEqual(['box', 'dialog']);
    expect([depth(), history.length]).toEqual([2, entries]);
    expect(push).not.toHaveBeenCalled();
    busy.clear();
    await back();
    expect(shown()).toEqual(['box']);
  });

  it('the way back of a screen leads to the one before it, one press each', async () => {
    await open('settings');
    await open('settings', 'step 1');
    await open('settings', 'step 2');
    expect(depth()).toBe(2);
    await back();
    expect(shown()).toEqual(['settings', 'step 1']);
    expect(depth()).toBe(2);
    await back();
    expect(shown()).toEqual(['settings']);
    expect(depth()).toBe(1);
  });

  it('Back pressed twice in a hurry closes two things', async () => {
    await open('box');
    await open('box', 'message');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    addEventListener('popstate', () => history.back(), { once: true }); // the second while the first still closes
    await back();
    expect(shown()).toEqual([]);
    expect(depth()).toBe(0);
  });

  it('Forward opens a message again, and nothing else', async () => {
    await open('message');
    await back();
    expect(shown()).toEqual([]);
    await back(1);
    expect(shown()).toEqual(['message']);
    expect(depth()).toBe(1);
    await open();
    await open('menu');
    await back();
    await back(1);
    expect(shown()).toEqual([]);
    expect(depth()).toBe(0);
  });

  it('what waits behind another screen keeps its entry', async () => {
    await open('message');
    await act(async () => page.hide(true));
    await rest();
    expect(depth()).toBe(1);
    await act(async () => page.hide(false));
    await rest();
    expect(depth()).toBe(1);
    await back();
    expect(shown()).toEqual([]);
  });

  it('the entries of before a reload are left at once', async () => {
    await open('box');
    await open('box', 'message');
    // the page of before is gone, its entries are not
    stop();
    await act(async () => page.show([]));
    expect(depth()).toBe(2);
    stop = startBack();
    await rest();
    expect(depth()).toBe(0);
    await open('menu');
    expect(depth()).toBe(1);
  });

  it('a browser that refuses entries, or does not answer, stops nothing', async () => {
    const push = vi.spyOn(history, 'pushState').mockImplementation(() => {
      throw new DOMException('too many', 'SecurityError');
    });
    await open('menu');
    expect(shown()).toEqual(['menu']);
    push.mockRestore();
    await open('menu', 'dialog');
    expect(depth()).toBe(2);
    const go = vi.spyOn(history, 'go').mockImplementation(() => undefined);
    await open();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1_100));
    });
    go.mockRestore();
    expect(depth()).toBe(0);
    await open('menu');
    expect(depth()).toBe(1);
    await back();
    expect(shown()).toEqual([]);
  });

  it('an entry holds a number, and the address stays', async () => {
    await open('message');
    expect(history.state).toEqual({ towhomLayers: 1 });
    expect(location.href).toBe(new URL('/', location.href).href);
  });
});

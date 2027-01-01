// SPDX-License-Identifier: AGPL-3.0-only
// The e2e page loads again when the host's network changed under it (e2e/network-change.ts): Chromium cancels the
// requests in flight with ERR_NETWORK_CHANGED whenever an interface appears (a Docker network of the self-host e2e, or
// of another project on the machine), and a page that lost one module never starts. That holds for a load the test asked
// for and for one the page makes itself (the way back from the sign-in). Any other failure is the page's own and must stay
// a failure. What a page throws because a part of it was lost goes with that page: a test that collects page errors gets
// those of the load it looks at only.
import { EventEmitter } from 'node:events';
import type { Page } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import { WORKER_LOST, ownReloadsEnded, providePage, ridesOutNetworkChange } from '../e2e/network-change';

/** One page load: the error texts of its failed requests, what goto itself throws, and the error of a module that was
 * still in flight at the load event; what the old page still throws before this one is there, and what this one throws. */
type Load = { failed?: string[]; throws?: string; late?: string; before?: string; error?: string };

function fakePage(loads: Load[], listens = true) {
  const page = new EventEmitter();
  const urls: string[] = [];
  let afterLoad: (() => void) | null = null;
  const mainFrame = {};
  const throws = (message: string) => page.emit('pageerror', new Error(message));
  const load = (url: string) => {
    urls.push(url);
    const l = loads.shift() ?? {};
    if (l.before !== undefined) {
      page.emit('framenavigated', {}); // a frame inside the old page
      throws(l.before);
    }
    page.emit('framenavigated', mainFrame);
    for (const errorText of l.failed ?? []) page.emit('requestfailed', { resourceType: () => 'script', url: () => '/x.js', failure: () => ({ errorText }) });
    if (l.late !== undefined) {
      const request = { resourceType: () => 'script', url: () => '/m.js', failure: () => ({ errorText: l.late }) };
      page.emit('request', request);
      afterLoad = () => page.emit('requestfailed', request);
    }
    if (l.error !== undefined) throws(l.error);
    return l.throws === undefined ? Promise.resolve(`response ${String(urls.length)}`) : Promise.reject(new Error(l.throws));
  };
  Object.assign(page, { goto: load, reload: () => load('(reload)'), mainFrame: () => mainFrame, waitForTimeout: () => {
    afterLoad?.();
    afterLoad = null;
    return Promise.resolve();
  }, isClosed: () => false, addInitScript: () => Promise.resolve() });
  const wrapped = ridesOutNetworkChange(page as unknown as Page);
  const idle = page.listenerCount('requestfailed');
  /** The page loads by itself and loses a file. */
  const loses = (errorText: string, resourceType = 'script', url = '/m.js') =>
    page.emit('requestfailed', { resourceType: () => resourceType, url: () => url, failure: () => ({ errorText }) });
  /** The page says that a Worker did not start, as the script of network-change.ts makes it. */
  const complains = (url: string) => page.emit('console', { text: () => `${WORKER_LOST}${url}` });
  const errors: string[] = [];
  if (listens) wrapped.on('pageerror', (e) => errors.push(e.message));
  return { page: wrapped, urls, emitter: page, idle, loses, complains, throws, errors };
}
const CHANGED = 'net::ERR_NETWORK_CHANGED';
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

describe('ridesOutNetworkChange', () => {
  it('loads once when nothing went wrong', async () => {
    const { page, urls, emitter, idle } = fakePage([{}]);
    expect(await page.goto('/a')).toBe('response 1');
    expect(urls).toEqual(['/a']);
    expect(emitter.listenerCount('requestfailed')).toBe(idle);
  });

  it('loads again when a module of the page was cancelled by a network change', async () => {
    const { page, urls } = fakePage([{ failed: [CHANGED, CHANGED] }, { failed: [CHANGED] }, {}]);
    expect(await page.goto('/a')).toBe('response 3');
    expect(urls).toEqual(['/a', '/a', '/a']);
  });

  it('loads again when a module still in flight at the load event was cancelled', async () => {
    const { page, urls, emitter, idle } = fakePage([{ late: CHANGED }, { late: 'net::ERR_ABORTED' }]);
    await page.goto('/a');
    expect(urls).toEqual(['/a', '/a']);
    expect(emitter.listenerCount('requestfailed')).toBe(idle);
    expect(['request', 'requestfinished'].map((n) => emitter.listenerCount(n))).toEqual([0, 0]);
  });

  it('loads again when the document itself was cancelled, and on a reload', async () => {
    const { page, urls } = fakePage([{ throws: `page.goto: ${CHANGED} at /a` }, {}, { failed: [CHANGED] }, {}]);
    await page.goto('/a');
    await page.reload();
    expect(urls).toEqual(['/a', '/a', '(reload)', '(reload)']);
  });

  it('never repeats another failure', async () => {
    const refused = fakePage([{ throws: 'page.goto: net::ERR_CONNECTION_REFUSED at /a' }, {}]);
    await expect(refused.page.goto('/a')).rejects.toThrow('ERR_CONNECTION_REFUSED');
    const blocked = fakePage([{ failed: ['net::ERR_ABORTED', 'csp', 'net::ERR_FAILED'] }, {}]);
    await blocked.page.goto('/a');
    expect([refused.urls, blocked.urls]).toEqual([['/a'], ['/a']]);
  });

  it('loads the page again when a load of its own lost a part, until one is whole', async () => {
    const { page, urls, loses } = fakePage([{}, { failed: [CHANGED] }, {}]);
    await page.goto('/a');
    loses(CHANGED);
    loses(CHANGED); // one change cancels everything in flight
    await settle();
    expect(urls).toEqual(['/a', '(reload)', '(reload)']);
    loses(CHANGED, 'fetch', '/assets/sqlite3.wasm');
    await settle();
    expect(urls).toHaveLength(4);
  });

  it('leaves a load of the page alone when it lost a call to the backend or failed by itself', async () => {
    const { page, urls, loses } = fakePage([{}]);
    await page.goto('/a');
    loses(CHANGED, 'fetch', '/api/v1/me');
    loses('net::ERR_FAILED');
    loses('net::ERR_ABORTED');
    await settle();
    expect(urls).toEqual(['/a']);
  });

  // K2 of P25: the store Worker was lost on the way back from the sign-in. Chromium names the script of a Worker "aborted",
  // whatever the reason, and the page waited for its store until the test gave up
  it('loads the page again when a Worker did not start because its script was cancelled', async () => {
    const { page, urls, loses, complains } = fakePage([{}, {}, {}]);
    await page.goto('/a');
    loses('net::ERR_ABORTED', 'script', '/worker.ts');
    await settle();
    expect(urls).toEqual(['/a']); // the page left, or ended the Worker
    complains('/worker.ts');
    await settle();
    expect(urls).toEqual(['/a', '(reload)']);
    complains('/worker.ts'); // each loss once
    complains('/other.ts'); // its script came: the error is its own
    await settle();
    expect(urls).toHaveLength(2);
    complains('/late.ts');
    loses('net::ERR_ABORTED', 'script', '/late.ts'); // the two are told in any order
    await settle();
    expect(urls).toHaveLength(3);
  });

  it('forgets a cancelled Worker script once another page is there', async () => {
    const { page, urls, loses, complains } = fakePage([{}, {}]);
    await page.goto('/a');
    loses('net::ERR_ABORTED', 'script', '/worker.ts');
    await page.goto('/b');
    complains('/worker.ts');
    await settle();
    expect(urls).toEqual(['/a', '/b']);
  });

  it('lets that load finish before the test loads another page', async () => {
    const { page, urls, loses } = fakePage([{}, {}, {}]);
    loses(CHANGED);
    await page.goto('/b');
    await settle();
    expect(urls).toEqual(['(reload)', '/b']);
  });

  it('gives up with the reason when the network never settles', async () => {
    const { page, urls } = fakePage(Array.from({ length: 50 }, () => ({ failed: [CHANGED] })));
    await expect(page.goto('/a')).rejects.toThrow('ERR_NETWORK_CHANGED');
    expect(urls.length).toBe(5);
  });

  // K2 of P24, round 1: the page lost /@react-refresh, was loaded again and was whole; the test still saw the first error
  it('drops what a lost load threw, also when it throws while the next one starts', async () => {
    const { page, errors } = fakePage([{ failed: [CHANGED], error: '$RefreshSig$ is not defined' }, { before: 'late, of the lost page' }]);
    await page.goto('/a');
    expect(errors).toEqual([]);
  });

  it('keeps every error of the page that stays', async () => {
    const { page, errors, throws } = fakePage([{ error: 'first' }, { failed: [CHANGED], error: 'lost' }, { error: 'second' }, { before: 'third', failed: ['net::ERR_FAILED'], error: 'fourth' }]);
    await page.goto('/a');
    expect(errors).toEqual(['first']);
    await page.goto('/b');
    expect(errors).toEqual(['first', 'second']);
    await page.goto('/c');
    throws('fifth');
    expect(errors).toEqual(['first', 'second', 'third', 'fourth', 'fifth']);
  });

  it('keeps the errors of a load that failed by itself', async () => {
    const { page, errors } = fakePage([{ error: 'its own', throws: 'page.goto: Timeout 30000ms exceeded' }]);
    await expect(page.goto('/a')).rejects.toThrow('Timeout');
    expect(errors).toEqual(['its own']);
  });

  it('drops what a load of the page threw after it lost a part', async () => {
    const { page, errors, loses, throws } = fakePage([{}, { error: 'of the whole page' }]);
    await page.goto('/a');
    throws('before the change');
    loses(CHANGED);
    throws('$RefreshSig$ is not defined');
    await settle();
    expect(errors).toEqual(['before the change', 'of the whole page']);
  });

  // Review of P24: the error list was read while the page was being loaded again, so it was empty whatever that page threw
  it('lets an error check wait for a reload of its own that still runs', async () => {
    const { page, errors, loses } = fakePage([{}, { failed: [CHANGED], error: 'of a lost page' }, { error: 'of the whole page' }]);
    await page.goto('/a');
    loses(CHANGED);
    expect(errors).toEqual([]);
    await ownReloadsEnded(page);
    expect(errors).toEqual(['of the whole page']);
  });

  it('has nothing to wait for when no reload runs, and does not hang when none succeeds', async () => {
    const quiet = fakePage([{}]);
    await quiet.page.goto('/a');
    expect(await ownReloadsEnded(quiet.page)).toEqual([]);
    const never = fakePage([{}, ...Array.from({ length: 50 }, () => ({ failed: [CHANGED] }))]);
    await never.page.goto('/a');
    never.loses(CHANGED);
    await ownReloadsEnded(never.page);
    expect(never.urls).toHaveLength(6);
  });

  it('fails a test that ended before the errors of such a reload were there', async () => {
    const run = (loads: Load[], body: (f: ReturnType<typeof fakePage>) => Promise<void> | void) => {
      const f = fakePage(loads);
      return providePage(f.page, async (page) => {
        await page.goto('/a');
        await body(f);
      });
    };
    const missed = run([{}, { error: 'of the whole page' }], ({ loses, errors }) => {
      loses(CHANGED);
      expect(errors).toEqual([]);
    });
    await expect(missed).rejects.toThrow('of the whole page');
    // the check came first, the reload ended before the test did
    const between = run([{}, { error: 'after the check' }], async ({ loses, errors }) => {
      loses(CHANGED);
      expect(errors).toEqual([]);
      await settle();
    });
    await expect(between).rejects.toThrow('after the check');
    await run([{}, { failed: [CHANGED], error: 'of a lost page' }, {}], ({ loses }) => { loses(CHANGED); });
    // errors outside such a reload are for the checks of the test alone
    await run([{ error: 'of the load asked for' }], ({ throws }) => { throws('later'); });
  });

  // Review of P24, r1: session.spec.ts has no listener, so nothing kept what the page loaded again threw
  it('fails a test without a listener of its own, and names each error once with two listeners', async () => {
    const silent = fakePage([{}, { failed: [CHANGED], error: 'of a lost page' }, { error: 'of the whole page' }], false);
    await expect(providePage(silent.page, async (page) => {
      await page.goto('/a');
      silent.loses(CHANGED);
      await settle();
    })).rejects.toThrow(/threw: of the whole page$/);
    const two = fakePage([{}, { error: 'of the whole page' }]);
    two.page.on('pageerror', () => undefined);
    await two.page.goto('/a');
    two.loses(CHANGED);
    expect(await ownReloadsEnded(two.page)).toEqual(['of the whole page']);
  });
});

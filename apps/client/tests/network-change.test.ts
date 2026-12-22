// SPDX-License-Identifier: AGPL-3.0-only
// The e2e page loads again when the host's network changed under it (e2e/network-change.ts): Chromium cancels the
// requests in flight with ERR_NETWORK_CHANGED whenever an interface appears (a Docker network of the self-host e2e, or
// of another project on the machine), and a page that lost one module never starts. Any other failure is the page's own
// and must stay a failure.
import { EventEmitter } from 'node:events';
import type { Page } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import { ridesOutNetworkChange } from '../e2e/network-change';

/** One page load: the error texts of its failed requests, what goto itself throws, and the error of a module that was
 * still in flight at the load event. */
type Load = { failed?: string[]; throws?: string; late?: string };

function fakePage(loads: Load[]) {
  const page = new EventEmitter();
  const urls: string[] = [];
  let afterLoad: (() => void) | null = null;
  const load = (url: string) => {
    urls.push(url);
    const l = loads.shift() ?? {};
    for (const errorText of l.failed ?? []) page.emit('requestfailed', { resourceType: () => 'script', url: () => '/x.js', failure: () => ({ errorText }) });
    if (l.late !== undefined) {
      const request = { resourceType: () => 'script', url: () => '/m.js', failure: () => ({ errorText: l.late }) };
      page.emit('request', request);
      afterLoad = () => page.emit('requestfailed', request);
    }
    return l.throws === undefined ? Promise.resolve(`response ${String(urls.length)}`) : Promise.reject(new Error(l.throws));
  };
  Object.assign(page, { goto: load, reload: () => load('(reload)'), waitForTimeout: () => {
    afterLoad?.();
    afterLoad = null;
    return Promise.resolve();
  } });
  return { page: ridesOutNetworkChange(page as unknown as Page), urls, emitter: page };
}
const CHANGED = 'net::ERR_NETWORK_CHANGED';

describe('ridesOutNetworkChange', () => {
  it('loads once when nothing went wrong', async () => {
    const { page, urls, emitter } = fakePage([{}]);
    expect(await page.goto('/a')).toBe('response 1');
    expect(urls).toEqual(['/a']);
    expect(emitter.listenerCount('requestfailed')).toBe(0);
  });

  it('loads again when a module of the page was cancelled by a network change', async () => {
    const { page, urls } = fakePage([{ failed: [CHANGED, CHANGED] }, { failed: [CHANGED] }, {}]);
    expect(await page.goto('/a')).toBe('response 3');
    expect(urls).toEqual(['/a', '/a', '/a']);
  });

  it('loads again when a module still in flight at the load event was cancelled', async () => {
    const { page, urls, emitter } = fakePage([{ late: CHANGED }, { late: 'net::ERR_ABORTED' }]);
    await page.goto('/a');
    expect(urls).toEqual(['/a', '/a']);
    expect(emitter.eventNames().filter((n) => emitter.listenerCount(n) > 0)).toEqual([]);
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

  it('gives up with the reason when the network never settles', async () => {
    const { page, urls } = fakePage(Array.from({ length: 50 }, () => ({ failed: [CHANGED] })));
    await expect(page.goto('/a')).rejects.toThrow('ERR_NETWORK_CHANGED');
    expect(urls.length).toBe(5);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Page loads that survive a network change of the host. Chromium cancels every request in flight with
// ERR_NETWORK_CHANGED when an interface appears or goes, loopback requests included. The self-host e2e starts its Docker
// networks beside the browser lanes of verify:smoke, and other projects on the machine start theirs at any time; a page
// that lost one module that way never mounts, and the test fails without a fault in the app. So exactly that error makes
// `goto` and `reload` load the page again, and the page is loaded again when it loses a part of itself in a load no test
// asked for, such as the way back from the sign-in; every other failure stays one. `test` is Playwright's with such a
// `page`; a spec that opens its own page wraps it with ridesOutNetworkChange. (Electron serves app:// without the network.)
import { test as base, type Page, type Request } from '@playwright/test';

const CHANGED = 'ERR_NETWORK_CHANGED';
const TRIES = 5;
const QUIET_MS = 50;
const QUIET_LIMIT_MS = 2_000;

const lostToChange = (r: Request) => r.failure()?.errorText.includes(CHANGED) === true;

/** Files the page is made of (code, styles, SQLite's .wasm), not its calls to a backend, which a test may hold open. */
const isPagePart = (r: Request) => ['document', 'script', 'stylesheet'].includes(r.resourceType()) || r.url().includes('.wasm');

/** Runs one page load and waits until the parts of the page are in, also those the load event does not wait for (Worker,
 * .wasm). Null when a network change cancelled one of them. */
async function loadOnce<T>(page: Page, load: () => Promise<T>): Promise<{ response: T } | null> {
  let changed = false;
  const inFlight = new Set<Request>();
  const started = (r: Request) => void (isPagePart(r) && inFlight.add(r));
  const finished = (r: Request) => void inFlight.delete(r);
  const failed = (r: Request) => {
    inFlight.delete(r);
    if (lostToChange(r)) changed = true;
  };
  page.on('request', started);
  page.on('requestfinished', finished);
  page.on('requestfailed', failed);
  try {
    const response = await load();
    const end = Date.now() + QUIET_LIMIT_MS;
    do await page.waitForTimeout(QUIET_MS); while (!changed && inFlight.size > 0 && Date.now() < end);
    return changed ? null : { response };
  } catch (e) {
    if (changed || String(e).includes(CHANGED)) return null;
    throw e;
  } finally {
    page.off('request', started);
    page.off('requestfinished', finished);
    page.off('requestfailed', failed);
  }
}

export function ridesOutNetworkChange(page: Page): Page {
  const again = async <T>(load: () => Promise<T>): Promise<T> => {
    for (let i = 0; i < TRIES; i++) {
      const loaded = await loadOnce(page, load);
      if (loaded) return loaded.response;
      await page.waitForTimeout(250); // interfaces come in groups
    }
    throw new Error(`the page did not load in ${String(TRIES)} tries: the host's network kept changing (${CHANGED})`);
  };
  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  /** Loads the test asked for and that still run: they look after themselves. */
  let asked = 0;
  let repair: Promise<void> | null = null;
  const ask = async <T>(load: () => Promise<T>): Promise<T> => {
    asked += 1;
    try {
      await repair; // two loads at once would interrupt each other
      return await again(load);
    } finally {
      asked -= 1;
    }
  };
  page.goto = (url, options) => ask(() => goto(url, options));
  page.reload = (options) => ask(() => reload(options));
  page.on('requestfailed', (r) => {
    if (asked > 0 || repair !== null || !isPagePart(r) || !lostToChange(r)) return;
    console.log(`network change: ${r.url()} was lost in a load of the page's own; loading the page again`);
    repair = page.waitForTimeout(250).then(() => again(() => reload())).then(() => undefined, (e: unknown) => {
      if (!page.isClosed()) console.log(String(e)); // the test waits for the page and fails by itself
    }).finally(() => { repair = null; });
  });
  return page;
}

export const test = base.extend({
  page: async ({ page }, provide) => provide(ridesOutNetworkChange(page)),
});

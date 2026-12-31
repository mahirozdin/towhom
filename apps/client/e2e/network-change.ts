// SPDX-License-Identifier: AGPL-3.0-only
// Page loads that survive a network change of the host. Chromium cancels every request in flight with
// ERR_NETWORK_CHANGED when an interface appears or goes, loopback requests included. The self-host e2e starts its Docker
// networks beside the browser lanes of verify:smoke, and other projects on the machine start theirs at any time; a page
// that lost one module that way never mounts, and the test fails without a fault in the app. So exactly that error makes
// `goto` and `reload` load the page again, and the page is loaded again when it loses a part of itself in a load no test
// asked for, such as the way back from the sign-in; every other failure stays one. What the lost page threw goes with it
// (without /@react-refresh: "$RefreshSig$ is not defined"): a `pageerror` listener added to such a page with `on` hears of
// errors when the load is whole, and never of those of a page that was replaced. A test does not know of a load it did not
// ask for and may read its errors before that load is over: `test`, Playwright's with such a `page`, waits for the load at
// the end and fails with the errors that came with it. A spec that opens its own page wraps it with ridesOutNetworkChange
// and expects no errors from ownReloadsEnded, which knows them without a listener too, before it checks its own.
// The script a Worker starts with is told apart: Chromium calls its request "aborted" whatever the reason was, as it does when
// the page leaves. It is lost when the page also hears that the Worker did not start.
// (Electron serves app:// without the network.)
import { test as base, type ConsoleMessage, type Frame, type Page, type Request } from '@playwright/test';

const CHANGED = 'ERR_NETWORK_CHANGED';
const TRIES = 5;
const QUIET_MS = 50;
const QUIET_LIMIT_MS = 2_000;
const ABORTED = 'ERR_ABORTED';
/** What the page writes to its console when a Worker did not start, before the address of its script. */
export const WORKER_LOST = 'e2e: a Worker did not start: ';

/** Runs in the page before its own code. An error inside a running Worker is an ErrorEvent; a script that never came is not. */
function tellLostWorkers(prefix: string): void {
  const Native = globalThis.Worker;
  if (typeof Native !== 'function') return;
  globalThis.Worker = class Worker extends Native {
    constructor(script: string | URL, options?: WorkerOptions) {
      super(script, options);
      this.addEventListener('error', (e) => {
        if (!(e instanceof ErrorEvent)) console.debug(prefix + new URL(script, globalThis.location.href).href);
      });
    }
  };
}

const lostToChange = (r: Request) => r.failure()?.errorText.includes(CHANGED) === true;

/** Files the page is made of (code, styles, SQLite's .wasm), not its calls to a backend, which a test may hold open. */
const isPagePart = (r: Request) => ['document', 'script', 'stylesheet'].includes(r.resourceType()) || r.url().includes('.wasm');

/** Calls `lost` with the address of a part of the page that a network change cancelled; returns the end of it. */
function watchLosses(page: Page, lost: (url: string) => void): () => void {
  const cancelled = new Set<string>();
  const complained = new Set<string>();
  const both = (url: string) => {
    if (!cancelled.has(url) || !complained.has(url)) return;
    cancelled.delete(url);
    complained.delete(url);
    lost(url);
  };
  const failed = (r: Request) => {
    if (!isPagePart(r)) return;
    if (lostToChange(r)) lost(r.url());
    else if (r.resourceType() === 'script' && r.failure()?.errorText.includes(ABORTED) === true) {
      cancelled.add(r.url());
      both(r.url());
    }
  };
  const said = (m: ConsoleMessage) => {
    const text = m.text();
    if (!text.startsWith(WORKER_LOST)) return;
    complained.add(text.slice(WORKER_LOST.length));
    both(text.slice(WORKER_LOST.length));
  };
  const left = (f: Frame) => {
    if (f !== page.mainFrame()) return;
    cancelled.clear();
    complained.clear();
  };
  page.on('requestfailed', failed);
  page.on('console', said);
  page.on('framenavigated', left);
  return () => {
    page.off('requestfailed', failed);
    page.off('console', said);
    page.off('framenavigated', left);
  };
}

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
  const unwatch = watchLosses(page, () => { changed = true; });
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
    unwatch();
    page.off('request', started);
    page.off('requestfinished', finished);
    page.off('requestfailed', failed);
  }
}

const ownReloads = new WeakMap<Page, () => Promise<string[]>>();

/** Waits until no load runs that the page needed after a network change and the test did not ask for. The listeners of the
 * test have the errors of such loads by then; the answer is all of them since the page was wrapped. */
export const ownReloadsEnded = (page: Page): Promise<string[]> => ownReloads.get(page)?.() ?? Promise.resolve([]);

export function ridesOutNetworkChange(page: Page): Page {
  /** What the page threw during a load, for the listeners of the test; null while no load is watched. */
  let held: (() => void)[] | null = null;
  const release = () => {
    const errors = held ?? [];
    held = null;
    for (const tell of errors) tell();
  };
  /** `lost`: the page on screen lost a part already, so the first load replaces it too. */
  const again = async <T>(load: () => Promise<T>, lost = false): Promise<T> => {
    for (let i = 0; i < TRIES; i++) {
      // the lost page may throw until the next one is there
      let replaces = lost || i > 0;
      const arrived = (f: Frame) => {
        if (!replaces || f !== page.mainFrame()) return;
        replaces = false;
        held = [];
      };
      page.on('framenavigated', arrived);
      try {
        const loaded = await loadOnce(page, load);
        if (loaded) return loaded.response;
      } finally {
        page.off('framenavigated', arrived);
      }
      await page.waitForTimeout(250); // interfaces come in groups
    }
    throw new Error(`the page did not load in ${String(TRIES)} tries: the host's network kept changing (${CHANGED})`);
  };
  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  const on = page.on.bind(page) as (event: string, listener: (...args: never[]) => void) => Page;
  /** Errors of whole pages that a load the test did not ask for brought, whether or not the test listens. */
  const unasked: string[] = [];
  page.on = ((event: string, listener: (e: Error) => void) => on(event, event !== 'pageerror' ? listener : (e: Error) => {
    if (held === null) listener(e);
    else held.push(() => { listener(e); });
  })) as Page['on'];
  /** Loads the test asked for and that still run: they look after themselves. */
  let asked = 0;
  let repair: Promise<void> | null = null;
  on('pageerror', (e: Error) => {
    if (repair !== null) held?.push(() => { if (!page.isClosed()) unasked.push(e.message); });
  });
  const ask = async <T>(load: () => Promise<T>): Promise<T> => {
    asked += 1;
    try {
      await repair; // two loads at once would interrupt each other
      held ??= [];
      return await again(load);
    } finally {
      asked -= 1;
      if (asked === 0) release();
    }
  };
  page.goto = (url, options) => ask(() => goto(url, options));
  page.reload = (options) => ask(() => reload(options));
  void page.addInitScript(tellLostWorkers, WORKER_LOST).catch(() => undefined); // a page that is closed already
  watchLosses(page, (url) => {
    if (asked > 0 || repair !== null) return;
    console.log(`network change: ${url} was lost in a load of the page's own; loading the page again`);
    held = [];
    repair = page.waitForTimeout(250).then(() => again(() => reload(), true)).then(() => undefined, (e: unknown) => {
      if (!page.isClosed()) console.log(String(e)); // the test waits for the page and fails by itself
    }).finally(() => {
      repair = null;
      release();
    });
  });
  ownReloads.set(page, async () => {
    while (repair !== null) await repair;
    return unasked;
  });
  return page;
}

/** Gives a test its wrapped page. The test fails when a load it did not ask for brought errors, also when it looked at its
 * errors before they were there. */
export async function providePage(page: Page, provide: (page: Page) => Promise<void>): Promise<void> {
  await provide(page);
  const errors = await ownReloadsEnded(page);
  if (errors.length > 0) throw new Error(`the page, loaded again after a network change, threw: ${errors.join('; ')}`);
}

export const test = base.extend({
  page: async ({ page }, provide) => providePage(ridesOutNetworkChange(page), provide),
});

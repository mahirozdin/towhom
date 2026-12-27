// SPDX-License-Identifier: AGPL-3.0-only
// P11.09 — UX-13 connection / sync health and the offline cache scope on every surface (docs/product/ux.md UX-13:
// "Offline state, last successful sync, pending operations, reconnect, provider outage, retry, human-readable
// errors"; docs/architecture/client.md "Local storage and offline": scope per mailbox, narrowing purges local data
// only, the UI states that the cache is rebuildable): the real workspace, health line and mail runtimes over the real
// store Worker (e2e/harness/health.tsx). The scenarios run in Chromium, Firefox and WebKit (health.spec.ts) and in the
// Electron shell (health-electron.spec.ts), all four in verify:smoke (playwright.surfaces.config.ts).
// Expected:
//   * after a successful run: "Up to date, just now" in the foot of the sidebar; no notice and no Retry button;
//   * no response: "Offline." with what still works; changes made offline (opening marks read, archive) are kept and
//     counted as waiting;
//   * the server answers 503: "The ToWhom server is not available."; Retry now runs the sync again; once the server is
//     back the waiting changes are sent (accepted) and the line says up to date;
//   * a mailbox the backend reports degraded: provider outage, named on its row in the details;
//   * narrowing Gmail (iş) to 30 days says first that 2 messages leave this device and nothing changes on the server;
//     after confirming, a1 keeps its body, a2 and a3 do not, and no action was queued for them;
//   * Turkish: a device that has never synced and is offline says so.
import { expect, type Page } from '@playwright/test';

export const HARNESS = '/e2e/harness/health.html';
/** The harness URL with a query string on the surface under test (a path on the web, app://towhom in Electron). */
export type HarnessUrl = (query: string) => string;

type Harness = { setNetwork(m: string): void; kick(): Promise<void>; degrade(): Promise<void>; actions(): Promise<string[][]>; body(id: string): Promise<string | null> };
const h = <T,>(page: Page, fn: (x: Harness) => T | Promise<T>) =>
  page.evaluate(`(async () => (${fn.toString()})(globalThis.__towhomE2E))()`) as Promise<T>;

/** In the foot of the sidebar; over the list there is a notice only while something is wrong (P22.03). */
const line = (page: Page) => page.locator('[data-sync-foot]');

async function open(page: Page, url: string): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await expect(line(page)).toBeVisible();
  return errors;
}

export interface Scenario {
  name: string;
  run: (page: Page, url: HarnessUrl) => Promise<void>;
}

export const SCENARIOS: Scenario[] = [
  {
    name: 'health: up to date, offline with a waiting change, server outage with retry, reconnect sends it, provider outage',
    run: async (page, url) => {
      const errors = await open(page, url(''));
      await expect(line(page)).toHaveAttribute('data-level', 'ok');
      await expect(line(page)).toHaveText('Up to date, just now');
      await expect(page.locator('.sync-health')).toHaveCount(0);
      await expect(page.locator('[data-action="sync-retry"]')).toHaveCount(0);

      // the connection drops
      await h(page, (x) => x.setNetwork('offline'));
      await h(page, (x) => x.kick());
      await expect(line(page)).toHaveAttribute('data-level', 'offline');
      await expect(page.locator('.sync-health-level')).toHaveText('Offline.');
      await expect(page.locator('.sync-health-explain')).toHaveText(/keep reading and organizing mail on this device/);
      // opening a1 (marks it read) and archiving it offline: both stay on the device, counted as waiting; the archive
      // waits behind the mark-read in the mailbox's order
      await page.locator('.tree-item[data-view="all"]').click();
      await page.locator('.inbox-row[data-message-id="a1"]').click();
      await page.locator('.workspace-reader .mail-actions [data-action="archive"]').click();
      await expect(page.locator('.inbox-row[data-message-id="a1"]')).toHaveCount(0);
      await expect.poll(() => h(page, (x) => x.actions())).toEqual([['set_read', 'acc-a', 'RETRY_WAIT'], ['archive', 'acc-a', 'QUEUED']]);
      await expect(page.locator('.sync-health-waiting')).toHaveText('Changes waiting to be sent: 2.');

      // the server answers with an outage; Retry now tries again
      await h(page, (x) => x.setNetwork('down'));
      await page.locator('[data-action="sync-retry"]').click();
      await expect(line(page)).toHaveAttribute('data-level', 'server_unavailable');
      await expect(page.locator('.sync-health-level')).toHaveText('The ToWhom server is not available.');
      await expect(page.locator('.sync-health-explain')).toHaveText(/Nothing is lost\.$/);
      await expect(page.locator('.sync-health-waiting')).toHaveText('Changes waiting to be sent: 2.');

      // back: the waiting change is sent and accepted. First every run has ended: one still under way would meet the server
      // that is back, and take the notice with its button away
      await expect(page.locator('[data-action="sync-retry"]')).toBeEnabled();
      await h(page, (x) => x.setNetwork('ok'));
      await page.locator('[data-action="sync-retry"]').click();
      await expect(line(page)).toHaveAttribute('data-level', 'ok');
      // a change still in its retry back-off goes with the next run (the periodic one in the app)
      await expect.poll(async () => {
        await h(page, (x) => x.kick());
        return h(page, (x) => x.actions());
      }).toEqual([['set_read', 'acc-a', 'ACCEPTED'], ['archive', 'acc-a', 'ACCEPTED']]);
      await expect(line(page)).toHaveText('Up to date, just now');
      await expect(page.locator('.sync-health')).toHaveCount(0);

      // the backend reports Outlook degraded
      await h(page, (x) => x.degrade());
      await expect(line(page)).toHaveAttribute('data-level', 'provider_outage');
      await expect(page.locator('.sync-health-level')).toHaveText('A mail provider is having problems.');
      await page.locator('[data-action="sync-details"]').click();
      await expect(page.locator('.sync-health-mailboxes li[data-account-id="acc-b"] .mailbox-state')).toHaveText('Provider is having problems');
      await expect(page.locator('.sync-health-mailboxes li[data-account-id="acc-a"] .mailbox-state')).toHaveText('Connected');
      await expect(page.locator('[data-count="confirming"]')).toHaveText('Sent, waiting for the provider to confirm: 2');
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'offline scope: narrowing says what leaves this device, then removes local copies only; storage notice',
    run: async (page, url) => {
      const errors = await open(page, url(''));
      await page.locator('[data-action="sync-details"]').click();
      const acc = page.locator('.sync-health-scopes li[data-account-id="acc-a"]');
      await expect(acc).toHaveAttribute('data-scope', 'full');
      await expect(acc.locator('.scope-held')).toHaveText(/^3 messages on this device/);
      await expect(page.locator('.sync-health-storage')).toHaveText(/^Offline mail uses /);
      // unless the surface reports persistent storage, the page says the device may clear the copy
      const persisted = await page.evaluate(async () => (await navigator.storage?.persisted?.()) ?? false);
      if (persisted) await expect(page.locator('.sync-health-eviction')).toHaveCount(0);
      else await expect(page.locator('.sync-health-eviction')).toHaveText('This device may clear the offline copy when space runs low. Your mail stays on the server and downloads again.');

      await acc.locator('select[name="offline-scope"]').selectOption('30');
      await expect(acc.locator('.scope-confirm p')).toHaveText(/^"Last 30 days" removes 2 messages \(.+\) from this device only\. Nothing changes on the server or at your mail provider\.$/);
      await acc.locator('[data-action="scope-cancel"]').click();
      await expect(acc).toHaveAttribute('data-scope', 'full');
      expect(await h(page, (x) => x.body('a2'))).toBe('Cached body of a2');

      await acc.locator('select[name="offline-scope"]').selectOption('30');
      await acc.locator('[data-action="scope-confirm"]').click();
      await expect(acc.locator('.scope-result')).toHaveText('Saved. 2 messages were removed from this device.');
      await expect(acc).toHaveAttribute('data-scope', '30');
      await expect(acc.locator('.scope-held')).toHaveText(/^1 message on this device/);
      expect(await h(page, (x) => x.body('a1'))).toBe('Cached body of a1');
      expect(await h(page, (x) => x.body('a2'))).toBeNull();
      expect(await h(page, (x) => x.body('a3'))).toBeNull();
      expect(await h(page, (x) => x.actions())).toEqual([]);
      // the messages are still listed
      await page.locator('[data-action="sync-details-close"]').click();
      await page.locator('.tree-item[data-view="all"]').click();
      await expect(page.locator('.inbox-row[data-message-id="a3"]')).toHaveCount(1);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'Turkish: a device that never synced and is offline says so',
    run: async (page, url) => {
      const errors = await open(page, url('?locale=tr&net=offline'));
      await expect(line(page)).toHaveAttribute('data-level', 'offline');
      await expect(page.locator('.sync-health-status')).toHaveText('Çevrimdışı. Son eşitleme: bu cihazda hiç yapılmadı.');
      await expect(page.locator('[data-action="sync-retry"]')).toHaveText('Şimdi yeniden dene');
      expect(errors).toEqual([]);
    },
  },
];

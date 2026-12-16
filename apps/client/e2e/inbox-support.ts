// SPDX-License-Identifier: AGPL-3.0-only
// P11.01 — UX-01 Important + Unified Inbox on every surface (docs/product/ux.md, docs/product/smart-boxes.md): the
// real ImportantInbox over the real store Worker (e2e/harness/inbox.tsx). Expected:
//   * Important lists important mail of every active mailbox, newest first, with its mailbox; mail outside a provider
//     inbox (archive, junk), not-important mail and a disabled mailbox never appear;
//   * the unread counter counts unread Important mail and follows the account filter;
//   * the review surface shows needs-review and not-yet-classified mail, each marked as such;
//   * every row has "Why important?" explaining the model's signals as uncertain, in English and Turkish;
//   * nothing in these views writes a provider action (I-07).
// The scenarios run in Chromium, Firefox and WebKit (inbox.spec.ts) and in the Electron shell
// (inbox-electron.spec.ts), all four in verify:smoke (playwright.surfaces.config.ts, P11.18).
import { expect, type Page } from '@playwright/test';

export const HARNESS = '/e2e/harness/inbox.html';

const rowIds = (page: Page) => page.locator('.inbox-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id')));

async function open(page: Page, url: string): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  return errors;
}

/** The harness URL with a query string on the surface under test (a path on the web, app://towhom in Electron). */
export type HarnessUrl = (query: string) => string;

export interface Scenario {
  name: string;
  run: (page: Page, url: HarnessUrl) => Promise<void>;
}

export const SCENARIOS: Scenario[] = [
  {
    name: 'Important across mailboxes, account filter, unread counter, review surface, "Why important?"',
    run: async (page, url) => {
      const errors = await open(page, url(''));
      const unified = page.locator('.mail.unified');

      // Important: every active mailbox, newest first, provider inbox only
      await expect(unified).toHaveAttribute('data-active-view', 'important');
      await expect(page.locator('.inbox-row')).toHaveCount(3);
      expect(await rowIds(page)).toEqual(['b1', 'a1', 'a2']);
      await expect(page.locator('.inbox-row[data-message-id="b1"] .inbox-account')).toHaveText('fastmail');
      await expect(page.locator('.inbox-row[data-message-id="a1"] .inbox-account')).toHaveText('gmail');
      await expect(page.locator('.inbox-row[data-message-id="b1"] .inbox-subject')).toHaveText('東京オフィスの件');
      await expect(page.locator('[data-count="important-unread"]')).toHaveText('2');
      await expect(page.locator('[data-count="important-unread"]')).toHaveAttribute('aria-label', '2 unread');
      await expect(page.locator('[data-count="review"]')).toHaveText('3');

      // "Why important?" on every item
      await expect(page.locator('[data-action="why"]')).toHaveCount(3);
      await page.locator('[data-action="why"][data-message-id="a1"]').click();
      const panel = page.locator('.why-panel');
      await expect(panel).toHaveAttribute('data-why', 'a1');
      await expect(panel.locator('[data-reason]')).toHaveText(['Mentions a deadline', 'Seems to ask you to do something']);
      await expect(panel).toContainText('not certainties');
      await panel.getByRole('button', { name: 'Close' }).click();
      await expect(panel).toHaveCount(0);
      await page.locator('[data-action="why"][data-message-id="a2"]').click();
      await expect(page.locator('.why-panel')).toContainText('no single signal stood out');
      await expect(page.locator('[data-action="why-close"]')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.locator('.why-panel')).toHaveCount(0);

      // account filter: the disabled mailbox is not offered; one mailbox narrows list and counter
      await expect(page.locator('#unified-account-filter option')).toHaveText(['All mailboxes', 'gmail', 'fastmail']);
      await page.locator('#unified-account-filter').selectOption('acc-a');
      await expect(unified).toHaveAttribute('data-filter', 'acc-a');
      await expect.poll(() => rowIds(page)).toEqual(['a1', 'a2']);
      await expect(page.locator('[data-count="important-unread"]')).toHaveText('1');
      await expect(page.locator('.inbox-account')).toHaveCount(0);

      // review surface: needs review + not classified yet, never hidden
      await page.locator('[data-view="review"]').click();
      await expect(unified).toHaveAttribute('data-active-view', 'review');
      await expect.poll(() => rowIds(page)).toEqual(['a4', 'a5']);
      await expect(page.locator('.inbox-row[data-message-id="a4"] .inbox-importance')).toHaveText('Needs review');
      await expect(page.locator('.inbox-row[data-message-id="a5"] .inbox-importance')).toHaveText('Not classified yet');
      await page.locator('[data-action="why"][data-message-id="a5"]').click();
      await expect(page.locator('.why-panel h3')).toHaveText('Why is this here?');
      await expect(page.locator('.why-panel')).toContainText('has not read this message yet');
      await page.locator('#unified-account-filter').selectOption('');
      await expect.poll(() => rowIds(page)).toEqual(['a4', 'a5', 'b2']);

      // opening a message shows it in the reader; the views wrote nothing (I-07)
      await page.locator('.inbox-row[data-message-id="b2"]').click();
      await expect(page.locator('#reader-subject')).toHaveText('Weekly digest');
      const actions = await page.evaluate(async () => {
        const h = (globalThis as unknown as { __towhomE2E: { actions(): Promise<unknown[]> } }).__towhomE2E;
        return h.actions();
      });
      expect(actions).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'Turkish Unified Inbox',
    run: async (page, url) => {
      const errors = await open(page, url('?locale=tr'));
      await expect(page.locator('.inbox-row')).toHaveCount(3);
      await expect(page.locator('button[data-view="important"]')).toContainText('Önemli');
      await expect(page.locator('[data-count="important-unread"]')).toHaveAttribute('aria-label', '2 okunmamış');
      await expect(page.locator('[data-action="why"]').first()).toHaveText('Neden önemli?');
      await page.locator('[data-action="why"][data-message-id="b1"]').click();
      await expect(page.locator('.why-panel [data-reason]')).toHaveText(['Gönderen yanıt bekliyor gibi görünüyor']);
      await expect(page.locator('.why-panel')).toContainText('kesin bilgi değildir');
      expect(errors).toEqual([]);
    },
  },
];

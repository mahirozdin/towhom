// SPDX-License-Identifier: AGPL-3.0-only
// P11.03 — UX-03 Reader on every surface (docs/product/ux.md, ADR-0003, .claude/rules/mime-reader.md): the real
// MessageReader over the real store Worker (e2e/harness/reader.tsx). Expected:
//   * thread view: the thread's three messages of this account oldest first (never the other account's message with
//     the same thread ID), the opened one expanded, the others collapsed until clicked;
//   * the real sender address, a notice for a display name showing another address, and Reply-To;
//   * the body in the sandboxed frame (no script runs, no remote request), the quoted history collapsed and opened in
//     its own sandboxed frame on click; headers as text and the source escaped in a sandboxed frame;
//   * EN + TR; nothing here writes a provider action (I-07, I-08).
// The scenarios run in Chromium, Firefox and WebKit (reader.spec.ts) and in the Electron shell
// (reader-electron.spec.ts), all four in verify:smoke (playwright.surfaces.config.ts, P11.18).
import { expect, type Page } from '@playwright/test';

export const HARNESS = '/e2e/harness/reader.html';

async function open(page: Page, url: string): Promise<{ errors: string[]; remote: string[] }> {
  const errors: string[] = [];
  const remote: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => {
    if (r.url().includes('tracker.example') || r.url().includes('evil.example')) remote.push(r.url());
  });
  await page.goto(url);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  return { errors, remote };
}

const hostState = (page: Page) => page.evaluate(async () => {
  const h = (globalThis as unknown as { __towhomE2E: { signals: unknown[]; actions(): Promise<unknown[]> } }).__towhomE2E;
  return { signals: h.signals.length, actions: await h.actions() };
});

/** The harness URL with a query string on the surface under test (a path on the web, app://towhom in Electron). */
export type HarnessUrl = (query: string) => string;

export interface Scenario {
  name: string;
  run: (page: Page, url: HarnessUrl) => Promise<void>;
}

export const SCENARIOS: Scenario[] = [
  {
    name: 'thread, real sender and Reply-To, sandboxed body, collapsed quote, headers and source',
    run: async (page, url) => {
      const { errors, remote } = await open(page, url(''));
      await expect(page.locator('#reader-subject')).toHaveText('Fatura');

      // thread view
      const items = page.locator('.reader-thread > li');
      await expect(items).toHaveCount(3);
      expect(await items.evaluateAll((els) => els.map((e) => [e.getAttribute('data-message-id'), e.getAttribute('data-expanded')])))
        .toEqual([['r1', 'false'], ['r2', 'true'], ['r3', 'false']]);
      await expect(page.locator('.reader-thread')).toHaveAttribute('aria-label', '3 messages in this conversation');
      await expect(page.locator('[data-message-id="x1"]')).toHaveCount(0);

      // real sender + Reply-To
      const card = page.locator('.reader-message[data-message-id="r2"]');
      await expect(card.locator('[data-sender-address]')).toHaveText('billing@evil.example');
      await expect(card.locator('[data-warning="name-address"]')).toContainText('This message came from billing@evil.example');
      await expect(card.locator('[data-warning="reply-to"]')).toHaveText('Replies go to collect@evil.example, not to the sender.');

      // sandboxed body; quote collapsed until asked for
      await expect(card).toHaveAttribute('data-reader', 'ready');
      const frames = card.locator(':scope > .reader-body > iframe.reader-frame, .reader-quoted iframe');
      await expect(frames).toHaveCount(1);
      const main = card.locator(':scope > .reader-body > iframe.reader-frame');
      await expect(main).toHaveAttribute('sandbox', 'allow-same-origin');
      await expect(main).toHaveAttribute('data-remote-blocked', '1');
      await expect(page.frameLocator('.reader-message[data-message-id="r2"] > .reader-body > iframe.reader-frame').locator('body'))
        .toContainText('Ödeme bilgileri değişti');
      await expect(page.frameLocator('.reader-message[data-message-id="r2"] > .reader-body > iframe.reader-frame').locator('body')).not.toContainText('Eski fatura');
      const toggle = card.locator('[data-action="quoted"]');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(card.locator('.reader-quoted iframe')).toHaveAttribute('sandbox', 'allow-same-origin');
      await expect(page.frameLocator('.reader-message[data-message-id="r2"] .reader-quoted iframe').locator('body')).toContainText('Eski fatura metni');

      // headers as text, source escaped in a sandboxed frame
      const tool = async (action: string) => {
        await card.locator('[data-action="more"]').click();
        await card.locator(`[role="menu"] [data-action="${action}"]`).click();
      };
      await tool('headers');
      await expect(card.locator('[data-panel="headers"]')).toBeFocused();
      await expect(card.locator('.reader-headers dt')).toHaveText(['From', 'Reply-To', 'X-Probe']);
      await expect(card.locator('.reader-headers dd').nth(2)).toHaveText('<img src=x onerror="parent.__towhomE2E.signals.push(1)">');
      await expect(card.locator('.reader-headers img')).toHaveCount(0);
      await tool('source');
      await expect(card.locator('.reader-source iframe')).toHaveAttribute('sandbox', 'allow-same-origin');
      await expect(page.frameLocator('.reader-message[data-message-id="r2"] .reader-source iframe').locator('body'))
        .toContainText('<script>parent.__towhomE2E.signals.push(1)</script>');

      // expanding a collapsed message loads it in place
      await page.locator('[data-action="expand"][data-message-id="r3"]').click();
      await expect(page.locator('.reader-thread > li[data-message-id="r3"]')).toHaveAttribute('data-expanded', 'true');
      const r3 = page.locator('.reader-message[data-message-id="r3"]');
      await expect(r3).toHaveAttribute('data-reader', 'ready');
      await expect(r3.locator('[data-sender-address]')).toHaveText('can@example.org');
      await expect(r3.locator('[data-warning]')).toHaveCount(0);
      await expect(r3.locator('[data-action="quoted"]')).toHaveAttribute('aria-expanded', 'false');

      const state = await hostState(page);
      expect(state).toEqual({ signals: 0, actions: [] });
      expect(remote).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'Turkish reader',
    run: async (page, url) => {
      const { errors } = await open(page, url('?locale=tr'));
      await expect(page.locator('.reader-thread')).toHaveAttribute('aria-label', 'Bu konuşmada 3 ileti');
      const card = page.locator('.reader-message[data-message-id="r2"]');
      await expect(card.locator('[data-warning="reply-to"]')).toHaveText('Yanıtlar gönderene değil, collect@evil.example adresine gider.');
      await expect(card.locator('[data-action="quoted"]')).toHaveText('Alıntılanan metni göster');
      await card.locator('[data-action="more"]').click();
      await expect(card.locator('[data-action="headers"]')).toHaveText('Ayrıntılar');
      await expect(card.locator('[data-action="source"]')).toHaveText('Kaynağı göster');
      expect(errors).toEqual([]);
    },
  },
];

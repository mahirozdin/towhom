// SPDX-License-Identifier: AGPL-3.0-only
// P22.35 in a real browser (docs/development/live-mvp/p22-walk-2.md), over the shipped app of design-support.ts. Expected:
//   * after J the keys of the browser scroll the open message: Space, PageDown and End;
//   * in a conversation of 25 with a middle message open a button stands before it and one after it, each with its own count;
//   * at 360 px an opened message of the conversation has its fold button and its menu whole on the screen, without an axe
//     violation, and is answered from there: the message goes to its sender;
//   * a mail address in a text starts a message here.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { BOXES, DesignBackend, openDesign, row, settled } from './design-support';
import { test } from './network-change';

test.use({ timezoneId: 'Europe/Istanbul', locale: 'tr-TR', reducedMotion: 'reduce' });

const LONG = Array.from({ length: 500 }, (_, i) => `Satır ${i + 1}: kuzey salonunun ölçüsü.`).join('\n');
const WHO = [['Marcus Hale', 'marcus.hale@halelegal.example'], ['Priya Nair', 'priya@nairlighting.example'], ['Işıl Şahin', 'isil@sahinklinik.example']] as const;

/** A long mail, and under it a conversation of 25; its message 14 is unread and from Priya. */
async function open(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  const boxes = BOXES().slice(0, 1);
  const first = boxes[0];
  if (!first) throw new Error('no mailbox');
  first.mails = [
    { from: ['Selin Arıkan', 'selin@arikanmimarlik.example'], subject: 'Uzun ileti', snippet: 'Satır 1', ago: 5, text: LONG, files: [['a.pdf', 'application/pdf', 1000]] },
    ...Array.from({ length: 25 }, (_, i) => {
      const n = 25 - i;
      const [name, address] = WHO[(n - 1) % 3] ?? WHO[0];
      return { from: [name, address] as [string, string], subject: `Kuzey salonu ${n}`, snippet: `Not ${n}`, ago: 10 + i, thread: 't-hall', text: `Not ${n}\n\nBana yazın: ofis@halelegal.example`, ...(n === 14 ? { unread: true as const } : {}) };
    }),
  ];
  const fake = new DesignBackend(boxes);
  await openDesign(page, fake);
  return fake;
}
const top = (page: Page) => page.locator('.reader-scroll').evaluate((x) => x.scrollTop);
const conversation = (page: Page) => page.locator('.reader-thread > li').evaluateAll((all) => all.map((li) => (li.querySelector('.reader-more-messages') ? li.textContent : (li as HTMLElement).dataset['expanded'])));

test('1440 px: after J the keys that scroll reach the text', async ({ page }) => {
  await open(page, 1440, 900);
  await page.keyboard.press('j');
  await expect(page.locator('.reader-message[data-reader="ready"]')).toBeVisible();
  await expect.poll(() => page.locator('.reader-scroll').evaluate((x) => x.scrollHeight)).toBeGreaterThan(5000);
  let was = await top(page);
  for (const key of ['Space', 'PageDown', 'End']) {
    await page.keyboard.press(key);
    await expect.poll(() => top(page), key).toBeGreaterThan(was + 100);
    was = await top(page);
  }
});

test('1440 px: in a long conversation each button stands where its messages are', async ({ page }) => {
  await open(page, 1440, 900);
  await page.locator('.mail-list .inbox').evaluate((x) => { x.scrollTop = 700; });
  await row(page, 'Kuzey salonu 13').click();
  await expect.poll(() => conversation(page)).toEqual(['false', '11 ileti daha göster', 'true', 'false', '9 ileti daha göster', 'false', 'false']);
  await page.locator('[data-action="more-messages"]').nth(1).click();
  await expect(page.locator('.reader-collapsed:focus')).toContainText('Not 15');
  await expect.poll(async () => (await conversation(page)).length).toBe(15);
});

test('360 px: a message of the conversation is read, answered and folded where it stands', async ({ page }, info) => {
  const fake = await open(page, 360, 740);
  await page.locator('.mail-list .inbox').evaluate((x) => { x.scrollTop = 700; });
  await row(page, 'Kuzey salonu 13').click();
  // the unread one stands outside the buttons (P22.47)
  const closed = page.locator('.reader-collapsed[data-unread="true"]');
  await closed.focus();
  await expect(closed).toContainText('Okunmamış');
  await page.screenshot({ path: info.outputPath('closed.png') });
  await page.keyboard.press('Enter');
  const card = page.locator('.reader-message:focus');
  await expect(card).toHaveAttribute('data-reader', 'ready');
  await expect(card).toHaveAttribute('aria-label', 'Priya Nair');
  await settled(page, fake);
  await page.screenshot({ path: info.outputPath('open.png') });
  await expect(card.locator('[data-action="collapse"]')).toBeInViewport({ ratio: 1 });
  await expect(card.locator('[data-action="more"]')).toBeInViewport({ ratio: 1 });
  expect(await page.locator('.reader-scroll').evaluate((x) => x.scrollWidth - x.clientWidth)).toBe(0);
  expect((await new AxeBuilder({ page }).include('.workspace-reader').analyze()).violations).toEqual([]);
  await page.locator('.reader-message[aria-label="Priya Nair"] [data-action="collapse"]').click();
  await expect(page.locator('.reader-collapsed:focus')).toContainText('Not 14');
  await expect(page.locator('.reader-collapsed:focus')).not.toContainText('Okunmamış');
  await page.keyboard.press('Enter');
  await page.locator('.reader-message[aria-label="Priya Nair"] [data-action="more"]').click();
  await page.screenshot({ path: info.outputPath('menu.png') });
  await page.locator('.reader-message [role="menuitem"][data-action="reply"]').click();
  await expect(page.locator('.composer-row[data-field="to"]')).toHaveAttribute('data-value', /priya@nairlighting\.example/);
});

test('1440 px: a mail address in a text starts a message here', async ({ page }) => {
  await open(page, 1440, 900);
  await row(page, 'Kuzey salonu 25').click();
  await page.frameLocator('.reader-message iframe.reader-frame').getByText('ofis@halelegal.example').click();
  await expect(page.locator('.composer-row[data-field="to"]')).toHaveAttribute('data-value', /ofis@halelegal\.example/);
  await expect(page.locator('#composer-to')).toBeFocused();
  expect(page.context().pages()).toHaveLength(1);
});

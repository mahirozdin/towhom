// SPDX-License-Identifier: AGPL-3.0-only
// P22.32 — what a list of a Gmail mailbox says, where a browser has to show it (docs/development/live-mvp/p22-walk-2.md), over the
// shipped app of design-support.ts. Expected:
//   * after Archive in a label the button stands at the same pixels and is off, so a second click there deletes nothing;
//   * a row whose headers are on their way is as high as the others, and its two lines stand inside it;
//   * under a draft one line stands in place of the answers and fits, from 390 to 1440 px.
import { expect, type Page } from '@playwright/test';
import { APPEARANCE_VERSION } from '../src/design/appearance';
import { BOXES, DesignBackend, NOW, openDesign } from './design-support';
import { test } from './network-change';

test.use({ timezoneId: 'Europe/Istanbul', locale: 'tr-TR', reducedMotion: 'reduce' });

/** One Gmail mailbox: its newest message is also under a label, the last one is a draft of another program. */
function gmail(): DesignBackend {
  const box = BOXES().slice(1, 2);
  // openDesign() waits for a file of the newest message
  box.forEach((x) => { if (x.mails[0]) x.mails[0].files = [['masa.pdf', 'application/pdf', 1000]]; });
  const fake = new DesignBackend(box);
  const b = fake.boxes[0]?.b;
  if (!b) throw new Error('no mailbox');
  const folder = (name: string) => [...b.folders.values()].find((f) => f.name === name);
  const all = folder('Tüm Postalar');
  if (all) all.role = 'all';
  const id = (name: string) => folder(name)?.folder_id ?? '';
  const mails = [...b.messages.values()];
  mails.forEach((m, i) => {
    m.folder_ids = i === mails.length - 1 ? [id('Tüm Postalar'), id('Taslaklar')] : [...m.folder_ids, id('Tüm Postalar'), ...(i === 0 ? [id('Müşteriler')] : [])];
    m.flags = { ...m.flags, draft: i === mails.length - 1 };
  });
  return fake;
}
async function choose(page: Page, name: string): Promise<void> {
  if (await page.locator('.list-bar [data-action="boxes"]').isVisible()) await page.locator('.list-bar [data-action="boxes"]').click();
  await page.locator('.workspace-sidebar [data-folder-id]').filter({ hasText: name }).click();
}

test('a second click where Archive was deletes nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = gmail();
  await openDesign(page, fake);
  await choose(page, 'Müşteriler');
  await page.locator('.inbox-row').first().click();
  const archive = page.locator('.reader-bar [data-action="archive"]');
  const before = await archive.boundingBox();
  if (!before) throw new Error('no Archive');
  const at = [before.x + before.width / 2, before.y + before.height / 2] as const;
  await page.mouse.click(...at);
  await expect(archive).toHaveAttribute('aria-disabled', 'true');
  await expect(page.locator('.mail-notice')).toBeVisible();
  expect(await archive.boundingBox()).toEqual(before);
  await page.mouse.click(...at);
  await expect(page.locator('.inbox-row')).toHaveCount(1);
  await expect.poll(() => fake.boxes[0]?.b.applied.map((a) => a.body.action).filter((a) => a !== 'set_read')).toEqual(['archive']);
});

for (const density of ['comfortable', 'compact']) {
  test(`a row on its way has the height of the others (${density})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const fake = gmail();
    await openDesign(page, fake, { v: APPEARANCE_VERSION, density });
    // the headers of what comes now never arrive
    await page.route((url) => url.pathname.endsWith('/envelopes'), () => undefined);
    const b = fake.boxes[0]?.b;
    b?.createMessage(NOW.getTime(), [[...b.folders.values()][0]?.folder_id ?? '']);
    await page.evaluate(() => void globalThis.dispatchEvent(new Event('online')));
    const row = page.locator('.inbox-row[data-loading]');
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).not.toContainText(/bilinmeyen gönderen|konu yok/);
    expect(await row.locator('.avatar').count()).toBe(density === 'compact' ? 0 : 1);
    const other = await page.locator('.inbox-row:not([data-loading])').first().boundingBox();
    const box = await row.boundingBox();
    expect(box?.height).toBe(other?.height);
    const lines = await row.locator('.skeleton-line').evaluateAll((all) => all.map((el) => el.getBoundingClientRect()).map((r) => ({ top: r.top, bottom: r.bottom, width: r.width })));
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      expect(l.width).toBeGreaterThan(60);
      expect(l.top).toBeGreaterThan(box?.y ?? Infinity);
      expect(l.bottom).toBeLessThan((box?.y ?? 0) + (box?.height ?? 0));
    }
    expect(lines[1]?.top).toBeGreaterThan(lines[0]?.bottom ?? Infinity);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/row-${density}.png` });
  });
}

for (const width of [390, 800, 1440]) {
  test(`a draft of another program says where it goes on (${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openDesign(page, gmail());
    if (width === 800) await page.locator('[data-action="toggle-sidebar"]').click();
    await choose(page, 'Taslaklar');
    await expect(page.locator('.inbox-row .inbox-sender')).toHaveText('Kime: Deniz Aksoy');
    await page.locator('.inbox-row').click();
    const line = page.locator('.reply-actions');
    await expect(line).toHaveText('Bu bir taslak. Yazıldığı programda ya da cihazda tamamlayın.');
    await expect(line).toBeInViewport({ ratio: 1 });
    expect(await line.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/draft-${width}.png` });
  });
}

// SPDX-License-Identifier: AGPL-3.0-only
// P22.08 — one way through every screen of the mail in the shipped app, at any width: overflow.spec.ts measures each of them,
// states.spec.ts runs axe on each of them on a phone.
import { expect, type Page } from '@playwright/test';

/** The screens of the mail over LONG_BOXES, one after the other, each left as it was found; `check` is told what is on screen. */
export async function walk(page: Page, width: number, check: (what: string) => Promise<void>): Promise<void> {
  const phone = () => page.evaluate(() => document.querySelector('.workspace')?.getAttribute('data-layout') === 'one');
  const layout = await page.locator('.workspace').getAttribute('data-layout');
  const click = (selector: string) => page.locator(selector).filter({ visible: true }).first().click();
  const sidebar = async () => {
    if (await phone()) await click('.list-bar [data-action="boxes"]');
    else if (layout === 'two') await click('[data-action="toggle-sidebar"]');
  };
  const choose = async (selector: string) => {
    await sidebar();
    await click(`.workspace-sidebar ${selector}`);
  };
  const escape = () => page.keyboard.press('Escape');
  await check('list');
  await sidebar();
  // LONG_COUNT comes with the server's list and stands there as "99+" (P24.06), the widest count there is; the unread of the
  // mail that is really there is small, so every count is measured with that text once more
  await expect(page.locator('.tree-item[data-library="scheduled"] .tree-count').filter({ visible: true })).toHaveText('99+');
  await check('boxes');
  const short = await page.locator('.tree-count').evaluateAll((all, n) => all.map((el) => {
    const was = el.textContent;
    (el.firstChild as Text).data = n;
    return was;
  }), '99+');
  expect(short.length).toBeGreaterThan(2);
  await check('boxes, every count long');
  await page.locator('.tree-count').evaluateAll((all, was) => all.forEach((el, i) => { (el.firstChild as Text).data = was[i] ?? ''; }), short);
  // the user's own folders: the menu of a row, its dialogs, a refused name, the list of one (P25.07)
  const own = page.locator('.workspace-sidebar .folder-row').first();
  await expect(own).toBeVisible(); // its count goes once the message below was read
  await own.hover();
  await check('folder row');
  const menu = async (item: string) => {
    await own.hover();
    await own.locator('[data-action="folder-more"]').click();
    await expect(own.locator('.menu')).toBeVisible();
    if (item === 'rename') await check('folder menu');
    await own.locator(`[data-menu-item="${item}"]`).click();
    await expect(page.locator('.dialog')).toBeVisible();
  };
  for (const item of ['rename', 'look', 'delete']) {
    await menu(item);
    if (item === 'rename') {
      await page.locator('#folder-name').fill('x'.repeat(81));
      await page.keyboard.press('Enter');
      await expect(page.locator('.field-error')).toBeVisible();
    }
    await check(`folder, ${item}`);
    await escape();
    await expect(page.locator('.dialog')).toHaveCount(0);
  }
  // the editor of a filter (P25.08): what is there, the menu of the fields, the look, every kind of condition, a refused value, the question
  await menu('filter');
  await expect(page.locator('.preview-row').first()).toBeVisible();
  await check('filter editor');
  await click('.folder-editor [data-action="filter-field"]');
  await check('filter, fields');
  await escape();
  await click('.folder-editor [data-action="folder-look"]');
  await check('filter, look');
  await click('.folder-editor [data-action="folder-look"]');
  for (const field of ['subject', 'has_attachment', 'size', 'account']) {
    await click('.folder-editor [data-action="add-condition"]');
    await page.locator(`.folder-editor [data-menu-item="${field}"]`).click();
  }
  await click('.folder-editor [data-action="add-except"]');
  await page.locator('.folder-editor [data-menu-item="from"]').click();
  await page.locator('.filter-except .value-input').fill(`${'uzunbiradres'.repeat(5)}@${'alan'.repeat(12)}.example, gmail.com, com`);
  await page.keyboard.press('Enter');
  await expect(page.locator('.filter-except .field-error')).toBeVisible();
  await check('filter, many conditions');
  await escape();
  await expect(page.locator('[role="alertdialog"]')).toBeVisible();
  await check('filter, unsaved');
  await click('[data-action="folder-discard"]');
  await expect(page.locator('.dialog')).toHaveCount(0);
  await click('.workspace-sidebar [data-action="folder-new"]');
  await page.locator('#folder-name').fill('Liman');
  await expect(page.locator('.folder-suggestions')).toBeVisible();
  await check('new folder');
  await escape();
  await click('[data-action="folder-discard"]');
  await own.locator('.tree-item').click();
  await expect(page.locator('.inbox-row').first()).toBeVisible();
  await check('list of a folder');
  // its page (P25.09): the menu, the list of changes, the editor in the place of the list, a row that names other folders, no filter
  await click('[data-action="folder-page-more"]');
  await check('page of a folder, menu');
  await click('[data-menu-item="changes"]');
  await expect(page.locator('.change-row')).toHaveCount(3);
  await check('changes of a folder');
  await click('[data-action="changes-close"]');
  await click('[data-action="filter-line"]');
  await expect(page.locator('.preview-row').first()).toBeVisible();
  await check('filter in place');
  if (width >= 640) {
    await click('.filter-place [data-action="add-value"]');
    await page.locator('.filter-place .value-input').fill(`${'uzunbiradres'.repeat(5)}@${'alan'.repeat(12)}.example`);
    await page.keyboard.press('Enter');
    await click('.filter-place [data-action="add-except"]');
    await page.locator('.filter-place [data-menu-item="subject"]').click();
    await check('filter in place, changed');
    await click('[data-action="filter-frame"]');
    await expect(page.locator('.folder-editor')).toBeVisible();
    await check('filter in place, widened');
    await click('[data-action="folder-close"]');
    await click('[data-action="folder-discard"]');
  } else await escape();
  await expect(page.locator('.filter-line')).toBeVisible();
  for (const id of ['uf-1', 'uf-3']) {
    await sidebar();
    await click(`.workspace-sidebar [data-user-folder="${id}"]`);
    await expect(page.locator(id === 'uf-1' ? '.inbox-folders' : '.folder-empty').first()).toBeVisible();
    await check(`folder ${id}`);
  }
  await sidebar();
  await click('.workspace-sidebar [data-view="all"]');

  // a message with everything, its menus and a file
  await page.locator('.inbox').evaluate((el) => { el.scrollTop = 0; });
  await click('.inbox li[aria-posinset="1"] .inbox-row');
  await expect(page.locator('.reader-frame').first()).toBeVisible();
  await expect(page.locator('.attachment').first()).toBeAttached();
  await check('message');
  for (const name of ['move', 'snooze', 'more']) {
    await click(`.reader-bar [data-action="${name}"]`);
    await expect(page.locator('.reader-bar .menu, .move-sheet')).toBeVisible(); // P26.09: the folders are a sheet on a phone
    await check(name);
    if (name === 'snooze') {
      await click('[data-action="reminder-pick"]');
      await check('snooze, any time');
    }
    await escape();
  }
  await page.locator('.attachment-open').first().click();
  await check('file');
  await escape();

  // an answer and a new message
  await click('[data-action="reply-all"]');
  await expect(page.locator('form.composer')).toBeVisible();
  await check('answer');
  await click('[data-action="composer-close"]');
  await expect(page.locator('form.composer')).toHaveCount(0);
  if (await phone()) {
    await click('.reader-bar [data-action="back"]');
    await click('.list-bar [data-action="compose"]');
  } else if (layout === 'two') await click('.pane-header [data-action="compose"]');
  else await click('.sidebar-compose [data-action="compose"]');
  await page.locator('#composer-to').fill('deniz.aksoy@posta.example, cok-uzun-bir-adres-parcasi-koordinasyon@kiyidernegi.example, bozuk adres,');
  await page.locator('[data-action="show-cc"]').click();
  await page.locator('#composer-body').fill('Merhaba');
  await check('new message');
  await click('[data-action="schedule-open"]');
  await check('send times');
  await click('[data-action="schedule-pick"]');
  await check('send time');
  await escape();
  await click('[data-action="format-more"]');
  await check('formats');
  await escape();
  if (!await phone()) {
    await click('[data-action="composer-minimize"]');
    await check('minimized');
  }
  await click('[data-action="composer-delete"], .composer-min [data-action="composer-close"]');
  if (await phone()) await expect(page.locator('.mail-list')).toBeVisible();
  await expect(page.locator('form.composer')).toHaveCount(0);

  // a hundred ticked rows, at the narrowest list of each layout; elsewhere one
  const many = [360, 640, 1024, 390].includes(width) ? 100 : 1;
  await page.locator('.inbox-select').first().click();
  await page.locator('.inbox').evaluate(async (el, wanted) => {
    const drawn = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    const ticked = () => Number(document.querySelector('.mail-actions-bulk')?.getAttribute('data-targets') ?? 0);
    for (let step = 0; ticked() < wanted && step < 1500; step++) {
      const next = el.querySelector<HTMLInputElement>('.inbox-select:not(:checked)');
      if (next) next.click();
      else el.scrollTop = (el.scrollTop + 300) % el.scrollHeight;
      await drawn();
    }
  }, many);
  await expect(page.locator('[data-count="selected"]')).toContainText(String(many));
  await check(`${many} ticked`);
  await click('.mail-actions-bulk [data-action="more"]');
  await check('more on them');
  await escape();
  if (await phone()) { // P26.09
    await click('.selection-bar [data-action="move"]');
    await check('the sheet of the folders');
    await escape();
  }
  await click('[data-action="clear-selection"]');

  // search: opened, its filters, results and none
  if (await phone()) await click('.list-bar [data-action="search-open"]');
  else {
    if (layout === 'two') await click('[data-action="toggle-sidebar"]');
    await click('.workspace-sidebar [data-action="search-open"]');
  }
  await check('search');
  await click('[data-action="search-filters"]');
  await check('filters');
  await click('[data-action="search-filters"]');
  await page.locator('#mail-search-text').fill('Konu');
  await page.keyboard.press('Enter');
  await expect(page.locator('.mail-search-coverage')).toBeVisible();
  await expect(page.locator('.inbox-row').first()).toBeVisible();
  await check('results');
  await click('[data-chip="files"]');
  await expect(page.locator('[data-action="remove-filters"]')).toBeVisible();
  await check('no result');
  await click('[data-action="search-close"]');
  await page.locator('#workspace-list-title').focus();
  await page.keyboard.press('Control+k');
  await check('palette');
  await escape();
  await page.keyboard.press('?');
  await expect(page.locator('.shortcut-settings')).toBeVisible();
  await check('shortcuts');
  await escape();
  await choose('[data-library="drafts"]');
  await expect(page.locator('.mail-list .pane-empty, .draft-row').first()).toBeVisible();
  await check('drafts');
  for (const view of ['archive', 'junk', 'trash']) {
    await choose(`[data-view="${view}"]`);
    await expect(page.locator(`.workspace[data-selection="view:${view}"] .mail-list .pane-empty`)).toBeVisible();
    await check(view);
  }
  await choose('[data-view="all"]');
  await expect(page.locator('.inbox-row').first(), `${width} px`).toBeVisible();
}

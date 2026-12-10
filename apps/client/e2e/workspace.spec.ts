// SPDX-License-Identifier: AGPL-3.0-only
// P11.02 — UX-02 All Inbox and provider folders + responsive layouts in a real browser (docs/product/ux.md,
// docs/product/smart-boxes.md): the real MailWorkspace over the real store Worker (e2e/harness/workspace.tsx).
// Expected:
//   * the sidebar keeps Views (computed, marked "View") apart from each mailbox's provider folders, under the mailbox's
//     identity; a Gmail folder called "Important" is a provider folder, not the Important view;
//   * All Inbox = every provider-inbox message of the active mailboxes; a folder lists what the provider holds there;
//   * the list header says what kind of list it is and, for a folder, which mailbox;
//   * ≥ 1024 px three panes (sidebar collapsible), 640–1023 px two adaptive panes, < 640 px a one-pane stack with
//     Back buttons; resizing switches layout live;
//   * visual regression: light, dark, compact density, right-to-left (mirrored), two and one pane;
//   * nothing here writes a provider action (I-07).
import { expect, test, type Page } from '@playwright/test';

const HARNESS = '/e2e/harness/workspace.html';

const rowIds = (page: Page) => page.locator('.inbox-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id')));
const actions = (page: Page) => page.evaluate(async () => {
  const h = (globalThis as unknown as { __towhomE2E: { actions(): Promise<unknown[]> } }).__towhomE2E;
  return h.actions();
});

async function open(page: Page, query = ''): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${HARNESS}${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await expect(page.locator('.inbox-row').first()).toBeVisible();
  return errors;
}

test('three panes: views vs provider folders, mailbox identity, All Inbox and folders match the provider', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const errors = await open(page);
  const ws = page.locator('.workspace');
  await expect(ws).toHaveAttribute('data-layout', 'three');
  await expect(page.locator('.workspace-sidebar')).toBeVisible();
  await expect(page.locator('.mail-list')).toBeVisible();
  await expect(page.locator('.mail-detail')).toBeVisible();

  // the tree: views apart from provider folders; each mailbox under its identity; the disabled one absent
  const views = page.locator('[data-section="views"] .tree-item');
  await expect(views).toHaveCount(3);
  await expect(views.locator('.tree-name')).toHaveText(['Important', 'Needs review', 'All Inbox']);
  await expect(page.locator('[data-section="views"] [data-badge="view"]')).toHaveText(['View', 'View', 'View']);
  await expect(page.locator('[data-section="mailbox"] .tree-mailbox-name')).toHaveText(['gmail', 'fastmail']);
  await expect(page.locator('[data-section="mailbox"][data-account="acc-b"] .tree-state')).toHaveText('Needs sign-in');
  await expect(page.locator('[data-section="mailbox"][data-account="acc-a"] .tree-name')).toHaveText([
    'Gelen Kutusu', 'Important', 'Gönderilmiş', 'Arşiv', 'Spam', 'Çöp Kutusu', 'Projeler/2026',
  ]);
  await expect(page.locator('[data-section="mailbox"][data-account="acc-a"] .tree-item').first()).toHaveAttribute('data-kind', 'folder');
  await expect(page.locator('[data-section="mailbox"][data-account="acc-c"]')).toHaveCount(0);
  await expect(page.locator('.tree-item[data-view="important"] [data-count]')).toHaveText('2');
  await expect(page.locator('.tree-item[data-view="all"] [data-count]')).toHaveText('4');

  // Important view (default), then All Inbox: every inbox message of the active mailboxes, any decision
  await expect(ws).toHaveAttribute('data-selection', 'view:important');
  expect(await rowIds(page)).toEqual(['b1', 'a1']);
  await expect(page.locator('.pane-kind')).toHaveText('View · computed by ToWhom');
  await page.locator('.tree-item[data-view="all"]').click();
  await expect(ws).toHaveAttribute('data-selection', 'view:all');
  await expect.poll(() => rowIds(page)).toEqual(['b1', 'a1', 'a2', 'a3', 'a4', 'b2']);
  await expect(page.locator('.inbox-row[data-message-id="b1"] .inbox-account')).toHaveText('fastmail');
  await expect(page.locator('#workspace-list-title')).toHaveText('All Inbox');
  await page.locator('#workspace-account-filter').selectOption('acc-b');
  await expect.poll(() => rowIds(page)).toEqual(['b1', 'b2']);
  await page.locator('#workspace-account-filter').selectOption('');

  // provider folders: what the provider holds, with the mailbox in the header
  await page.locator('.tree-item[data-folder-id="a-imp"]').click();
  await expect(ws).toHaveAttribute('data-selection', 'folder:a-imp');
  await expect.poll(() => rowIds(page)).toEqual(['a1']);
  await expect(page.locator('#workspace-list-title')).toHaveText('Important');
  await expect(page.locator('.pane-kind')).toHaveText('Provider folder · gmail');
  await expect(page.locator('.pane-kind')).toHaveAttribute('data-kind', 'folder');
  await expect(page.locator('.tree-item[data-folder-id="a-imp"]')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.tree-item[data-view="important"]')).not.toHaveAttribute('aria-current', 'page');
  await page.locator('.tree-item[data-folder-id="a-ar"]').click();
  await expect.poll(() => rowIds(page)).toEqual(['a5']);
  await page.locator('.tree-item[data-folder-id="a-junk"]').click();
  await expect.poll(() => rowIds(page)).toEqual(['a6']);
  await page.locator('.tree-item[data-folder-id="a-tr"]').click();
  await expect(page.locator('.inbox-empty')).toHaveText('This folder is empty at your provider.');

  // collapse: list + reader only
  await page.locator('[data-action="toggle-sidebar"]').click();
  await expect(ws).toHaveAttribute('data-sidebar', 'closed');
  await expect(page.locator('.workspace-sidebar')).toHaveCount(0);
  await expect(page.locator('[data-action="toggle-sidebar"]')).toHaveAttribute('aria-expanded', 'false');
  await page.locator('[data-action="toggle-sidebar"]').click();
  await expect(page.locator('.workspace-sidebar')).toBeVisible();

  expect(await actions(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test('two panes adapt: sidebar + list while choosing, list + reader while reading', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 700 });
  const errors = await open(page);
  const ws = page.locator('.workspace');
  await expect(ws).toHaveAttribute('data-layout', 'two');
  await expect(page.locator('.workspace-sidebar')).toHaveCount(0);
  await expect(page.locator('.mail-detail')).toBeVisible();
  await page.locator('[data-action="toggle-sidebar"]').click();
  await expect(page.locator('.workspace-sidebar')).toBeVisible();
  await expect(page.locator('.mail-detail')).toHaveCount(0);
  await page.locator('.tree-item[data-folder-id="a-user"]').click();
  await expect(page.locator('.workspace-sidebar')).toHaveCount(0);
  await expect.poll(() => rowIds(page)).toEqual(['a7']);
  await page.locator('.inbox-row[data-message-id="a7"]').click();
  await expect(page.locator('#reader-subject')).toHaveText('Sprint planı');
  expect(errors).toEqual([]);
});

test('one pane: a navigation stack with Back buttons, no gesture needed; Turkish', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  const errors = await open(page, '?locale=tr');
  const ws = page.locator('.workspace');
  await expect(ws).toHaveAttribute('data-layout', 'one');
  await expect(page.locator('.workspace-pane')).toHaveCount(1);
  await expect(page.locator('#workspace-list-title')).toHaveText('Önemli');
  await page.locator('.inbox-row[data-message-id="a1"]').click();
  await expect(ws).toHaveAttribute('data-stage', 'reader');
  await expect(page.locator('.workspace-pane')).toHaveCount(1);
  await expect(page.locator('#reader-subject')).toHaveText('Fatura: son ödeme çarşamba');
  await expect(page.locator('#workspace-reader-back')).toBeFocused();
  await page.locator('[data-action="back"]').click();
  await expect(ws).toHaveAttribute('data-stage', 'list');
  await expect(page.locator('#workspace-list-title')).toBeFocused();
  await page.locator('[data-action="back"]').click();
  await expect(ws).toHaveAttribute('data-stage', 'nav');
  await expect(page.locator('.workspace-sidebar')).toBeVisible();
  await expect(page.locator('[data-section="views"] .tree-heading')).toHaveText('Görünümler');
  await expect(page.locator('.tree-item[data-view="all"] .tree-name')).toHaveText('Tüm Gelen Kutusu');
  await expect(page.locator('.tree-item[aria-current="page"]')).toBeFocused();
  await page.locator('.tree-item[data-folder-id="a-sent"]').click();
  await expect(ws).toHaveAttribute('data-stage', 'list');
  await expect.poll(() => rowIds(page)).toEqual(['a8']);
  await expect(page.locator('.pane-kind')).toHaveText('Sağlayıcı klasörü · gmail');
  expect(errors).toEqual([]);
});

test('resizing the window switches the layout live', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page);
  const ws = page.locator('.workspace');
  await expect(ws).toHaveAttribute('data-layout', 'three');
  await page.setViewportSize({ width: 700, height: 800 });
  await expect(ws).toHaveAttribute('data-layout', 'two');
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(ws).toHaveAttribute('data-layout', 'one');
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(ws).toHaveAttribute('data-layout', 'three');
});

test('right-to-left mirrors the panes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, '?dir=rtl');
  const sidebar = await page.locator('.workspace-sidebar').boundingBox();
  const list = await page.locator('.mail-list').boundingBox();
  const reader = await page.locator('.mail-detail').boundingBox();
  expect(sidebar && list && reader).toBeTruthy();
  expect(sidebar?.x ?? 0).toBeGreaterThan(list?.x ?? 0);
  expect(list?.x ?? 0).toBeGreaterThan(reader?.x ?? 0);
});

// Visual regression baselines (Chromium on Linux, e2e/workspace.spec.ts-snapshots/). Update deliberately with
// `playwright test e2e/workspace.spec.ts --update-snapshots` and review the images.
const VISUAL: [string, number, number, string][] = [
  ['three-light-comfortable', 1280, 800, ''],
  ['three-dark-comfortable', 1280, 800, '?theme=dark'],
  ['three-light-compact', 1280, 800, '?density=compact'],
  ['three-light-rtl', 1280, 800, '?dir=rtl'],
  ['two-dark-compact', 800, 700, '?theme=dark&density=compact'],
  ['one-light-comfortable', 390, 780, ''],
];

for (const [name, width, height, query] of VISUAL) {
  test(`visual: ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, query);
    await expect(page.locator('.workspace')).toHaveAttribute('data-layout', name.split('-')[0] ?? '');
    if (name.startsWith('three')) await expect(page.locator('[data-section="mailbox"]')).toHaveCount(2);
    await expect(page.locator('.tree-item[data-view="important"] [data-count], .pane-kind').first()).toBeVisible();
    await expect(page).toHaveScreenshot(`${name}.png`, { animations: 'disabled', caret: 'hide' });
  });
}

// SPDX-License-Identifier: AGPL-3.0-only
// P10.07 — UX-08 Action Required / Awaiting Reply and the "possibly missed" safety net in a real browser
// (docs/product/ux.md UX-08 "Date filter; false positives correctable in one action"; TODO P10.07 "uncertain shown";
// docs/product/smart-boxes.md importance policy item 6; owner decision KR38 / ADR-0024: the correction is a
// per-message `task_correction` override, the message leaves only that view and stays in Important). The real
// MailWorkspace over the real store Worker (e2e/harness/action-views.tsx). Expected:
//   * Action Required lists inbox mail carrying `action_required` (the uncertain one marked "Needs review"), not
//     archived or not-important mail; the date filter (last 7 days) drops older mail;
//   * "Doesn't need action" sends one `task_correction` (`tasks: [action_required]`) and the row leaves; the message is
//     still in Important and, carrying `reply_expected` too, still in Awaiting Reply;
//   * Possibly missed lists scored needs-review mail of the last 7 days, 14 days on request;
//   * a failed correction changes nothing and says so; Turkish texts; no provider action is queued (I-07).
import { expect, type Page } from '@playwright/test';
import { test } from './network-change';

const HARNESS = '/e2e/harness/action-views.html';

interface Harness {
  actions(): Promise<unknown[]>;
  requests(): { messageId: string; kind: string; tasks?: string[]; idempotencyKey: string }[];
}

const rowIds = (page: Page) => page.locator('.inbox-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id')));
const h = <T>(page: Page, fn: (h: Harness) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(globalThis.__towhomE2E)`) as Promise<T>;

async function open(page: Page, query = ''): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${HARNESS}${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await expect(page.locator('.workspace')).toHaveAttribute('data-mail', 'ready');
  return errors;
}

const view = (page: Page, name: string) => page.locator(`.tree-item[data-view="${name}"]`);

test('web: Action Required with date filter and one-action correction; Awaiting Reply; Possibly missed', async ({ page }) => {
  const errors = await open(page);
  await view(page, 'action_required').click();
  await expect(page.locator('#workspace-list-title')).toHaveText('Action Required');
  await expect.poll(() => rowIds(page)).toEqual(['a1', 'a2', 'a5']);
  await expect(page.locator('.inbox-row[data-message-id="a2"] .inbox-importance')).toHaveText('Needs review');
  await expect(page.locator('[data-action-hint="action_required"]')).toContainText('not a certainty');

  await page.locator('#action-window').selectOption('7');
  await expect.poll(() => rowIds(page)).toEqual(['a1', 'a2']);

  await page.locator('[data-action="task-correction"][data-message-id="a1"]').click();
  await expect(page.locator('[data-task-notice="corrected"]')).toContainText('It stays in Important');
  await expect.poll(() => rowIds(page)).toEqual(['a2']);
  expect(await h(page, (x) => x.requests())).toEqual([{ messageId: 'a1', kind: 'task_correction', tasks: ['action_required'], idempotencyKey: 'key-1' }]);

  await view(page, 'important').click();
  await expect.poll(() => rowIds(page)).toEqual(['a1', 'a4', 'a5']);

  await view(page, 'awaiting_reply').click();
  await expect.poll(() => rowIds(page)).toEqual(['a4', 'a5']);
  await page.locator('[data-action="task-correction"][data-message-id="a5"]').click();
  await expect.poll(() => rowIds(page)).toEqual(['a4']);
  // a5 stays in Action Required (any time) and in Important
  await view(page, 'action_required').click();
  await expect.poll(() => rowIds(page)).toEqual(['a2', 'a5']);

  await view(page, 'possibly_missed').click();
  await expect(page.locator('#action-window')).toHaveValue('7');
  await expect.poll(() => rowIds(page)).toEqual(['a2']);
  await page.locator('#action-window').selectOption('14');
  await expect.poll(() => rowIds(page)).toEqual(['a2', 'a6']);

  expect(await h(page, (x) => x.actions())).toEqual([]);
  expect(errors).toEqual([]);
});

test('web (Turkish): a failed correction changes nothing and says so', async ({ page }) => {
  const errors = await open(page, '?locale=tr&fail=1');
  await view(page, 'awaiting_reply').click();
  await expect(page.locator('#workspace-list-title')).toHaveText('Yanıt Bekleyenler');
  await expect.poll(() => rowIds(page)).toEqual(['a4', 'a5']);
  await page.locator('[data-action="task-correction"][data-message-id="a4"]').click();
  await expect(page.locator('[data-task-notice="failed"] [role="status"]')).toHaveText('Düzeltme kaydedilemedi. Hiçbir şey değişmedi.');
  await expect.poll(() => rowIds(page)).toEqual(['a4', 'a5']);
  expect(await h(page, (x) => x.actions())).toEqual([]);
  expect(errors).toEqual([]);
});

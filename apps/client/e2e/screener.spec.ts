// SPDX-License-Identifier: AGPL-3.0-only
// P10.06 — UX-10 Screener in a real browser (docs/product/ux.md, docs/product/smart-boxes.md, ADR-0019): the real
// MailWorkspace over the real store Worker (e2e/harness/screener.tsx). Expected:
//   * default off: no Screener views, mail from everyone shows as usual;
//   * on: mail from first-time senders waits in the Screener view (count in the tree) and is kept out of Important and
//     All Inbox; a known correspondent and someone the user wrote to are not screened;
//   * Allow lets every message of that sender in (one sender across letter case); Deny keeps the sender's mail in
//     "Screened out", where it can still be allowed; each decision goes to the backend as the documented override
//     kind (`screener_allow` / `screener_deny`) with an idempotency key;
//   * nothing is deleted or moved: the provider inbox still holds every message and no provider action is queued;
//   * off again: every message shows again; a failed decision says so (EN + TR) and changes nothing.
import { expect, type Page } from '@playwright/test';
import { test } from './network-change';

const HARNESS = '/e2e/harness/screener.html';

interface Harness {
  deliver(): Promise<void>;
  actions(): Promise<unknown[]>;
  folder(id: string): Promise<{ messageId: string; folderIds: string[] }[]>;
  requests(): { messageId: string; kind: string; idempotencyKey: string }[];
  screener(): Promise<{ enabled: boolean; since: string | null }>;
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

test('web: Screener off by default; on, first-time senders wait for allow/deny; nothing deleted or moved', async ({ page }) => {
  const errors = await open(page);
  const ws = page.locator('.workspace');

  // default off
  await expect(page.locator('#screener-enabled')).not.toBeChecked();
  await expect(view(page, 'screener')).toHaveCount(0);
  expect(await h(page, (x) => x.screener())).toEqual({ enabled: false, since: null });

  // switch on, then new mail arrives
  await page.locator('#screener-enabled').check();
  await expect(view(page, 'screener')).toHaveCount(1);
  await expect(view(page, 'screened_out')).toHaveCount(1);
  expect((await h(page, (x) => x.screener())).enabled).toBe(true);
  await h(page, (x) => x.deliver());
  await expect(page.locator('.tree-count[data-count="screener"]')).toHaveText('3');
  await expect(page.locator('.tree-count[data-count="screener"]')).toHaveAttribute('aria-label', '3 waiting for your decision');

  // Important and All Inbox keep first-time senders out; the known correspondent and the friend stay
  await expect.poll(() => rowIds(page)).toEqual(['k2']);
  await view(page, 'all').click();
  await expect.poll(() => rowIds(page)).toEqual(['f1', 'k2', 'k1']);

  // the Screener view
  await view(page, 'screener').click();
  await expect(ws).toHaveAttribute('data-selection', 'view:screener');
  await expect(page.locator('#workspace-list-title')).toHaveText('Screener');
  await expect(page.locator('[data-screener-hint="screener"]')).toContainText('Nothing is deleted or moved');
  await expect.poll(() => rowIds(page)).toEqual(['n3', 'n2', 'n1']);
  await expect(page.locator('[data-action="screener-allow"]')).toHaveCount(3);
  await expect(page.locator('[data-action="screener-deny"]')).toHaveCount(3);

  // Allow: every message of the sender leaves the Screener (another letter case is the same sender)
  await page.locator('[data-action="screener-allow"][data-message-id="n1"]').click();
  await expect(page.locator('[data-screener-notice="allowed"]')).toContainText('now shows in your inbox views');
  await expect.poll(() => rowIds(page)).toEqual(['n2']);

  // Deny: the sender's mail goes to Screened out, nothing deleted
  await page.locator('[data-action="screener-deny"][data-message-id="n2"]').click();
  await expect(page.locator('[data-screener-notice="denied"]')).toContainText('nothing was deleted or moved');
  await expect.poll(() => rowIds(page)).toEqual([]);
  await expect(page.locator('.mail-list')).toContainText('No first-time senders are waiting.');
  await expect(page.locator('.tree-count[data-count="screener"]')).toHaveCount(0);
  await view(page, 'screened_out').click();
  await expect.poll(() => rowIds(page)).toEqual(['n2']);
  await expect(page.locator('[data-action="screener-allow"][data-message-id="n2"]')).toHaveCount(1);
  await expect(page.locator('[data-action="screener-deny"]')).toHaveCount(0);

  await view(page, 'important').click();
  await expect.poll(() => rowIds(page)).toEqual(['n1', 'k2']);
  await view(page, 'all').click();
  await expect.poll(() => rowIds(page)).toEqual(['n3', 'n1', 'f1', 'k2', 'k1']);

  // the backend got the documented override kinds, once each, with an idempotency key
  expect(await h(page, (x) => x.requests())).toEqual([
    { messageId: 'n1', kind: 'screener_allow', idempotencyKey: 'key-1' },
    { messageId: 'n2', kind: 'screener_deny', idempotencyKey: 'key-2' },
  ]);
  // nothing deleted or moved: the provider inbox holds every message, no provider action queued (I-07)
  const inbox = await h(page, (x) => x.folder('a-in'));
  expect(inbox.map((m) => m.messageId).sort()).toEqual(['f1', 'k1', 'k2', 'n1', 'n2', 'n3']);
  expect(inbox.every((m) => m.folderIds.length === 1 && m.folderIds[0] === 'a-in')).toBe(true);
  expect(await h(page, (x) => x.actions())).toEqual([]);

  // off again: the Screener views go, the denied sender's mail shows again
  await page.locator('#screener-enabled').uncheck();
  await expect(view(page, 'screener')).toHaveCount(0);
  await expect.poll(() => rowIds(page)).toEqual(['n3', 'n2', 'n1', 'f1', 'k2', 'k1']);
  expect(errors).toEqual([]);
});

test('web (Turkish): a failed decision is reported and changes nothing', async ({ page }) => {
  const errors = await open(page, '?locale=tr&fail=1');
  await expect(page.locator('.screener-setting')).toContainText('Ön eleme: ilk kez yazanlar kararımı beklesin');
  await page.locator('#screener-enabled').check();
  await h(page, (x) => x.deliver());
  await view(page, 'screener').click();
  await expect(page.locator('#workspace-list-title')).toHaveText('Ön eleme');
  await expect.poll(() => rowIds(page)).toEqual(['n3', 'n2', 'n1']);
  await page.locator('[data-action="screener-allow"][data-message-id="n1"]').click();
  await expect(page.locator('[data-screener-notice="failed"]')).toHaveText(/Karar kaydedilemedi\. Hiçbir şey değişmedi\./);
  await expect.poll(() => rowIds(page)).toEqual(['n3', 'n2', 'n1']);
  await expect(page.locator('[data-action="screener-allow"][data-message-id="n1"]')).toBeEnabled();
  expect((await h(page, (x) => x.requests())).length).toBe(1);
  expect(await h(page, (x) => x.actions())).toEqual([]);
  expect(errors).toEqual([]);
});

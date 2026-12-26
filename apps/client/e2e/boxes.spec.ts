// SPDX-License-Identifier: AGPL-3.0-only
// P10.05 — UX-07 custom smart boxes and E10 in a real browser (docs/product/ux.md UX-07 "Create from natural language;
// preview on existing mail; explanation; correction; drag reorder"; acceptance matrix E10 "Natural-language
// description, preview, clarification for ambiguous text, override applied"; docs/product/smart-boxes.md §4.4: preview
// on existing mail and explicit confirmation before a box is saved, partial coverage shown, a description that tells
// no mail apart leads to a clarification step with examples; ADR-0019: a box never mutates the provider). The real
// SmartBoxes screen and production source over the real store Worker (e2e/harness/boxes.tsx). Expected:
//   * an empty name or description is refused on the device, nothing is sent;
//   * a description becomes a version-1 draft definition (one label, view_only); its preview shows the partial
//     coverage first ("3 of 5"), then all matches best first, by subject from this device, and a match not synced
//     here yet as such; "Why here?" gives the model's score as an estimate;
//   * the box is saved only by an explicit confirmation;
//   * a correction (new description) is version + 1 and keeps the cut-off; a description matching everything / nothing
//     asks to rephrase with examples, and "Rephrase" opens the correction form;
//   * boxes reorder by drag and drop and by Move up / Move down; the order is stored on the device;
//   * deleting a box removes the box only: the inbox still holds every message, no provider action is queued (I-07);
//   * Turkish: an unusable description is reported and nothing is created; clarification texts are Turkish.
import { expect, type Page } from '@playwright/test';
import { test } from './network-change';

const HARNESS = '/e2e/harness/boxes.html';

interface Harness {
  requests(): { op: string; boxId?: string; key?: string; definition?: Record<string, unknown>; confirm?: boolean }[];
  order(): Promise<unknown>;
  actions(): Promise<unknown[]>;
  folder(id: string): Promise<{ messageId: string; folderIds: string[] }[]>;
}

const h = <T>(page: Page, fn: (h: Harness) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(globalThis.__towhomE2E)`) as Promise<T>;

async function open(page: Page, query = ''): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${HARNESS}${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await expect(page.locator('.smart-boxes')).toHaveAttribute('data-boxes', 'ready');
  return errors;
}

const matchIds = (page: Page) => page.locator('.box-match').evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id')));
const boxIds = (page: Page) => page.locator('.box-item').evaluateAll((els) => els.map((e) => e.getAttribute('data-box-id')));

async function create(page: Page, name: string, description: string): Promise<void> {
  await page.locator('[data-action="box-new"]').click();
  await page.locator('[name="box-name"]').fill(name);
  await page.locator('[name="box-description"]').fill(description);
  await page.locator('[data-action="box-submit"]').click();
}

test('web: create from natural language, preview with coverage, explanation, confirm, correction, clarification, reorder, delete', async ({ page }) => {
  const errors = await open(page);
  await expect(page.locator('[data-boxes-state="empty"]')).toHaveText('You have no custom boxes yet.');
  await expect(page.locator('.boxes-intro')).toContainText('they never move, delete or flag mail');

  // nothing typed: refused on the device, nothing sent
  await page.locator('[data-action="box-new"]').click();
  await page.locator('[data-action="box-submit"]').click();
  await expect(page.locator('[data-problem="name_empty"]')).toHaveText('Enter a name.');
  await expect(page.locator('[data-problem="description_empty"]')).toBeVisible();
  expect(await h(page, (x) => x.requests())).toEqual([]);
  await page.locator('[data-action="box-cancel"]').click();

  // create: a version-1 draft definition from the user's sentence
  await create(page, '  Customer invoices ', 'Invoices from customers that I still have to pay');
  await expect(page.locator('[data-box-notice="created"]')).toContainText('Check the preview, then save the box.');
  const [created] = await h(page, (x) => x.requests());
  expect(created).toEqual({ op: 'create', key: 'key-1', definition: {
    name: 'Customer invoices', version: 1, action: 'view_only',
    semantic: [{ label: 'Invoices from customers that I still have to pay', min_score: 0.8 }],
  } });

  // preview: partial coverage first, then complete with every match, best first
  const preview = page.locator('.box-preview');
  await expect(preview).toHaveAttribute('data-coverage', 'partial');
  await expect(preview.locator('[data-box-coverage]')).toHaveText(/^3 of 5 messages checked so far/);
  await expect(preview.locator('.box-status')).toHaveText('Draft, not saved yet');
  await expect(preview.locator('[data-box-explain]')).toContainText('“Invoices from customers that I still have to pay”');
  await expect.poll(() => matchIds(page)).toEqual(['m2']);
  await page.locator('[data-action="box-refresh"]').click();
  await expect(preview).toHaveAttribute('data-coverage', 'complete');
  await expect(preview.locator('[data-box-coverage]')).toHaveText('All 5 messages in scope are checked.');
  await expect.poll(() => matchIds(page)).toEqual(['m2', 'm4', 'remote-1']);
  await expect(page.locator('.box-match[data-message-id="m4"]')).toContainText('Invoice 2026-114 is due');
  await expect(page.locator('.box-match[data-message-id="remote-1"]')).toContainText('not on this device yet');
  await expect(page.locator('[data-box-clarify]')).toHaveCount(0);

  // explanation per match
  await page.locator('[data-action="box-why"][data-message-id="m4"]').click();
  await expect(page.locator('[data-box-why="m4"]')).toHaveText('The decision model scored this message 86% against this box\'s description. This is an estimate, not a certainty.');

  // explicit confirmation saves the box
  await page.locator('[data-action="box-confirm"]').click();
  await expect(page.locator('[data-box-notice="confirmed"]')).toBeVisible();
  await expect(page.locator('.box-item[data-box-id="box-1"]')).toHaveAttribute('data-status', 'active');
  await expect(page.locator('[data-action="box-confirm"]')).toHaveCount(0);

  // correction: a new description is version + 1, keeps the cut-off; matching everything asks to rephrase
  await page.locator('[data-action="box-edit"]').click();
  await expect(page.locator('[name="box-description"]')).toHaveValue('Invoices from customers that I still have to pay');
  await page.locator('[name="box-description"]').fill('Everything I get');
  await page.locator('[data-action="box-submit"]').click();
  await expect(page.locator('[data-box-notice="edited"]')).toBeVisible();
  await page.locator('[data-action="box-refresh"]').click();
  await expect(page.locator('[data-box-clarify="matches_everything"]')).toContainText('does not tell mail apart');
  await expect(page.locator('[data-box-clarify] li')).toHaveText([
    'Invoices from customers that I still have to pay', 'Messages from my child\'s school about events', 'Shipping updates for orders I placed',
  ]);
  await page.locator('[data-action="box-rephrase"]').click();
  await expect(page.locator('[data-box-form="edit"]')).toBeVisible();
  await page.locator('[name="box-description"]').fill('Invoice reminders');
  await page.locator('[data-action="box-submit"]').click();
  await page.locator('[data-action="box-refresh"]').click();
  await expect.poll(() => matchIds(page)).toEqual(['m2', 'm4', 'remote-1']);
  const edits = (await h(page, (x) => x.requests())).filter((r) => r.op === 'update' && r.definition);
  expect(edits.map((r) => [r.definition?.version, r.definition?.semantic])).toEqual([
    [2, [{ label: 'Everything I get', min_score: 0.8 }]],
    [3, [{ label: 'Invoice reminders', min_score: 0.8 }]],
  ]);

  // a description matching nothing asks to rephrase
  await create(page, 'School', 'Nothing from the school');
  await page.locator('[data-action="box-refresh"]').click();
  await expect(page.locator('[data-box-clarify="no_matches"]')).toContainText('did not match any of your mail');
  await expect(page.locator('[data-box-matches="none"]')).toHaveText('No matching mail.');

  // reorder: drag, then the keyboard alternative; the order is stored on the device
  await expect.poll(() => boxIds(page)).toEqual(['box-1', 'box-2']);
  await page.locator('.box-item[data-box-id="box-2"]').dragTo(page.locator('.box-item[data-box-id="box-1"]'));
  await expect.poll(() => boxIds(page)).toEqual(['box-2', 'box-1']);
  await expect.poll(() => h(page, (x) => x.order())).toEqual(['box-2', 'box-1']);
  await expect(page.locator('[data-action="box-up"][data-box-id="box-2"]')).toBeDisabled();
  await page.locator('[data-action="box-down"][data-box-id="box-2"]').click();
  await expect.poll(() => boxIds(page)).toEqual(['box-1', 'box-2']);
  await expect.poll(() => h(page, (x) => x.order())).toEqual(['box-1', 'box-2']);
  await expect(page.locator('[data-action="box-up"][data-box-id="box-2"]')).toHaveAccessibleName('Move School up');

  // delete removes the box only
  await page.locator('[data-action="box-open"][data-box-id="box-2"]').click();
  await page.locator('[data-action="box-delete"]').click();
  await expect(page.locator('[data-box-notice="deleted"]')).toHaveText(/Your mail was not changed\./);
  await expect.poll(() => boxIds(page)).toEqual(['box-1']);
  await expect.poll(() => h(page, (x) => x.order())).toEqual(['box-1']);

  // every mutation carried its own idempotency key; nothing moved, deleted or queued at the provider (I-07)
  const all = await h(page, (x) => x.requests());
  expect(all.map((r) => r.op)).toEqual(['create', 'update', 'update', 'update', 'create', 'delete']);
  expect(new Set(all.map((r) => r.key)).size).toBe(all.length);
  const inbox = await h(page, (x) => x.folder('a-in'));
  expect(inbox.map((m) => m.messageId).sort()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
  expect(inbox.every((m) => m.folderIds.length === 1 && m.folderIds[0] === 'a-in')).toBe(true);
  expect(await h(page, (x) => x.actions())).toEqual([]);
  expect(errors).toEqual([]);
});

test('web (Turkish): an unusable description is reported and nothing is created; clarification in Turkish', async ({ page }) => {
  const errors = await open(page, '?locale=tr');
  await expect(page.locator('#smart-boxes-title')).toHaveText('Özel kutular');
  await create(page, 'Görünmez', '\u200b\u200b');
  await expect(page.locator('[data-box-notice="label_unusable"]')).toHaveText(/^Bu açıklama kullanılamıyor\. Kelimelerle yaz, örneğin: “Henüz ödemem gereken müşteri faturaları”\./);
  await expect(page.locator('[data-box-form="create"]')).toBeVisible();
  await expect(page.locator('.box-item')).toHaveCount(0);

  await page.locator('[name="box-name"]').fill('Her şey');
  await page.locator('[name="box-description"]').fill('Gelen her şey');
  await page.locator('[data-action="box-submit"]').click();
  await expect(page.locator('[data-box-coverage]')).toHaveText(/^Şimdiye kadar 5 iletinin 3 tanesi kontrol edildi\./);
  await expect(page.locator('[data-box-matches="none"]')).toHaveText('Şimdiye kadar uyan posta bulunmadı.');
  await page.locator('[data-action="box-refresh"]').click();
  await expect(page.locator('[data-box-clarify="matches_everything"]')).toContainText('postaları birbirinden ayırmıyor');
  await expect(page.locator('[data-box-clarify] li').first()).toHaveText('Henüz ödemem gereken müşteri faturaları');
  await expect(page.locator('[data-action="box-rephrase"]')).toHaveText('Yeniden yaz');
  expect((await h(page, (x) => x.requests())).map((r) => r.op)).toEqual(['create', 'create']);
  expect(await h(page, (x) => x.actions())).toEqual([]);
  expect(errors).toEqual([]);
});

// P10.11 — box groups with consistent counts (blueprint §4.1; docs/product/smart-boxes.md "Box groups"; owner decision
// KR41 / ADR-0025: one Smart box per taxonomy v1 category). The real MailWorkspace over the real store Worker
// (e2e/harness/box-groups.tsx). Expected, worked by hand from the harness mail:
//   * the tree shows Focus / Smart / Library / System; Focus counts: Important 2 unread, Needs review 1, Action Required
//     1, Awaiting Reply 1, Possibly missed 1, All Inbox 4 unread; Smart unread counts: Finance 1, Orders 1 (the shipped
//     one is read), Incidents 1, Support 1, Promotions 1 (Spam never counts); a box lists exactly its mail;
//   * a category correction from another device moves the mail out of the box and its count follows;
//   * Library opens Custom boxes; without decided categories the Smart group is absent; Turkish names throughout;
//   * nothing is moved at the provider (I-07).
const GROUPS = '/e2e/harness/box-groups.html';

async function openGroups(page: Page, query = ''): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${GROUPS}${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await expect(page.locator('.workspace')).toHaveAttribute('data-mail', 'ready');
  return errors;
}

const groupHeadings = (page: Page) => page.locator('.mailbox-tree h2.tree-heading');
const treeCount = (page: Page, view: string) => page.locator(`.tree-item[data-view="${view}"] .tree-count`);
const rows = (page: Page) => page.locator('.inbox-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id')));

interface GroupsHarness {
  actions(): Promise<unknown[]>;
  folder(id: string): Promise<string[]>;
  correct(messageId: string, categories: string[]): Promise<void>;
}
const g = <T>(page: Page, fn: (h: GroupsHarness) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(globalThis.__towhomE2E)`) as Promise<T>;

test('web: combined boxes, Focus, Smart, Library and the accounts, with counts from one read; a box lists its mail; corrections follow', async ({ page }) => {
  const errors = await openGroups(page);
  await expect(groupHeadings(page)).toHaveText(['Views', 'Focus', 'Smart', 'Library', 'Accounts']);
  await expect.poll(async () => ({
    important: await treeCount(page, 'important').textContent(),
    review: await treeCount(page, 'review').textContent(),
    action: await treeCount(page, 'action_required').textContent(),
    awaiting: await treeCount(page, 'awaiting_reply').textContent(),
    missed: await treeCount(page, 'possibly_missed').textContent(),
    all: await treeCount(page, 'all').textContent(),
  })).toEqual({ important: '2', review: '1', action: '1', awaiting: '1', missed: '1', all: '4' });
  const smart = page.locator('[data-section="smart"] .tree-item');
  await expect(smart.locator('.tree-name')).toHaveText([
    'Personal', 'Business', 'Finance & Invoices', 'Security & Accounts', 'Incidents & Outages', 'Orders & Deliveries',
    'Promotions', 'Newsletters', 'Social', 'Support', 'Legal',
  ]);
  const counted = () => page.locator('[data-section="smart"] .tree-item').evaluateAll((els) => els
    .filter((e) => e.querySelector('.tree-count'))
    .map((e) => [e.getAttribute('data-view'), e.querySelector('.tree-count')?.textContent]));
  await expect.poll(counted).toEqual([
    ['category_finance', '1'], ['category_incident', '1'], ['category_receipt', '1'], ['category_promotion', '1'], ['category_support', '1'],
  ]);

  // a box lists exactly its mail, newest first; Spam never falls in
  await page.locator('.tree-item[data-view="category_receipt"]').click();
  await expect(page.locator('#workspace-list-title')).toHaveText('Orders & Deliveries');
  await expect.poll(() => rows(page)).toEqual(['inv', 'ship']);
  await page.locator('.tree-item[data-view="category_promotion"]').click();
  await expect.poll(() => rows(page)).toEqual(['promo']);

  // a correction from another device: the mail leaves the box and the count follows
  await g(page, (x) => x.correct('promo', []));
  await expect.poll(() => rows(page)).toEqual([]);
  await expect(page.locator('.workspace')).toContainText('No mail in this box.');
  await g(page, (x) => x.correct('out', ['support', 'incident']));
  await expect.poll(counted).toEqual([
    ['category_finance', '1'], ['category_incident', '1'], ['category_receipt', '1'], ['category_support', '2'],
  ]);

  // Library opens Custom boxes
  await page.locator('[data-library="boxes"]').click();
  await expect(page.locator('#app-root')).toHaveAttribute('data-opened', 'boxes');

  // nothing moved at the provider (I-07)
  expect(await g(page, (x) => x.actions())).toEqual([]);
  expect(await g(page, (x) => x.folder('b-spam'))).toEqual(['junk']);
  expect(errors).toEqual([]);
});

test('web (Turkish): group and box names; no Smart group before any category is decided', async ({ page }) => {
  const errors = await openGroups(page, '?locale=tr');
  await expect(groupHeadings(page)).toHaveText(['Görünümler', 'Odak', 'Akıllı kutular', 'Kitaplık', 'Hesaplar']);
  await expect(page.locator('.tree-item[data-view="category_incident"] .tree-name')).toHaveText('Olaylar ve Kesintiler');
  await expect(page.locator('.tree-item[data-view="category_incident"]')).toHaveAccessibleName(/1 okunmamış/);
  await page.goto(`${GROUPS}?locale=tr&categories=0`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await expect(page.locator('.workspace')).toHaveAttribute('data-mail', 'ready');
  await expect(groupHeadings(page)).toHaveText(['Görünümler', 'Odak', 'Kitaplık', 'Hesaplar']);
  await expect(page.locator('[data-section="smart"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

// SPDX-License-Identifier: AGPL-3.0-only
// P11.06 — optimistic actions on every surface (docs/product/ux.md "Mail actions and undo", "Opening messages";
// blueprint §8.4): the real MailWorkspace with actions on, over the real store Worker (e2e/harness/actions.tsx). The
// scenarios run in Chromium, Firefox and WebKit (actions.spec.ts) and in the Electron shell (actions-electron.spec.ts),
// all four in verify:smoke (playwright.surfaces.config.ts).
// Expected:
//   * archive, delete, move, star and read show their result ≤ 50 ms after the click (measured in the page from the
//     click to the DOM change, each action on its first and only attempt in the page), before anything reaches the
//     network; each becomes one desired-state outbox action. An action over 50 ms throws OverBudget, and the specs run
//     the scenario once more on a fresh page (withSecondOpinion, e2e/perf-gate.ts: a load spike of the shared host only
//     adds time); it fails when the fresh run is over budget too. Any other failure fails at once. On a busy machine the
//     first timed scenario of a run waits before it measures (quietBefore, P24.14); nothing is measured more often;
//   * undo cancels the pending action: the outbox no longer holds it and the message is back;
//   * a move over three mailboxes (P24.04) is one action per mailbox, each to its own folder, within the same 50 ms;
//   * a move to a folder of the user by V and Enter (P26.06) shows within the same 50 ms and queues nothing for a provider;
//   * the same by the mouse (P26.08): from letting go of the dragged row until it is gone;
//   * a batch across mailboxes is one action per mailbox; a message removed by sync meanwhile fails alone and the
//     notice says how many changed and why the rest did not (partial success);
//   * opening a message renders from the local cache without asking the backend; an uncached body shows a skeleton,
//     then the fetched body; mark-read follows the user's preference (at once by default, after a delay, never).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { OverBudget, QUIET_WAIT_MS, untilQuiet } from './perf-gate';

export const HARNESS = '/e2e/harness/actions.html';
/** The harness URL with a query string on the surface under test (a path on the web, app://towhom in Electron). */
export type HarnessUrl = (query: string) => string;
const FEEDBACK_MS = 50;
/**
 * Tag of the scenarios that measure a time (P17.26): verify:smoke runs them after its parallel lanes, on a quiet host
 * (infra/smoke/run.sh); beside five lanes and an image build unchanged code took 50 to 91 ms instead of at most 9 ms.
 */
export const TIMING = '@timing';
/** The test details of a scenario: its tag, when it measures a time. */
export const details = (s: { timed?: true }) => (s.timed ? { tag: TIMING } : {});

type Harness = {
  actions(): Promise<{ kind: string; accountId: string; messageIds: string[]; value: boolean | null; targetFolderId: string | null; state: string }[]>;
  removeMessages(ids: string[]): Promise<void>;
  setting(k: string): Promise<unknown>;
  set(k: string, v: string): Promise<void>;
  bodyCalls(): string[];
  queued(): number;
  folderOps(): Promise<{ state: string; op: { kind: string; changes?: unknown } }[]>;
};
const h = <T,>(page: Page, fn: (x: Harness) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(globalThis.__towhomE2E)`) as Promise<T>;
const outbox = async (page: Page) => (await h(page, (x) => x.actions())).map((a) => [a.kind, a.accountId, a.messageIds, a.value ?? a.targetFolderId, a.state]);
const rowIds = (page: Page) => page.locator('.inbox-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id')));

const TWO = ['b1', 'a1', 'a2', 'a3', 'a4', 'b2'];
async function open(page: Page, url: string, rows = TWO): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await page.locator('.tree-item[data-view="all"]').click();
  await expect.poll(() => rowIds(page)).toEqual(rows);
  return errors;
}

/**
 * Time from a user action to the DOM showing its result, measured inside the page: `trigger` runs the action
 * (a click, or Enter in a field), `until` is a selector that must match (or, with `absent`, stop matching).
 */
async function feedback(page: Page, trigger: { click: string } | { enter: string }, until: string, absent = false): Promise<number> {
  const ms = await page.evaluate(([t, sel, gone]) => new Promise<number>((resolve, reject) => {
    const done = () => (document.querySelector(sel) === null) === gone;
    const t0 = performance.now();
    const mo = new MutationObserver(() => {
      if (!done()) return;
      mo.disconnect();
      resolve(performance.now() - t0);
    });
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    setTimeout(() => {
      mo.disconnect();
      reject(new Error(`no feedback for ${sel}`));
    }, 5000);
    if ('click' in t) (document.querySelector(t.click) as HTMLElement).click();
    else document.querySelector(t.enter)?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  }), [trigger, until, absent] as const);
  test.info().annotations.push({ type: 'feedback-ms', description: `${until}: ${ms.toFixed(1)}` });
  return ms;
}

const select = (page: Page, id: string) => page.locator(`[data-select="${id}"]`).check();

/**
 * Asserts the feedback budget of one action on its first and only attempt in this page: `prepare` brings the UI to the
 * starting point, `measure` runs the action; the measured time is recorded as an annotation and must be within the
 * budget, else OverBudget (the specs give the scenario one fresh second run: withSecondOpinion).
 */
async function withinBudget(prepare: () => Promise<void>, measure: () => Promise<number>): Promise<void> {
  if (!test.info().tags.includes(TIMING)) throw new Error(`a scenario with a feedback budget needs \`timed: true\` (${TIMING})`);
  await prepare();
  const ms = await measure();
  if (!(ms < FEEDBACK_MS)) throw new OverBudget(`action feedback ${ms.toFixed(1)} ms, budget < ${FEEDBACK_MS} ms`);
}
/**
 * Before a scenario that measures a time: the first of a run waits for a quiet machine (untilQuiet), the others start at
 * once, so all of them together wait ten minutes at most. The mark is in the run's output directory, which Playwright
 * empties at the start of a run; every surface has a worker of its own. The wait is not part of the test's time limit.
 */
export async function quietBefore(s: { timed?: true }): Promise<void> {
  if (!s.timed) return;
  const info = test.info();
  const runDir = dirname(info.outputDir);
  const mark = join(runDir, 'waited-for-quiet');
  if (existsSync(mark)) return;
  const limit = info.timeout;
  test.setTimeout(limit + QUIET_WAIT_MS + 60_000);
  const q = await untilQuiet();
  test.setTimeout(limit + q.waitedMs);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(mark, '');
  const line = `action feedback measured at load ${q.load.toFixed(1)} on ${q.cpus} processors after ${Math.round(q.waitedMs / 1000)} s of waiting${q.quiet ? '' : ' (never quiet)'}`;
  info.annotations.push({ type: 'load', description: line });
  console.log(line);
}
const LIST_BAR = '.mail-list .mail-actions';


/** The P11.06 scenarios; each starts from a fresh harness page (the store is in memory). */
export const SCENARIOS: { name: string; timed?: true; run: (page: Page, url: HarnessUrl) => Promise<void> }[] = [
{
  name: 'archive, delete, move, star and read answer within 50 ms; undo cancels the pending action',
  timed: true,
  run: async (page: Page, url: HarnessUrl) => {
  const errors = await open(page, url('?markRead=manual'));

  // archive from the reader: the row leaves the list at once, one outbox action, the notice offers Undo
  await withinBudget(async () => {
    await page.locator('.inbox-row[data-message-id="a1"]').click();
    await expect(page.locator('.workspace-reader .mail-actions')).toBeVisible();
  }, () => feedback(page, { click: '.workspace-reader .mail-actions [data-action="archive"]' }, '.inbox-row[data-message-id="a1"]', true));
  await expect(page.locator('.mail-notice [role="status"]')).toHaveText('Archived: 1 message');
  await expect.poll(() => outbox(page)).toEqual([['archive', 'acc-a', ['a1'], null, 'QUEUED']]);
  expect(await h(page, (x) => x.queued())).toBeGreaterThan(0);
  // undo: the action has not left the device, so it is cancelled and the message is back in the inbox
  await page.locator('.mail-notice [data-action="undo"]').click();
  await expect(page.locator('.mail-notice [role="status"]')).toHaveText('Undone');
  await expect.poll(() => outbox(page)).toEqual([]);
  await expect.poll(() => rowIds(page)).toEqual(['b1', 'a1', 'a2', 'a3', 'a4', 'b2']);

  // star (selection): the marker shows at once
  await withinBudget(async () => {
    await expect(page.locator('.inbox-row[data-message-id="a3"]')).toHaveAttribute('data-flagged', 'false');
    await select(page, 'a3');
    await expect(page.locator(`${LIST_BAR} [data-count="selected"]`)).toHaveText('Selected: 1');
    await page.locator(`${LIST_BAR} [data-action="more"]`).click(); // P22.03: Star is in the menu
  }, () => feedback(page, { click: `${LIST_BAR} [data-action="star"]` }, '.inbox-row[data-message-id="a3"][data-flagged="true"]'));
  await expect(page.locator('.inbox-row[data-message-id="a3"] .inbox-star')).toHaveText('Starred');

  // read state: a2 was read → "Mark as unread"
  await withinBudget(async () => {
    await expect(page.locator('.inbox-row[data-message-id="a2"]')).toHaveAttribute('data-unread', 'false');
    await select(page, 'a2');
  }, () => feedback(page, { click: `${LIST_BAR} [data-action="unread"]` }, '.inbox-row[data-message-id="a2"][data-unread="true"]'));

  // move to a user folder of the same mailbox
  await withinBudget(async () => {
    await select(page, 'a4');
    await page.locator(`${LIST_BAR} [data-action="move"]`).click();
    await expect(page.locator('[data-folder-target="a-user"]')).toBeInViewport({ ratio: 1 });
  }, () => feedback(page, { click: '[data-folder-target="a-user"]' }, '.inbox-row[data-message-id="a4"]', true));

  // delete (to the provider's Trash)
  await withinBudget(() => select(page, 'b2'),
    () => feedback(page, { click: `${LIST_BAR} [data-action="trash"]` }, '.inbox-row[data-message-id="b2"]', true));
  await expect(page.locator('.mail-notice [role="status"]')).toHaveText('Moved to Trash: 1 message');

  // every action is one desired state in the outbox (never a toggle); nothing was sent
  await expect.poll(() => outbox(page)).toEqual([
    ['set_flagged', 'acc-a', ['a3'], true, 'QUEUED'],
    ['set_read', 'acc-a', ['a2'], false, 'QUEUED'],
    ['move', 'acc-a', ['a4'], 'a-user', 'QUEUED'],
    ['trash', 'acc-b', ['b2'], null, 'QUEUED'],
  ]);
  // the store's projection agrees after the refresh: the list and the destination folder
  await expect.poll(() => rowIds(page)).toEqual(['b1', 'a1', 'a2', 'a3']);
  await expect(page.locator('.inbox-row[data-message-id="a3"]')).toHaveAttribute('data-flagged', 'true');
  await expect(page.locator('.inbox-row[data-message-id="a2"]')).toHaveAttribute('data-unread', 'true');
  await page.locator('[data-section="provider-folders"] .tree-item', { hasText: 'Projeler/2026' }).click();
  await expect.poll(() => rowIds(page)).toEqual(['a4']);
  expect(errors).toEqual([]);
} },

{
  name: 'batch across mailboxes: one action per mailbox, partial success when sync removed a message, undo of all',
  run: async (page: Page, url: HarnessUrl) => {
  const errors = await open(page, url('?markRead=manual'));
  for (const id of ['b1', 'a3', 'a4']) await select(page, id);
  await expect(page.locator(`${LIST_BAR} [data-count="selected"]`)).toHaveText('Selected: 3');
  // two mailboxes selected (P24.04): a folder that only one of them has is in the menu, off, and says so
  await page.locator(`${LIST_BAR} [data-action="move"]`).click();
  const only = page.locator('.menu-search [role="option"]', { hasText: 'Projeler/2026' });
  await expect(only).toHaveAttribute('aria-disabled', 'true');
  await expect(only.locator('small')).toHaveText('Not in fastmail');
  await page.keyboard.press('Escape');
  // sync removed a4 at the provider while it was still on screen
  await h(page, (x) => x.removeMessages(['a4']));
  await page.locator(`${LIST_BAR} [data-action="archive"]`).click();
  const notice = page.locator('.mail-notice');
  await expect(notice).toHaveAttribute('data-partial', 'true');
  await expect(notice.locator('[role="status"]')).toHaveText('Archived: 2 of 3 messages. 1 could not be changed: no longer in the mailbox.');
  expect(await outbox(page)).toEqual([
    ['archive', 'acc-b', ['b1'], null, 'QUEUED'],
    ['archive', 'acc-a', ['a3'], null, 'QUEUED'],
  ].sort((x, y) => String(x[1]).localeCompare(String(y[1]))));
  await expect.poll(() => rowIds(page)).toEqual(['a1', 'a2', 'b2']);

  await notice.locator('[data-action="undo"]').click();
  await expect(notice.locator('[role="status"]')).toHaveText('Undone');
  await expect.poll(() => outbox(page)).toEqual([]);
  await expect.poll(() => rowIds(page)).toEqual(['b1', 'a1', 'a2', 'a3', 'b2']);
  expect(errors).toEqual([]);
} },

{
  name: 'a move over three mailboxes: the rows leave within 50 ms, each message to its own folder, one Undo (P24.04)',
  timed: true,
  run: async (page: Page, url: HarnessUrl) => {
  const errors = await open(page, url('?markRead=manual&three'), ['b1', 'c1', 'a1', 'a2', 'a3', 'a4', 'b2']);
  await withinBudget(async () => {
    for (const id of ['b1', 'c1', 'a1']) await select(page, id);
    await page.locator(`${LIST_BAR} [data-action="move"]`).click();
    await expect(page.locator('.menu-search [role="option"]', { hasText: /^faturalar$/i })).toBeInViewport({ ratio: 1 });
  }, () => feedback(page, { click: `[data-folder-target='path:["faturalar"]']` }, '.inbox-row:is([data-message-id="b1"], [data-message-id="c1"], [data-message-id="a1"])', true));
  const notice = page.locator('.mail-notice');
  await expect(notice.locator('[role="status"]')).toHaveText('Moved: 3 messages');
  await expect.poll(() => outbox(page)).toEqual([
    ['move', 'acc-a', ['a1'], 'a-fa', 'QUEUED'], ['move', 'acc-b', ['b1'], 'b-fa', 'QUEUED'], ['move', 'acc-c', ['c1'], 'c-fa', 'QUEUED'],
  ]);
  await notice.locator('[data-action="undo"]').click();
  await expect(notice.locator('[role="status"]')).toHaveText('Undone');
  await expect.poll(() => outbox(page)).toEqual([]);
  await expect.poll(() => rowIds(page)).toEqual(['b1', 'c1', 'a1', 'a2', 'a3', 'a4', 'b2']);
  expect(errors).toEqual([]);
} },

{
  name: 'move to a folder by V + Enter: the row leaves within 50 ms, the panel says where, Undo takes it back, no provider action (P26.06)',
  timed: true,
  run: async (page: Page, url: HarnessUrl) => {
  const errors = await open(page, url('?markRead=manual&folders'));
  await page.locator('.tree-item[data-view="primary"]').click();
  await expect.poll(() => rowIds(page)).toEqual(TWO);
  await withinBudget(async () => {
    await page.locator('.inbox-row[data-message-id="a1"]').click();
    await expect(page.locator('.workspace-reader .mail-actions')).toBeVisible();
    await page.keyboard.press('v');
    await page.keyboard.type('fat');
    await expect(page.locator('.menu-search [role="option"][aria-selected="true"]')).toHaveText('Faturalar');
  }, () => feedback(page, { enter: '.menu-search input' }, '.inbox-row[data-message-id="a1"]', true));
  await expect(page.locator('.move-question-title')).toHaveText('Moved to Faturalar');
  await expect(page.locator('.inbox-row[data-message-id="a2"]')).toBeFocused();
  expect(await h(page, (x) => x.folderOps().then((all) => all.map((q) => [q.state, q.op.changes])))).toEqual([['held', [{ place: { messages: ['a1'], to: 'uf-1' } }]]]);
  await page.locator('[data-action="undo-move"]').click();
  await expect(page.locator('.move-question')).toHaveCount(0);
  await expect(page.locator('.mail-notice [role="status"]')).toHaveText('Undone. 1 message is back where it was.');
  await expect.poll(() => rowIds(page)).toEqual(TWO);
  expect(await h(page, (x) => x.folderOps())).toEqual([]);
  expect(await outbox(page)).toEqual([]);
  expect(errors).toEqual([]);
} },

{
  name: 'a row dragged onto a folder: it leaves within 50 ms of the release, no provider action, one Undo (P26.08)',
  timed: true,
  run: async (page: Page, url: HarnessUrl) => {
  const errors = await open(page, url('?markRead=manual&folders'));
  await page.locator('.tree-item[data-view="primary"]').click();
  await expect.poll(() => rowIds(page)).toEqual(TWO);
  const middle = async (selector: string) => {
    const box = await page.locator(selector).boundingBox();
    if (!box) throw new Error(`no ${selector}`);
    return [box.x + box.width / 2, box.y + box.height / 2] as const;
  };
  const row = '.inbox-row[data-message-id="a1"]';
  await withinBudget(async () => {
    await page.mouse.move(...await middle(row));
    await page.mouse.down();
    await page.mouse.move(...await middle('.folder-row > [data-user-folder="uf-1"]'), { steps: 8 });
    await expect(page.locator('.folder-row > [data-user-folder="uf-1"]')).toHaveAttribute('data-drop', 'over');
  }, async () => {
    const gone = page.evaluate((sel) => new Promise<number>((resolve, reject) => {
      let released = 0;
      window.addEventListener('pointerup', () => { released = performance.now(); }, { capture: true, once: true });
      const seen = new MutationObserver(() => {
        if (document.querySelector(sel) !== null) return;
        seen.disconnect();
        resolve(performance.now() - released);
      });
      seen.observe(document.body, { subtree: true, childList: true });
      setTimeout(() => reject(new Error(`${sel} stayed`)), 5000);
    }), row);
    await page.evaluate(() => undefined); // the listener is there
    await page.mouse.up();
    const ms = await gone;
    test.info().annotations.push({ type: 'feedback-ms', description: `drop: ${ms.toFixed(1)}` });
    return ms;
  });
  await expect(page.locator('.move-question-title')).toHaveText('Moved to Faturalar');
  await expect(page.locator('.reader-message')).toHaveCount(0);
  await page.locator('[data-action="undo-move"]').click();
  await expect.poll(() => rowIds(page)).toEqual(TWO);
  expect(await h(page, (x) => x.folderOps())).toEqual([]);
  expect(await outbox(page)).toEqual([]);
  expect(errors).toEqual([]);
} },

{
  name: 'cache-first open and the mark-read preference (at once, never, after a delay)',
  run: async (page: Page, url: HarnessUrl) => {
  const errors = await open(page, url(''));
  // default preference: at once; a cached body renders without asking the backend and without a skeleton
  expect(await h(page, (x) => x.setting('mail.markRead'))).toBeNull();
  await page.locator('.inbox-row[data-message-id="a1"]').click();
  const card = page.locator('.reader-message[data-message-id="a1"]');
  await expect(card).toHaveAttribute('data-reader', 'ready');
  await expect(page.frameLocator('.reader-message[data-message-id="a1"] > .reader-body > iframe.reader-frame').locator('body')).toContainText('Cached body of a1');
  await expect(page.locator('.inbox-row[data-message-id="a1"]')).toHaveAttribute('data-unread', 'false');
  await expect.poll(() => outbox(page)).toEqual([['set_read', 'acc-a', ['a1'], true, 'QUEUED']]);
  expect(await h(page, (x) => x.bodyCalls())).toEqual([]);

  // never: opening leaves the message unread; an uncached body shows a skeleton, then the fetched body
  await h(page, (x) => x.set('mail.markRead', 'manual'));
  await expect.poll(() => h(page, (x) => x.setting('mail.markRead'))).toBe('manual');
  await page.locator('.inbox-row[data-message-id="a3"]').click();
  await expect(page.locator('.reader-message[data-message-id="a3"] .reader-skeleton')).toBeAttached();
  await expect(page.locator('.reader-message[data-message-id="a3"]')).toHaveAttribute('data-reader', 'ready');
  await expect(page.frameLocator('.reader-message[data-message-id="a3"] > .reader-body > iframe.reader-frame').locator('body')).toContainText('Fetched body of a3');
  expect(await h(page, (x) => x.bodyCalls())).toContain('a3');
  await page.waitForTimeout(1500);
  await expect(page.locator('.inbox-row[data-message-id="a3"]')).toHaveAttribute('data-unread', 'true');
  expect((await outbox(page)).length).toBe(1);

  // after a delay (1 s in this harness): still unread right after the switch, read once the delay passed
  await h(page, (x) => x.set('mail.markRead', 'delay'));
  await expect(page.locator('.inbox-row[data-message-id="a3"]')).toHaveAttribute('data-unread', 'true');
  await expect(page.locator('.inbox-row[data-message-id="a3"]')).toHaveAttribute('data-unread', 'false', { timeout: 5000 });
  await expect.poll(() => outbox(page)).toEqual([
    ['set_read', 'acc-a', ['a1'], true, 'QUEUED'],
    ['set_read', 'acc-a', ['a3'], true, 'QUEUED'],
  ]);
  expect(await h(page, (x) => x.setting('mail.markRead'))).toBe('delay');
  expect(errors).toEqual([]);
} },

{
  name: 'Turkish action bar and notice',
  run: async (page: Page, url: HarnessUrl) => {
  const errors = await page.goto(url('?locale=tr&markRead=manual')).then(() => [] as string[]);
  page.on('pageerror', (e) => errors.push(e.message));
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await page.locator('.tree-item[data-view="all"]').click();
  await select(page, 'a3');
  await expect(page.locator(`${LIST_BAR} [data-count="selected"]`)).toHaveText('Seçili: 1');
  await expect(page.locator(`${LIST_BAR} [data-action="archive"]`)).toHaveAccessibleName('Arşivle');
  await page.locator(`${LIST_BAR} [data-action="trash"]`).click();
  await expect(page.locator('.mail-notice [role="status"]')).toHaveText('Çöp kutusuna taşındı: 1 ileti');
  await expect(page.locator('.mail-notice [data-action="undo"]')).toHaveText('Geri al');
  expect(errors).toEqual([]);
} },
];

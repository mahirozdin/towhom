// SPDX-License-Identifier: AGPL-3.0-only
// The live acceptance run (P23.01c, P23.05; checklist and expected results: docs/development/live-mvp/p23-live-acceptance.md).
// Started by a person with infra/compose/live/live.sh walk, on the projects `web` and `desktop` of playwright.live.config.ts;
// never by verify:smoke. Each test is one step; its title starts with the step's number and surfaces, and the reporter shows
// only the number. Steps 1–8 run with `walk --local` only, on a mail server of their own. Steps 9–33 (P23.09, P24.08) are written for the
// live account and run on that server too: live-run.ts holds what differs, the mailbox seen from outside and the peer. Where the
// local form of a step shows less than Gmail does, the step says so. A step that is red is a finding (docs/quality/live-acceptance.md), never a reason to expect less.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page, type Request } from '@playwright/test';
import {
  HOST, OWN, PEER, USER, bodyOf, bulk, changePassword, foldersOf, held, mailPassword, note, openInbox,
  refusedLogins, row, seed, startMail, stopMail, tick,
  listLength, wholeList,
} from './live-local';
import {
  AT, LOCAL, type Letter, accountAddress, audit, blocked, expectFlag, expectPlace, goOn, goOnUnlessRefused, hasFlag, memo, note as noted, own, peer, peerAddress, places, remember,
  roles, serverMessages, startService, stop, stopService, stopWhenRefused, storedCredentials, writeLetters, SEARCHED,
} from './live-run';
import {
  FOLDER, MAILBOX, OutageWatch, type Surface, TAG, act, attach, compose, discard, forgetProfile, notified, openDesktop, openDraft, openFolder, openMessage, openNotified,
  openWeb, pressFile, pressKey, recordNotifications, reply,
  requireManualMarkOnOpen, send, shot, stateDir,
} from './live-support';
import { shortUndo } from './session-support';

const surface = () => test.info().project.name;

/** Runs a step on this surface; an error of the page itself fails it too. */
async function on(step: (page: Page) => Promise<void>): Promise<void> {
  const { page, close } = surface() === 'desktop' ? await openDesktop() : await openWeb();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await step(page);
    expect(errors).toEqual([]);
  } finally {
    await close();
  }
}

test.beforeEach(() => {
  const step = Number(/^\d+/.exec(test.info().title)?.[0]);
  test.skip(blocked(step, surface()), 'a stop rule fired before');
});

/** Takes the only mailbox off ToWhom, from the list of messages. False: the server wants a new sign-in first. */
async function removeMailbox(page: Page): Promise<boolean> {
  await page.locator('[data-action="settings"]').click();
  await page.locator('[data-settings-page="accounts"]').click();
  await page.locator('[data-action="account-manage"]').click();
  await page.locator('[data-action="mailbox-disconnect"]').click();
  await page.locator('[data-action="mailbox-disconnect-confirm"]').click();
  const refused = page.locator('.settings-problem', { hasText: 'For your security, sign in again' });
  await expect(refused.or(page.locator('.onboarding'))).toBeVisible({ timeout: 60_000 });
  return !await refused.isVisible();
}

/** Enters the local mail server on the page "Other". */
async function fillLocalServer(page: Page, password: string): Promise<void> {
  await page.locator('button[data-preset="other"]').click({ timeout: 60_000 });
  await page.locator('#other-email').fill(USER);
  await page.locator('#other-email').press('Enter');
  await expect(page.locator('#other-protocol')).toBeVisible({ timeout: 60_000 });
  await page.locator('#other-protocol').selectOption('imap');
  for (const side of ['imap', 'smtp']) {
    await page.locator(`#other-${side}-host`).fill(HOST);
    await page.locator(`#other-${side}-port`).fill(side === 'imap' ? '993' : '465');
    await page.locator(`#other-${side}-security`).selectOption('implicit_tls');
  }
  const confirm = page.locator('#other-confirm');
  if (await confirm.count() > 0) await confirm.check();
  await page.locator('#other-secret').fill(password);
}

test('0 [W D] signs in on this surface', async () => {
  test.setTimeout(300_000);
  writeLetters();
  forgetProfile(surface() as 'web' | 'desktop');
  await on(async (page) => {
    await page.locator('.onboarding, .workspace').waitFor({ timeout: 60_000 });
    await shot(page, `0-sign-in-${surface()}`, undefined, process.env['LIVE_LOCAL'] === '1' ? OWN : undefined);
  });
});

if (process.env['LIVE_LOCAL'] === '1') {
  /** A subject nobody used before: a step can be repeated on the same stack. */
  const named = (what: string) => `${TAG} ${what} ${randomBytes(4).toString('hex')}`;
  const seconds = (since: number) => Math.round((Date.now() - since) / 1000);

  test('1 [W] a refused password is said after one attempt', async () => {
    test.setTimeout(420_000);
    const refused = refusedLogins();
    const greeting = named('Hoş geldin');
    seed({ subject: greeting });
    await on(async (page) => {
      await page.locator('.onboarding, .workspace').waitFor({ timeout: 60_000 });
      if (await page.locator('.workspace').isVisible()) expect(await removeMailbox(page), 'step 0 has just signed in').toBe(true);
      await fillLocalServer(page, `not-${mailPassword()}`);
      const at = Date.now();
      await page.getByRole('button', { name: 'Connect mailbox', exact: true }).click();
      // The server signs in after it took the form, so the refusal stands in the next step (docs/product/ux.md, step 4).
      await expect(page.getByRole('heading', { name: 'The mailbox could not be connected', exact: true })).toBeVisible({ timeout: 90_000 });
      note(`step 1: refusal shown after ${seconds(at)} s`);
      await expect(page.locator('.onboarding')).toContainText('The provider refused the sign-in. Reconnect the mailbox with a new password.');
      await expect(page.locator('.onboarding')).toContainText(USER);
      await page.waitForTimeout(30_000);
      expect(refusedLogins() - refused, 'one attempt is one refused login').toBe(1);

      // the other values are kept: the password is all that is asked for
      await page.locator('[data-action="mailbox-reconnect"]').click();
      await expect(page.locator('input:visible, select:visible')).toHaveCount(1);
      await page.locator('[data-reconnect="open"] input[type="password"]').fill(mailPassword());
      await page.getByRole('button', { name: 'Save the new password', exact: true }).click();
      await page.getByRole('button', { name: 'Continue to your inbox', exact: true }).click({ timeout: 90_000 });
      await openInbox(page);
      await expect(row(page, greeting)).toHaveCount(1, { timeout: 180_000 });
      expect(refusedLogins() - refused).toBe(1);
    });
  });

  test('2 [W] a password changed at the provider', async () => {
    test.setTimeout(900_000);
    await on(async (page) => {
      // The api and the worker have a sign-in each. While the first mail still comes the api asks the provider too, and then each
      // of them meets the refusal once: two refused logins, which ADR-0033 allows (F4). This step wants the usual case.
      let last = Date.now();
      page.on('request', (r) => { if (/\/v1\/(accounts|messages)\//.test(r.url()) && r.method() === 'POST') last = Date.now(); });
      await openInbox(page);
      await expect.poll(() => Date.now() - last, { timeout: 300_000 }).toBeGreaterThan(20_000);
      const mailbox = page.locator(MAILBOX);
      const account = await mailbox.getAttribute('data-account') ?? '';
      const refused = refusedLogins();
      const next = changePassword();
      const at = Date.now();
      await expect(mailbox).toHaveAttribute('data-state', 'auth_required', { timeout: 180_000 });
      note(`step 2: the account needs a new password after ${seconds(at)} s`);
      await expect(mailbox.locator('.tree-state')).toHaveText('Needs sign-in');
      const notice = page.locator(`.mail-list [data-account-id="${account}"]`);
      await expect(notice).toContainText('Sign-in needed');
      await page.waitForTimeout(Math.max(0, 180_000 - (Date.now() - at)));
      expect(refusedLogins() - refused, 'refused logins in 3 minutes').toBe(1);

      const renew = async () => {
        await notice.locator('input[type="password"]').fill(next);
        await notice.getByRole('button', { name: 'Save the new password', exact: true }).click();
      };
      await notice.locator('[data-action="mailbox-reconnect"]').click();
      await renew();
      // more than 5 minutes after the sign-in to ToWhom the server wants a new one first (ADR-0033); the form is open again after it
      const again = notice.locator('[data-action="sign-in-again"]');
      await expect.poll(async () => await again.isVisible() || await mailbox.getAttribute('data-state') !== 'auth_required', { timeout: 30_000 }).toBe(true);
      if (await again.isVisible()) {
        note('step 2: a new sign-in to ToWhom was asked for first');
        await again.click();
        await expect(notice.locator('input[type="password"]')).toHaveValue('', { timeout: 60_000 });
        await expect(again).toHaveCount(0, { timeout: 60_000 });
        await renew();
      }
      await expect(mailbox).toHaveAttribute('data-state', 'connected', { timeout: 120_000 });
      await expect(mailbox).toHaveCount(1); // no second account
      await expect(mailbox).toHaveAttribute('data-account', account);
      const later = named('Yeni paroladan sonra');
      seed({ subject: later });
      await openFolder(page, 'inbox');
      await expect(row(page, later)).toHaveCount(1, { timeout: 180_000 });
      expect(refusedLogins() - refused).toBe(1);
    });
  });

  test('3 [W] opening marks read by default and not when set to manual', async () => {
    test.setTimeout(420_000);
    const [first, second] = [named('Okundu olur'), named('Okunmadı kalır')];
    seed({ subject: first });
    seed({ subject: second });
    const seen = (subject: string) => held().filter((m) => m.subject === subject).map((m) => m.flags.includes('\\Seen'));
    await on(async (page) => {
      await openInbox(page);
      for (const s of [first, second]) await expect(row(page, s)).toHaveAttribute('data-unread', 'true', { timeout: 180_000 });
      expect([seen(first), seen(second)]).toEqual([[false], [false]]);
      // nobody has touched the setting in this profile
      await row(page, first).click();
      await expect(bodyOf(page)).toContainText('Merhaba', { timeout: 60_000 });
      await expect.poll(() => seen(first), { timeout: 60_000 }).toEqual([true]);
      expect(seen(second)).toEqual([false]);

      await requireManualMarkOnOpen(page);
      await openFolder(page, 'inbox');
      await row(page, second).click();
      await expect(page.locator('#reader-subject')).toHaveText(second);
      await expect(bodyOf(page)).toContainText('Merhaba', { timeout: 60_000 });
      await page.waitForTimeout(30_000);
      expect(seen(second), 'no flag change').toEqual([false]);
      await expect(row(page, second)).toHaveAttribute('data-unread', 'true');
    });
  });

  test('4 [W] remote images only on request and never by the browser', async () => {
    test.setTimeout(420_000);
    const subject = named('Uzak görsel');
    seed({ subject, html: `<p>Kampanya görseli:</p><img src="http://${HOST}:8080/kampanya.png" width="320" height="120" alt="Kampanya">` });
    await on(async (page) => {
      const direct: string[] = [];
      const proxied: string[] = [];
      page.context().on('request', (r) => {
        if (new URL(r.url()).hostname === HOST) direct.push(r.url());
        if (/remote/.test(new URL(r.url()).pathname)) proxied.push(new URL(r.url()).pathname);
      });
      await openInbox(page);
      await row(page, subject).click({ timeout: 180_000 });
      await expect(bodyOf(page)).toContainText('Kampanya görseli', { timeout: 60_000 });
      const bar = page.locator('.reader-remote');
      await expect(bar).toHaveAttribute('data-remote', 'blocked');
      await page.waitForTimeout(3_000);
      expect([direct, proxied]).toEqual([[], []]);
      await bar.locator('[data-action="load-remote"]').click();
      await expect(bar).not.toHaveAttribute('data-remote', /blocked|loading/, { timeout: 60_000 });
      expect(direct, 'the browser itself asks for nothing').toEqual([]);
      expect(proxied).toHaveLength(1);
      note(`step 4: images allowed: ${await bar.innerText()}`);
      // The image proxy reaches public addresses only, whatever TOWHOM_EGRESS_PRIVATE_ALLOW says (backend/bin/api/src/mail.rs).
      await expect(bar).toContainText('Some images could not be loaded.');
    });
    test.skip(true, 'the image proxy refuses the private test network by design: the request to an image host cannot be observed here');
  });

  test('5 [W D] bulk actions and their undo; spam and back', async () => {
    test.setTimeout(900_000);
    const three = ['bir', 'iki', 'üç'].map((n) => named(`Toplu ${n}`));
    const spam = named('İstenmeyen');
    const folder = 'Projeler';
    for (const subject of [...three, spam]) seed({ subject });
    const places = () => three.map((s) => foldersOf(s).join('+'));
    const inInbox = three.map(() => 'INBOX');
    await on(async (page) => {
      await openInbox(page);
      for (const s of [...three, spam]) await expect(row(page, s)).toHaveCount(1, { timeout: 180_000 });
      await requireManualMarkOnOpen(page);
      await openFolder(page, 'inbox');
      // a new mailbox of this server has no folder to archive to: Archive is not offered (F2). The box Archive is there all the
      // same, so the provider is asked, not the app
      const archives = audit('archive-folder').out.trim();
      expect(archives).toMatch(/^(yes|no)$/);
      await tick(page, three);
      const archive = page.locator('.mail-actions-bulk [data-action="archive"]');
      if (archives === 'no') await expect(archive).toHaveAttribute('aria-disabled', 'true');
      else await expect(archive).not.toHaveAttribute('aria-disabled', 'true', { timeout: 180_000 });
      await expect(page.locator('.mail-actions-bulk [data-action="trash"]')).not.toHaveAttribute('aria-disabled', 'true');
      note(`step 5 ${surface()}: a folder to archive to: ${archives}; Archive is ${archives === 'no' ? 'off' : 'offered'}`);
      await page.locator('.mail-actions-bulk [data-action="clear-selection"]').click();
      // a folder of the user's own, and one to archive to
      const archived = named('Klasör');
      seed({ subject: named('Klasör'), folder });
      seed({ subject: archived, folder: 'Archive' });
      const notice = page.locator('.mail-notice');
      const text = notice.locator('[role="status"]');
      const target = page.locator(FOLDER, { hasText: folder });
      await expect(target).toHaveCount(1, { timeout: 180_000 });
      await openFolder(page, 'archive');
      await expect(row(page, archived)).toHaveCount(1, { timeout: 180_000 });
      await openFolder(page, 'inbox');
      const targetId = await target.getAttribute('data-folder-id') ?? '';

      for (const [action, said] of [['archive', 'Archived: 3 messages'], ['trash', 'Moved to Trash: 3 messages'], ['move', 'Moved: 3 messages']] as const) {
        await tick(page, three);
        await bulk(page, action);
        if (action === 'move') await page.locator(`[data-folder-target="${targetId}"]`).click();
        await expect(text).toHaveText(said);
        for (const s of three) await expect(row(page, s)).toHaveCount(0);
        // Undo after the provider has moved them, so that they have to come back from there; the pointer keeps the notice
        await notice.hover();
        const end = Date.now() + 30_000;
        let there = places();
        while (Date.now() < end && there.includes('INBOX')) {
          await page.waitForTimeout(500);
          there = places();
        }
        expect(there, 'moved at the provider').not.toContain('INBOX');
        await notice.locator('[data-action="undo"]').click();
        await expect(text).toHaveText(/^(Undone|3 messages are being moved back\.)$/, { timeout: 30_000 });
        note(`step 5 ${surface()}: ${action}: at the provider in ${[...new Set(there)].join(', ')} when undone; "${await text.innerText()}"`);
        for (const s of three) await expect(row(page, s)).toHaveCount(1, { timeout: 120_000 });
        await expect.poll(places, { timeout: 120_000 }).toEqual(inInbox);
        await page.waitForTimeout(10_000); // what was on its way when Undo was pressed has arrived
        expect(places(), 'at the provider, after the undo').toEqual(inInbox);
        for (const s of three) await expect(row(page, s)).toHaveCount(1);
      }

      await tick(page, [spam]);
      await bulk(page, 'spam');
      await expect(text).toHaveText('Moved to Spam: 1 message');
      await expect(row(page, spam)).toHaveCount(0);
      await expect.poll(() => foldersOf(spam), { timeout: 120_000 }).not.toContain('INBOX');
      const junk = foldersOf(spam);
      expect(junk).toHaveLength(1);
      await openFolder(page, 'junk');
      await expect(row(page, spam)).toHaveCount(1, { timeout: 120_000 });
      await tick(page, [spam]);
      await bulk(page, 'not-spam');
      await expect(text).toHaveText('Moved to Inbox: 1 message');
      await expect.poll(() => foldersOf(spam), { timeout: 120_000 }).toEqual(['INBOX']);
      await openFolder(page, 'inbox');
      await expect(row(page, spam)).toHaveCount(1, { timeout: 120_000 });
    });
  });

  test('6 [W] a message of two years ago is found through the server', async () => {
    test.setTimeout(420_000);
    const subject = named('Eski sözleşme');
    // Far down in the text: the list and its previews are on the device for every message, the text of so old a one is not.
    const word = `kefalet${randomBytes(4).toString('hex')}`;
    const text = `${'Madde: taraflar bu sözleşmeyi okudu ve kabul etti.\n'.repeat(80)}Sözleşmenin eki: ${word} şartları.`;
    const at = new Date();
    at.setFullYear(at.getFullYear() - 2);
    seed({ subject, text, at });
    await on(async (page) => {
      await openInbox(page);
      await reveal(page, subject); // the oldest message: the last row
      await page.waitForTimeout(15_000); // time for the device to fetch texts, and for the mail server to index
      await page.locator('[data-action="search-open"]').first().click();
      await page.locator('#mail-search-text').fill(word);
      await page.locator('#mail-search-text').press('Enter');
      const coverage = page.locator('.mail-search-coverage');
      await expect(coverage).toHaveAttribute('data-server', 'done', { timeout: 60_000 });
      await expect(coverage.locator('[data-part="server"]')).toContainText('The server added 1 more.');
      await expect(page.locator('.mail-list .inbox-row')).toHaveCount(1);
      await expect(row(page, subject)).toHaveCount(1);
      await row(page, subject).click();
      await expect(page.locator('#reader-subject')).toHaveText(subject);
      await expect(bodyOf(page)).toContainText(`Sözleşmenin eki: ${word} şartları.`, { timeout: 60_000 });
      await expect(row(page, subject)).toHaveCount(1);
    });
  });

  /**
   * How long the app may still say "Up to date" after the mail server stopped (P23.06): the server learns of an outage only
   * from its own next questions, 1 s apart, and takes an account again every 5 s (docs/architecture/sync.md, connection state).
   */
  const NOTICED_WITHIN = 10_000;

  test('7 [W D] the mail server is away while a message is sent', async () => {
    test.setTimeout(1_200_000);
    const kept = named('Kesintide görünür');
    seed({ subject: kept });
    const subject = named(`Kesintide yazıldı ${surface()}`);
    await on(async (page) => {
      await openInbox(page);
      await expect(row(page, kept)).toHaveCount(1, { timeout: 180_000 });
      await shortUndo(page);
      await openFolder(page, 'inbox');
      await expect(row(page, kept)).toHaveCount(1);
      const rows = await wholeList(page);
      const seen = new OutageWatch(rows);
      const look = async () => seen.look({
        named: await page.locator('.sync-health[data-level="provider_outage"]').isVisible(),
        fine: await page.locator('[data-sync-foot]').getAttribute('data-level') === 'ok',
        rows: await listLength(page), // the notice of the outage takes room from the list, never a row
      });
      await compose(page, { subject, to: PEER, body: 'Merhaba Bora,\nbu ileti kesintide yazıldı: çğıöşü.' }, OWN);
      let away: number;
      try {
        stopMail();
        away = Date.now();
        // Nothing waits to be sent yet: only the server can notice the outage (its next answer from the provider fails).
        while (Date.now() - away < NOTICED_WITHIN) {
          await look();
          await page.waitForTimeout(250);
        }
        await send(page, OWN);
        await expect(page.locator('form.composer')).toHaveCount(0, { timeout: 30_000 });
        while (Date.now() - away < 60_000) {
          await look();
          await page.waitForTimeout(500);
        }
        const words = async (part: string) => (await page.locator(part).first().innerText()).replace(/\s+/g, ' ');
        note(`step 7 ${surface()}: after 1 minute the outgoing card says "${await words('.outgoing')}" and the foot "${await words('[data-sync-foot]')}"`);
      } finally {
        seen.end();
        startMail();
      }
      const back = Date.now();
      const arrived = () => held(PEER).filter((m) => m.subject === subject);
      while (arrived().length === 0 && Date.now() - back < 600_000) {
        await look();
        await page.waitForTimeout(1_000);
      }
      note(`step 7 ${surface()}: arrived ${seconds(back)} s after the server was back; provider named during the outage ${seen.named === null ? 'never' : `after ${Math.round((seen.named - away) / 1000)} s`}; the foot last said "Up to date" ${seen.fine === null ? 'never' : `after ${((seen.fine - away) / 1000).toFixed(1)} s`}; rows ${rows}, fewest ${seen.fewest}`);
      expect(arrived()).toHaveLength(1);
      expect(arrived()[0]?.text).toContain('bu ileti kesintide yazıldı: çğıöşü.');
      await expect(page.locator(MAILBOX)).toHaveAttribute('data-state', 'connected', { timeout: 180_000 });
      await page.waitForTimeout(60_000); // a second try would come now
      expect(arrived(), 'exactly once').toHaveLength(1);
      expect(seen.fewest, 'no list becomes empty').toBe(rows);
      expect(seen.named, 'during the outage the app says that the provider cannot be reached').not.toBeNull();
      const fine = seen.fine === null ? 0 : seen.fine - away;
      expect(fine, 'the foot says "Up to date" only until the server can know better').toBeLessThan(NOTICED_WITHIN);
    });
  });

  test('8 [W] a recipient the server refuses for good', async () => {
    test.setTimeout(600_000);
    const subject = named('Olmayan kişiye');
    const body = 'Merhaba,\nbu metin kaybolmamalı: ığüşöç ₺.';
    await on(async (page) => {
      await openInbox(page);
      await shortUndo(page);
      await page.locator('.workspace-sidebar [data-action="compose"]').click();
      await page.locator('#composer-subject').fill(subject);
      await page.locator('#composer-to').fill('kimse-yok@towhom.test');
      await page.locator('#composer-body').fill(body);
      const press = async () => {
        await page.locator('form.composer [data-action="send"]').click();
        const confirm = page.locator('[data-action="confirm-send"]');
        await expect(async () => {
          if (await confirm.isVisible()) await confirm.click();
          await expect(page.locator('form.composer')).toHaveCount(0, { timeout: 1_000 });
        }).toPass({ timeout: 30_000 });
      };
      await press();
      await page.locator('[data-action="show-unsent"]').click({ timeout: 180_000 });
      const entry = page.locator('.mail-list [data-send="failed"]', { hasText: subject });
      await expect(entry).toHaveCount(1);
      await expect(entry.locator('.outgoing-state')).toHaveText('Not sent. The server or your provider refused the message.');
      note(`step 8: result code ${await entry.getAttribute('data-code')}`);
      expect(foldersOf(subject, PEER)).toEqual([]);

      await entry.locator('[data-action="edit-send"]').click();
      await expect(page.locator('#composer-subject')).toHaveValue(subject);
      await expect(page.locator('#composer-body')).toHaveValue(body);
      const to = page.locator('form.composer [data-field="to"]');
      await expect(to).toHaveAttribute('data-value', /kimse-yok@towhom\.test/);
      await to.locator('[data-action="remove-recipient"]').click();
      await page.locator('#composer-to').fill(PEER);
      await page.locator('#composer-to').press('Enter');
      await expect(to).toHaveAttribute('data-value', PEER);
      await press();
      await expect.poll(() => foldersOf(subject, PEER), { timeout: 180_000 }).toEqual(['INBOX']);
      expect(held(PEER).find((m) => m.subject === subject)?.text.replace(/\r\n/g, '\n')).toContain(body);
      await expect(page.locator('[data-library="unsent"]')).toHaveCount(0, { timeout: 60_000 });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Steps 9–32

const secondsFrom = (since: number) => Math.round((Date.now() - since) / 100) / 10;
const NOTICE = '.mail-notice [data-action="undo"]';

/**
 * Notes the changes this page asked the server for that were refused, lost, slow or never answered (P23.19): method, path
 * without IDs, status and time, no content. A step says only that a mail is not where it should be. Returns what to call at the end.
 */
function watchChanges(page: Page): () => void {
  const open = new Map<Request, number>();
  let left = 20;
  const say = (r: Request, how: string) => {
    if (left-- > 0) noted(`${surface()}: ${r.method()} ${new URL(r.url()).pathname.replace(/[0-9a-f-]{30,}/g, '·')} ${how}`);
  };
  const ended = (r: Request, status: string | null) => {
    const began = open.get(r);
    if (began === undefined) return;
    open.delete(r);
    const s = Math.round(r.timing().responseStart / 100) / 10;
    if (status !== null || s > 10) say(r, `${status ?? 'answered'} after ${s > 0 ? s : secondsFrom(began)} s`);
  };
  page.on('request', (r) => {
    if (r.method() !== 'GET') open.set(r, Date.now());
  });
  page.on('response', (r) => ended(r.request(), r.ok() ? null : String(r.status())));
  page.on('requestfailed', (r) => ended(r, r.failure()?.errorText ?? 'failed'));
  return () => {
    for (const [r, began] of open) say(r, `had no answer for ${secondsFrom(began)} s`);
    open.clear();
  };
}

/** One surface that a step can take off the network and start again. */
class Screen {
  readonly errors: string[] = [];
  private at: Surface | null = null;
  private watched: () => void = () => undefined;

  get page(): Page {
    if (!this.at) throw new Error('the surface is not open');
    return this.at.page;
  }

  async open(): Promise<void> {
    this.at = surface() === 'desktop' ? await openDesktop() : await openWeb();
    this.page.on('pageerror', (e) => this.errors.push(e.message));
    this.watched = watchChanges(this.page);
  }

  async close(): Promise<void> {
    this.watched();
    await this.at?.close();
    this.at = null;
  }

  async offline(on: boolean): Promise<void> {
    await this.at?.offline(on);
  }

  /** A reload on the web, a new start on the desktop. `offline`: there is no network, before, during and after it. */
  async restart(offline = false): Promise<void> {
    if (surface() === 'web') {
      if (offline) await expect.poll(() => this.page.evaluate(() => navigator.serviceWorker.controller !== null), { timeout: 30_000 }).toBe(true);
      await this.page.waitForTimeout(1_000); // a screen that has just closed goes back in the history, which would stop the reload
      await this.page.reload();
      await this.page.locator('[data-session="signed-in"]').waitFor({ timeout: 60_000 });
      return;
    }
    // the network of a new process can only be cut once it runs: until then the server is away
    if (offline) stopService('proxy');
    try {
      await this.close();
      await this.open();
      if (offline) await this.offline(true);
    } finally {
      if (offline) startService('proxy');
    }
  }
}

async function walk(step: (s: Screen, page: Page) => Promise<void>): Promise<void> {
  const s = new Screen();
  try {
    await s.open();
    await stopWhenRefused(() => s.page, async () => {
      await step(s, s.page);
      expect(s.errors).toEqual([]);
    });
  } finally {
    await s.close();
  }
}

/** The inbox is on the screen, and opening a message leaves it unread. */
async function ready(page: Page): Promise<void> {
  await openInbox(page);
  await requireManualMarkOnOpen(page);
  await openFolder(page, 'inbox');
}

/** Waits for the message and scrolls the list to it: rows out of sight are not in the page. */
async function reveal(page: Page, subject: string): Promise<void> {
  await expect(async () => {
    const list = page.locator('.mail-list .inbox');
    const there = () => row(page, subject).count();
    if (await there() === 0) await list.evaluate((el) => { el.scrollTop = 0; });
    for (let last = -1; await there() === 0;) {
      const at = await list.evaluate((el) => (el.scrollTop += el.clientHeight * 0.8));
      expect(at, 'the end of the list').not.toBe(last);
      last = at;
      await page.waitForTimeout(100);
    }
    await expect(row(page, subject)).toHaveCount(1, { timeout: 1_000 });
  }).toPass({ timeout: 180_000, intervals: [500] });
}

async function openLetter(page: Page, letter: Letter): Promise<void> {
  await reveal(page, letter.subject);
  await openMessage(page, letter.subject, own());
  await expect(page.locator('#reader-subject')).toHaveText(letter.subject);
  for (const line of letter.lines) await expect(bodyOf(page)).toContainText(line, { timeout: 60_000 });
}

/** Moves the letter from the box it is in back to the inbox, and shows the inbox. */
async function backToInbox(page: Page, subject: string, from: 'archive' | 'trash'): Promise<void> {
  await openFolder(page, from);
  await reveal(page, subject);
  await openMessage(page, subject, own());
  await expect(page.locator('#reader-subject')).toHaveText(subject);
  await act(page, 'move', 'role:inbox', own());
  await expectPlace(subject, AT.inbox);
  await openFolder(page, 'inbox');
  await reveal(page, subject);
}

/** Undo after the action was pressed: the row is back, and the provider has the message where it was, also a while later. */
async function undone(page: Page, subject: string): Promise<void> {
  await page.locator(NOTICE).click();
  await expect(page.locator('.mail-notice [role="status"]')).toHaveText(/^(Undone|1 message is being moved back\.)$/, { timeout: 30_000 });
  await reveal(page, subject);
  await page.waitForTimeout(15_000); // what was on its way when Undo was pressed has arrived
  await expectPlace(subject, AT.inbox);
  await expect(row(page, subject)).toHaveCount(1);
}

/** Watches for `ms` that the list on screen never shows a message twice. */
async function neverTwice(page: Page, subject: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    expect(await row(page, subject).count(), 'rows of one message').toBeLessThan(2);
    await page.waitForTimeout(500);
  }
}

const draftOf = (words: string) => `${TAG} ${words} ${surface()} ${randomBytes(3).toString('hex')}`;

test('9 [W] connects the mailbox and shows the inbox by itself', async () => {
  test.setTimeout(1_200_000);
  forgetProfile('web');
  await walk(async (_, page) => {
    await page.locator('.onboarding, .workspace').waitFor({ timeout: 60_000 });
    if (LOCAL) {
      // the mailbox of steps 1–8 goes, and somebody's mail and the peer's letters are there before the new one is connected
      if (await page.locator('.workspace').isVisible()) expect(await removeMailbox(page), 'this profile has just signed in').toBe(true);
      audit('prepare');
      for (const name of ['A', 'B', 'C', 'D'] as const) await peer.letter(name);
      audit('snapshot');
    }
    await expect(page.locator('.onboarding')).toBeVisible();
    await recordNotifications(page);
    const asked: Record<string, number> = { '/v1/reminders': 0, '/v1/sends/scheduled': 0, '/v1/me/working-hours': 0 };
    page.on('request', (r) => {
      const path = new URL(r.url()).pathname.replace(/^\/api/, '');
      if (path in asked) asked[path] = (asked[path] ?? 0) + 1;
    });
    if (LOCAL) {
      await fillLocalServer(page, mailPassword());
      await page.getByRole('button', { name: 'Connect mailbox', exact: true }).click();
    } else {
      await page.locator('button[data-preset="gmail"]').click();
      await page.locator('#gmail-email').fill(accountAddress());
      await page.locator('#gmail-email').press('Enter');
      for (const answer of ['No', 'Yes, it is on', 'I copied the app password']) await page.getByRole('button', { name: answer, exact: true }).click();
      await page.locator('#gmail-secret').fill(process.env['TOWHOM_LIVE_GMAIL_APP_PASSWORD'] ?? '');
      await page.locator('#gmail-secret').press('Enter');
    }
    const at = Date.now();
    // the only thing between the accepted password and the inbox is the way there
    await page.locator('[data-action="open-inbox"]').click({ timeout: 90_000 });
    await expect(page.locator('.mail-list .inbox-row').first()).toBeVisible({ timeout: 180_000 });
    noted(`step 9: first row ${secondsFrom(at)} s after the password was sent`);
    let names: number | null = null;
    let previews: number | null = null;
    while (Date.now() - at < 120_000) {
      const left = await page.locator('.mail-list .inbox').evaluate((list) => {
        list.scrollTop = list.scrollTop + list.clientHeight >= list.scrollHeight - 1 ? 0 : list.scrollTop + list.clientHeight;
        const rows = [...list.querySelectorAll('.inbox-row')];
        return { names: rows.filter((r) => r.matches('[data-loading]')).length, previews: rows.filter((r) => !r.querySelector('.inbox-snippet')).length };
      });
      if (left.names > 0) names = secondsFrom(at);
      if (left.previews > 0) previews = secondsFrom(at);
      await page.waitForTimeout(250);
    }
    remember({ firstSync: { notified: await notified(page), asked, names, previews } });
    await expect(page.locator(MAILBOX)).toHaveAttribute('data-state', 'connected');
  });
});

test('10 [D] signs in to the same server and finds the mailbox', async () => {
  test.setTimeout(600_000);
  forgetProfile('desktop');
  await walk(async (_, page) => {
    remember({ desktopSignIn: Date.now() });
    await expect(page.locator(MAILBOX)).toHaveCount(1, { timeout: 120_000 });
    await expect(page.locator('.onboarding')).toHaveCount(0);
    await expect(page.locator(MAILBOX)).toHaveAttribute('data-state', 'connected', { timeout: 60_000 });
    await expect(page.locator('.mail-list .inbox-row').first()).toBeVisible({ timeout: 180_000 });
  });
});

test('11 [W D] opening a message will not mark it read', async () => {
  test.setTimeout(300_000);
  stop(surface(), 'step 11 has not passed');
  await walk(async (s) => {
    await openInbox(s.page);
    await requireManualMarkOnOpen(s.page);
    await s.restart();
    await s.page.locator('[data-action="settings"]').click({ timeout: 60_000 });
    await s.page.locator('[data-settings-page="reading"]').click();
    await expect(s.page.locator('#mark-read-preference')).toHaveValue('manual');
  });
  goOn(surface());
});

test('12 [W D] the first screen', async () => {
  test.setTimeout(300_000);
  await walk(async (_, page) => {
    await expect(page.locator('.workspace')).toHaveAttribute('data-selection', 'view:primary', { timeout: 60_000 });
    await expect(page.locator(MAILBOX)).toHaveAttribute('data-state', 'connected', { timeout: 60_000 });
    await expect(page.locator(`${MAILBOX} .tree-mailbox-name`)).toHaveText(accountAddress());
    await expect(page.locator('.mail-list .inbox-row').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.mail-list .inbox-row[data-loading]')).toHaveCount(0, { timeout: 60_000 });
    const poor = await page.locator('.mail-list .inbox-row').evaluateAll((rows) => rows.filter((r) =>
      ['.inbox-sender', '.inbox-subject', '.inbox-date'].some((part) => !r.querySelector(part)?.textContent?.trim())
      || /^["<]|>$/.test(r.querySelector('.inbox-sender')?.textContent?.trim() ?? '')).length);
    expect(poor, 'rows without a sender name, a subject or a date').toBe(0);
    expect(await page.locator('.workspace').evaluate((el) => /\[(Gmail|Google Mail)\]/.test(el.textContent ?? ''))).toBe(false);
    await expect(page.locator('[data-view="important"]')).toHaveCount(0);

    // every button beside the list does something; one this step does not know is not passed over
    const does: Record<string, () => Promise<unknown>> = {
      compose: async () => {
        await expect(page.locator('form.composer')).toBeVisible();
        await page.locator('[data-action="composer-close"]').click();
        await expect(page.locator('form.composer')).toHaveCount(0);
      },
      'search-open': async () => {
        await expect(page.locator('#mail-search-text')).toBeFocused();
        await page.locator('[data-action="search-close"]').click();
      },
      'toggle-sidebar': async () => {
        await expect(page.locator('.workspace')).toHaveAttribute('data-sidebar', 'closed');
        await page.locator('[data-action="toggle-sidebar"]').click();
        await expect(page.locator('.workspace')).toHaveAttribute('data-sidebar', 'open');
      },
      'sync-details': async () => {
        await expect(page.locator('[role="dialog"]')).toBeVisible();
        await page.locator('[data-action="sync-details-close"]').click();
      },
      settings: async () => {
        await expect(page.locator('.settings')).toBeVisible();
        await page.locator('[data-action="settings-back"]').click();
        await expect(page.locator('.workspace')).toBeVisible();
      },
    };
    const there = () => page.locator('.workspace-sidebar button[data-action], .mail-list header button[data-action]').evaluateAll((all) =>
      [...new Set(all.map((b) => (b as HTMLElement).dataset['action'] ?? ''))]);
    const actions = await there();
    expect(actions.filter((a) => !(a in does)), 'buttons this step does not know').toEqual([]);
    expect(actions).toEqual(expect.arrayContaining(['compose', 'search-open', 'settings']));
    for (const a of actions) {
      await page.locator(`.workspace-sidebar button[data-action="${a}"], .mail-list header button[data-action="${a}"]`).first().click();
      await does[a]?.();
    }
    const entries = page.locator('.workspace-sidebar .tree-item');
    for (let i = 0; i < await entries.count(); i++) {
      await entries.nth(i).click();
      await expect(entries.nth(i)).toHaveAttribute('aria-current', 'page');
    }
  });
});

test('13 [W] the first sync is complete', async () => {
  test.setTimeout(1_200_000);
  const first = memo().firstSync;
  if (!first) throw new Error('step 9 has measured nothing: run it first');
  expect(first.notified, 'notifications during the first sync').toBe(0);
  for (const [path, times] of Object.entries(first.asked)) expect(times, path).toBeLessThanOrEqual(5);
  const seconds = (at: number | null) => (at === null ? 'at once' : `after ${at} s`);
  noted(`step 13: in the first two minutes ${JSON.stringify(first.asked)}; last sender name ${seconds(first.names)}, last preview ${seconds(first.previews)}`);
  await walk(async (_, page) => {
    await openInbox(page);
    await expect.poll(serverMessages, { timeout: 900_000, intervals: [5_000] }).toBe(Number(audit('count').out));
    const list = page.locator('.mail-list .inbox');
    await expect(page.locator('.mail-list .inbox-item').first()).toBeVisible({ timeout: 60_000 });
    const size = await wholeList(page);
    const ids: string[] = [];
    for (let still = 0; still < 3;) {
      const before = new Set(ids).size;
      ids.push(...await list.evaluate((el) => {
        const seen = [...el.querySelectorAll<HTMLElement>('.inbox-row')].map((r) => r.dataset['messageId'] ?? '');
        el.scrollTop += el.clientHeight / 2;
        return seen;
      }));
      still = new Set(ids).size === before ? still + 1 : 0;
      await page.waitForTimeout(200);
    }
    expect(new Set(ids).size, 'different messages in the inbox and its rows').toBe(size);
    noted(`step 13: ${serverMessages()} messages in ToWhom and at the provider, ${size} in the inbox`);
  });
});

// P24.08, read-only and with counts only: no message is opened or named
test('33 [W] Archive holds what the provider holds as archived', async () => {
  test.setTimeout(1_800_000);
  const archived = () => Number(audit('archived').out);
  await walk(async (_, page) => {
    await openInbox(page);
    await expect.poll(serverMessages, { timeout: 900_000, intervals: [5_000] }).toBe(Number(audit('count').out));
    await expect(page.locator('[data-sync-foot]')).toHaveAttribute('data-level', 'ok', { timeout: 180_000 });
    const before = archived();
    await openFolder(page, 'archive');
    const nothing = page.locator('.mail-list [data-inbox="empty"]');
    await expect(page.locator('.mail-list .inbox-item').or(nothing).first()).toBeVisible({ timeout: 60_000 });
    // what the server has just told the device may still be on its way into the list; a difference that stays is a defect
    await expect.poll(async () => (await nothing.isVisible() ? 0 : wholeList(page)), { timeout: 120_000, intervals: [5_000] }).toBe(before);
    expect(archived(), 'new mail came in between: repeat the step').toBe(before);
    noted(`step 33: ${before} messages in Archive, in ToWhom and at the provider`);
  });
});

test('14 [W D] characters and tables are right, twice', async () => {
  test.setTimeout(600_000);
  const [a, b] = [await peer.letter('A'), await peer.letter('B')];
  await walk(async (_, page) => {
    await ready(page);
    const looks = () => bodyOf(page).evaluate((body) => ({
      text: (body as HTMLElement).innerText, tables: [...body.querySelectorAll('table')].map((t) => {
        const { width, height } = t.getBoundingClientRect();
        return [Math.round(width), Math.round(height), t.rows.length, t.rows[0]?.cells.length];
      }), items: body.querySelectorAll('li').length,
    }));
    await openLetter(page, a);
    await openLetter(page, b);
    await page.waitForTimeout(2_000);
    const once = await looks();
    expect(once.tables).toHaveLength(1);
    expect(once.items).toBe(2);
    await openLetter(page, a);
    await openLetter(page, b);
    await page.waitForTimeout(2_000);
    expect(await looks()).toEqual(once);
    await shot(page, `14-table-${surface()}`, undefined, own());
    for (const letter of [a, b]) expect(hasFlag(letter.subject, '\\Seen'), 'still unread').toBe(false);
  });
});

test('15 [W D] attachments arrive unchanged', async () => {
  test.setTimeout(600_000);
  const d = await peer.letter('D');
  const dir = join(stateDir(), 'downloads', `step-15-${surface()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await walk(async (_, page) => {
    await ready(page);
    await openLetter(page, d);
    // the dialog of the system, answered with "Save"
    await page.evaluate(() => {
      const saved: { name: string; bytes: string }[] = [];
      Object.assign(globalThis, { __saved: saved, showSaveFilePicker: async ({ suggestedName }: { suggestedName: string }) => ({
        createWritable: async () => ({
          write: async (data: Blob) => void saved.push({ name: suggestedName, bytes: btoa([...new Uint8Array(await data.arrayBuffer())].map((x) => String.fromCharCode(x)).join('')) }),
          close: async () => undefined,
        }),
      }) });
    });
    const saved = () => page.evaluate(() => (globalThis as unknown as { __saved: { name: string; bytes: string }[] }).__saved);
    await expect(page.locator('article.reader .attachment')).toHaveCount(d.files.length);
    for (const [i, file] of d.files.entries()) {
      await pressFile(page, file.name, 'preview', own());
      const preview = page.locator('.file-preview');
      await expect(preview.locator('h2')).toHaveText(file.name);
      if (file.type === 'text/plain') await expect(preview.frameLocator('iframe').locator('body')).toContainText('Şişe;3;₺ 90', { timeout: 60_000 });
      else await expect(preview.locator('[data-refused]')).toBeVisible({ timeout: 60_000 }); // a PDF is saved, never drawn
      await page.locator('[data-action="file-close"]').click();
      await pressFile(page, file.name, 'save', own());
      await expect.poll(async () => (await saved()).length, { timeout: 60_000 }).toBe(i + 1);
      const got = (await saved())[i];
      const bytes = Buffer.from(got?.bytes ?? '', 'base64');
      writeFileSync(join(dir, `${i + 1}`), bytes, { mode: 0o600 });
      expect(got?.name).toBe(file.name);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });
});

test('16 [W D] a Turkish word in capital letters is found', async () => {
  test.setTimeout(600_000);
  const a = await peer.letter('A');
  await walk(async (_, page) => {
    await ready(page);
    await openLetter(page, a);
    await page.locator('[data-action="search-open"]').first().click();
    await page.locator('#mail-search-text').fill(SEARCHED.typed);
    await page.locator('#mail-search-text').press('Enter');
    await expect(page.locator('.mail-search-coverage')).toHaveAttribute('data-server', 'done', { timeout: 60_000 });
    await expect(row(page, a.subject)).toHaveCount(1);
  });
});

test('17 [W D] star and read, there and back', async () => {
  test.setTimeout(600_000);
  const a = await peer.letter('A');
  await walk(async (_, page) => {
    await ready(page);
    await openLetter(page, a);
    for (const [action, attribute, shown, flag, on] of [
      ['star', 'data-flagged', 'true', '\\Flagged', true], ['unstar', 'data-flagged', 'false', '\\Flagged', false],
      ['read', 'data-unread', 'false', '\\Seen', true], ['unread', 'data-unread', 'true', '\\Seen', false],
    ] as const) {
      await act(page, action, undefined, own());
      await expect(row(page, a.subject)).toHaveAttribute(attribute, shown, { timeout: 1_000 });
      await expectFlag(a.subject, flag, on);
      await expect(row(page, a.subject)).toHaveAttribute(attribute, shown);
    }
  });
});

test('18 [W D] archive and undo', async () => {
  test.setTimeout(600_000);
  const a = await peer.letter('A');
  await walk(async (_, page) => {
    await ready(page);
    await openLetter(page, a);
    const place = await row(page, a.subject).evaluate((r) => r.closest('li')?.getAttribute('aria-posinset'));
    await act(page, 'archive', undefined, own());
    await expect(row(page, a.subject)).toHaveCount(0);
    await undone(page, a.subject);
    expect(await row(page, a.subject).evaluate((r) => r.closest('li')?.getAttribute('aria-posinset'))).toBe(place);
  });
});

test('19 [W D] archive stays, and the way back', async () => {
  test.setTimeout(900_000);
  const a = await peer.letter('A');
  await walk(async (_, page) => {
    await ready(page);
    await openLetter(page, a);
    await act(page, 'archive', undefined, own());
    await expect(row(page, a.subject)).toHaveCount(0);
    await neverTwice(page, a.subject, 90_000);
    await expect(row(page, a.subject)).toHaveCount(0);
    expect(roles(a.subject)).toBe(AT.archived);
    await backToInbox(page, a.subject, 'archive');
    await neverTwice(page, a.subject, 10_000);
  });
});

test('20 [W D] delete and undo, delete and restore', async () => {
  test.setTimeout(900_000);
  const b = await peer.letter('B');
  await walk(async (_, page) => {
    await ready(page);
    await openLetter(page, b);
    await act(page, 'trash', undefined, own());
    await expect(row(page, b.subject)).toHaveCount(0);
    await undone(page, b.subject);
    await openMessage(page, b.subject, own());
    await expect(page.locator('#reader-subject')).toHaveText(b.subject);
    await act(page, 'trash', undefined, own());
    await expect(row(page, b.subject)).toHaveCount(0);
    await neverTwice(page, b.subject, 90_000);
    expect(roles(b.subject)).toBe(AT.trash);
    await backToInbox(page, b.subject, 'trash');
  });
});

test('21 [W] the keys of a Turkish keyboard', async () => {
  test.setTimeout(900_000);
  const [a, b] = [await peer.letter('A'), await peer.letter('B')];
  await walk(async (_, page) => {
    await ready(page);
    // "/" is Shift+7 there
    await page.locator('#workspace-list-title').focus();
    await page.evaluate(() => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: '/', code: 'Digit7', shiftKey: true, bubbles: true, cancelable: true })));
    await expect(page.locator('#mail-search-text')).toBeFocused();
    await page.locator('[data-action="search-close"]').click();
    for (const [letter, key, said] of [[a, 'E', 'Archived: 1 message'], [b, '#', 'Moved to Trash: 1 message']] as const) {
      await openLetter(page, letter);
      await pressKey(page, key, own());
      await expect(page.locator('.mail-notice [role="status"]')).toHaveText(said);
      await expect(row(page, letter.subject)).toHaveCount(0);
      await undone(page, letter.subject);
    }
    await page.keyboard.press('Control+k');
    await expect(page.locator('.command-palette')).toBeVisible();
    await page.keyboard.type('archive');
    await expect(page.locator('.command-palette [role="option"]').first()).toContainText('Archive');
    await page.keyboard.press('Escape');
    await expect(page.locator('.command-palette')).toHaveCount(0);
  });
});

const SENDER_NAME = 'Şükrü Deneme';
const LINES = ['Merhaba Bora,', 'ığüşöç ĞÜŞİÖÇ ₺ 🎉', 'Liste:', 'süt', 'çay ve şeker'];
const FILE = { name: 'Çalışma ığüş.txt', bytes: Buffer.from('Yük: ₺ 12\n', 'utf8') };

/** Writes the mail of steps 22 and 23: Turkish text, a list, a file. */
async function write(page: Page, subject: string): Promise<void> {
  await compose(page, { subject, to: peerAddress(), body: LINES.slice(0, 3).join('\n') }, own());
  await page.locator('#composer-body').press('Control+End');
  await page.locator('#composer-body').press('Enter');
  await page.locator('[data-rich="bullets"]').click();
  await expect(page.locator('#composer-body[contenteditable="true"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#composer-body li')).toHaveCount(1);
  await page.locator('#composer-body').press('Control+End');
  await page.keyboard.type(LINES[3] ?? '');
  await page.keyboard.press('Enter');
  await page.keyboard.type(LINES[4] ?? '');
  const dir = join(stateDir(), 'uploads');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, FILE.name), FILE.bytes);
  await attach(page, [join(dir, FILE.name)], own());
  await whole(page, subject);
}

/** The composer holds the whole mail of `write`. */
async function whole(page: Page, subject: string): Promise<void> {
  await expect(page.locator('#composer-subject')).toHaveValue(subject);
  await expect(page.locator('form.composer [data-field="to"]')).toHaveAttribute('data-value', new RegExp(peerAddress().replace(/[.+]/g, '\\$&')));
  for (const line of LINES) await expect(page.locator('#composer-body')).toContainText(line);
  await expect(page.locator('#composer-body li')).toHaveText(LINES.slice(3));
  await expect(page.locator('.composer-attachments-files .attachment-name')).toHaveText([FILE.name]);
}

test('22 [W D] a mail is written, sent and taken back', async () => {
  test.setTimeout(600_000);
  const subject = draftOf('Yazılan');
  await walk(async (_, page) => {
    await ready(page);
    if (surface() === 'web') {
      await page.locator('[data-action="settings"]').click();
      await page.locator('[data-settings-page="accounts"]').click();
      await page.locator('[data-action="account-manage"]').click();
      const name = page.locator('.settings-senders-name');
      await name.locator('input[name="sender-name"]').fill(SENDER_NAME);
      await expect(name.locator('[data-part="sender-preview"]')).toContainText(SENDER_NAME);
      await name.locator('[data-action="sender-name"]').click();
      await expect(page.locator('[data-sender-notice="named"]')).toBeVisible({ timeout: 30_000 });
      await page.locator('[data-action="settings-back"]').click();
    }
    await write(page, subject);
    await expect(page.locator('#composer-from')).toBeVisible();
    await expect(page.locator('#composer-from option:checked')).toContainText(accountAddress(), { timeout: 30_000 });
    await expect(page.locator('#composer-from option:checked')).toContainText(SENDER_NAME);
    await send(page, own());
    await page.locator('[data-action="undo-send"]').click();
    await whole(page, subject);
    remember({ draft: { ...memo().draft, [surface()]: subject } });
    await page.waitForTimeout(30_000);
    expect(places(subject).filter((p) => p.role === 'Sent'), 'nothing left').toEqual([]);
    await page.locator('[data-action="composer-close"]').click();
    await expect(page.locator('form.composer')).toHaveCount(0);
  });
});

test('23 [W D] the mail goes out once', async () => {
  test.setTimeout(2_400_000); // the peer's answer included
  let subject = memo().draft?.[surface()];
  await walk(async (_, page) => {
    await ready(page);
    if (subject) await openDraft(page, subject, own());
    else await write(page, subject = draftOf('Yazılan'));
    await whole(page, subject);
    await send(page, own());
    remember({ draft: { ...memo().draft, [surface()]: '' } });
    await expect(page.locator('form.composer')).toHaveCount(0, { timeout: 30_000 });
    await expect(page.locator('[data-send="sent"]')).toBeVisible({ timeout: 180_000 });
    await expectPlace(subject, AT.sent); // Sent 1, Drafts 0
    const got = await peer.received(subject, `${surface()} 23: one mail "Yazılan ${surface()}", from "${SENDER_NAME}", with a list of two and the file "${FILE.name}"; subject "${subject}"`);
    if (!got) return;
    await page.waitForTimeout(30_000); // a second one would come now
    const all = await peer.received(subject, '');
    expect(all).toHaveLength(1);
    for (const line of LINES) expect(all?.[0]?.text).toContain(line);
    expect(all?.[0]?.from).toBe(`${SENDER_NAME} <${accountAddress()}>`);
    expect(all?.[0]?.files).toEqual([{ name: FILE.name, sha256: createHash('sha256').update(FILE.bytes).digest('hex') }]);
  });
});

test('24 [W D] an answer joins its conversation', async () => {
  test.setTimeout(2_400_000); // the peer's answer included
  const c = await peer.letter('C');
  const text = `Perşembe uygun, ${surface()} ${randomBytes(3).toString('hex')}.`;
  await walk(async (_, page) => {
    await ready(page);
    await openLetter(page, c);
    const size = async () => Number(await page.locator('.reader-thread').getAttribute('data-thread-size', { timeout: 1_000 }).catch(() => '1'));
    const before = await size();
    const sentBefore = places(c.subject).filter((p) => p.role === 'Sent').length;
    await reply(page, own());
    await expect(page.locator('form.composer[data-mode="reply"]')).toBeVisible();
    await expect(page.locator('#composer-subject')).toHaveValue(`Re: ${c.subject}`);
    await page.locator('#composer-body').fill(text);
    await send(page, own());
    await expect(page.locator('[data-send="sent"]')).toBeVisible({ timeout: 180_000 });
    await expect.poll(() => places(c.subject).filter((p) => p.role === 'Sent').length, { timeout: 180_000, intervals: [LOCAL ? 1_000 : 10_000] }).toBe(sentBefore + 1);
    expect(places(c.subject).filter((p) => p.role === 'Drafts')).toEqual([]);
    await expect.poll(size, { timeout: 180_000 }).toBe(before + 1);
    await page.waitForTimeout(10_000);
    const ids = await page.locator('.reader-thread > li[data-message-id]').evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset['messageId']));
    expect(new Set(ids).size).toBe(ids.length);
    expect(await size(), 'each message once').toBe(before + 1);
    const got = await peer.received(`Re: ${c.subject}`, `${surface()} 24: one answer to "C soru", in the same conversation, with "${text}"`);
    if (!got) return;
    const mine = got.filter((m) => m.text.includes(text));
    expect(mine).toHaveLength(1);
    // the peer's own copy of C is not kept by the script that sent it, so the answer is compared with the copy of the account
    expect(mine[0]?.answers).toBe(held().find((m) => m.subject === c.subject)?.id);
  });
});

test('25 [W D] a draft survives, and is gone once discarded', async () => {
  test.setTimeout(900_000);
  const a = await peer.letter('A');
  const subject = draftOf('Taslak');
  const body = 'Yarım kalan metin: ığüşöç ₺.\nİkinci satır.';
  await walk(async (s) => {
    await ready(s.page);
    await compose(s.page, { subject, to: peerAddress(), body }, own());
    await expectPlace(subject, AT.drafts).catch(async (e: unknown) => {
      const said = await s.page.locator('[data-autosave]').first().getAttribute('data-autosave', { timeout: 1_000 }).catch(() => null);
      noted(`step 25 ${surface()}: not at the provider; the composer says ${said ?? 'nothing'}`);
      throw e;
    });
    await openLetter(s.page, a);
    await s.restart();
    await openInbox(s.page);
    await openDraft(s.page, subject, own());
    await expect(s.page.locator('#composer-body')).toHaveValue(body);
    const more = `${body}\nÜçüncü satır.`;
    await s.page.locator('#composer-body').fill(more);
    const end = Date.now() + 30_000;
    while (Date.now() < end) {
      expect(places(subject).filter((p) => p.role === 'Drafts').length, 'drafts at the provider').toBeLessThan(2);
      await s.page.waitForTimeout(LOCAL ? 500 : 10_000);
    }
    await s.restart();
    await openInbox(s.page);
    await openDraft(s.page, subject, own());
    await expect(s.page.locator('#composer-body')).toHaveValue(more);
    await discard(s.page, own());
    await expect(s.page.locator('form.composer')).toHaveCount(0);
    await expect.poll(() => places(subject).filter((p) => p.role === 'Drafts').length, { timeout: 180_000, intervals: [LOCAL ? 1_000 : 10_000] }).toBe(0);
  });
});

test('26 [W D] work done offline is done once', async () => {
  test.setTimeout(2_700_000); // the peer's answer included
  const a = await peer.letter('A');
  const subject = draftOf('Çevrimdışı');
  await walk(async (s) => {
    await shortUndoAndReady(s.page);
    await openLetter(s.page, a);
    await s.page.waitForTimeout(5_000); // its text is on the device
    await s.offline(true);
    await act(s.page, 'archive', undefined, own());
    await compose(s.page, { subject, to: peerAddress(), body: 'Merhaba,\nbu ileti çevrimdışı yazıldı: ığüşöç.' }, own());
    await send(s.page, own());
    const waits = async () => {
      await expect(s.page.locator('.outgoing [data-send="waiting"]', { hasText: subject })).toBeVisible({ timeout: 60_000 });
      await expect(s.page.locator('.sync-health[data-level="offline"], [data-sync-foot][data-level="offline"]').first()).toBeVisible({ timeout: 60_000 });
    };
    await waits();
    await s.restart(true);
    await expect(s.page.locator('[data-session="signed-in"]')).toBeVisible();
    await waits();
    await expect(s.page.locator(MAILBOX)).toHaveCount(1, { timeout: 60_000 });
    await openFolder(s.page, 'inbox');
    await expect(s.page.locator('.mail-list .inbox-row').first()).toBeVisible();
    await expect(row(s.page, a.subject)).toHaveCount(0);
    // the letter is readable without a network
    await requireManualMarkOnOpen(s.page);
    await openFolder(s.page, 'archive');
    await openLetter(s.page, a);
    expect([roles(a.subject), roles(subject)], 'nothing has left the device').toEqual([AT.inbox, '']);
    await s.offline(false);
    await expectPlace(a.subject, AT.archived);
    await expectPlace(subject, AT.sent);
    await s.page.waitForTimeout(30_000); // a second try of either would come now
    expect(roles(a.subject)).toBe(AT.archived);
    await backToInbox(s.page, a.subject, 'archive');
    // last: A is back for the next surface, whatever the peer says
    const got = await peer.received(subject, `${surface()} 26: one mail "Çevrimdışı ${surface()}"; subject "${subject}"`);
    if (got) {
      await s.page.waitForTimeout(30_000); // a second one would come now
      expect(await peer.received(subject, '')).toHaveLength(1);
    }
  });
});

async function shortUndoAndReady(page: Page): Promise<void> {
  await openInbox(page);
  await shortUndo(page);
  await ready(page);
}

test('27 [W] the server of ToWhom is away for two minutes', async () => {
  test.setTimeout(900_000);
  const subject = draftOf('Sunucu yokken');
  const body = 'Bu metin kalmalı: ığüşöç.';
  await walk(async (_, page) => {
    await ready(page);
    await compose(page, { subject, to: peerAddress(), body }, own());
    const rows = await wholeList(page);
    const kept = async () => {
      await expect(page.locator('[data-session="signed-in"]')).toBeVisible();
      await expect(page.locator('#composer-body')).toHaveValue(body);
      expect(await listLength(page), 'the list').toBeGreaterThanOrEqual(rows);
    };
    try {
      stopService('api');
      const away = Date.now();
      while (Date.now() - away < 120_000) {
        await kept();
        await page.waitForTimeout(5_000);
      }
    } finally {
      startService('api');
    }
    const back = Date.now();
    await expect(page.locator('[data-sync-foot]')).toHaveAttribute('data-level', 'ok', { timeout: 180_000 });
    await expect(page.locator(MAILBOX)).toHaveAttribute('data-state', 'connected');
    noted(`step 27: up to date again ${secondsFrom(back)} s after the server was started`);
    await kept();
    await discard(page, own());
    await expect.poll(() => places(subject).filter((p) => p.role === 'Drafts').length, { timeout: 180_000, intervals: [LOCAL ? 1_000 : 10_000] }).toBe(0);
  });
});

test('28 [W D] new mail comes by itself', async () => {
  test.setTimeout(1_200_000);
  await walk(async (_, page) => {
    await recordNotifications(page);
    await ready(page);
    await page.locator('[data-action="settings"]').click();
    await page.locator('[data-settings-page="notifications"]').click();
    const announce = page.locator('[name="notify-new-mail"]');
    await expect(announce).toBeEnabled({ timeout: 30_000 });
    if (!await announce.isChecked()) await announce.click();
    await expect(announce).toBeChecked();
    const before = await notified(page); // turning it on shows one
    await page.locator('[data-action="settings-back"]').click();
    await openFolder(page, 'inbox');
    const list = page.locator('.mail-list .inbox');
    await expect(page.locator('.mail-list .inbox-row').first()).toBeVisible();
    await list.evaluate((el) => { el.scrollTop = 600; });
    await page.waitForTimeout(1_000);
    /** The row that stands at the top, and where. */
    const place = () => list.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const first = [...el.querySelectorAll<HTMLElement>('.inbox-row')].find((r) => r.getBoundingClientRect().bottom > top);
      return [first?.dataset['messageId'], Math.round((first?.getBoundingClientRect().top ?? 0) - top)];
    });
    const stood = await place();
    expect(stood[0]).toBeTruthy();
    /** One more message, shown at the time `seen` answers; how long it took from sending, or on the live account from the provider's time. */
    const arrives = async (what: string, limit: number, seen: (subject: string) => Promise<number | null>) => {
      const { subject, at } = await peer.sends(what);
      let shown = 0;
      await expect.poll(async () => {
        if (at === null) await goOnUnlessRefused(); // a person sends it, which can take long
        return (shown = await seen(subject) ?? 0);
      }, { timeout: at === null ? 600_000 : limit, intervals: [100] }).toBeGreaterThan(0);
      await list.evaluate((el) => { el.scrollTop = 0; });
      await expect(row(page, subject)).toHaveCount(1, { timeout: 5_000 });
      const s = (shown - (at ?? Date.parse(await row(page, subject).locator('time').getAttribute('datetime') ?? ''))) / 1000;
      noted(`step 28 ${surface()}: there ${s.toFixed(1)} s after ${at === null ? 'the provider took it' : 'sending'}`);
      expect(s * 1000).toBeLessThanOrEqual(limit);
      return subject;
    };
    // the user is in another program: only then a notification is shown
    await page.evaluate(() => { document.hasFocus = () => false; });
    let kept: unknown;
    const first = await arrives(`Yeni ${surface()} 1`, 60_000, async () => {
      if (await notified(page) === before) return null;
      const now = Date.now();
      await page.waitForTimeout(1_000); // the list has the message by now
      kept = await place();
      return now;
    });
    expect(kept, 'the list stays where it was').toEqual(stood);
    await page.waitForTimeout(5_000);
    expect(await notified(page)).toBe(before + 1);
    await openNotified(page, first, own());
    await expect(page.locator('#reader-subject')).toHaveText(first);
    if (surface() !== 'web') return;
    await openFolder(page, 'inbox');
    for (let n = 2; n <= 6; n++) {
      await page.waitForTimeout(20_000);
      await arrives(`Yeni web ${n}`, 15_000, async (subject) => (await row(page, subject).count() === 1 ? Date.now() : null));
    }
  });
});

test('29 [W D] language, theme and density stay', async () => {
  test.setTimeout(900_000);
  const a = await peer.letter('A');
  const { en, tr } = await texts();
  await walk(async (s) => {
    await ready(s.page);
    const appearance = async () => {
      await s.page.locator('[data-action="settings"]').click();
      await s.page.locator('[data-settings-page="appearance"]').click();
    };
    const choose = async (locale: string, theme: string, density: string) => {
      await s.page.locator('#settings-language').selectOption(locale);
      await s.page.locator(`input[name="theme"][value="${theme}"]`).check();
      await s.page.locator(`input[name="density"][value="${density}"]`).check();
    };
    /** Texts of the other language on the screen; mail is not looked at. */
    const foreign = async (locale: 'en' | 'tr') => {
      const [mine, other] = locale === 'en' ? [en, tr] : [tr, en];
      const wrong = [...other].filter((x) => !mine.has(x));
      return s.page.evaluate((words) => {
        const set = new Set(words);
        const found: string[] = [];
        const look = (x: string | null | undefined) => { if (x && set.has(x.trim())) found.push(x.trim()); };
        for (const el of document.querySelectorAll('body *')) {
          if (el.closest('.inbox-row, .reader-message, #reader-subject, .tree-mailbox-name, option, script, style')) continue;
          for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE) look(n.textContent);
          for (const name of ['aria-label', 'title', 'placeholder']) look(el.getAttribute(name));
        }
        return found;
      }, wrong);
    };
    const before = audit('list').out;
    await appearance();
    try {
      for (const [locale, theme, density] of [['tr', 'dark', 'compact'], ['en', 'light', 'comfortable']] as const) {
        await choose(locale, theme, density);
        await s.restart();
        const html = s.page.locator('html');
        await expect(html).toHaveAttribute('lang', new RegExp(`^${locale}`));
        await expect(html).toHaveAttribute('data-theme', theme);
        await expect(s.page.locator('.mail-list .inbox-row').first()).toBeVisible({ timeout: 60_000 });
        await requireManualMarkOnOpen(s.page);
        await openFolder(s.page, 'inbox');
        await openLetter(s.page, a);
        expect(await foreign(locale), `mail, ${locale}`).toEqual([]);
        await s.page.locator('.workspace-sidebar [data-action="compose"]').click();
        await expect(s.page.locator('form.composer')).toBeVisible();
        expect(await foreign(locale), `composer, ${locale}`).toEqual([]);
        await s.page.locator('[data-action="composer-close"]').click();
        await appearance();
        for (const page of await s.page.locator('[data-settings-page]').evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset['settingsPage'] ?? ''))) {
          await s.page.locator(`[data-settings-page="${page}"]`).click();
          await expect(s.page.locator('.settings-page')).toHaveAttribute('data-page', page);
          await s.page.waitForTimeout(500);
          expect(await foreign(locale), `settings ${page}, ${locale}`).toEqual([]);
        }
        await s.page.locator('[data-settings-page="appearance"]').click();
        await expect(s.page.locator('#settings-language')).toHaveValue(locale);
        await expect(s.page.locator(`input[name="theme"][value="${theme}"]`)).toBeChecked();
        await expect(s.page.locator(`input[name="density"][value="${density}"]`)).toBeChecked();
      }
    } finally {
      if (await s.page.locator('#settings-language').isVisible()) await choose('en', 'system', 'comfortable');
    }
    expect(audit('list').out, 'the mail is as before').toBe(before);
  });
});

/** Every text of the app without a placeholder, by language. */
async function texts(): Promise<{ en: Set<string>; tr: Set<string> }> {
  const [en, tr] = await Promise.all(['en', 'tr'].map(async (l) => (await import(`../src/i18n/locales/${l}.json`, { with: { type: 'json' } }) as { default: Record<string, string> }).default));
  const set = (all: Record<string, string> = {}) => new Set(Object.values(all).filter((x) => !x.includes('{')));
  return { en: set(en), tr: set(tr) };
}

test('30 [W] everything fits on a small phone', async () => {
  test.setTimeout(600_000);
  const a = await peer.letter('A');
  await walk(async (_, page) => {
    await ready(page);
    await page.setViewportSize({ width: 360, height: 740 });
    const fits = async (what: string) => {
      await page.waitForTimeout(1_000);
      const faults = await page.evaluate(() => {
        const out: string[] = [];
        const wide = document.documentElement.scrollWidth;
        if (wide > innerWidth) out.push(`the page is ${wide} px wide`);
        const top = [...document.querySelectorAll('[aria-modal="true"]')].at(-1) ?? document.body;
        for (const b of top.querySelectorAll<HTMLElement>('button, select, input:not([type="file"]), textarea, a[href]')) {
          if (!b.checkVisibility({ visibilityProperty: true }) || b.closest('[inert], .visually-hidden')) continue;
          b.scrollIntoView({ block: 'nearest' });
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          const name = `${b.tagName.toLowerCase()} ${b.dataset['action'] ?? b.id}`;
          if (r.left < -1 || r.right > innerWidth + 1) out.push(`${name} leaves the screen`);
          const hit = document.elementFromPoint(r.left + r.width / 2, Math.min(r.top + r.height / 2, innerHeight - 1));
          const around = b.closest('label') ?? b;
          if (hit && !around.contains(hit) && !hit.contains(b)) out.push(`${name} is covered`);
        }
        return out;
      });
      expect(faults, what).toEqual([]);
    };
    await expect(page.locator('.workspace')).toHaveAttribute('data-layout', 'one');
    if (await page.locator('.reader-bar [data-action="back"]').isVisible()) await page.locator('.reader-bar [data-action="back"]').click();
    await expect(page.locator('.list-bar')).toBeVisible();
    await fits('list');
    await openLetter(page, a);
    await fits('reader');
    await page.locator('.reader-bar [data-action="back"]').click();
    await page.locator('.list-bar [data-action="compose"]').click();
    await expect(page.locator('form.composer')).toBeVisible();
    await fits('composer');
    await page.locator('[data-action="composer-close"]').click();
    await page.locator('.list-bar [data-action="boxes"]').click();
    await fits('boxes');
    await page.locator('.workspace-sidebar [data-action="settings"]').click();
    await expect(page.locator('.settings')).toBeVisible();
    await fits('settings');
    for (const name of await page.locator('[data-settings-page]').evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset['settingsPage'] ?? ''))) {
      await page.locator(`[data-settings-page="${name}"]`).click();
      await fits(`settings ${name}`);
      await page.locator('[data-action="settings-pages"]').click();
    }
  });
});

test('31 [W D] leaving loses nothing, and the mailbox can be removed', async () => {
  test.setTimeout(900_000);
  const subject = draftOf('Çıkarken');
  const body = 'Bu taslak kalmalı: ığüşöç.';
  await walk(async (s) => {
    await ready(s.page);
    await compose(s.page, { subject, to: peerAddress(), body }, own());
    await s.page.locator('[data-action="composer-close"]').click();
    await s.page.locator('[data-library="drafts"]').click();
    await expect(s.page.locator('.draft-list [data-draft-id]', { hasText: subject })).toHaveCount(1);
    const drafts = await s.page.locator('.draft-list [data-draft-id]').count(); // the user may have others
    await s.page.locator('[data-action="settings"]').click();
    await s.page.locator('.settings [data-action="sign-out"]').click();
    const question = s.page.locator('[data-question="sign-out"]');
    // only those that would be lost: one the provider already has as it is does not count
    await expect(question.locator('[data-unsent="drafts"]')).toHaveText(/^Drafts: [1-9]\d*$/, { timeout: 30_000 });
    expect(Number((await question.locator('[data-unsent="drafts"]').textContent())?.replace(/\D/g, ''))).toBeLessThanOrEqual(drafts);
    await question.locator('[data-action="sign-out-cancel"]').click();
    await expect(question).toHaveCount(0);
    await expect(s.page.locator('[data-session="signed-in"]')).toBeVisible();
    await s.page.locator('[data-action="settings-back"]').click();
    await openDraft(s.page, subject, own());
    await expect(s.page.locator('#composer-body')).toHaveValue(body);
    await discard(s.page, own());
    await expect.poll(() => places(subject).filter((p) => p.role === 'Drafts').length, { timeout: 180_000, intervals: [LOCAL ? 1_000 : 10_000] }).toBe(0);
    if (surface() !== 'desktop') return;

    const web = await openWeb();
    try {
      await expect(web.page.locator(MAILBOX)).toHaveCount(1, { timeout: 60_000 });
      const old = Date.now() - (memo().desktopSignIn ?? Date.now()) > 6 * 60_000;
      let removed = await removeMailbox(s.page);
      if (old) expect(removed, 'the last sign-in is too old for this').toBe(false);
      if (!removed) {
        // the discarded draft is unsent work until its Undo is over and the server knows; then the way out is free
        const asks = question.locator('[role="alertdialog"]');
        const out = s.page.locator('[data-action="signin-continue"]');
        await expect(async () => {
          await s.page.locator('.settings [data-action="sign-out"]').click();
          await expect(asks.or(out)).toBeVisible({ timeout: 30_000 });
          if (await asks.isVisible()) await question.locator('[data-action="sign-out-cancel"]').click();
          await expect(out).toBeVisible({ timeout: 1_000 });
        }).toPass({ timeout: 120_000, intervals: [3_000] });
        await s.close();
        await s.open();
        await expect(s.page.locator(MAILBOX)).toHaveCount(1, { timeout: 120_000 });
        removed = await removeMailbox(s.page);
      }
      noted(`step 31: a new sign-in was ${old ? '' : 'not '}due before the removal`);
      expect(removed).toBe(true);
      await expect(web.page.locator(MAILBOX)).toHaveCount(0, { timeout: 120_000 });
      await expect(web.page.locator('.onboarding')).toBeVisible();
    } finally {
      await web.close();
    }
    expect(storedCredentials(), 'credentials the server keeps').toBe(0);
    expect(audit('compare').code, 'untagged mail').toBe(0);
  });
});

// `live.sh down` ends the step: it takes the run's own state away, so a person starts it after this.
test('32 [ ] the mailbox is as it was', async () => {
  test.setTimeout(600_000);
  expect(audit('clean').code).toBe(0);
  const left = places('');
  expect(left.length).toBeGreaterThan(0);
  expect(left.filter((p) => p.role !== 'Trash')).toEqual([]);
  const compared = audit('compare');
  noted(`step 32: ${compared.out.trim().split('\n').at(-1)}`);
  expect(compared.code).toBe(0);
});

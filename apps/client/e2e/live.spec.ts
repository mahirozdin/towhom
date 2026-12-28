// SPDX-License-Identifier: AGPL-3.0-only
// The live acceptance run (P23.01c, P23.05; checklist and expected results: docs/development/live-mvp/p23-live-acceptance.md).
// Started by a person with infra/compose/live/live.sh walk, on the projects `web` and `desktop` of playwright.live.config.ts;
// never by verify:smoke. Each test is one step; its title starts with the step's number and surfaces, and the reporter shows
// only the number. Steps 1–8 run with `walk --local`, on a mail server of their own; 9–32 come with P23.02 and need the live
// account. A step that is red is a finding (docs/quality/live-acceptance.md), never a reason to expect less.
import { randomBytes } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  HOST, MAILBOX, OWN, PEER, USER, bodyOf, bulk, changePassword, foldersOf, held, mailPassword, note, openFolder, openInbox,
  refusedLogins, row, seed, startMail, stopMail, tick,
} from './live-local';
import { OutageWatch, TAG, compose, openDesktop, openWeb, requireManualMarkOnOpen, send, shot } from './live-support';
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

test('0 [W D] signs in on this surface', async () => {
  test.setTimeout(300_000);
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
      await page.locator('#other-secret').fill(`not-${mailPassword()}`);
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
      await openInbox(page);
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
    const archiveIn = (page: Page) => page.locator(`${MAILBOX} [data-role="archive"]`);
    const places = () => three.map((s) => foldersOf(s).join('+'));
    const inInbox = three.map(() => 'INBOX');
    await on(async (page) => {
      await openInbox(page);
      for (const s of [...three, spam]) await expect(row(page, s)).toHaveCount(1, { timeout: 180_000 });
      await requireManualMarkOnOpen(page);
      await openFolder(page, 'inbox');
      if (await archiveIn(page).count() === 0) {
        // a new mailbox of this server has no folder to archive to: Archive is not offered (F2)
        await tick(page, three);
        await expect(page.locator('.mail-actions-bulk [data-action="archive"]')).toHaveAttribute('aria-disabled', 'true');
        await expect(page.locator('.mail-actions-bulk [data-action="trash"]')).not.toHaveAttribute('aria-disabled', 'true');
        await page.locator('.mail-actions-bulk [data-action="clear-selection"]').click();
        note(`step 5 ${surface()}: without a folder to archive to Archive is not offered`);
      }
      // a folder of the user's own, and one to archive to
      for (const f of [folder, 'Archive']) seed({ subject: named('Klasör'), folder: f });
      const notice = page.locator('.mail-notice');
      const text = notice.locator('[role="status"]');
      const target = page.locator(`${MAILBOX} [data-kind="folder"]`, { hasText: folder });
      await expect(target).toHaveCount(1, { timeout: 180_000 });
      await expect(archiveIn(page)).toHaveCount(1, { timeout: 180_000 });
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
      await expect(row(page, subject)).toHaveCount(1, { timeout: 180_000 });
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
      // How long the list is, not how many of its rows are drawn: the notice of the outage takes room from the list.
      const length = async () => {
        const item = page.locator('.mail-list .inbox-item').first();
        return await item.count() === 0 ? 0 : Number(await item.getAttribute('aria-setsize'));
      };
      const rows = await length();
      expect(rows, 'the whole list is loaded').toBeGreaterThan(0);
      const seen = new OutageWatch(rows);
      const look = async () => seen.look({
        named: await page.locator('.sync-health[data-level="provider_outage"]').isVisible(),
        fine: await page.locator('[data-sync-foot]').getAttribute('data-level') === 'ok',
        rows: await length(),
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

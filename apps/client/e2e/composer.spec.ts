// SPDX-License-Identifier: AGPL-3.0-only
// P22.05 — the composer in a real browser (docs/development/live-mvp/p22-design.md), over e2e/harness/composer.tsx. Expected:
//   * at 1440, 1024 and 800 px every label starts at the same edge, the message field has at least 90 % of the form, and Send
//     is on screen with ten recipients and three files, also with text at 200 % and in RTL; nothing scrolls sideways;
//   * a reply leaves the message above it on screen and readable; when its rows leave less than 128 px for the text it gets the
//     room of a window, and gives it back;
//   * the review of a Reply all shows its heading, the warning about outside recipients and both buttons at once;
//   * a composer that covers the message takes the message out of the keyboard's way;
//   * letters typed right after Reply are in the answer, Enter in the subject goes on to the text, a scheduled message closes
//     the composer (P22.15);
//   * with a large file Send says that it works, and the whole time to undo is left once the message is stored (P22.16);
//   * daily use (P22.18): on a phone Send stays in the first row of the head once the draft is saved, as far from the edge as Close;
//     a refused Send keeps the focus; a file added under a long text is seen; the format buttons say what is on;
//   * the composer says the right thing (P22.36): an address in the review moves whole to the next line; on a phone the button of a
//     notice stands under its text; the name for recipients is asked for in one quiet row, which leaves a reply its place;
//   * every state has no serious axe finding, in EN and TR, light and dark.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { test } from './network-change';

const FIRST = '.inbox-row >> nth=0';
async function start(page: Page, query: string, width: number, height = 800, open = true): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(`/e2e/harness/composer.html${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  if (!open) return;
  await page.locator(FIRST).click();
  await expect(page.locator('.reader-message')).toHaveAttribute('data-reader', 'ready');
}
const compose = (page: Page) => page.locator('[data-action="compose"]').first().click();
const files = [1, 2, 3].map((n) => ({ name: `Duvar ölçüleri v${n} – kuzey koridoru.pdf`, mimeType: 'application/pdf', buffer: Buffer.alloc(90_000 * n) }));
const TEN = Array.from({ length: 10 }, (_, i) => `kisi.numara${i}@example.com`).join(', ');

/** Where the parts of the composer stand. */
const layout = (page: Page) => page.evaluate(() => {
  const form = document.querySelector('form.composer') as HTMLElement;
  const rtl = getComputedStyle(form).direction === 'rtl';
  const edge = (el: Element) => Math.round(rtl ? form.getBoundingClientRect().right - el.getBoundingClientRect().right : el.getBoundingClientRect().left - form.getBoundingClientRect().left);
  const scroll = form.querySelector('.composer-scroll') as HTMLElement;
  const box = form.getBoundingClientRect();
  return {
    labels: [...new Set([...form.querySelectorAll('.composer-row:not([hidden]) > label')].map(edge))],
    fields: [...new Set([...form.querySelectorAll('.composer-row:not([hidden]) > label + *')].map(edge))],
    share: (form.querySelector('.composer-body')?.getBoundingClientRect().width ?? 0) / form.clientWidth,
    sideways: [document.documentElement, form, scroll].map((el) => el.scrollWidth - el.clientWidth),
    out: [...form.querySelectorAll<HTMLElement>('button, input, .chip')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && !el.closest('.recipient-suggestions') && (r.left < box.left - 1 || r.right > box.right + 1);
    }).map((el) => el.className || el.id),
  };
});

for (const [width, height, query] of [
  [1440, 900, ''], [1024, 768, '?locale=tr'], [800, 800, '?locale=tr'], [1440, 900, '?textScale=2'], [1024, 768, '?textScale=2&locale=tr'], [800, 800, '?textScale=2&locale=tr'], [1024, 768, '?dir=rtl'],
] as const) {
  test(`rows are aligned and Send stays on screen at ${width} px${query}`, async ({ page }) => {
    await start(page, query, width, height);
    await compose(page);
    await page.locator('[data-action="show-cc"]').click();
    await page.locator('[data-action="show-bcc"]').click();
    const empty = await layout(page);
    expect(empty.labels).toHaveLength(1);
    expect(empty.fields).toHaveLength(1);
    expect(empty.share).toBeGreaterThanOrEqual(0.9);
    await page.locator('#composer-to').fill(TEN);
    await page.locator('#composer-subject').fill('Sergi duvarı');
    await page.locator('#composer-body').fill('Merhaba,\n'.repeat(40));
    await page.locator('#composer-attach').setInputFiles(files);
    await expect(page.locator('[data-attachment]')).toHaveCount(3);
    await expect(page.locator('.chip')).toHaveCount(10);
    const full = await layout(page);
    expect([full.labels, full.sideways, full.out]).toEqual([empty.labels, [0, 0, 0], []]);
    await expect(page.locator('[data-action="send"]')).toBeInViewport({ ratio: 1 });
    await expect(page.locator('[data-action="composer-close"]')).toBeInViewport({ ratio: 1 });
  });
}

for (const [width, height] of [[1440, 900], [1024, 768]] as const) {
  test(`a reply leaves the message readable; the review of a Reply all shows everything at ${width} px`, async ({ page }) => {
    await start(page, '', width, height);
    const form = page.locator('form.composer');
    await page.locator('.reply-actions [data-action="reply"]').click();
    await expect(form).toHaveAttribute('data-frame', 'reply');
    await expect(page.locator('#composer-body')).toBeFocused();
    const [message, answer] = [await page.locator('.reader-scroll').boundingBox(), await form.boundingBox()];
    expect(message?.height).toBeGreaterThan(height * 0.3);
    expect((message?.y ?? 0) + (message?.height ?? 0)).toBeLessThanOrEqual((answer?.y ?? 0) + 1);
    expect((await page.locator('#composer-body').boundingBox())?.height).toBeGreaterThanOrEqual(127);
    await page.keyboard.press('Escape');
    await page.locator('.reply-actions [data-action="reply-all"]').click();
    const before = height === 900 ? 'reply' : 'window'; // three rows are too much for half of a 768 px pane
    await expect(form).toHaveAttribute('data-frame', before);
    await page.locator('[data-action="send"]').click();
    await expect(page.locator('#composer-review-title')).toBeFocused();
    await expect(form).toHaveAttribute('data-frame', 'window');
    for (const part of ['#composer-review-title', '[data-review="external"]', '[data-action="review-back"]', '[data-action="confirm-send"]']) await expect(page.locator(part)).toBeInViewport({ ratio: 1 });
    await page.locator('[data-action="review-back"]').click();
    await expect(form).toHaveAttribute('data-frame', before);
    await expect(page.locator('#composer-body')).toBeFocused();
  });
}

test('a reply whose rows leave too little room for the text gets the room of a window, and gives it back', async ({ page }) => {
  await start(page, '', 1440, 900);
  await page.locator('.reply-actions [data-action="reply"]').click();
  const form = page.locator('form.composer');
  await expect(form).toHaveAttribute('data-frame', 'reply');
  // one field alone never takes that much: it scrolls (P22.47)
  await page.locator('#composer-to').fill(`${TEN},`);
  await page.locator('[data-action="show-cc"]').click();
  await page.locator('#composer-cc').fill(`${TEN.replaceAll('kisi', 'uzak')},`);
  await expect(form).toHaveAttribute('data-frame', 'window');
  for (const field of ['to', 'cc']) for (let i = 0; i < 10; i++) await page.locator(`[data-field="${field}"] [data-action="remove-recipient"]`).last().click();
  await expect(form).toHaveAttribute('data-frame', 'reply');
});

test('minimized: the same text, scroll and cursor come back; the message below it is reachable all the time', async ({ page }) => {
  await start(page, '', 1440, 900);
  await compose(page);
  await page.locator('#composer-body').fill('Bir\nİki\nÜç');
  await page.keyboard.press('ArrowUp');
  await page.locator('[data-action="composer-minimize"]').click();
  await expect(page.locator('[data-action="composer-open"]')).toBeFocused();
  for (const answer of ['reply', 'reply-all', 'forward']) {
    const [button, bar] = [await page.locator(`.reply-actions [data-action="${answer}"]`).boundingBox(), await page.locator('.composer-min').boundingBox()];
    expect((button?.y ?? 0) + (button?.height ?? 0)).toBeLessThanOrEqual(bar?.y ?? 0);
  }
  await page.keyboard.press('Enter');
  await expect(page.locator('#composer-body')).toBeFocused();
  await page.keyboard.type('!');
  expect(await page.locator('#composer-body').inputValue()).toMatch(/^Bir\nİki?!i?\nÜç$/);
});

for (const [query, says] of [['', 'Not sent yet: check before sending'], ['?locale=tr', 'Henüz gönderilmedi: göndermeden önce kontrol edin'], ['?textScale=2&locale=tr', 'Henüz gönderilmedi: göndermeden önce kontrol edin']] as const) {
  test(`minimized in its review, the bar says that it was not sent, and covers no button${query} (P22.44)`, async ({ page }, info) => {
    await start(page, query, 1440, 900);
    await page.locator('.reply-actions [data-action="reply-all"]').click();
    await expect(page.locator('[data-field="to"] .chip').first()).toBeVisible();
    await page.locator('[data-action="send"]').click();
    await expect(page.locator('#composer-review-title')).toBeFocused();
    await page.locator('[data-action="composer-minimize"]').click();
    const state = page.locator('.composer-min [role="status"]');
    await expect(state).toHaveText(says);
    expect(await state.evaluate((x) => x.scrollWidth - x.clientWidth)).toBeLessThanOrEqual(0);
    const bar = await page.locator('.composer-min').boundingBox();
    for (const answer of ['reply', 'reply-all', 'forward']) {
      const button = await page.locator(`.reply-actions [data-action="${answer}"]`).boundingBox();
      expect((button?.y ?? 0) + (button?.height ?? 0)).toBeLessThanOrEqual(bar?.y ?? 0);
    }
    await info.attach('minimized', { body: await page.screenshot(), contentType: 'image/png' });
    await page.screenshot({ path: info.outputPath('minimized.png') });
  });
}

test('a composer over the whole message keeps the keyboard out of it', async ({ page }) => {
  await start(page, '', 1024, 768);
  await compose(page);
  await expect(page.locator('form.composer')).toHaveAttribute('data-frame', 'window');
  const inside = await page.evaluate(() => {
    const behind = document.querySelector('.reader-behind') as HTMLElement;
    (behind.querySelector('.reader-scroll') as HTMLElement).focus();
    return behind.contains(document.activeElement);
  });
  expect(inside).toBe(false);
});

for (const [width, query, text] of [[1440, '', 'Everything is fine'], [390, '?locale=tr', 'Selin merhaba']] as const) {
  test(`typed right after Reply at ${width} px${query}, every letter is in the answer; Enter in the subject sends nothing (P22.15)`, async ({ page }) => {
    await start(page, query, width, 844);
    await page.locator('.reply-actions [data-action="reply"]').click();
    await page.keyboard.type(text);
    await expect(page.locator('#composer-body')).toHaveValue(text);
    await expect(page.locator('[data-field="to"] .chip')).toHaveCount(1);
    await expect(page.locator('[data-part="quote"] pre')).toContainText('> Deniz merhaba,');
    await expect(page.locator('.mail-notice')).toHaveCount(0);
    await page.locator('[data-action="change-subject"]').click();
    await page.keyboard.press('Enter');
    await expect(page.locator('#composer-body')).toBeFocused();
    await expect(page.locator('form.composer')).toHaveAttribute('data-composer', 'editing');
  });
}

test('a scheduled message closes the composer, and its notice leads to the list (P22.15)', async ({ page }) => {
  await start(page, '', 1440, 900);
  await compose(page);
  await page.locator('#composer-to').fill('selin@example.org');
  await page.locator('[data-action="schedule-open"]').click();
  await page.locator('[data-send-time="tomorrow"]').click(); // "next week" is not offered when tomorrow is Monday
  await expect(page.locator('[data-part="schedule"]')).toContainText('Not scheduled yet');
  await page.locator('[data-action="schedule-send"]').click();
  const confirm = page.locator('[data-action="confirm-send"]');
  await expect(confirm.or(page.locator('.mail-notice'))).toBeVisible();
  if (await confirm.isVisible()) await confirm.click();
  await expect(page.locator('form.composer')).toHaveCount(0);
  await expect(page.locator('.mail-notice')).toContainText('Scheduled for');
  expect(await serious(page)).toEqual([]);
  await page.locator('[data-action="show-scheduled"]').click();
  await expect(page.locator('.workspace')).toHaveAttribute('data-selection', 'library:scheduled');
  await expect(page.locator('.reminder-item')).toHaveCount(1);
});

for (const [width, query, busy, note] of [
  [1440, '?', 'Sending…', 'Saving the message first. The time to undo starts after that.'],
  [390, '?locale=tr&theme=dark', 'Gönderiliyor…', 'Önce ileti kaydediliyor. Geri alma süresi bundan sonra başlar.'],
] as const) {
  test(`a large file: Send says what it does, and the whole time to undo is left after it at ${width} px${query} (P22.16)`, async ({ page }) => {
    // The first write of a send takes longer, as on a disk.
    await page.addInitScript(() => {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function late(this: Worker, message: { method?: string }, ...rest: never[]) {
        const wait = message?.method === 'saveDraft' ? 3000 : 0;
        if (wait === 0) post.call(this, message, ...rest);
        else setTimeout(() => post.call(this, message, ...rest), wait);
      };
    });
    await start(page, query, width, 800, false);
    await compose(page);
    await page.locator('#composer-to').fill('selin@example.org');
    await page.locator('#composer-attach').setInputFiles({ name: 'Katalog.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(8 * 1024 * 1024, 7) });
    await expect(page.locator('[data-attachment]')).toHaveCount(1);
    await page.locator('[data-action="send"]').click();
    await expect(page.locator('[data-action="send"]')).toHaveText(busy);
    await expect(page.locator('.composer-notices [data-part="sending"]')).toHaveText(note);
    await expect(page.locator('[data-action="send"]')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.evaluate(() => {
      new MutationObserver((_, o) => {
        if (document.querySelector('form.composer')) return;
        o.disconnect();
        Object.assign(globalThis, { __closedAt: Date.now() });
      }).observe(document.body, { subtree: true, childList: true });
    });
    expect(await serious(page)).toEqual([]);
    await expect(page.locator('form.composer')).toHaveCount(0, { timeout: 20_000 });
    const left = await page.evaluate(async () => {
      const g = globalThis as unknown as { __closedAt: number; __towhomE2E: { drafts(): Promise<{ sendAfter: string }[]> } };
      return Date.parse((await g.__towhomE2E.drafts())[0]?.sendAfter ?? '') - g.__closedAt;
    });
    expect(left).toBeGreaterThan(8_000); // of 10 s
  });
}

for (const [width, query, state] of [
  [360, '?locale=tr', 'Taslak kaydedildi'], [360, '?', 'Draft saved'], [390, '?locale=tr&textScale=1.15', 'Taslak kaydedildi'], [390, '?textScale=1.3', 'Draft saved'],
] as const) {
  test(`phone: the saved draft leaves Send where it was at ${width} px${query} (P22.18)`, async ({ page }) => {
    const places = async () => {
      const [head, close, send] = [await page.locator('.composer-head').boundingBox(), await page.locator('[data-action="composer-close"]').boundingBox(), await page.locator('[data-action="send"]').boundingBox()];
      if (!head || !close || !send) throw new Error('no head');
      return { close: close.y - head.y, send: send.y - head.y, end: head.x + head.width - send.x - send.width };
    };
    await start(page, query, width, 740);
    await page.locator('.reply-actions [data-action="reply"]').click();
    await expect(page.locator('[data-action="send"]')).toBeEnabled();
    const reply = await places(); // its subject stands in a second row of the head
    expect(reply.send).toBeGreaterThanOrEqual(3.5);
    expect(reply.send).toBeCloseTo(reply.close, 0);
    await page.locator('[data-action="composer-close"]').click();
    await page.locator('[data-action="reader-back"], [data-action="back"]').first().click();
    await compose(page);
    const before = await places();
    await page.locator('#composer-to').fill('selin@example.org,');
    await page.locator('#composer-body').fill('Merhaba');
    const hint = page.locator('.composer-hint[role="status"]');
    await expect(hint).toHaveText(state);
    await expect(hint).toHaveAttribute('title', state);
    expect(await places()).toEqual(before);
    expect(before.send).toBeCloseTo(before.close, 0);
    expect(before.end).toBeLessThanOrEqual(9);
    expect(await serious(page)).toEqual([]);
  });
}

test('a refused Send keeps the focus; a file added under a long text is seen (P22.18)', async ({ page }) => {
  await start(page, '', 1440, 900, false);
  await compose(page);
  await page.locator('#composer-to').fill('half@,');
  await page.locator('[data-action="send"]').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.composer-notices [role="alert"]')).toBeVisible();
  await expect(page.locator('[data-action="send"]')).toBeFocused();
  await page.locator('#composer-body').fill('Merhaba,\n'.repeat(80));
  await page.locator('#composer-body').focus();
  await page.keyboard.press('Control+Home');
  await page.locator('#composer-attach').setInputFiles(files.slice(0, 2));
  await expect(page.locator('[data-attachment]')).toHaveCount(2);
  await expect(page.locator('[data-attachment]').last()).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#composer-body')).toBeFocused();
});

for (const query of ['?', '?theme=dark']) {
  test(`the format buttons say what is on, by keyboard and pointer${query} (P22.18)`, async ({ page }) => {
    await start(page, query, 1440, 900, false);
    await compose(page);
    await page.locator('#composer-body').fill('Merhaba');
    await page.locator('#composer-body').press('Control+a');
    const bold = page.locator('[data-rich="bold"]');
    await bold.click();
    await expect(bold).toHaveAttribute('aria-pressed', 'true');
    await page.mouse.move(5, 5);
    // on is not the star's colour
    expect(await bold.locator('.icon').evaluate((el) => getComputedStyle(el).fill)).toBe('none');
    expect(await serious(page)).toEqual([]);
    await page.keyboard.press('End');
    await page.keyboard.press('Control+b');
    await expect(bold).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.type(' ince');
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await expect(bold).toHaveAttribute('aria-pressed', 'true');
    const list = page.locator('[data-rich="bullets"]');
    await list.click();
    await expect(list).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#composer-body li')).toHaveCount(1);
    await list.click();
    await expect(list).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#composer-body li')).toHaveCount(0);
  });
}

/** Serious and critical findings of WCAG 2.0 to 2.2 A and AA. */
const serious = async (page: Page) => (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()).violations
  .filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => [v.id, v.nodes.map((n) => n.target.join(' ')).slice(0, 4)]);

for (const [width, height] of [[390, 844], [640, 900]] as const) {
  test(`the review of a scheduled message names its time, and no address is broken at ${width} px (P22.36)`, async ({ page }, info) => {
    await start(page, '', width, height, false);
    await page.locator('[data-action="compose"]').first().click();
    const out = ['marcus.hale@halelegal.example', 'selin@arikanmimarlik.example', 'isil.sahin@sahinklinik.example'];
    await page.locator('#composer-to').fill(`${out.join(', ')},`);
    await page.locator('[data-action="schedule-open"]').click();
    await page.locator('.menu [data-send-time]').last().click();
    await page.locator('[data-action="schedule-send"]').click();
    await expect(page.locator('#composer-review-title')).toBeFocused();
    const items = page.locator('[data-review="external"] li');
    await expect(items).toHaveCount(3);
    // each address is on one line, and the list is inside its notice
    expect(await items.evaluateAll((all) => all.map((li) => {
      const text = document.createRange();
      text.selectNodeContents(li);
      return new Set([...text.getClientRects()].map((r) => Math.round(r.top))).size;
    }))).toEqual([1, 1, 1]);
    await expect(page.locator('[data-action="confirm-send"]')).toHaveText('Schedule');
    await expect(page.locator('[data-review="send-time"]')).toContainText('Press Schedule to send it on');
    await expect(page.locator('[data-action="confirm-send"]')).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('review.png') });
    expect(await serious(page)).toEqual([]);
  });
}

for (const query of ['?locale=tr', '?theme=dark&textScale=2']) {
  test(`phone, offline with a chosen time: the button stands under the text of its notice${query} (P22.36)`, async ({ page, context }, info) => {
    await start(page, query, 390, 844, false);
    await page.locator('[data-action="compose"]').first().click();
    await page.locator('[data-action="schedule-open"]').click();
    await page.locator('.menu [data-send-time]').last().click();
    await context.setOffline(true);
    await expect(page.locator('.composer [data-part="offline"]')).toContainText(query.includes('tr') ? 'Zamanladığınız ileti' : 'The scheduled message goes to the server');
    const [text, button, notice] = await Promise.all(['.notice > div', '.notice > .btn-link', '.notice'].map((x) => page.locator(`[data-part="schedule"] ${x}`).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), top: r.top, bottom: r.bottom, width: r.width };
    })));
    expect(button?.top).toBeGreaterThanOrEqual((text?.bottom ?? 0) - 1);
    expect(button?.left).toBe(text?.left);
    expect(text?.width).toBeGreaterThan((notice?.width ?? 0) * 0.75);
    await page.screenshot({ path: info.outputPath('offline.png') });
    expect(await serious(page)).toEqual([]);
    await context.setOffline(false);
  });
}

for (const [width, height, query] of [[1440, 900, ''], [360, 740, '&locale=tr'], [360, 740, '&theme=dark&textScale=2']] as const) {
  test(`the name for recipients is one quiet row under From at ${width} px${query} (P22.36)`, async ({ page }, info) => {
    await start(page, `?nameless=1${query}`, width, height, width > 1000);
    if (width > 1000) {
      await page.locator('.reply-actions [data-action="reply"]').click();
      await expect(page.locator('#composer-body')).toBeFocused();
      await expect(page.locator('form.composer')).toHaveAttribute('data-frame', 'reply');
    } else await page.locator('[data-action="compose"]').first().click();
    const field = page.locator('#composer-sender-name');
    await expect(field).toBeVisible();
    await page.screenshot({ path: info.outputPath('name.png') });
    if (width > 1000) expect((await page.locator('[data-field="sender-name"]').boundingBox())?.height).toBeLessThan(50);
    const { sideways, out } = await layout(page);
    expect([sideways, out]).toEqual([[0, 0, 0], []]);
    expect(await serious(page)).toEqual([]);
    await field.fill('Deniz Aksoy');
    await page.keyboard.press('Enter');
    await expect(field).toHaveCount(0);
    await expect(page.locator('#composer-from')).toBeFocused();
    await expect(page.locator('#composer-from option:checked')).toHaveText(/^Deniz Aksoy </);
  });
}

for (const query of ['?', '?locale=tr', '?theme=dark', '?locale=tr&theme=dark']) {
  test(`axe: new, chips, suggestions, a wrong address, minimized, send times${query}`, async ({ page }) => {
    await start(page, query, 1440, 900);
    await compose(page);
    await expect(page.locator('#composer-to')).toBeFocused();
    expect(await serious(page)).toEqual([]);
    await page.keyboard.type('sel');
    await expect(page.locator('#composer-to-suggestions')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    expect(await serious(page)).toEqual([]);
    await page.keyboard.press('Enter');
    await page.keyboard.type('half@,');
    await expect(page.locator('.chip')).toHaveCount(2);
    await page.locator('[data-action="send"]').click();
    await expect(page.locator('.composer-notices [role="alert"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="schedule-open"]').click();
    await expect(page.locator('.menu')).toBeInViewport({ ratio: 1 });
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="schedule-pick"]').click();
    await expect(page.locator('#composer-send-date')).toBeFocused();
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="send-at-custom"]').click();
    await expect(page.locator('[data-send-at]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="format-more"]').click();
    await expect(page.locator('.menu')).toBeInViewport({ ratio: 1 });
    expect(await serious(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await page.locator('[data-action="composer-minimize"]').click();
    expect(await serious(page)).toEqual([]);
  });

  test(`axe: a reply, its review and a message that was not sent${query}`, async ({ page }) => {
    await start(page, `${query}&failed=1`, 1440, 900);
    await page.locator('.reply-actions [data-action="reply-all"]').click();
    await expect(page.locator('form.composer')).toHaveAttribute('data-frame', 'reply');
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="send"]').click();
    await expect(page.locator('#composer-review-title')).toBeFocused();
    expect(await serious(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.locator('form.composer')).toHaveCount(0);
    await page.locator('[data-library="unsent"]').click();
    for (const state of ['failed', 'unknown']) {
      await page.locator(`.entry-list [data-send="${state}"] [data-action="edit-send"]`).click();
      await expect(page.locator(`.composer [data-part="failure"][data-send="${state}"]`)).toBeVisible();
      expect(await serious(page)).toEqual([]);
    }
  });
}

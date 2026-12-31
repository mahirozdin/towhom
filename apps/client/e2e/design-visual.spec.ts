// SPDX-License-Identifier: AGPL-3.0-only
// P22.08 — the look of the shipped app (docs/development/live-mvp/p22-design.md "Visual regression"): the screens a user sees
// most, in light and dark, at 1440 × 900 and 390 × 844, the boxes of a phone (P24.08), and the compact list once. The app over design-support.ts: a fixed
// clock and time zone, Turkish texts, invented mail. The body of the HTML message is masked: the corpus gate owns its rendering
// (html-corpus.spec.ts). Baselines are Chromium on Linux; after a wanted change update the named file only
// (`playwright test e2e/design-visual.spec.ts --update-snapshots -g "<name>"`), look at it and say why in the commit.
import { expect, type Page } from '@playwright/test';
import { DesignBackend, type Mailbox, BOXES, EIGHT_FOLDERS, FOLDERS, NINE_FOLDERS, TIME_ZONE, openDesign, pinned, row, settled } from './design-support';
import { test } from './network-change';

const press = (page: Page, selector: string) => page.locator(selector).filter({ visible: true }).first().click();
const loaded = async (page: Page) => {
  await expect(page.locator('.reader-frame').first()).toBeVisible();
  await expect(page.locator('.skeleton-line')).toHaveCount(0);
};

interface Screen {
  name: string;
  /** Without it the app is not signed in by the test. */
  boxes?: () => Mailbox[];
  /** The server keeps the user's folders: FOLDERS, or these. */
  folders?: true | typeof FOLDERS;
  show(page: Page, phone: boolean, fake: DesignBackend): Promise<void>;
  mask?: string;
  /** Default: both. */
  widths?: readonly number[];
  /** The pointer stays where it holds something. */
  held?: true;
}
const refused = (): Mailbox[] => BOXES().map((b, i) => (i === 1 ? { ...b, state: 'auth_required', mails: [] } : b));
const toSettings = async (page: Page, phone: boolean, name: string) => {
  if (phone) await press(page, '.list-bar [data-action="boxes"]');
  await press(page, '[data-action="settings"]');
  await press(page, `[data-settings-page="${name}"]`);
};

const openFolder = async (page: Page, phone: boolean, id: string) => {
  if (phone) await press(page, '.list-bar [data-action="boxes"]');
  await expect(page.locator('[data-user-folder="uf-1"] .tree-count')).toHaveText('3'); // all mail was tested
  await press(page, `[data-user-folder="${id}"]`);
  await expect(page.locator('.filter-line')).toBeVisible();
  await expect(page.locator('.folder-scan')).toHaveCount(0);
};

const SCREENS: Screen[] = [
  { name: 'inbox', boxes: BOXES, async show(page, phone) {
    if (phone) return; // the message itself is screen "reading"
    await row(page, 'Sergi').click();
    await loaded(page);
  } },
  { name: 'boxes', boxes: refused, widths: [390], async show(page) {
    await press(page, '.list-bar [data-action="boxes"]');
    await expect(page.locator('[data-section="accounts"] [data-state="auth_required"]')).toBeVisible();
  } },
  // the open folder has a coloured icon and its row the menu; on a phone the boxes stand alone (P25.07)
  { name: 'folders', boxes: BOXES, folders: true, async show(page, phone) {
    if (phone) await press(page, '.list-bar [data-action="boxes"]');
    await expect(page.locator('[data-user-folder="uf-1"] .tree-count')).toHaveText('3');
    if (phone) return;
    await press(page, '[data-user-folder="uf-1"]');
    await expect(page.locator('.mail-list .inbox-row')).toHaveCount(4);
    await page.locator('.folder-row:has([data-user-folder="uf-2"]) [data-action="folder-more"]').click();
  } },
  // the editor of a filter: a new folder with its first suggestion, and one that is there with every part of a filter (P25.08)
  { name: 'folder-new', boxes: BOXES, folders: true, async show(page, phone) {
    if (phone) await press(page, '.list-bar [data-action="boxes"]');
    await expect(page.locator('[data-user-folder="uf-1"] .tree-count')).toHaveText('3'); // all mail was tested
    await press(page, '[data-action="folder-new"]');
    await page.locator('#folder-name').fill('Liman');
    await page.locator('.folder-suggestion', { has: page.locator('[data-suggestion="domain"]') }).click();
    await expect(page.locator('[data-action="folder-save"]')).toHaveText(/^Oluştur ve \d+ iletiyi al$/);
  } },
  { name: 'folder-editor', boxes: BOXES, folders: true, async show(page, phone) {
    if (phone) await press(page, '.list-bar [data-action="boxes"]');
    const own = page.locator('.folder-row:has([data-user-folder="uf-1"])');
    await expect(own.locator('.tree-count')).toHaveText('3');
    await own.hover();
    await own.locator('[data-action="folder-more"]').click();
    await press(page, '[data-menu-item="filter"]');
    const value = async (text: string) => {
      await page.locator('.value-input:focus').fill(text);
      await page.keyboard.press('Enter');
    };
    await press(page, '[data-action="add-card"]');
    await press(page, '[data-menu-item="from"]');
    await value('liman.example, nordlys.example');
    await page.locator('[data-action="add-condition"]').last().click();
    await press(page, '[data-menu-item="subject"]');
    await value('fatura, makbuz');
    await press(page, '[data-action="add-except"]');
    await press(page, '[data-menu-item="subject"]');
    await value('teklif');
    await expect(page.locator('[data-action="folder-save"]')).toHaveText(/^Kaydet: \d+ girecek, \d+ çıkacak$/);
    // on a phone all of it scrolls together: how far each new field scrolled depends on whether the matches under it were there already
    if (phone) await page.locator('.value-input:focus').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  } },
  // the page of a folder: its filter under the title and rows that say where else a message is, the editor in its place, empty, paused (P25.09)
  { name: 'folder', boxes: BOXES, folders: true, async show(page, phone) {
    await openFolder(page, phone, 'uf-1');
    await expect(page.locator('.mail-list .inbox-row')).toHaveCount(4);
    if (phone) await expect(page.locator('.filter-line-count')).toBeVisible();
  } },
  { name: 'folder-edit', boxes: BOXES, folders: true, async show(page, phone) {
    await openFolder(page, phone, 'uf-1');
    await press(page, '[data-action="filter-line"]');
    await page.locator('[data-action="add-value"]').first().click();
    await page.locator('.value-input:focus').fill('liman.example');
    await page.keyboard.press('Enter');
    await press(page, '[aria-label^="marcus.hale@halelegal.example"][data-action="remove-value"]');
    await expect(page.locator('[data-action="folder-save"]')).toHaveText(/^Kaydet: \d+ girecek, 1 çıkacak$/);
  } },
  { name: 'folder-empty', boxes: BOXES, folders: true, async show(page, phone) {
    await openFolder(page, phone, 'uf-4');
    await expect(page.locator('[data-action="add-filter"]')).toBeVisible();
  } },
  { name: 'folder-paused', boxes: BOXES, folders: true, async show(page, phone) {
    await openFolder(page, phone, 'uf-3');
    await expect(page.locator('[data-action="folder-resume"]')).toBeVisible();
    await expect(page.locator('.mail-list .inbox-row').first()).toBeVisible();
  } },
  { name: 'reading', boxes: BOXES, async show(page) {
    await row(page, 'Sergi').click();
    await loaded(page);
    await press(page, '.reader-bar [data-action="move"]');
  } },
  { name: 'selection', boxes: BOXES, async show(page) {
    for (const i of [1, 2, 4]) await page.locator('.inbox-select').nth(i).click();
  } },
  { name: 'html-message', boxes: BOXES, mask: '.reader-frame', async show(page) {
    await row(page, 'faturanız').click();
    await loaded(page);
    await expect(page.locator('[data-remote="blocked"]')).toBeVisible();
  } },
  { name: 'new-message', boxes: BOXES, async show(page) {
    await press(page, '[data-action="compose"]');
    await page.locator('#composer-to').fill('marcus.hale@halelegal.example, priya@nairlighting.example,');
    await page.locator('#composer-subject').fill('Payment schedule and dimmer count');
    await page.locator('#composer-body').fill('Hi both,\n\nMarcus, the payment schedule in clause 7 works for us. Please go ahead with version 3.\n\nThanks,\nDeniz');
    await page.locator('#composer-attach').setInputFiles({ name: 'olculer.txt', mimeType: 'text/plain', buffer: Buffer.alloc(120_000, 'x') });
    await expect(page.locator('.composer .attachment')).toBeVisible();
    await expect(page.locator('.composer-hint')).toBeVisible(); // saved
  } },
  { name: 'reply', boxes: BOXES, async show(page) {
    await row(page, 'Sergi').click();
    await loaded(page);
    await press(page, '.reply-actions [data-action="reply"]');
    await page.locator('#composer-body').fill('Selin merhaba, ikisi de tamam.');
    await expect(page.locator('.composer-hint')).toBeVisible();
  } },
  { name: 'search', boxes: BOXES, async show(page) {
    await press(page, '[data-action="search-open"]');
    await page.locator('#mail-search-text').fill('kuzey');
    await page.keyboard.press('Enter');
    await expect(page.locator('.inbox-row mark').first()).toBeVisible();
    await expect(page.locator('.mail-search-coverage[data-server="searching"]')).toHaveCount(0);
  } },
  { name: 'sign-in', async show(page) {
    await expect(page.locator('[data-action="signin-continue"]')).toBeVisible();
  } },
  { name: 'providers', boxes: () => [], async show(page) {
    await expect(page.locator('[data-preset="gmail"]')).toBeVisible();
  } },
  { name: 'gmail-password', boxes: () => [], async show(page) {
    await press(page, '[data-preset="gmail"]');
    await page.locator('#gmail-email').fill('deniz.aksoy@gmail.com');
    await page.keyboard.press('Enter');
    await press(page, '.onboarding-answers button:nth-child(2)');
    await press(page, '.onboarding-answers button:nth-child(1)');
    await expect(page.locator('[data-screen="createPassword"]')).toBeVisible();
    await press(page, '.page-actions button');
    await page.locator('#gmail-secret').fill('abcd efgh ijkl mnop');
  } },
  { name: 'settings-accounts', boxes: refused, async show(page, phone) {
    await toSettings(page, phone, 'accounts');
    await expect(page.locator('.settings-mailboxes li')).toHaveCount(3);
  } },
  { name: 'settings-appearance', boxes: BOXES, async show(page, phone) {
    await toSettings(page, phone, 'appearance');
  } },
  { name: 'offline-empty', boxes: () => BOXES().map((b) => ({ ...b, mails: [] })), async show(page, _phone, fake) {
    fake.online = false;
    await page.evaluate(() => void globalThis.dispatchEvent(new Event('online')));
    await expect(page.locator('.sync-health[data-level="offline"]')).toBeVisible();
    await expect(page.locator('.mail-list .pane-empty')).toBeVisible();
  } },
];

test.use({ locale: 'tr-TR', timezoneId: TIME_ZONE, reducedMotion: 'reduce' });

async function shoot(page: Page, s: Screen, phone: boolean, file: string, look: Record<string, unknown> = {}): Promise<void> {
  test.setTimeout(90_000);
  const fake = new DesignBackend(s.boxes?.() ?? []);
  if (s.folders) fake.withFolders(s.folders === true ? FOLDERS() : s.folders());
  await openDesign(page, fake, look, s.boxes !== undefined);
  await s.show(page, phone, fake);
  // nothing under the pointer, no blinking edge of the last click
  if (!s.held) await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await settled(page, fake);
  await expect(page).toHaveScreenshot(`${file}.png`, { animations: 'disabled', caret: 'hide', ...(s.mask ? { mask: [page.locator(s.mask)] } : {}) });
}

for (const s of SCREENS) {
  for (const theme of ['light', 'dark'] as const) {
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      if (s.widths?.includes(width) === false) continue;
      test(`${s.name}, ${theme}, ${width}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height });
        await shoot(page, s, width < 640, `${s.name}-${width}-${theme}`);
      });
    }
  }
}

// P26.03: Primary with the strip of four pinned folders, and of eight, of which some are behind "{n} more".
const strip = (folders: typeof FOLDERS): Screen => ({ name: 'strip', boxes: BOXES, folders, async show(page, phone) {
  await expect(page.locator('.folder-strip [data-strip="uf-1"] .strip-count')).toHaveText('3');
  if (phone) return;
  await row(page, 'Kargo').click();
  await loaded(page);
} });
for (const [width, height, theme, n] of [[1440, 900, 'light', 4], [1440, 900, 'dark', 4], [1024, 768, 'light', 4], [390, 844, 'light', 4], [390, 844, 'dark', 4], [1280, 900, 'light', 8]] as const) {
  test(`strip with ${n} folders, ${theme}, ${width}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height });
    await shoot(page, strip(n === 8 ? EIGHT_FOLDERS : () => pinned(FOLDERS())), width < 640, `strip-${n}-${width}-${theme}`);
  });
}

// P26.04: eight are pinned and the pin of the ninth was pressed: the question stands beside it.
for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`the question for the ninth pin, light, ${width}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width, height });
    await shoot(page, { name: 'ninth-pin', boxes: BOXES, folders: NINE_FOLDERS, async show(p, phone) {
      if (phone) await press(p, '.list-bar [data-action="boxes"]');
      await expect(p.locator('[data-user-folder="uf-1"] .tree-count')).toHaveText('3');
      await press(p, '[data-pin="uf-9"]');
      await expect(p.locator('[data-replace="uf-1"]')).toBeFocused();
    } }, width < 640, `ninth-pin-${width}-light`);
  });
}

// P26.06: the Move menu over the open message, and the panel after the move.
for (const [name, moved] of [['move-menu', false], ['move-once', true]] as const) {
  test(`${name}, light, 1440`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await shoot(page, { name, boxes: BOXES, folders: () => pinned(FOLDERS()), async show(p) {
      await expect(p.locator('.folder-strip [data-strip="uf-1"] .strip-count')).toHaveText('3');
      await row(p, 'Kargo').click();
      await loaded(p);
      await p.keyboard.press('v');
      await expect(p.locator('[data-folder-move="uf-4"]')).toBeVisible();
      if (!moved) return;
      await p.keyboard.type('okun');
      await p.keyboard.press('Enter');
      await expect(p.locator('.move-question')).toBeVisible();
      await p.locator('.move-question').hover(); // its time stands still
      await loaded(p);
    } }, false, `${name}-1440-light`);
  });
}

// P26.08: a message over a folder of the sidebar, with the card at the pointer.
for (const theme of ['light', 'dark'] as const) {
  test(`dragging, ${theme}, 1440`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1440, height: 900 });
    await shoot(page, { name: 'dragging', held: true, boxes: BOXES, folders: () => pinned(FOLDERS()), async show(p) {
      await expect(p.locator('.folder-strip [data-strip="uf-1"] .strip-count')).toHaveText('3');
      await row(p, 'Photos from').click();
      await loaded(p);
      const middle = async (at: ReturnType<Page['locator']>) => {
        const box = await at.boundingBox();
        if (!box) throw new Error('not on screen');
        return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)] as const;
      };
      await p.mouse.move(...await middle(row(p, 'Kargo')));
      await p.mouse.down();
      const target = p.locator('.folder-row > [data-user-folder="uf-4"]');
      await p.mouse.move(...await middle(target), { steps: 5 });
      await expect(target).toHaveAttribute('data-drop', 'over');
    } }, false, `dragging-1440-${theme}`);
  });
}

// P26.07: the question of that panel: one sender for good, several of them, a sender at a public service, and the result.
const asked = (subject: string, senders: string | null, steps: (p: Page, fake: DesignBackend) => Promise<void>): Screen => ({ name: 'move', boxes: () => BOXES().map((b, i) => (i !== 1 ? b : { ...b, mails: [...b.mails,
  { from: ['Çınar Kitabevi', 'siparis@cinarkitabevi.example'], subject: 'Siparişiniz hazırlanıyor', snippet: '', ago: 9000 }, { from: ['Çınar Kitabevi', 'siparis@cinarkitabevi.example'], subject: 'Okul listeniz stokta', snippet: '', ago: 60_000 },
  { from: ['Deniz Kaya', 'deniz.kaya@gmail.com'], subject: 'Kira sözleşmesi', snippet: '', text: 'Sözleşme ekte.', ago: 1500 }] })), folders: () => pinned(FOLDERS(), 3), async show(p, _phone, fake) {
  await expect(p.locator('.folder-strip [data-strip="uf-1"] .strip-count')).toHaveText('3');
  await row(p, subject).click();
  await loaded(p);
  for (const id of senders === null ? [] : [subject, ...senders.split('|')]) await row(p, id).locator('xpath=ancestor::li').locator('[data-select]').check();
  await p.keyboard.press('v');
  await expect(p.locator('[data-folder-move="uf-4"]')).toBeVisible();
  await p.keyboard.type('okun');
  await p.keyboard.press('Enter');
  await expect(p.locator('.move-choices')).toBeVisible();
  await steps(p, fake);
  await loaded(p);
} });
const forGood = async (p: Page) => {
  await p.locator('.move-option input[value="senders"]').check();
  await expect(p.locator('[data-action="move-apply"]')).toHaveText(/^Filtreye ekle ve \d+ iletiyi taşı$/);
};
for (const [name, theme, screen] of [
  ['move-permanent', 'light', asked('yola çıktı', null, forGood)], ['move-permanent', 'dark', asked('yola çıktı', null, forGood)], ['move-several', 'light', asked('yola çıktı', 'Photos|Kira', forGood)],
  ['move-public', 'light', asked('Kira', null, async (p) => { await p.locator('.move-question').hover(); })],
  ['move-result', 'light', asked('yola çıktı', null, async (p, fake) => { await forGood(p); fake.online = false; await p.locator('[data-action="move-apply"]').click(); await p.locator('.move-question-result').hover(); await expect(p.locator('.move-question-result')).not.toBeEmpty(); })],
] as const) {
  test(`${name}, ${theme}, 1440`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1440, height: 900 });
    await shoot(page, screen, false, `${name}-1440-${theme}`);
  });
}

// P26.09: the same on a phone: ticked rows, the sheet of the folders, the question, for good, and the result.
const PHONE_STEPS = ['phone-selection', 'phone-move', 'phone-question', 'phone-permanent', 'phone-result'] as const;
for (const [n, theme] of [[0, 'light'], [1, 'light'], [2, 'light'], [2, 'dark'], [3, 'light'], [4, 'light']] as const) {
  const name = PHONE_STEPS[n];
  test(`${name}, ${theme}, 390`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 390, height: 844 });
    await shoot(page, { ...asked('', null, async () => undefined), async show(p, _phone, fake) {
      await expect(p.locator('.folder-strip [data-strip="uf-1"] .strip-count')).toHaveText('3');
      await row(p, 'yola çıktı').locator('xpath=ancestor::li').locator('[data-select]').check();
      await expect(p.locator('.selection-bar')).toBeVisible();
      if (n === 0) return;
      await press(p, '.selection-bar [data-action="move"]');
      await expect(p.locator('[data-folder-move="uf-4"]')).toBeVisible();
      if (n === 1) return;
      await press(p, '[data-folder-move="uf-4"]');
      await expect(p.locator('.move-choices')).toBeVisible();
      await p.locator('.move-question-title').hover(); // its time stands still
      if (n > 2) await forGood(p);
      if (n < 4) return;
      fake.online = false;
      await press(p, '[data-action="move-apply"]');
      await expect(p.locator('.move-question-result')).not.toBeEmpty();
      await p.locator('.move-question-result').hover();
    } }, true, `${name}-390-${theme}`);
  });
}

test('inbox, compact, light, 1440', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await shoot(page, SCREENS[0] as Screen, false, 'inbox-compact-1440-light', { v: 1, density: 'compact' });
});

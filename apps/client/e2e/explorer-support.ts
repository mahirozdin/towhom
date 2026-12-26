// SPDX-License-Identifier: AGPL-3.0-only
// P11.08 — UX-11 attachment explorer and contacts on every surface (docs/product/ux.md UX-11: "Locally searchable
// correspondent history and attachment metadata; no attachment copies on the server"; docs/architecture/sync.md
// "Attachments": "sanitized filenames; declared vs sniffed MIME check; … sandboxed preview; no auto-open of
// executables"): the real explorer, contacts and reader over the real store Worker (e2e/harness/explorer.tsx). The
// scenarios run in Chromium, Firefox and WebKit (explorer.spec.ts) and in the Electron shell
// (explorer-electron.spec.ts), all four in verify:smoke (playwright.surfaces.config.ts).
// Expected:
//   * the explorer lists the files (never inline parts, never a disabled mailbox) newest first with cleaned names;
//     file-name words are found with Turkish/CJK folding; kind and mailbox narrow it; nothing is fetched to list them;
//   * a preview runs only on click, in a sandboxed frame (no scripts) under the reader CSP: a real image renders, a
//     program named .jpg is refused, text holding markup shows as text; an unavailable file is stated;
//   * an executable is marked, has no preview and is saved only after a confirmation; no window, tab or navigation;
//   * contacts: everyone once (case-insensitive address), searchable by name/address with Turkish folding; a contact's
//     messages with their roles and the files they sent; opening a message shows its files in the reader.
import { expect, type Page } from '@playwright/test';

export const HARNESS = '/e2e/harness/explorer.html';
/** The harness URL with a query string on the surface under test (a path on the web, app://towhom in Electron). */
export type HarnessUrl = (query: string) => string;

type Harness = { fetches(): string[]; saves(): [string, number][] };
const h = <T,>(page: Page, fn: (x: Harness) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(globalThis.__towhomE2E)`) as Promise<T>;

const explorer = (page: Page) => page.locator('#attachments-pane');
const contactsPane = (page: Page) => page.locator('#contacts-pane');
const names = (page: Page, scope = '#attachments-pane') =>
  page.locator(`${scope} .attachment-name`).evaluateAll((els) => els.map((e) => e.textContent));
const item = (page: Page, messageId: string, partId: string) =>
  page.locator(`#attachments-pane .attachment:has([data-message-id="${messageId}"])[data-part-id="${partId}"]`);

const ALL = ['kurulum.exe', 'ofis.png', 'tatil.jpg', 'notlar.txt', '東京会議資料.docx', 'invoice.pdfexe.scr', 'photo.jpg', 'IŞIK ölçümü.xlsx', 'Kasım_Faturası.pdf'];

async function open(page: Page, url: string): Promise<{ errors: string[]; popups: string[] }> {
  const errors: string[] = [];
  const popups: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('popup', (p) => popups.push(p.url()));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await expect(explorer(page).locator('.attachment-explorer')).toHaveAttribute('data-state', 'ready');
  await expect(contactsPane(page).locator('.contacts-explorer')).toHaveAttribute('data-state', 'ready');
  return { errors, popups };
}

async function searchFiles(page: Page, text: string, kind = '', account = ''): Promise<void> {
  await explorer(page).locator('input[name="attachment-text"]').fill(text);
  await explorer(page).locator('select[name="attachment-kind"]').selectOption(kind);
  await explorer(page).locator('select[name="attachment-account"]').selectOption(account);
  await explorer(page).locator('[data-action="attachment-search"]').click();
}

export interface Scenario {
  name: string;
  /** Runs only in the browsers (uses the real browser download path). */
  browserOnly?: boolean;
  run: (page: Page, url: HarnessUrl) => Promise<void>;
}

/** The file on show (P22.04). */
const preview = (page: Page) => page.locator('[role="dialog"].file-preview');
const closePreview = (page: Page) => preview(page).locator('[data-action="file-close"]').click();

export const SCENARIOS: Scenario[] = [
  {
    name: 'explorer: files newest first without inline parts or disabled mailboxes; Turkish/CJK name search, kind and mailbox filters',
    run: async (page, url) => {
      const { errors } = await open(page, url(''));
      await expect.poll(() => names(page)).toEqual(ALL);
      await expect(item(page, 't3', '2').locator('.attachment-meta')).toHaveText('Program · 4 MB');
      await expect(item(page, 't3', '2').locator('.attachment-context')).toHaveText(/^Ayşe Yılmaz · Kurulum ve fotoğraflar · .+ · Gmail \(iş\)$/);
      for (const [q, want] of [['faturasi', ['Kasım_Faturası.pdf']], ['KASIM', ['Kasım_Faturası.pdf']], ['ışık olcumu', ['IŞIK ölçümü.xlsx']],
        ['会議', ['東京会議資料.docx']], ['gizli', []], ['logo', []]] as const) {
        await searchFiles(page, q);
        await expect.poll(() => names(page), { message: q }).toEqual([...want]);
      }
      await expect(explorer(page).locator('.explorer-empty')).toHaveText('No attachments found on this device.');
      await searchFiles(page, '', 'executable');
      await expect.poll(() => names(page)).toEqual(['kurulum.exe', 'invoice.pdfexe.scr']);
      await searchFiles(page, '', 'image', 'acc-en');
      await expect.poll(() => names(page)).toEqual(['photo.jpg']);
      await searchFiles(page, '', '', 'acc-tr');
      await expect.poll(() => names(page)).toEqual(['kurulum.exe', 'ofis.png', 'tatil.jpg', 'notlar.txt', '東京会議資料.docx', 'IŞIK ölçümü.xlsx', 'Kasım_Faturası.pdf']);
      expect(await h(page, (x) => x.fetches())).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'preview on click only, sandboxed: a real image renders, a program named .jpg is refused, markup in text stays text',
    run: async (page, url) => {
      const { errors, popups } = await open(page, url(''));
      const png = item(page, 't3', '3');
      await png.locator('[data-action="attachment-preview"]').click();
      const dialog = preview(page);
      const inner = dialog.frameLocator('iframe.attachment-preview');
      const frame = dialog.locator('iframe.attachment-preview');
      await expect(frame).toHaveAttribute('sandbox', 'allow-same-origin');
      await expect(frame).toHaveAttribute('data-preview-kind', 'image');
      const img = inner.locator('img');
      await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth), { timeout: 10_000 }).toBe(2);
      expect(await inner.locator('script').count()).toBe(0);
      expect(await inner.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')).toContain("default-src 'none'");
      await closePreview(page);

      const fake = item(page, 't3', '4');
      await fake.locator('[data-action="attachment-preview"]').click();
      await expect(dialog.locator('[data-refused]')).toHaveAttribute('data-refused', 'mismatch');
      await expect(dialog.locator('iframe')).toHaveCount(0);
      await closePreview(page);

      const text = item(page, 't3', '5');
      await text.locator('[data-action="attachment-preview"]').click();
      await expect(inner.locator('pre')).toHaveText('Notlar: <img src=x onerror="parent.document.title=\'pwned\'"> ŞÜKRÜ ışık');
      expect(await inner.locator('img').count()).toBe(0);
      await expect(page).toHaveTitle('ToWhom e2e');
      await closePreview(page);

      const missing = item(page, 'e1', '3');
      await missing.locator('[data-action="attachment-preview"]').click();
      await expect(dialog.locator('[role="alert"] p')).toHaveText('This file is not available from the server right now.');
      await closePreview(page);
      // a PDF, a document and a program are not shown and not asked for
      for (const [m, p, why] of [['t1', '2', '[data-refused="not_previewable"]'], ['t3', '6', '[data-refused="not_previewable"]'], ['t3', '2', '[data-warning="executable"]']] as const) {
        await item(page, m, p).locator('[data-action="attachment-preview"]').click();
        await expect(dialog.locator(why)).toBeVisible();
        await expect(dialog.locator('iframe')).toHaveCount(0);
        await closePreview(page);
      }
      expect(await h(page, (x) => x.fetches())).toEqual(['t3/3', 't3/4', 't3/5', 'e1/3']);
      expect(popups).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'executables: marked, never previewed, saved only after a confirmation under a cleaned name; nothing opens',
    run: async (page, url) => {
      const { errors, popups } = await open(page, url('?locale=tr'));
      const before = page.url();
      const exe = item(page, 'e1', '2');
      await expect(exe).toHaveAttribute('data-kind', 'executable');
      await expect(exe.locator('.attachment-name')).toHaveText('invoice.pdfexe.scr');
      await exe.locator('[data-action="attachment-save"]').click();
      await expect(preview(page).locator('[data-warning="executable"] p')).toHaveText(
        'Bu dosya program çalıştırabilir. ToWhom onu hiçbir zaman açmaz; yalnızca gönderene güveniyorsanız kaydedin.');
      await expect(preview(page).locator('[data-action="attachment-save-cancel"]')).toBeFocused();
      await preview(page).locator('[data-action="attachment-save-cancel"]').click();
      await expect(exe.locator('[data-action="attachment-save"]')).toBeFocused();
      expect(await h(page, (x) => x.saves())).toEqual([]);
      const setup = item(page, 't3', '2');
      await setup.locator('[data-action="attachment-save"]').click();
      await preview(page).locator('[data-action="attachment-save-confirm"]').click();
      await expect(setup).toHaveAttribute('data-save', 'saved');
      await expect(preview(page).locator('iframe')).toHaveCount(0);
      await closePreview(page);
      await expect(setup.locator('.attachment-status')).toHaveText('Kaydedildi. ToWhom kaydedilen dosyaları açmaz.');
      expect(await h(page, (x) => x.saves())).toEqual([['kurulum.exe', 8]]);
      expect(page.url()).toBe(before);
      expect(popups).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'contacts: each address once, Turkish search, history with roles, the files they sent; the reader lists a message\'s files',
    run: async (page, url) => {
      const { errors } = await open(page, url(''));
      const c = contactsPane(page);
      const addresses = () => c.locator('.contact-list li').evaluateAll((els) => els.map((e) => e.getAttribute('data-address')).sort());
      await expect.poll(addresses).toEqual(['alice@example.com', 'ayse@ornek.com.tr', 'bob@example.com', 'ekip@ornek.com.tr', 'mehmet@ornek.com.tr']);
      await c.locator('input[name="contact-text"]').fill('ÖZTÜRK');
      await c.locator('[data-action="contact-search"]').click();
      await expect.poll(addresses).toEqual(['mehmet@ornek.com.tr']);
      await c.locator('input[name="contact-text"]').fill('ayşe');
      await c.locator('[data-action="contact-search"]').click();
      await expect.poll(addresses).toEqual(['ayse@ornek.com.tr']);
      await expect(c.locator('.contact-name')).toHaveText('Ayşe Yılmaz');
      await expect(c.locator('.contact-summary')).toHaveText(/^4 messages · last /);
      await c.locator('[data-action="contact-open"]').click();
      await expect(c.locator('#contact-history-title')).toHaveText('Ayşe Yılmaz');
      await expect(c.locator('.contact-history > .explorer-note')).toHaveText('From them: 2 · To them: 2');
      await expect.poll(() => c.locator('.contact-messages li').evaluateAll((els) =>
        els.map((e) => [e.getAttribute('data-message-id'), e.querySelector('.contact-roles')?.textContent]))).toEqual([
        ['t3', 'From them'], ['e1', 'To them'], ['t2', 'To them'], ['t1', 'From them'],
      ]);
      await expect.poll(() => names(page, '#contacts-pane')).toEqual(['kurulum.exe', 'ofis.png', 'tatil.jpg', 'notlar.txt', '東京会議資料.docx', 'Kasım_Faturası.pdf']);
      await c.locator('.contact-messages li[data-message-id="t1"] button').click();
      await expect(page.locator('#app-root')).toHaveAttribute('data-open', 't1');
      const reader = page.locator('#reader-pane');
      await expect(reader.locator('.attachments')).toHaveAttribute('aria-label', 'Attachments (1)');
      await expect(reader.locator('.attachment-name')).toHaveText(['Kasım_Faturası.pdf']);
      await explorer(page).locator('.attachment:has([data-message-id="t3"])[data-part-id="3"] [data-action="attachment-open-message"]').click();
      await expect(page.locator('#app-root')).toHaveAttribute('data-open', 't3');
      await expect(reader.locator('.attachments')).toHaveAttribute('aria-label', 'Attachments (5)');
      await reader.locator('.attachment[data-part-id="3"] [data-action="attachment-preview"]').click();
      await expect.poll(() => preview(page).frameLocator('iframe.attachment-preview').locator('img')
        .evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth), { timeout: 10_000 }).toBe(2);
      await closePreview(page);
      await c.locator('[data-action="contact-back"]').click();
      await expect(c.locator('.contact-list')).toBeVisible();
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'save through the browser download path: an opaque file under the cleaned name, nothing opened',
    browserOnly: true,
    run: async (page, url) => {
      const { errors, popups } = await open(page, url('?saver=download'));
      const text = item(page, 't3', '5');
      const [download] = await Promise.all([page.waitForEvent('download'), text.locator('[data-action="attachment-save"]').click()]);
      expect(download.suggestedFilename()).toBe('notlar.txt');
      await expect(text).toHaveAttribute('data-save', 'saved');
      expect(popups).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
];
